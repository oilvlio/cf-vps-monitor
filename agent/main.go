package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	gnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

var Version = "dev"

const basicInfoRefreshInterval = 30 * time.Minute
const defaultPingIntervalSec = 120
const minReportInterval = 2 * time.Second
const maxHTTPErrorBodyBytes = 4096
const publicIPProbeTimeout = 3 * time.Second
const publicIPProbeBodyLimit = 4096
const webSocketFailureThreshold = 5
const webSocketShortSession = 45 * time.Second
const webSocketHTTPFallbackDuration = 10 * time.Minute

// Control-plane requests (report upload and policy polling) share one client so
// they reuse keep-alive connections instead of building a client per call.
const (
	agentServerRequestTimeout = 30 * time.Second
	agentPolicyRequestTimeout = 15 * time.Second
)

var agentServerHTTPClient = &http.Client{
	Timeout:   agentServerRequestTimeout,
	Transport: newAgentServerTransport(),
}

func newAgentServerTransport() *http.Transport {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
}

func setAgentRequestHeaders(req *http.Request) {
	req.Header.Set("User-Agent", "cf-vps-monitor-agent/"+Version)
}

// Ping 任务的超时是探测的硬期限，超过即记为丢包（-1），与 Zeno-Agent 的
// timeout_ms 语义一致。DNS 解析单独限时，不计入延迟，也不受任务超时影响。
const defaultPingTimeoutMS = 3000
const minPingTimeoutMS = 100
const maxPingTimeoutMS = 5000
const pingResolveTimeout = 3 * time.Second
const maxReasonableCgroupLimit = uint64(1 << 60)

// defaultExcludedNetworkInterfacePrefixes 是默认不计入流量/速率的网卡前缀。
//
// 两类：
//   - 桥接、容器、虚拟交换机（br/docker/veth/...）——本机内部转发，不是进出 VPS 的流量。
//   - 隧道与 VPN（wg/tun/tailscale/warp/...）——**与物理网卡承载同一份流量**，
//     同时统计会把同一份流量数两遍，正是面板远高于商家计量的原因。
//
// ⚠️ 常见的反向直觉是「不统计隧道会漏算」，方向是反的：数据要离开本机必然经过
// 物理网卡，那里已经算过一遍；隧道口上再算一遍才是多算。
var defaultExcludedNetworkInterfacePrefixes = []string{
	"br",
	"cni",
	"docker",
	"flannel",
	"lo",
	"podman",
	"veth",
	"virbr",
	"vmbr",
	"tap",
	"fwbr",
	"fwpr",
	// 隧道 / VPN / 叠加网络
	"wg",
	"tun",
	"utun",
	"tailscale",
	"warp",
	"zt",
	"nordlynx",
	"proton",
	"mullvad",
	"gre",
	"ipip",
	"sit",
	"ip6tnl",
	"vxlan",
	"geneve",
	"nebula",
	"gif",
	"stf",
	"awdl",
	"llw",
	// 纯本地/测试用虚拟设备
	"dummy",
	"ifb",
}

var (
	token               string
	serverURL           string
	reportInterval      int
	clientName          string
	reportMode          string
	reconnectInterval   int
	pingInterval        int
	mountInclude        string
	mountExclude        string
	nicInclude          string
	nicExclude          string
	allowHostLoad       bool
	hostCPUCores        int
	enableGPU           bool
	configFile          string
	logLevelName        string
	publicIPv4ProbeURLs = []string{
		"https://api.ipify.org",
		"https://ipv4.icanhazip.com",
	}
	publicIPv6ProbeURLs = []string{
		"https://api6.ipify.org",
		"https://ipv6.icanhazip.com",
	}
	publicIPv4ProbeURLsRaw string
	publicIPv6ProbeURLsRaw string
	publicIPv4URLsFromCLI  bool
	publicIPv6URLsFromCLI  bool
	dynamicReconnectSec    atomic.Int64
	appliedPolicyVersion   atomic.Value // string
	publicIPPolicyState    = struct {
		sync.RWMutex
		probeMode   string // "auto" | "on" | "off"
		okTTL       time.Duration
		retryTTL    time.Duration
		v4URLs      []string
		v6URLs      []string
	}{
		probeMode: "auto",
		okTTL:     basicInfoRefreshInterval,
		retryTTL:  5 * time.Minute,
		v4URLs:    append([]string(nil), publicIPv4ProbeURLs...),
		v6URLs:    append([]string(nil), publicIPv6ProbeURLs...),
	}
	publicIPCache = struct {
		sync.Mutex
		v4             publicIPStackCache
		v6             publicIPStackCache
		natBootProbed4 bool
		natBootProbed6 bool
		natBootV4      publicIPStackCache
		natBootV6      publicIPStackCache
	}{}
	lastPublicIPProbeStatus = struct {
		sync.RWMutex
		status *PublicIPProbeStatus
	}{}
)

type publicIPStackCache struct {
	ip        string
	ok        bool
	err       string
	probedAt  int64
	expiresAt time.Time
}

type PublicIPProbeStackStatus struct {
	OK       bool   `json:"ok"`
	IP       string `json:"ip,omitempty"`
	Source   string `json:"source,omitempty"`
	Error    string `json:"error,omitempty"`
	ProbedAt int64  `json:"probed_at,omitempty"`
}

type PublicIPProbeStatus struct {
	Mode string                   `json:"mode"`
	IPv4 PublicIPProbeStackStatus `json:"ipv4"`
	IPv6 PublicIPProbeStackStatus `json:"ipv6"`
}

type BasicInfo struct {
	CPUName        string `json:"cpu_name"`
	Virtualization string `json:"virtualization"`
	Arch           string `json:"arch"`
	CPUCores       int    `json:"cpu_cores"`
	OS             string `json:"os"`
	KernelVersion  string `json:"kernel_version"`
	GPUName        string `json:"gpu_name"`
	IPv4           string `json:"ipv4,omitempty"`
	IPv6           string `json:"ipv6,omitempty"`
	Region         string `json:"region,omitempty"`
	Version        string `json:"version"`
	Name           string `json:"name,omitempty"`
	MemTotal       int64  `json:"mem_total"`
	SwapTotal      int64  `json:"swap_total"`
	DiskTotal      int64  `json:"disk_total,omitempty"`
	Uptime         int64  `json:"uptime"`
}

type Report struct {
	CPU float64 `json:"cpu"`
	// 顶层 GPU 平均利用率：检测到 GPU 但一张卡都读不到时为 nil（序列化成 null），
	// 没有 GPU 或未启用采集时仍上报 0。
	GPU       *float64 `json:"gpu"`
	RAM       int64    `json:"ram"`
	RAMTotal  int64    `json:"ram_total"`
	Swap      int64    `json:"swap"`
	SwapTotal int64    `json:"swap_total"`
	// Load 为空指针表示「本机负载不可取信」（例如 lxcfs 未虚拟化 loadavg 的 LXC
	// 容器，/proc/loadavg 直接透传宿主机数值）。序列化成 null，服务端据此跳过负载告警。
	// 不能报 0——0 会被读成「空闲」，比报错值更误导。
	Load *float64 `json:"load"`
	// Load 为 1 分钟平均负载；Load5/Load15 与 Load 同门控：可信才赋值，否则保持 nil（序列化成 null）。
	Load5  *float64 `json:"load5"`
	Load15 *float64 `json:"load15"`
	Temp   *float64 `json:"temp"`
	// A nil disk or uptime value is unavailable, including host data that
	// cannot be attributed to the current container. Keep JSON null explicit.
	Disk      *int64 `json:"disk"`
	DiskTotal *int64 `json:"disk_total"`
	NetIn  int64 `json:"net_in"`
	NetOut int64 `json:"net_out"`
	// TrafficSample 是各网卡的累计读数，服务端据此换算增量并记入每日流量。
	TrafficSample  *TrafficSample `json:"traffic_sample,omitempty"`
	ProcessCount   int            `json:"process_count"`
	Connections    int            `json:"connections"`
	ConnectionsUdp int            `json:"connections_udp"`
	Uptime         *int64         `json:"uptime"`
	Version        string         `json:"version"`
	Name           string         `json:"name,omitempty"`
	ReportInterval int            `json:"report_interval,omitempty"`
	Timestamp      int64          `json:"timestamp,omitempty"`
	IPv4                 string               `json:"ipv4,omitempty"`
	IPv6                 string               `json:"ipv6,omitempty"`
	AppliedPolicyVersion string               `json:"applied_policy_version,omitempty"`
	PublicIPProbeStatus  *PublicIPProbeStatus `json:"public_ip_probe_status,omitempty"`
	GPUs                 []GPUInfo            `json:"gpus,omitempty"`
	BasicInfo            *BasicInfo           `json:"basic_info,omitempty"`
	PingResults          []PingResult         `json:"ping_results,omitempty"`

	hasRawNetTotals bool
	rawNetTotalUp   int64
	rawNetTotalDown int64
	// 按接口名分列的累计计数，用于计算速率。
	// 不能只靠上面的汇总标量做差：一旦参与统计的接口集合发生变化
	//（隧道/VPN 接口起来、容器网卡出现），汇总值会跳增该接口的历史累计流量，
	// 被当成一个采样周期内的增量，算出几百 MB/s 的荒谬速率。
	netPerInterface map[string]interfaceCounters
}

// interfaceCounters 是单个网卡的累计收发字节数。
type interfaceCounters struct {
	sent uint64
	recv uint64
}

type memorySnapshot struct {
	ramUsed   uint64
	ramTotal  uint64
	swapUsed  uint64
	swapTotal uint64
	hasRAM    bool
	hasSwap   bool
}

type GPUInfo struct {
	DeviceIndex int    `json:"device_index"`
	DeviceName  string `json:"device_name"`
	// 下面四项为 nil 表示该指标不可用，序列化为 null；不能用 0 代替，
	// 否则「读不到」会被展示成 0% 利用率或 0°C。
	MemTotal    *int64   `json:"mem_total"`
	MemUsed     *int64   `json:"mem_used"`
	Utilization *float64 `json:"utilization"`
	Temperature *int     `json:"temperature"`
}

// gpuReportAverage 是上报里的顶层 gpu 值：一张卡都读不到利用率时返回 nil。
func gpuReportAverage(gpus []GPUInfo) *float64 {
	average, ok := averageGPUUtilization(gpus)
	if !ok {
		return nil
	}
	return &average
}

// averageGPUUtilization 只统计读得到利用率的卡；全部不可用时返回 false，
// 调用方据此不要把 0 当成测得的平均值。
func averageGPUUtilization(gpus []GPUInfo) (float64, bool) {
	var total float64
	var known int
	for _, gpu := range gpus {
		if gpu.Utilization == nil {
			continue
		}
		total += *gpu.Utilization
		known++
	}
	if known == 0 {
		return 0, false
	}
	return total / float64(known), true
}

type PingTask struct {
	ID          int    `json:"id"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Target      string `json:"target"`
	IntervalSec int    `json:"interval_sec"`
	// TimeoutMS 是该任务在目标节点上的探测硬期限；超过即按丢包上报。
	// 老服务端不下发该字段时按 defaultPingTimeoutMS 处理。
	TimeoutMS  int      `json:"timeout_ms"`
	Clients    []string `json:"clients"`
	AllClients jsonBool `json:"all_clients"`
}

type PingResult struct {
	TaskID int     `json:"task_id"`
	Value  float64 `json:"value"`
	// Timestamp 是这次探测的开始时间（Unix 毫秒）。探测结果会先在本地积压，
	// 等到下一次常规上报才发送，所以接收端必须按它而不是上报时间记录这条结果。
	Timestamp int64 `json:"timestamp,omitempty"`
}

type jsonBool bool

func (b *jsonBool) UnmarshalJSON(data []byte) error {
	text := strings.Trim(strings.ToLower(string(data)), `"`)
	switch text {
	case "true", "1":
		*b = true
		return nil
	case "false", "0", "", "null":
		*b = false
		return nil
	default:
		parsed, err := strconv.ParseBool(text)
		if err != nil {
			return err
		}
		*b = jsonBool(parsed)
		return nil
	}
}

type pingTaskScheduler struct {
	lastRunByTaskID map[int]time.Time
}

func newPingTaskScheduler() *pingTaskScheduler {
	return &pingTaskScheduler{lastRunByTaskID: make(map[int]time.Time)}
}

func pingTaskInterval(task PingTask) time.Duration {
	interval := task.IntervalSec
	if interval < 1 {
		interval = pingInterval
	}
	if interval < 1 {
		interval = defaultPingIntervalSec
	}
	return time.Duration(interval) * time.Second
}


type reportEnvelope struct {
	Type string `json:"type"`
	Data Report `json:"data"`
}

type reportsEnvelope struct {
	Type    string   `json:"type"`
	Reports []Report `json:"reports"`
}

type serverMessage struct {
	Type              string     `json:"type"`
	Code              string     `json:"code,omitempty"`
	Timestamp         int64      `json:"timestamp,omitempty"`
	Mode              string     `json:"mode,omitempty"`
	SampleIntervalSec int        `json:"sample_interval_sec,omitempty"`
	ReportIntervalSec int        `json:"report_interval_sec,omitempty"`
	PingIntervalSec   int        `json:"ping_interval_sec,omitempty"`
	PingPolicyVersion string     `json:"ping_policy_version,omitempty"`
	PingTasks         []PingTask `json:"ping_tasks,omitempty"`
	ReportNow         bool       `json:"report_now,omitempty"`
	PolicyTTL         int        `json:"policy_ttl_sec,omitempty"`
	IdlePolicyTTL     int        `json:"idle_policy_ttl_sec,omitempty"`
	PolicyVersion     string     `json:"policy_version,omitempty"`
	PublicIPProbe     bool       `json:"public_ip_probe,omitempty"`
	PublicIP          *struct {
		Probe       string   `json:"probe,omitempty"`
		OkTTLSec    int      `json:"ok_ttl_sec,omitempty"`
		RetryTTLSec int      `json:"retry_ttl_sec,omitempty"`
		V4URLs      []string `json:"v4_urls,omitempty"`
		V6URLs      []string `json:"v6_urls,omitempty"`
	} `json:"public_ip,omitempty"`
	Runtime *struct {
		ReconnectSec int    `json:"reconnect_sec,omitempty"`
		LogLevel     string `json:"log_level,omitempty"`
	} `json:"runtime,omitempty"`
}

type agentPolicy = serverMessage

type reportPreparer struct {
	collect             func(int) Report
	lastNetUp           int64
	lastNetDown         int64
	lastNetCountersRaw  bool
	lastNetPerInterface map[string]interfaceCounters
	lastTimestampMs     int64
	lastBasicInfoAt     time.Time
	ready               bool
}

type pingReportState struct {
	mu            sync.Mutex
	scheduler     *pingTaskScheduler
	tasks         []PingTask
	policyVersion string
	intervalSec   int
	pendingPing   map[int][]PingResult
	ctx           context.Context
	cancel        context.CancelFunc
	probeWake     chan struct{}
	probeDone     chan struct{}
	probeWorkers  sync.WaitGroup
	runningPing   map[int]*probeRun
	activeProbes  int
}

type safeWebSocketConn struct {
	conn         *websocket.Conn
	mu           sync.Mutex
	readTimeout  time.Duration
	writeTimeout time.Duration
}

func init() {
	flag.StringVar(&configFile, "config", "", "Path to key=value config file (or set CF_MONITOR_CONFIG)")
	flag.StringVar(&enrollmentCode, "enrollment", "", "One-time enrollment code")
	flag.StringVar(&credentialFile, "credential-file", "", "Local runtime credential file")
	flag.BoolVar(&enrollOnly, "enroll-only", false, "Enroll and print the local credential for the installer")
	flag.StringVar(&token, "token", "", "Agent runtime credential (or set CF_MONITOR_TOKEN)")
	flag.StringVar(&serverURL, "server", "", "Worker URL, for example https://cf-vps-monitor.example.workers.dev")
	flag.IntVar(&reportInterval, "interval", 120, "Report interval in seconds")
	flag.StringVar(&clientName, "name", "", "Optional node name override")
	flag.StringVar(&reportMode, "mode", "websocket", "Report mode: websocket or http")
	flag.IntVar(&reconnectInterval, "reconnect-interval", 5, "WebSocket reconnect interval in seconds")
	flag.IntVar(&pingInterval, "ping-interval", defaultPingIntervalSec, "Ping task poll interval in seconds")
	flag.StringVar(&mountInclude, "mount-include", "", "Comma-separated mountpoint/device patterns to include in disk totals, for example /,/data,/dev/sd*")
	flag.StringVar(&mountExclude, "mount-exclude", "", "Comma-separated mountpoint/device patterns to exclude from disk totals, for example /boot,tmpfs,/run; a mountpoint pattern also excludes the mounts below it (/boot covers /boot/efi but not /bootstrap)")
	flag.StringVar(&nicInclude, "nic-include", "", "Comma-separated network interface patterns to include in traffic totals, for example eth*,ens*")
	flag.BoolVar(&allowHostLoad, "allow-host-load", true, "In containers whose /proc/loadavg is the host's (no lxcfs loadavg), report the host load average; pass --allow-host-load=false to leave load unavailable there")
	flag.IntVar(&hostCPUCores, "host-cpu-cores", 0, "Host CPU core count; with --allow-host-load, host load is scaled to this container's core count so load/cores reflects host utilization (0 = report the raw host load)")
	flag.StringVar(&nicExclude, "nic-exclude", "", "Comma-separated network interface patterns to exclude from traffic totals, for example lo,docker*,veth*")
	flag.StringVar(&logLevelName, "log-level", "info", "Log level: debug, info, warn or error (routine report/ack lines are debug; debug/info go to stdout, warn/error to stderr)")
	flag.BoolVar(&enableGPU, "enable-gpu", false, "Probe and report GPUs (runs nvidia-smi / rocm-smi); off by default")
	flag.StringVar(&publicIPv4ProbeURLsRaw, "public-ipv4-urls", "", "Comma-separated public IPv4 echo URLs, for example https://api.ipify.org,https://ipv4.icanhazip.com")
	flag.StringVar(&publicIPv6ProbeURLsRaw, "public-ipv6-urls", "", "Comma-separated public IPv6 echo URLs, for example https://api6.ipify.org,https://ipv6.icanhazip.com")
}

func main() {
	if os.Getenv("GOMAXPROCS") == "" && runtime.GOMAXPROCS(0) > 1 {
		runtime.GOMAXPROCS(1)
	}
	flag.Parse()
	applyEnvDefaults()
	applyPublicIPProbeURLs()
	if level, err := parseLogLevel(logLevelName); err != nil {
		logFatalf("[config] %v", err)
	} else {
		currentLogLevel.Store(level)
	}

	if reportInterval < int(minReportInterval/time.Second) {
		reportInterval = int(minReportInterval / time.Second)
	}
	if reconnectInterval < 1 {
		reconnectInterval = 1
	}
	if pingInterval < 1 {
		pingInterval = defaultPingIntervalSec
	}

	normalizedServer, err := normalizeServerURL(serverURL)
	if err != nil {
		logFatalf("[config] invalid server URL: %v", err)
	}
	serverURL = normalizedServer
	if enrollOnly {
		if credentialFile == "" { logFatalf("[config] --credential-file is required") }
		value, err := enrollAgent(serverURL, enrollmentCode, credentialFile, token)
		if err != nil { logFatalf("[config] %v", err) }
		fmt.Println(value)
		return
	}
	reportMode = strings.ToLower(strings.TrimSpace(reportMode))

	if token == "" {
		logFatalf("[config] missing token: pass --token or set CF_MONITOR_TOKEN")
	}

	logInfof("CF VPS Monitor Agent %s", Version)
	logInfof("[config] server: %s", serverURL)
	logInfof("[config] interval: %ds", reportInterval)
	logInfof("[config] mode: %s", reportMode)
	logInfof("[config] ping interval: every %ds", pingInterval)
	logInfof("[config] traffic: counters are reported as-is; daily totals and the reset day are kept on the server")
	logFilter("disk include", mountInclude)
	logFilter("disk exclude", mountExclude)
	logFilter("network include", nicInclude)
	logFilter("network exclude", nicExclude)
	if enableGPU {
		logInfof("[gpu] GPU collection enabled (--enable-gpu)")
	}

	// Cancellation from SIGINT/SIGTERM is propagated into the reporter loops so
	// sampling and reconnect waits exit promptly instead of sleeping out.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch reportMode {
	case "websocket", "ws":
		runWebSocketReporter(ctx)
	case "http":
		runHTTPReporter(ctx)
	default:
		logFatalf("[config] unsupported mode %q, expected websocket or http", reportMode)
	}
	logInfof("shutdown complete")
}

func parseConfigValue(raw string) string {
	val := strings.TrimSpace(raw)
	if len(val) >= 2 && val[0] == '\'' && val[len(val)-1] == '\'' {
		inner := val[1 : len(val)-1]
		return strings.ReplaceAll(inner, "'\\''", "'")
	}
	if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
		inner := val[1 : len(val)-1]
		var out strings.Builder
		out.Grow(len(inner))
		for i := 0; i < len(inner); i++ {
			if inner[i] == '\\' && i+1 < len(inner) {
				next := inner[i+1]
				switch next {
				case 'n':
					out.WriteByte('\n')
					i++
					continue
				case 'r':
					out.WriteByte('\r')
					i++
					continue
				case 't':
					out.WriteByte('\t')
					i++
					continue
				case '\\', '"', '$':
					out.WriteByte(next)
					i++
					continue
				}
			}
			out.WriteByte(inner[i])
		}
		return out.String()
	}
	if idx := strings.Index(val, " #"); idx >= 0 {
		val = strings.TrimSpace(val[:idx])
	}
	return val
}

func parseConfigContent(content string) map[string]string {
	values := make(map[string]string)
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "export ") {
			line = strings.TrimSpace(strings.TrimPrefix(line, "export "))
		}
		eqIdx := strings.IndexByte(line, '=')
		if eqIdx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:eqIdx])
		if key == "" {
			continue
		}
		values[key] = parseConfigValue(line[eqIdx+1:])
	}
	return values
}

func loadConfigFile(path string) (map[string]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return parseConfigContent(string(data)), nil
}

func lookupConfigValue(cfg map[string]string, key string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	if cfg != nil {
		return cfg[key]
	}
	return ""
}

func applyEnvDefaults() {
	cfgPath := strings.TrimSpace(configFile)
	if cfgPath == "" {
		cfgPath = strings.TrimSpace(os.Getenv("CF_MONITOR_CONFIG"))
	}
	var cfg map[string]string
	if cfgPath != "" {
		loaded, err := loadConfigFile(cfgPath)
		if err != nil {
			logFatalf("[config] failed to read config file %q: %v", cfgPath, err)
		}
		cfg = loaded
	}

	if v := lookupConfigValue(cfg, "CF_MONITOR_ENROLLMENT"); !flagWasSet("enrollment") && v != "" {
		enrollmentCode = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_CREDENTIAL_FILE"); !flagWasSet("credential-file") && v != "" {
		credentialFile = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_TOKEN"); !flagWasSet("token") && v != "" {
		token = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_SERVER"); !flagWasSet("server") && v != "" {
		serverURL = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_NAME"); !flagWasSet("name") && v != "" {
		clientName = v
	}
	if v := strings.TrimSpace(lookupConfigValue(cfg, "CF_MONITOR_INTERVAL")); !flagWasSet("interval") && v != "" {
		if parsed, err := strconv.Atoi(v); err == nil && parsed > 0 {
			reportInterval = parsed
		}
	}
	if v := strings.TrimSpace(lookupConfigValue(cfg, "CF_MONITOR_PING_INTERVAL")); !flagWasSet("ping-interval") && v != "" {
		if parsed, err := strconv.Atoi(v); err == nil && parsed > 0 {
			pingInterval = parsed
		}
	}
	if v := strings.TrimSpace(lookupConfigValue(cfg, "CF_MONITOR_RECONNECT_INTERVAL")); !flagWasSet("reconnect-interval") && v != "" {
		if parsed, err := strconv.Atoi(v); err == nil && parsed > 0 {
			reconnectInterval = parsed
		}
	}
	if level := lookupConfigValue(cfg, "CF_MONITOR_LOG_LEVEL"); !flagWasSet("log-level") && level != "" {
		logLevelName = level
	}
	if mode := lookupConfigValue(cfg, "CF_MONITOR_MODE"); !flagWasSet("mode") && mode != "" {
		reportMode = mode
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_MOUNT_INCLUDE"); !flagWasSet("mount-include") && v != "" {
		mountInclude = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_MOUNT_EXCLUDE"); !flagWasSet("mount-exclude") && v != "" {
		mountExclude = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_NIC_INCLUDE"); !flagWasSet("nic-include") && v != "" {
		nicInclude = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_NIC_EXCLUDE"); !flagWasSet("nic-exclude") && v != "" {
		nicExclude = v
	}
	if !flagWasSet("allow-host-load") {
		switch strings.ToLower(strings.TrimSpace(lookupConfigValue(cfg, "CF_MONITOR_ALLOW_HOST_LOAD"))) {
		case "1", "true", "yes", "on":
			allowHostLoad = true
		case "0", "false", "no", "off":
			allowHostLoad = false
		}
	}
	if !flagWasSet("enable-gpu") {
		switch strings.ToLower(strings.TrimSpace(lookupConfigValue(cfg, "CF_MONITOR_ENABLE_GPU"))) {
		case "1", "true", "yes", "on":
			enableGPU = true
		case "0", "false", "no", "off":
			enableGPU = false
		}
	}
	if !flagWasSet("host-cpu-cores") {
		if value := strings.TrimSpace(lookupConfigValue(cfg, "CF_MONITOR_HOST_CPU_CORES")); value != "" {
			if parsed, err := strconv.Atoi(value); err == nil && parsed > 0 {
				hostCPUCores = parsed
			}
		}
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_PUBLIC_IPV4_URLS"); !flagWasSet("public-ipv4-urls") && v != "" {
		publicIPv4ProbeURLsRaw = v
	}
	if v := lookupConfigValue(cfg, "CF_MONITOR_PUBLIC_IPV6_URLS"); !flagWasSet("public-ipv6-urls") && v != "" {
		publicIPv6ProbeURLsRaw = v
	}
}

// parseProbeURLList 解析逗号分隔的公网 IP 探测地址，只接受 http/https。
func parseProbeURLList(raw string) []string {
	var urls []string
	seen := map[string]struct{}{}
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		parsed, err := url.Parse(item)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			logWarnf("[config] ignoring invalid public IP probe URL %q", item)
			continue
		}
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		urls = append(urls, item)
	}
	return urls
}

func applyPublicIPProbeURLs() {
	if urls := parseProbeURLList(publicIPv4ProbeURLsRaw); len(urls) > 0 {
		publicIPv4ProbeURLs = urls
		publicIPv4URLsFromCLI = true
		publicIPPolicyState.Lock()
		publicIPPolicyState.v4URLs = append([]string(nil), urls...)
		publicIPPolicyState.Unlock()
	}
	if urls := parseProbeURLList(publicIPv6ProbeURLsRaw); len(urls) > 0 {
		publicIPv6ProbeURLs = urls
		publicIPv6URLsFromCLI = true
		publicIPPolicyState.Lock()
		publicIPPolicyState.v6URLs = append([]string(nil), urls...)
		publicIPPolicyState.Unlock()
	}
}

func flagWasSet(name string) bool {
	found := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == name {
			found = true
		}
	})
	return found
}

func logFilter(label string, value string) {
	value = strings.TrimSpace(value)
	if value != "" {
		logInfof("[config] %s: %s", label, value)
	}
}

// ==================== GPU Detection ====================

func detectGPU() (string, []GPUInfo) {
	var names []string
	var details []GPUInfo

	// Try NVIDIA
	if nvidiaNames, nvidiaDetails := detectNvidiaGPU(); len(nvidiaDetails) > 0 {
		names = append(names, nvidiaNames...)
		details = append(details, nvidiaDetails...)
	}

	// Try AMD
	if amdNames, amdDetails := detectAMDGPU(); len(amdDetails) > 0 {
		names = append(names, amdNames...)
		details = append(details, amdDetails...)
	}

	return strings.Join(names, "; "), details
}

func parseOptionalGPUInt(value string) (int64, bool) {
	value = strings.TrimSpace(value)
	if value == "" || strings.EqualFold(value, "[N/A]") || strings.EqualFold(value, "N/A") {
		return 0, false
	}
	if parsed, err := strconv.ParseInt(value, 10, 64); err == nil {
		return parsed, true
	}
	if parsed, err := strconv.ParseFloat(value, 64); err == nil {
		return int64(parsed), true
	}
	return 0, false
}

func parseOptionalGPUFloat(value string) (float64, bool) {
	value = strings.TrimSpace(value)
	if value == "" || strings.EqualFold(value, "[N/A]") || strings.EqualFold(value, "N/A") {
		return 0, false
	}
	if parsed, err := strconv.ParseFloat(value, 64); err == nil {
		return parsed, true
	}
	return 0, false
}

func parseNvidiaGPUOutput(output string) ([]string, []GPUInfo) {
	var names []string
	var details []GPUInfo

	lines := strings.Split(strings.TrimSpace(output), "\n")
	for _, line := range lines {
		parts := strings.SplitN(line, ",", 6)
		if len(parts) < 6 {
			continue
		}
		for i := range parts {
			parts[i] = strings.TrimSpace(parts[i])
		}

		index, err := strconv.Atoi(parts[0])
		if err != nil {
			continue
		}
		name := parts[1]
		if name == "" {
			continue
		}
		// 单项字段不可用（常见于虚拟 GPU、消费卡的 ECC/温度或利用率）时
		// 只把该字段记为「不可用」（null），不能因此丢掉整张卡，也不能记成 0。
		memTotal, memTotalOK := parseOptionalGPUInt(parts[2])
		memUsed, memUsedOK := parseOptionalGPUInt(parts[3])
		util, utilOK := parseOptionalGPUFloat(parts[4])
		temp, tempOK := parseOptionalGPUInt(parts[5])
		for field, ok := range map[string]bool{
			"memory.total": memTotalOK,
			"memory.used":  memUsedOK,
			"utilization":  utilOK,
			"temperature":  tempOK,
		} {
			if !ok {
				logWarnThrottled("nvidia-gpu-field-"+field,
					"[gpu] nvidia-smi returned no usable %s for GPU[%d] %s; reporting it as unavailable", field, index, name)
			}
		}

		info := GPUInfo{DeviceIndex: index, DeviceName: name}
		if memTotalOK {
			value := memTotal * 1024 * 1024 // MiB to bytes
			info.MemTotal = &value
		}
		if memUsedOK {
			value := memUsed * 1024 * 1024
			info.MemUsed = &value
		}
		if utilOK {
			info.Utilization = &util
		}
		if tempOK {
			value := int(temp)
			info.Temperature = &value
		}
		names = append(names, name)
		details = append(details, info)
	}

	return names, details
}

// GPU 指标允许为 nil（读不到时序列化为 null），日志里要按「不可用」打印，
// 不能直接解引用，否则一张虚拟卡就能让整个 agent 编译失败/崩溃。
func formatOptionalFloat(value *float64) string {
	if value == nil {
		return "n/a"
	}
	return strconv.FormatFloat(*value, 'f', 1, 64)
}

func formatOptionalMiB(value *int64) string {
	if value == nil {
		return "n/a"
	}
	return strconv.FormatInt(*value/1024/1024, 10)
}

func formatOptionalInt(value *int) string {
	if value == nil {
		return "n/a"
	}
	return strconv.Itoa(*value)
}

func detectNvidiaGPU() ([]string, []GPUInfo) {
	nvidiaSmi, err := exec.LookPath("nvidia-smi")
	if err != nil {
		return nil, nil
	}

	output, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, nvidiaSmi,
		"--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu",
		"--format=csv,noheader,nounits",
	)
	if err != nil {
		logFailure("nvidia-smi", "[gpu] nvidia-smi query", err)
		return nil, nil
	}
	logRecovered("nvidia-smi", "[gpu] nvidia-smi query")

	names, details := parseNvidiaGPUOutput(string(output))
	for _, detail := range details {
		logDebugf("[gpu] GPU[%d] %s: util=%s%% mem=%s/%sMiB temp=%sC",
			detail.DeviceIndex,
			detail.DeviceName,
			formatOptionalFloat(detail.Utilization),
			formatOptionalMiB(detail.MemUsed),
			formatOptionalMiB(detail.MemTotal),
			formatOptionalInt(detail.Temperature),
		)
	}

	return names, details
}

func parseNumberPrefix(value string) (float64, error) {
	fields := strings.Fields(strings.TrimSpace(value))
	if len(fields) == 0 {
		return 0, fmt.Errorf("empty number")
	}
	return strconv.ParseFloat(strings.TrimSuffix(fields[0], "%"), 64)
}

func parseIntPrefix(value string) (int64, error) {
	parsed, err := parseNumberPrefix(value)
	if err != nil {
		return 0, err
	}
	return int64(parsed), nil
}

func parseAMDGPUOutput(output string) ([]string, []GPUInfo) {
	gpus := map[int]*GPUInfo{}
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "GPU[") {
			continue
		}
		closeIdx := strings.Index(line, "]")
		colonIdx := strings.Index(line, ":")
		if closeIdx < 4 || colonIdx < 0 || colonIdx <= closeIdx {
			continue
		}
		index, err := strconv.Atoi(strings.TrimSpace(line[4:closeIdx]))
		if err != nil {
			continue
		}
		gpu := gpus[index]
		if gpu == nil {
			gpu = &GPUInfo{DeviceIndex: index, DeviceName: "AMD GPU"}
			gpus[index] = gpu
		}
		field := strings.TrimSpace(line[colonIdx+1:])
		fieldName, fieldValue, ok := strings.Cut(field, ":")
		if !ok {
			continue
		}
		fieldName = strings.TrimSpace(fieldName)
		fieldValue = strings.TrimSpace(fieldValue)
		switch {
		case strings.EqualFold(fieldName, "Card series"):
			if fieldValue != "" {
				gpu.DeviceName = fieldValue
			}
		case strings.EqualFold(fieldName, "GPU use (%)"):
			if value, err := parseNumberPrefix(fieldValue); err == nil {
				gpu.Utilization = &value
			}
		case strings.EqualFold(fieldName, "VRAM Total Used Memory (B)"):
			if value, err := parseIntPrefix(fieldValue); err == nil {
				gpu.MemUsed = &value
			}
		case strings.EqualFold(fieldName, "VRAM Total Memory (B)"):
			if value, err := parseIntPrefix(fieldValue); err == nil {
				gpu.MemTotal = &value
			}
		case strings.HasPrefix(fieldName, "Temperature") && strings.Contains(fieldName, "(C)"):
			if value, err := parseNumberPrefix(fieldValue); err == nil {
				temperature := int(value)
				gpu.Temperature = &temperature
			}
		}
	}

	if len(gpus) == 0 {
		return []string{"AMD GPU"}, []GPUInfo{{DeviceIndex: 0, DeviceName: "AMD GPU"}}
	}

	indexes := make([]int, 0, len(gpus))
	for index := range gpus {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)

	names := make([]string, 0, len(indexes))
	details := make([]GPUInfo, 0, len(indexes))
	for _, index := range indexes {
		detail := *gpus[index]
		names = append(names, detail.DeviceName)
		details = append(details, detail)
	}
	return names, details
}

func detectAMDGPU() ([]string, []GPUInfo) {
	rocmSmi, err := exec.LookPath("rocm-smi")
	if err != nil {
		return nil, nil
	}

	output, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, rocmSmi, "--showproductname", "--showmeminfo", "vram", "--showuse", "--showtemp")
	if err != nil {
		logFailure("rocm-smi", "[gpu] rocm-smi query", err)
		return nil, nil
	}
	logRecovered("rocm-smi", "[gpu] rocm-smi query")

	return parseAMDGPUOutput(string(output))
}

// ==================== Ping Execution ====================

func newPingReportState() *pingReportState {
	ctx, cancel := context.WithCancel(context.Background())
	state := &pingReportState{
		scheduler:   newPingTaskScheduler(),
		intervalSec: defaultPingIntervalSec,
		pendingPing: make(map[int][]PingResult),
		ctx:         ctx, cancel: cancel, probeWake: make(chan struct{}, 1), probeDone: make(chan struct{}),
		runningPing: make(map[int]*probeRun),
	}
	go state.runProbeScheduler()
	return state
}

func (s *pingReportState) applyPolicy(policy agentPolicy) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	previousInterval := s.intervalSec
	if policy.PingIntervalSec > 0 {
		s.intervalSec = policy.PingIntervalSec
	}
	if s.intervalSec < 1 {
		s.intervalSec = defaultPingIntervalSec
	}
	tasks := make([]PingTask, 0, len(policy.PingTasks))
	for _, task := range policy.PingTasks {
		if task.IntervalSec < 1 {
			task.IntervalSec = s.intervalSec
		}
		task.TimeoutMS = int(normalizePingTimeout(task.TimeoutMS) / time.Millisecond)
		tasks = append(tasks, task)
	}
	changed := s.policyVersion != policy.PingPolicyVersion || previousInterval != s.intervalSec || !reflect.DeepEqual(s.tasks, tasks)
	hadTasks := len(s.tasks) > 0
	s.invalidateResultsForPolicyLocked(tasks)
	s.tasks = tasks
	s.policyVersion = policy.PingPolicyVersion
	s.signalProbeScheduler()
	if changed && (len(tasks) > 0 || hadTasks) {
		logInfof("[probe] policy updated: %d ping task(s), interval=%ds, version=%s", len(tasks), s.intervalSec, s.policyVersion)
	}
}

func (s *pingReportState) appendDueResults(report *Report, now time.Time) {
	if s == nil || report == nil {
		return
	}
	s.mu.Lock()
	s.appendPendingResultsLocked(report)
	s.mu.Unlock()
	s.signalProbeScheduler()
}

func mustParseCIDRs(cidrs ...string) []*net.IPNet {
	networks := make([]*net.IPNet, 0, len(cidrs))
	for _, cidr := range cidrs {
		_, network, err := net.ParseCIDR(cidr)
		if err != nil {
			panic(err)
		}
		networks = append(networks, network)
	}
	return networks
}

func isBlockedTargetHost(host string) bool {
	normalized := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	return normalized == "" ||
		normalized == "localhost" ||
		strings.HasSuffix(normalized, ".localhost") ||
		normalized == "metadata.google.internal"
}

func isBlockedTargetIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
	}
	for _, network := range blockedPingTargetCIDRs {
		if network.Contains(ip) {
			return true
		}
	}
	return ip.IsUnspecified() ||
		ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast()
}

func resolvePublicIPs(ctx context.Context, host string) ([]net.IP, error) {
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if isBlockedTargetHost(host) {
		return nil, fmt.Errorf("blocked ping target host %q", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if isBlockedTargetIP(ip) {
			return nil, fmt.Errorf("blocked ping target IP %s", ip.String())
		}
		return []net.IP{ip}, nil
	}

	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, addr := range addrs {
		if isBlockedTargetIP(addr.IP) {
			return nil, fmt.Errorf("blocked ping target resolved IP %s", addr.IP.String())
		}
		ips = append(ips, addr.IP)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("no IP addresses for %q", host)
	}
	return ips, nil
}

var resolvePublicIPsForPing = resolvePublicIPs

func normalizeTCPTargetAddress(target string) (string, string, string, error) {
	target = strings.TrimSpace(target)
	if target == "" {
		return "", "", "", fmt.Errorf("empty TCP ping target")
	}
	host, port, err := net.SplitHostPort(target)
	if err == nil {
		return net.JoinHostPort(host, port), strings.Trim(host, "[]"), port, nil
	}
	trimmed := strings.Trim(target, "[]")
	if ip := net.ParseIP(trimmed); ip != nil {
		return net.JoinHostPort(trimmed, "80"), trimmed, "80", nil
	}
	if !strings.Contains(target, ":") {
		host, port = target, "80"
		return net.JoinHostPort(host, port), host, port, nil
	}
	return "", "", "", err
}

func dialPublicTCP(ctx context.Context, network, host, port string, timeout time.Duration) (net.Conn, error) {
	ips, err := resolvePublicIPsForPing(ctx, host)
	if err != nil {
		return nil, err
	}
	return dialResolvedTCP(ctx, network, ips, port, timeout)
}

func dialResolvedTCP(ctx context.Context, network string, ips []net.IP, port string, timeout time.Duration) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: timeout}
	var lastErr error
	for _, ip := range ips {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, fmt.Errorf("no dialable IP addresses")
}

// normalizePingTimeout 把任务超时限制在服务端允许的范围内。
func normalizePingTimeout(timeoutMS int) time.Duration {
	if timeoutMS <= 0 {
		timeoutMS = defaultPingTimeoutMS
	}
	if timeoutMS < minPingTimeoutMS {
		timeoutMS = minPingTimeoutMS
	}
	if timeoutMS > maxPingTimeoutMS {
		timeoutMS = maxPingTimeoutMS
	}
	return time.Duration(timeoutMS) * time.Millisecond
}

var icmpRTTPattern = regexp.MustCompile(`(?i)(?:time|时间|temps|zeit|tiempo|zaman|tempo)[=<]\s*([0-9]+(?:[.,][0-9]+)?)\s*ms`)

// parseICMPRTTMillis 从 ping 输出里解析单包往返时间。
// Windows/Linux/macOS 的 ping 都打印 time=…ms（本地化后关键字不同），
// 使用该值比进程总耗时更接近真实 RTT——进程启动、调度和退出的开销都不该计入延迟。
func parseICMPRTTMillis(output []byte) (float64, bool) {
	match := icmpRTTPattern.FindSubmatch(output)
	if len(match) < 2 {
		return 0, false
	}
	text := strings.ReplaceAll(string(match[1]), ",", ".")
	value, err := strconv.ParseFloat(text, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
		return 0, false
	}
	return value, true
}

func executeICMPPingWithContext(parent context.Context, target string, timeoutMS int) float64 {
	timeout := normalizePingTimeout(timeoutMS)
	// DNS 只用于取得目标 IP，不参与延迟计时；单独限时避免域名解析无限挂起。
	resolveCtx, cancelResolve := context.WithTimeout(parent, pingResolveTimeout)
	ips, err := resolvePublicIPsForPing(resolveCtx, target)
	cancelResolve()
	if err != nil {
		logWarnThrottled("icmp-resolve-"+target, "[probe] ICMP target resolution failed for %q: %v", target, err)
		return -1
	}
	var lastOutput []byte
	var lastErr error
	for _, ip := range ips {
		if parent.Err() != nil {
			return -1
		}
		program, args, err := icmpPingCommand(runtime.GOOS, ip, timeout)
		if err != nil {
			logWarnThrottled("icmp-command", "[probe] ICMP command unavailable for %q: %v", target, err)
			return -1
		}
		started := time.Now()
		output, err := runBoundedCommand(parent, timeout, program, args...)
		elapsed := time.Since(started)
		if err == nil && elapsed <= timeout {
			if rtt, ok := parseICMPRTTMillis(output); ok {
				return rtt
			}
			// 假 ping/精简输出没有 RTT 字段时退回进程耗时，保持向后兼容。
			return float64(elapsed) / float64(time.Millisecond)
		}
		lastOutput, lastErr = output, err
	}
	// 单次探测超时是每轮例行的可自愈失败；按 DEBUG 记录，避免刷屏。
	logDebugf("[probe] ICMP ping failed for %q (timeout %s): %v: %s", target, timeout, lastErr, strings.TrimSpace(string(lastOutput)))
	return -1
}

// executeTCPPingWithContext 是调度器实际使用的 TCP 延迟测量。
// 连接耗时超过任务 timeout_ms 即按丢包(-1)上报，不再做 >1000ms 的补测。
func executeTCPPingWithContext(ctx context.Context, target string, timeoutMS int) float64 {
	timeout := normalizePingTimeout(timeoutMS)
	value, err := executeTCPProbeWithContext(ctx, target, timeout)
	if err != nil {
		if ctx.Err() == nil {
			// 单次连接超时同样属于可自愈的例行失败。
			logDebugf("[probe] TCP ping failed for %q (timeout %s): %v", target, timeout, err)
		}
		return -1
	}
	return value
}

func executeTCPProbeWithContext(parent context.Context, target string, timeout time.Duration) (float64, error) {
	address, host, port, err := normalizeTCPTargetAddress(target)
	if err != nil {
		return -1, err
	}
	// 名称解析不计入 TCP 连接延迟，也不占用任务超时预算。
	resolveCtx, cancelResolve := context.WithTimeout(parent, pingResolveTimeout)
	ips, err := resolvePublicIPsForPing(resolveCtx, host)
	cancelResolve()
	if err != nil {
		return -1, fmt.Errorf("DNS resolution for %s: %w", address, err)
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	started := time.Now()
	conn, err := dialResolvedTCP(ctx, "tcp", ips, port, timeout)
	elapsed := time.Since(started)
	if err != nil {
		return -1, fmt.Errorf("TCP connect to %s: %w", address, err)
	}
	_ = conn.Close()
	if elapsed > timeout {
		return -1, fmt.Errorf("TCP connect to %s exceeded %s", address, timeout)
	}
	return float64(elapsed) / float64(time.Millisecond), nil
}


func executeHTTPPingWithContext(parent context.Context, target string, timeoutMS int) float64 {
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		target = "https://" + target
	}
	parsed, err := url.Parse(target)
	if err != nil || parsed.Hostname() == "" {
		return -1
	}
	timeout := normalizePingTimeout(timeoutMS)
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	// 与 TCP/ICMP 对齐：只统计连接（含 TLS）到首字节的时间，DNS 解析不计入延迟。
	var connectStart, firstByte time.Time
	trace := &httptrace.ClientTrace{
		ConnectStart: func(_, _ string) {
			if connectStart.IsZero() {
				connectStart = time.Now()
			}
		},
		GotFirstResponseByte: func() {
			if firstByte.IsZero() {
				firstByte = time.Now()
			}
		},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return -1
	}
	request = request.WithContext(httptrace.WithClientTrace(ctx, trace))
	started := time.Now()
	client := &http.Client{Timeout: timeout, Transport: sharedPublicHTTPTransport()}
	response, err := client.Do(request)
	if err != nil {
		return -1
	}
	defer response.Body.Close()
	if response.StatusCode >= 400 {
		return -1
	}
	elapsed := time.Since(started)
	if !connectStart.IsZero() {
		elapsed = time.Since(connectStart)
		if !firstByte.IsZero() && firstByte.After(connectStart) {
			elapsed = firstByte.Sub(connectStart)
		}
	}
	if elapsed > timeout {
		return -1
	}
	return float64(elapsed) / float64(time.Millisecond)
}

var (
	publicHTTPTransportOnce   sync.Once
	publicHTTPTransportShared *http.Transport
)

func sharedPublicHTTPTransport() *http.Transport {
	publicHTTPTransportOnce.Do(func() {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		transport.DisableKeepAlives = true
		transport.MaxIdleConns = 0
		transport.TLSClientConfig = &tls.Config{
			ClientSessionCache: tls.NewLRUClientSessionCache(64),
		}
		transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			timeout := defaultPingTimeoutMS * time.Millisecond
			if deadline, ok := ctx.Deadline(); ok {
				if remaining := time.Until(deadline); remaining > 0 {
					timeout = remaining
				}
			}
			return dialPublicTCP(ctx, network, host, port, timeout)
		}
		publicHTTPTransportShared = transport
	})
	return publicHTTPTransportShared
}

// ==================== Original Functions (Enhanced) ====================

func runHTTPReporter(ctx context.Context) {
	runHTTPReporterWithPreparer(ctx, &reportPreparer{})
}

func runHTTPReporterWithPreparer(ctx context.Context, preparer *reportPreparer) {
	logInfof("[transport] HTTP reporter started")
	pingState := newPingReportState()
	defer pingState.close()
	currentSampleInterval := normalizeReportDuration(time.Duration(reportInterval) * time.Second)
	currentUploadInterval := currentSampleInterval
	nextUploadAt := time.Now()
	nextSampleAt := time.Now()
	var pending []Report

	// Policy caching — only refetch when TTL expires.
	// On first cycle policyExpiresAt is zero so we fetch immediately.
	var policy agentPolicy
	var policyExpiresAt time.Time

	for {
		if ctx.Err() != nil {
			logInfof("[transport] HTTP reporter stopped")
			return
		}
		collected := false
		if time.Now().After(policyExpiresAt) {
			if newPolicy, err := fetchAgentPolicy(ctx); err == nil {
				logRecovered("http-policy-fetch", "[transport] HTTP policy fetch")
				policy = newPolicy
				// Pick TTL: use service-provided value, otherwise default idle=120s active=30s.
				ttl := policy.IdlePolicyTTL
				if ttl < 1 {
					ttl = 120
				}
				if policy.Mode == "active" {
					ttl = policy.PolicyTTL
					if ttl < 1 {
						ttl = 30
					}
				}
				policyExpiresAt = time.Now().Add(time.Duration(ttl) * time.Second)
				pingState.applyPolicy(policy)
				applyAgentPolicyMeta(policy, preparer)
				nextSampleInterval, nextUploadInterval := policyDurations(policy, currentSampleInterval)
				if nextSampleInterval != currentSampleInterval || nextUploadInterval != currentUploadInterval {
					currentSampleInterval = nextSampleInterval
					currentUploadInterval = nextUploadInterval
					reportInterval = int(currentSampleInterval / time.Second)
					nextSampleAt = time.Now()
					nextUploadAt = time.Now().Add(currentUploadInterval)
					logInfof("[transport] HTTP policy: mode=%s sample=%s upload=%s cache=%ds",
						policy.Mode,
						currentSampleInterval,
						currentUploadInterval,
						ttl,
					)
				}
				if policy.ReportNow {
					nextSampleAt = time.Now()
					pending = appendBounded(pending, prepareReportsWithPing(preparer, pingState, currentSampleInterval), maxReportsPerEnvelope)
					collected = true
					_ = deliverHTTPReportsContext(ctx, pending)
					pending = nil
					nextUploadAt = nextReportDeadline(nextSampleAt.Add(currentUploadInterval), currentUploadInterval, time.Now())
				}
			} else {
				if ctx.Err() != nil {
					logInfof("[transport] HTTP reporter stopped")
					return
				}
				logFailure("http-policy-fetch", "[transport] HTTP policy fetch", err)
				// An expired active policy must not keep installer cadence (3s)
				// running indefinitely while the control plane is unavailable.
				currentSampleInterval = 120 * time.Second
				currentUploadInterval = currentSampleInterval
				reportInterval = 120
				nextSampleAt = time.Now()
				nextUploadAt = nextSampleAt
				policy.ReportNow = false
				if policyExpiresAt.IsZero() {
					policyExpiresAt = time.Now().Add(30 * time.Second)
				} else {
					policyExpiresAt = time.Now().Add(60 * time.Second)
				}
			}
		}

		if !collected {
			pending = appendBounded(pending, prepareReportsWithPing(preparer, pingState, currentSampleInterval), maxReportsPerEnvelope)
		}
		if len(pending) > 0 && (currentUploadInterval <= currentSampleInterval || !time.Now().Before(nextUploadAt)) {
			_ = deliverHTTPReportsContext(ctx, pending)
			pending = nil
			nextUploadAt = nextReportDeadline(nextUploadAt, currentUploadInterval, time.Now())
		}
		nextSampleAt = nextReportDeadline(nextSampleAt, currentSampleInterval, time.Now())
		if !waitForContext(ctx, time.Until(nextSampleAt)) {
			logInfof("[transport] HTTP reporter stopped")
			return
		}
	}
}

func runWebSocketReporter(ctx context.Context) {
	endpoint, err := webSocketEndpoint(serverURL, token)
	if err != nil {
		logFatalf("[config] invalid WebSocket endpoint: %v", err)
	}

	logInfof("[transport] WebSocket reporter started: %s", endpoint)
	preparer := &reportPreparer{}
	pingState := newPingReportState()
	defer pingState.close()
	connectAttempt := 0
	failureStreak := 0

	for {
		if ctx.Err() != nil {
			logInfof("[transport] WebSocket reporter stopped")
			return
		}
		conn, err := connectWebSocket(endpoint, token)
		if err != nil {
			failureStreak++
			if failureStreak >= webSocketFailureThreshold {
				if !runHTTPFallback(ctx, preparer, &failureStreak) {
					return
				}
				connectAttempt = 0
				continue
			}
			delay := webSocketReconnectDelayForAttempt(err, connectAttempt)
			connectAttempt++
			logFailure("ws-connect", "[transport] WebSocket connect", fmt.Errorf("%w; reconnecting in %s", err, delay))
			if !waitForContext(ctx, delay) {
				logInfof("[transport] WebSocket reporter stopped")
				return
			}
			continue
		}

		logRecovered("ws-connect", "[transport] WebSocket connect")
		logInfof("[transport] WebSocket connected")
		connectedAt := time.Now()
		err = runWebSocketSession(
			ctx,
			conn,
			preparer,
			pingState,
			time.Duration(reportInterval)*time.Second,
			30*time.Second,
		)
		// 稳定连接过一段时间才清零退避；反复握手后立刻断开也应继续退避。
		sessionAge := time.Since(connectedAt)
		if sessionAge >= webSocketShortSession {
			connectAttempt = 0
			failureStreak = 0
			logRecovered("ws-session", "[transport] WebSocket session")
		} else {
			failureStreak++
		}
		// 单次断线通常由网络抖动或服务端重启引起，会自动重连，记 DEBUG 即可；
		// 连续多次短命连接才升级为 WARN，避免把正常重连写成告警。
		if err != nil && ctx.Err() == nil {
			logFailure("ws-session", "[transport] WebSocket session", err)
		}
		if ctx.Err() != nil {
			logInfof("[transport] WebSocket reporter stopped")
			return
		}
		if failureStreak >= webSocketFailureThreshold {
			if !runHTTPFallback(ctx, preparer, &failureStreak) {
				return
			}
			connectAttempt = 0
			continue
		}
		delay := webSocketReconnectDelayForAttempt(err, connectAttempt)
		connectAttempt++
		logInfof("[transport] reconnecting in %s", delay)
		if !waitForContext(ctx, delay) {
			logInfof("[transport] WebSocket reporter stopped")
			return
		}
	}
}

// After repeated connection failures, keep monitoring over HTTP for a bounded
// period. The timeout is the probe: once it expires the loop tries WS again.
func runHTTPFallback(parent context.Context, preparer *reportPreparer, failureStreak *int) bool {
	logWarnf("[transport] WebSocket unstable (%d failures); falling back to HTTP for %s", *failureStreak, webSocketHTTPFallbackDuration)
	fallbackCtx, cancel := context.WithTimeout(parent, webSocketHTTPFallbackDuration)
	defer cancel()
	runHTTPReporterWithPreparer(fallbackCtx, preparer)
	if parent.Err() != nil {
		return false
	}
	// A failed recovery probe returns directly to HTTP, rather than spending
	// another five attempts offline. A stable WS session resets the streak.
	*failureStreak = webSocketFailureThreshold - 1
	logInfof("[transport] HTTP fallback probe window ended; probing WebSocket again")
	return true
}

func webSocketReconnectDelay(err error) time.Duration {
	if err != nil && (strings.HasPrefix(err.Error(), "401 ") || strings.HasPrefix(err.Error(), "403 ")) {
		return 10 * time.Minute
	}
	if sec := dynamicReconnectSec.Load(); sec > 0 {
		return time.Duration(sec) * time.Second
	}
	return time.Duration(reconnectInterval) * time.Second
}

// webSocketReconnectDelayForAttempt 在基础重连间隔上做指数退避并加入抖动。
// 认证失败仍然固定 10 分钟（重试无意义，避免放大登录失败）；
// 429 握手优先使用服务端 Retry-After，避免客户端自作主张提前重连。
func webSocketReconnectDelayForAttempt(err error, attempt int) time.Duration {
	var handshake *webSocketHandshakeError
	if errors.As(err, &handshake) && handshake.retryAfter > 0 {
		// 只做正向抖动：可以晚一点，但绝不能早于 Retry-After 再撞一次限流。
		return addPositiveJitter(handshake.retryAfter, 20)
	}
	base := webSocketReconnectDelay(err)
	if base >= 10*time.Minute {
		return base
	}
	if attempt < 0 {
		attempt = 0
	}
	const maxBackoff = 5 * time.Minute
	shift := attempt
	if shift > 5 {
		shift = 5
	}
	delay := base * time.Duration(1<<shift)
	if delay > maxBackoff {
		delay = maxBackoff
	}
	// 抖动 ±20%，避免大量 Agent 在同一秒同时重连。
	if delay > 0 {
		jitterRange := delay / 5
		if jitterRange > 0 {
			delay += time.Duration(rand.Int64N(int64(jitterRange)*2+1)) - jitterRange
		}
	}
	if delay < time.Second {
		delay = time.Second
	}
	return delay
}

// addPositiveJitter 在延迟上加入 [0, percent]% 的随机增量。
// 用于 Retry-After：多个 Agent 同时被限流时错开重连，但不会提前于服务端允许的时间。
func addPositiveJitter(delay time.Duration, percent int64) time.Duration {
	if delay <= 0 || percent <= 0 {
		return delay
	}
	jitterRange := delay * time.Duration(percent) / 100
	if jitterRange <= 0 {
		return delay
	}
	return delay + time.Duration(rand.Int64N(int64(jitterRange)+1))
}

func runWebSocketSession(
	parent context.Context,
	conn *safeWebSocketConn,
	preparer *reportPreparer,
	pingState *pingReportState,
	dataInterval time.Duration,
	heartbeatInterval time.Duration,
) error {
	defer conn.Close()
	if heartbeatInterval <= 0 {
		heartbeatInterval = 30 * time.Second
	}
	if err := conn.configureLiveness(heartbeatInterval); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(parent)
	done := make(chan error, 2) // Reader and heartbeat each send at most one failure.
	policies := make(chan serverMessage, 8)
	var socketWorkers sync.WaitGroup
	socketWorkers.Add(2)
	go func() {
		defer socketWorkers.Done()
		defer conn.Close()
		readWebSocketMessages(conn, done, policies)
	}()
	go func() {
		defer socketWorkers.Done()
		if err := runWebSocketHeartbeat(ctx, conn, heartbeatInterval); err != nil {
			done <- err
			conn.Close()
		}
	}()
	defer func() {
		cancel()
		conn.Close()
		socketWorkers.Wait()
	}()

	currentInterval := normalizeReportDuration(dataInterval)
	currentUploadInterval := currentInterval
	startedAt := time.Now()
	pending := prepareReportsWithPing(preparer, pingState, currentInterval)
	uploadReady := true
	flush := func() error {
		if !uploadReady || len(pending) == 0 {
			return nil
		}
		reports := pending
		pending = nil
		uploadReady = false
		for len(reports) > 0 {
			batch, rawItems, count, err := reportBatchWithRaw(reports)
			if err != nil {
				return err
			}
			if err := sendWebSocketReportsWithRaw(conn, batch, rawItems); err != nil {
				return err
			}
			reports = reports[count:]
		}
		return nil
	}
	if err := flush(); err != nil {
		return err
	}
	nextSampleAt := nextReportDeadline(startedAt.Add(currentInterval), currentInterval, time.Now())
	nextUploadAt := nextReportDeadline(startedAt.Add(currentUploadInterval), currentUploadInterval, time.Now())
	sampleTimer := time.NewTimer(time.Until(nextSampleAt))
	defer sampleTimer.Stop()
	uploadTimer := time.NewTimer(time.Until(nextUploadAt))
	defer uploadTimer.Stop()

	for {
		select {
		case <-sampleTimer.C:
			pending = appendBounded(pending, prepareReportsWithPing(preparer, pingState, currentInterval), maxReportsPerEnvelope)
			if currentUploadInterval <= currentInterval {
				uploadReady = true
				if err := flush(); err != nil {
					return err
				}
				nextUploadAt = nextReportDeadline(nextUploadAt, currentUploadInterval, time.Now())
				resetTimer(uploadTimer, time.Until(nextUploadAt))
			}
			nextSampleAt = nextReportDeadline(nextSampleAt, currentInterval, time.Now())
			resetTimer(sampleTimer, time.Until(nextSampleAt))
		case <-uploadTimer.C:
			uploadReady = len(pending) > 0
			if err := flush(); err != nil {
				return err
			}
			nextUploadAt = nextReportDeadline(nextUploadAt, currentUploadInterval, time.Now())
			resetTimer(uploadTimer, time.Until(nextUploadAt))
		case policy := <-policies:
			if policy.Type != "policy" {
				continue
			}
			pingState.applyPolicy(policy)
			probeEnabledNow := applyAgentPolicyMeta(policy, preparer)
			triggerImmediateReport := policy.ReportNow || probeEnabledNow
			nextInterval, nextUploadInterval := policyDurations(policy, currentInterval)
			now := time.Now()
			resetSample := nextInterval != currentInterval || triggerImmediateReport
			resetUpload := nextUploadInterval != currentUploadInterval || triggerImmediateReport
			if resetSample {
				nextSampleAt = now.Add(nextInterval)
			}
			if resetUpload {
				nextUploadAt = now.Add(nextUploadInterval)
			}
			currentInterval, currentUploadInterval = nextInterval, nextUploadInterval
			reportInterval = int(currentInterval / time.Second)
			if triggerImmediateReport {
				pending = appendBounded(pending, prepareReportsWithPing(preparer, pingState, currentInterval), maxReportsPerEnvelope)
				uploadReady = true
				if err := flush(); err != nil {
					return err
				}
			}
			// Unchanged policy refreshes retain both deadlines, including overdue ones.
			// ReportNow may itself take longer than an interval; do not catch up in a burst.
			if triggerImmediateReport {
				nextSampleAt = nextReportDeadline(nextSampleAt, currentInterval, time.Now())
				nextUploadAt = nextReportDeadline(nextUploadAt, currentUploadInterval, time.Now())
			}
			if resetSample {
				resetTimer(sampleTimer, time.Until(nextSampleAt))
			}
			if resetUpload {
				resetTimer(uploadTimer, time.Until(nextUploadAt))
			}
		case <-ctx.Done():
			return ctx.Err()
		case err := <-done:
			return err
		}
	}
}

func policyDurations(policy agentPolicy, fallback time.Duration) (time.Duration, time.Duration) {
	reportSec := policy.ReportIntervalSec
	if reportSec < 1 {
		reportSec = intervalSeconds(fallback)
	}
	sampleSec := policy.SampleIntervalSec
	if sampleSec < 1 {
		sampleSec = reportSec
	}
	return normalizeReportDuration(time.Duration(sampleSec) * time.Second),
		normalizeReportDuration(time.Duration(reportSec) * time.Second)
}

func normalizeReportDuration(interval time.Duration) time.Duration {
	if interval < minReportInterval {
		return minReportInterval
	}
	return interval
}

func intervalSeconds(interval time.Duration) int {
	return int(normalizeReportDuration(interval) / time.Second)
}

// nextReportDeadline keeps the original cadence and skips missed slots rather
// than adding collection/network time to every period or catching up in a burst.
func nextReportDeadline(deadline time.Time, interval time.Duration, now time.Time) time.Time {
	interval = normalizeReportDuration(interval)
	if !deadline.After(now) {
		deadline = deadline.Add((now.Sub(deadline)/interval + 1) * interval)
	}
	return deadline
}

func resetTimer(timer *time.Timer, delay time.Duration) {
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	timer.Reset(delay)
}

// waitForContext waits for d, but returns false as soon as ctx is cancelled.
// Reporters use it instead of time.Sleep so shutdown does not wait out a full
// sample or reconnect interval.
func waitForContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func outboundIP(network, address string) string {
	conn, err := net.DialTimeout(network, address, time.Second)
	if err != nil {
		return ""
	}
	defer conn.Close()

	if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && addr.IP != nil {
		return addr.IP.String()
	}
	return ""
}

func fallbackInterfaceIPs() (string, string) {
	var ipv4, ipv6 string
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", ""
	}

	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}

		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if ip4 := ip.To4(); ip4 != nil {
				if ipv4 == "" {
					ipv4 = ip4.String()
				}
				continue
			}
			if ip.To16() != nil && ipv6 == "" {
				ipv6 = ip.String()
			}
		}
	}

	return ipv4, ipv6
}

func publicIPHTTPClient(network string) *http.Client {
	dialer := &net.Dialer{Timeout: publicIPProbeTimeout}
	return &http.Client{
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, addr)
			},
			TLSHandshakeTimeout: publicIPProbeTimeout,
		},
		Timeout: publicIPProbeTimeout,
	}
}

func extractPublicIP(body string, wantIPv6 bool) string {
	fields := strings.FieldsFunc(body, func(r rune) bool {
		return !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F') || r == '.' || r == ':')
	})
	for _, field := range fields {
		ip := net.ParseIP(strings.Trim(field, "[]"))
		if ip == nil || isBlockedTargetIP(ip) {
			continue
		}
		if (ip.To4() == nil) == wantIPv6 {
			return ip.String()
		}
	}
	return ""
}

func isPublicIPString(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && !isBlockedTargetIP(ip)
}

func fetchPublicIPFromURLs(client *http.Client, urls []string, wantIPv6 bool) (string, string) {
	lastErr := ""
	for _, rawURL := range urls {
		// 每个探测 URL 独立分配超时预算，避免首个地址超时耗尽后续备用源。
		ctx, cancel := context.WithTimeout(context.Background(), publicIPProbeTimeout)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			cancel()
			lastErr = err.Error()
			continue
		}
		setAgentRequestHeaders(req)
		resp, err := client.Do(req)
		if err != nil {
			cancel()
			lastErr = err.Error()
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, publicIPProbeBodyLimit))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			lastErr = readErr.Error()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Sprintf("http %d", resp.StatusCode)
			continue
		}
		if ip := extractPublicIP(string(body), wantIPv6); ip != "" {
			return ip, ""
		}
		lastErr = "invalid ip response"
	}
	if lastErr == "" {
		lastErr = "no probe urls configured"
	}
	return "", lastErr
}

func resetPublicIPCache() {
	publicIPCache.Lock()
	publicIPCache.v4 = publicIPStackCache{}
	publicIPCache.v6 = publicIPStackCache{}
	publicIPCache.Unlock()
}

func applyAgentPolicyMeta(policy agentPolicy, preparer *reportPreparer) bool {
	if ver := strings.TrimSpace(policy.PolicyVersion); ver != "" {
		appliedPolicyVersion.Store(ver)
	} else if ver := strings.TrimSpace(policy.PingPolicyVersion); ver != "" {
		appliedPolicyVersion.Store(ver)
	}

	if policy.Runtime != nil {
		if policy.Runtime.ReconnectSec > 0 {
			dynamicReconnectSec.Store(int64(policy.Runtime.ReconnectSec))
		}
		if lvlName := strings.TrimSpace(policy.Runtime.LogLevel); lvlName != "" {
			if lvl, err := parseLogLevel(lvlName); err == nil {
				currentLogLevel.Store(lvl)
			}
		}
	}

	nextMode := "auto"
	if policy.PublicIP != nil {
		switch strings.ToLower(strings.TrimSpace(policy.PublicIP.Probe)) {
		case "on", "off", "auto":
			nextMode = strings.ToLower(strings.TrimSpace(policy.PublicIP.Probe))
		}
	} else if policy.PublicIPProbe {
		nextMode = "on"
	}

	publicIPPolicyState.Lock()
	prevMode := publicIPPolicyState.probeMode
	publicIPPolicyState.probeMode = nextMode
	if policy.PublicIP != nil {
		if policy.PublicIP.OkTTLSec > 0 {
			publicIPPolicyState.okTTL = time.Duration(policy.PublicIP.OkTTLSec) * time.Second
		}
		if policy.PublicIP.RetryTTLSec > 0 {
			publicIPPolicyState.retryTTL = time.Duration(policy.PublicIP.RetryTTLSec) * time.Second
		}
		if !publicIPv4URLsFromCLI && len(policy.PublicIP.V4URLs) > 0 {
			publicIPPolicyState.v4URLs = append([]string(nil), policy.PublicIP.V4URLs...)
		}
		if !publicIPv6URLsFromCLI && len(policy.PublicIP.V6URLs) > 0 {
			publicIPPolicyState.v6URLs = append([]string(nil), policy.PublicIP.V6URLs...)
		}
	}
	publicIPPolicyState.Unlock()

	if nextMode == "off" {
		if prevMode != "off" {
			resetPublicIPCache()
		}
		return false
	}
	if prevMode != nextMode && nextMode == "on" {
		resetPublicIPCache()
		if preparer != nil {
			preparer.lastBasicInfoAt = time.Time{}
		}
		return true
	}
	return false
}

func currentPublicIPConfig() (mode string, okTTL, retryTTL time.Duration, v4URLs, v6URLs []string) {
	publicIPPolicyState.RLock()
	defer publicIPPolicyState.RUnlock()
	mode = publicIPPolicyState.probeMode
	if mode == "" {
		mode = "auto"
	}
	okTTL = publicIPPolicyState.okTTL
	if okTTL <= 0 {
		okTTL = basicInfoRefreshInterval
	}
	retryTTL = publicIPPolicyState.retryTTL
	if retryTTL <= 0 {
		retryTTL = 5 * time.Minute
	}
	v4URLs = append([]string(nil), publicIPPolicyState.v4URLs...)
	v6URLs = append([]string(nil), publicIPPolicyState.v6URLs...)
	return
}

func probePublicIPOnce(wantIPv6 bool, urls []string) publicIPStackCache {
	network := "tcp4"
	if wantIPv6 {
		network = "tcp6"
	}
	ip, errStr := fetchPublicIPFromURLs(publicIPHTTPClient(network), urls, wantIPv6)
	return publicIPStackCache{
		ip:       ip,
		ok:       ip != "",
		err:      errStr,
		probedAt: time.Now().UnixMilli(),
	}
}

func cachedPublicIPStack(wantIPv6 bool, okTTL, retryTTL time.Duration, urls []string) publicIPStackCache {
	now := time.Now()
	publicIPCache.Lock()
	entry := publicIPCache.v4
	if wantIPv6 {
		entry = publicIPCache.v6
	}
	if now.Before(entry.expiresAt) {
		publicIPCache.Unlock()
		return entry
	}
	publicIPCache.Unlock()

	network := "tcp4"
	if wantIPv6 {
		network = "tcp6"
	}
	ip, errStr := fetchPublicIPFromURLs(publicIPHTTPClient(network), urls, wantIPv6)
	probedAt := time.Now().UnixMilli()
	ttl := okTTL
	if ip == "" {
		ttl = retryTTL
	}
	next := publicIPStackCache{
		ip:        ip,
		ok:        ip != "",
		err:       errStr,
		probedAt:  probedAt,
		expiresAt: time.Now().Add(ttl),
	}
	publicIPCache.Lock()
	if wantIPv6 {
		publicIPCache.v6 = next
	} else {
		publicIPCache.v4 = next
	}
	publicIPCache.Unlock()
	return next
}

func localIPAddresses() (string, string) {
	mode, okTTL, retryTTL, v4URLs, v6URLs := currentPublicIPConfig()

	outV4 := outboundIP("udp4", "1.1.1.1:80")
	srcV4 := "outbound"
	if outV4 == "" {
		srcV4 = ""
	}
	outV6 := outboundIP("udp6", "[2606:4700:4700::1111]:80")
	srcV6 := "outbound"
	if outV6 == "" {
		srcV6 = ""
	}
	if outV4 == "" || outV6 == "" {
		fbV4, fbV6 := fallbackInterfaceIPs()
		if outV4 == "" && fbV4 != "" {
			outV4 = fbV4
			srcV4 = "interface"
		}
		if outV6 == "" && fbV6 != "" {
			outV6 = fbV6
			srcV6 = "interface"
		}
	}

	natV4 := !isPublicIPString(outV4)
	natV6 := !isPublicIPString(outV6)
	publicIPCache.Lock()
	natBootV4 := publicIPCache.natBootV4
	natBootV6 := publicIPCache.natBootV6
	needNatBootV4 := mode == "off" && natV4 && !publicIPCache.natBootProbed4
	needNatBootV6 := mode == "off" && natV6 && !publicIPCache.natBootProbed6
	useNatBootV4 := mode == "off" && natV4 && !needNatBootV4 && publicIPCache.natBootProbed4
	useNatBootV6 := mode == "off" && natV6 && !needNatBootV6 && publicIPCache.natBootProbed6
	publicIPCache.Unlock()

	needV4 := mode == "on" || (mode == "auto" && natV4) || needNatBootV4
	needV6 := mode == "on" || (mode == "auto" && natV6) || needNatBootV6

	var probeV4, probeV6 publicIPStackCache
	if useNatBootV4 {
		probeV4 = natBootV4
	}
	if useNatBootV6 {
		probeV6 = natBootV6
	}
	var wg sync.WaitGroup
	if needV4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if needNatBootV4 {
				probeV4 = probePublicIPOnce(false, v4URLs)
				publicIPCache.Lock()
				publicIPCache.natBootV4 = probeV4
				publicIPCache.natBootProbed4 = true
				publicIPCache.Unlock()
				return
			}
			probeV4 = cachedPublicIPStack(false, okTTL, retryTTL, v4URLs)
		}()
	}
	if needV6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if needNatBootV6 {
				probeV6 = probePublicIPOnce(true, v6URLs)
				publicIPCache.Lock()
				publicIPCache.natBootV6 = probeV6
				publicIPCache.natBootProbed6 = true
				publicIPCache.Unlock()
				return
			}
			probeV6 = cachedPublicIPStack(true, okTTL, retryTTL, v6URLs)
		}()
	}
	wg.Wait()
	needV4 = needV4 || useNatBootV4
	needV6 = needV6 || useNatBootV6

	status := &PublicIPProbeStatus{Mode: mode}

	finalV4 := outV4
	if needV4 {
		status.IPv4 = PublicIPProbeStackStatus{
			OK:       probeV4.ok,
			IP:       probeV4.ip,
			Source:   "probe",
			Error:    probeV4.err,
			ProbedAt: probeV4.probedAt,
		}
		if probeV4.ip != "" {
			finalV4 = probeV4.ip
		}
	} else {
		status.IPv4 = PublicIPProbeStackStatus{
			OK:     isPublicIPString(outV4),
			IP:     outV4,
			Source: srcV4,
		}
	}

	finalV6 := outV6
	if needV6 {
		status.IPv6 = PublicIPProbeStackStatus{
			OK:       probeV6.ok,
			IP:       probeV6.ip,
			Source:   "probe",
			Error:    probeV6.err,
			ProbedAt: probeV6.probedAt,
		}
		if probeV6.ip != "" {
			finalV6 = probeV6.ip
		}
	} else {
		status.IPv6 = PublicIPProbeStackStatus{
			OK:     isPublicIPString(outV6),
			IP:     outV6,
			Source: srcV6,
		}
	}

	lastPublicIPProbeStatus.Lock()
	lastPublicIPProbeStatus.status = status
	lastPublicIPProbeStatus.Unlock()

	return finalV4, finalV6
}

func getBasicInfo() BasicInfo {
	info := BasicInfo{
		Arch:    runtime.GOARCH,
		OS:      runtime.GOOS,
		Version: Version,
	}
	if clientName != "" {
		info.Name = clientName
	}
	info.IPv4, info.IPv6 = localIPAddresses()

	if hostInfo, err := host.Info(); err == nil {
		info.KernelVersion = hostInfo.KernelVersion
		info.OS = strings.TrimSpace(hostInfo.Platform + " " + hostInfo.PlatformVersion)
		if runtime.GOOS == "linux" {
			info.OS = linuxOSName("/etc/os-release")
		}
		info.Virtualization = detectVirtualization(hostInfo.VirtualizationSystem)
	}
	if uptime := nodeMetrics.uptime(); uptime != nil {
		info.Uptime = *uptime
	}
	if cpuName, cpuCores := readCPUBasicInfo(); cpuName != "" || cpuCores > 0 {
		info.CPUName = cpuName
		info.CPUCores = cpuCores
	}
	if memory := readMemorySnapshot(); memory.hasRAM {
		info.MemTotal = int64(memory.ramTotal)
		if memory.hasSwap {
			info.SwapTotal = int64(memory.swapTotal)
		}
	}
	if _, diskTotal := nodeMetrics.diskUsageTotals(mountInclude, mountExclude); diskTotal != nil {
		info.DiskTotal = *diskTotal
	}

	// GPU detection（默认关闭，--enable-gpu 才探测；关闭时完全跳过：不出子进程，也不上报 GPU 字段）
	var gpuName string
	var gpuDetails []GPUInfo
	if enableGPU {
		gpuName, gpuDetails = detectGPU()
	}
	info.GPUName = gpuName

	// Store detailed GPU info globally for reports
	gpuDetailsMu.Lock()
	globalGPUDetails = gpuDetails
	gpuDetailsMu.Unlock()

	return info
}

func linuxOSName(osReleasePath string) string {
	data, err := os.ReadFile(osReleasePath)
	if err != nil {
		return "Linux"
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "PRETTY_NAME=") {
			return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), `"`)
		}
	}
	return "Linux"
}

func detectVirtualization(current string) string {
	if runtime.GOOS != "linux" {
		return current
	}
	if data, err := os.ReadFile("/run/systemd/container"); err == nil {
		if virt := strings.TrimSpace(string(data)); virt != "" && virt != "none" {
			return virt
		}
	}
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil {
		if container := detectContainerFromCgroup(string(data)); container != "" {
			return container
		}
	}
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return "docker"
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return "container"
	}
	if _, err := os.Stat("/dev/.lxc-boot-id"); err == nil {
		return "lxc"
	}
	if current != "" {
		return current
	}
	return "none"
}

func detectContainerFromCgroup(data string) string {
	lower := strings.ToLower(data)
	switch {
	case strings.Contains(lower, "/lxc/"):
		return "lxc"
	case strings.Contains(lower, "/docker/") || strings.Contains(lower, "/docker-") || strings.Contains(lower, "/cri-containerd/"):
		return "docker"
	case strings.Contains(lower, "/libpod") || strings.Contains(lower, "/podman"):
		return "podman"
	case strings.Contains(lower, "/kubepods"):
		return "kubernetes"
	case strings.Contains(lower, "/crio-"):
		return "container"
	default:
		return ""
	}
}

func readCPUBasicInfo() (string, int) {
	cpuName := "Unknown"
	if cpuInfo, err := cpu.Info(); err == nil && len(cpuInfo) > 0 {
		cpuName = strings.TrimSpace(cpuInfo[0].ModelName)
		if cpuName == "" {
			cpuName = strings.TrimSpace(cpuInfo[0].VendorID + " " + cpuInfo[0].Family)
		}
	}
	if cpuName == "" || cpuName == "Unknown" {
		if name, err := readCPUNameFromProc("/proc/cpuinfo"); err == nil && name != "" {
			cpuName = name
		}
	}
	cores := 1
	if count, err := cpu.Counts(true); err == nil && count > 0 {
		cores = count
	}
	return cpuName, cores
}

func readCPUNameFromProc(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "Model\t") || strings.HasPrefix(line, "Hardware\t") ||
			strings.HasPrefix(line, "Processor\t") || strings.HasPrefix(line, "model name") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				return strings.TrimSpace(parts[1]), nil
			}
		}
	}
	return "", nil
}

func readMemorySnapshot() memorySnapshot {
	snapshot := memorySnapshot{}
	if runtime.GOOS == "linux" {
		procMem, _ := readProcMeminfo("/proc/meminfo")
		cgroup := readCgroupMemory("/sys/fs/cgroup", "/proc/self/cgroup")
		snapshot = mergeMemorySnapshot(procMem, cgroup, isLinuxContainer())
	}
	if !snapshot.hasRAM {
		if memInfo, err := mem.VirtualMemory(); err == nil {
			snapshot.ramUsed = memInfo.Used
			snapshot.ramTotal = memInfo.Total
			snapshot.hasRAM = true
		}
	}
	if !snapshot.hasSwap {
		if swapInfo, err := mem.SwapMemory(); err == nil {
			snapshot.swapUsed = swapInfo.Used
			snapshot.swapTotal = swapInfo.Total
			snapshot.hasSwap = true
		}
	}
	if snapshot.ramUsed > snapshot.ramTotal {
		snapshot.ramUsed = snapshot.ramTotal
	}
	if snapshot.swapUsed > snapshot.swapTotal {
		snapshot.swapUsed = snapshot.swapTotal
	}
	return snapshot
}

func mergeMemorySnapshot(procMem memorySnapshot, cgroup memorySnapshot, containerized bool) memorySnapshot {
	snapshot := procMem
	if cgroup.hasRAM {
		snapshot.ramUsed = cgroup.ramUsed
		snapshot.ramTotal = cgroup.ramTotal
		snapshot.hasRAM = true
	}
	if containerized && cgroup.hasRAM && procMem.hasSwap {
		snapshot.swapUsed = procMem.swapUsed
		snapshot.swapTotal = procMem.swapTotal
		snapshot.hasSwap = true
		if snapshot.swapTotal > snapshot.ramTotal*4 {
			snapshot.swapUsed = 0
			snapshot.swapTotal = 0
		}
	} else if cgroup.hasSwap {
		snapshot.swapUsed = cgroup.swapUsed
		snapshot.swapTotal = cgroup.swapTotal
		snapshot.hasSwap = true
	} else if containerized && cgroup.hasRAM {
		snapshot.swapUsed = 0
		snapshot.swapTotal = 0
		snapshot.hasSwap = true
	}
	if snapshot.ramUsed > snapshot.ramTotal {
		snapshot.ramUsed = snapshot.ramTotal
	}
	if snapshot.swapUsed > snapshot.swapTotal {
		snapshot.swapUsed = snapshot.swapTotal
	}
	return snapshot
}

func isLinuxContainer() bool {
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil && detectContainerFromCgroup(string(data)) != "" {
		return true
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return true
	}
	if _, err := os.Stat("/dev/.lxc-boot-id"); err == nil {
		return true
	}
	return false
}

func readProcMeminfo(path string) (memorySnapshot, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return memorySnapshot{}, err
	}
	return parseProcMeminfo(string(data)), nil
}

func parseProcMeminfo(data string) memorySnapshot {
	values := map[string]uint64{}
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		value, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		values[strings.TrimSuffix(fields[0], ":")] = value * 1024
	}

	total := values["MemTotal"]
	free := values["MemFree"]
	cached := values["Cached"]
	reclaimable := values["SReclaimable"]
	buffers := values["Buffers"]
	shmem := values["Shmem"]
	swapTotal, hasSwapTotal := values["SwapTotal"]
	swapFree := values["SwapFree"]
	swapCached := values["SwapCached"]

	snapshot := memorySnapshot{}
	if total > 0 {
		usedDiff := free + cached + reclaimable + buffers
		if total >= usedDiff {
			snapshot.ramUsed = total - usedDiff
		} else {
			snapshot.ramUsed = total - free
		}
		snapshot.ramUsed += shmem
		snapshot.ramTotal = total
		snapshot.hasRAM = true
	}
	if hasSwapTotal {
		usedDiff := swapFree + swapCached
		if swapTotal >= usedDiff {
			snapshot.swapUsed = swapTotal - usedDiff
		} else {
			snapshot.swapUsed = swapTotal - swapFree
		}
		snapshot.swapTotal = swapTotal
		snapshot.hasSwap = true
	}
	return snapshot
}

func parseFilterList(value string) []string {
	parts := strings.Split(value, ",")
	filters := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part != "" {
			filters = append(filters, part)
		}
	}
	return filters
}

func matchFilter(value string, filters []string) bool {
	for _, filter := range filters {
		if filter == value {
			return true
		}
		if matched, err := filepath.Match(filter, value); err == nil && matched {
			return true
		}
	}
	return false
}

func partitionMatchesFilter(partition disk.PartitionStat, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	return matchFilter(partition.Mountpoint, filters) ||
		matchFilter(partition.Device, filters) ||
		matchFilter(partition.Fstype, filters)
}

// partitionExcluded 是排除规则的匹配：设备名、文件系统类型仍按整串匹配，
// 挂载点则按路径边界匹配——规则 /boot 会同时排除 /boot 和 /boot/efi，
// 但不会误伤 /bootstrap；通配符规则（例如 /mnt/*）同样作用于更深层的子挂载点。
// 根目录 "/" 只匹配根挂载点本身，不会当成所有挂载点的祖先。
func partitionExcluded(partition disk.PartitionStat, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	if matchFilter(partition.Device, filters) || matchFilter(partition.Fstype, filters) {
		return true
	}
	cleaned := make([]string, 0, len(filters))
	for _, filter := range filters {
		if trimmed := strings.TrimRight(filter, `/\`); trimmed != "" {
			filter = trimmed
		}
		cleaned = append(cleaned, filter)
	}
	if matchFilter(partition.Mountpoint, cleaned) {
		return true
	}
	for dir := filepath.Dir(partition.Mountpoint); dir != "" && dir != "."; {
		parent := filepath.Dir(dir)
		if parent == dir {
			break // dir 已是根目录，不作为祖先参与匹配
		}
		if matchFilter(dir, cleaned) {
			return true
		}
		dir = parent
	}
	return false
}

func selectDiskPartitions(partitions []disk.PartitionStat, include string, exclude string) []disk.PartitionStat {
	includeFilters := parseFilterList(include)
	excludeFilters := parseFilterList(exclude)
	selected := make([]disk.PartitionStat, 0, len(partitions))
	for _, partition := range partitions {
		if len(includeFilters) > 0 && !partitionMatchesFilter(partition, includeFilters) {
			continue
		}
		if len(includeFilters) == 0 && !isKomariPhysicalDisk(partition) {
			continue
		}
		if partitionExcluded(partition, excludeFilters) {
			continue
		}
		selected = append(selected, partition)
	}
	return selected
}

func isKomariPhysicalDisk(partition disk.PartitionStat) bool {
	if partition.Mountpoint == "/" {
		return true
	}
	mountpoint := strings.ToLower(partition.Mountpoint)
	for _, prefix := range []string{
		"/tmp", "/var/tmp", "/dev", "/run", "/var/lib/containers", "/var/lib/docker",
		"/proc", "/sys", "/sys/fs/cgroup", "/etc/resolv.conf", "/etc/host", "/etc/hosts",
		"/etc/hostname", "/nix/store",
	} {
		if mountpoint == prefix || strings.HasPrefix(mountpoint, prefix+"/") {
			return false
		}
	}

	fstype := strings.ToLower(partition.Fstype)
	if fstype == "autofs" && !strings.HasPrefix(partition.Device, "/dev/") {
		return false
	}
	if fstype == "fuseblk" {
		return true
	}
	for _, fs := range []string{
		"tmpfs", "devtmpfs", "udev", "nfs", "cifs", "smb", "vboxsf", "9p", "fuse",
		"overlay", "proc", "devpts", "sysfs", "cgroup", "mqueue", "hugetlbfs",
		"debugfs", "binfmt_misc", "securityfs",
	} {
		if fstype == fs || strings.HasPrefix(fstype, fs) {
			return false
		}
	}

	opts := strings.ToLower(strings.Join(partition.Opts, ","))
	if strings.Contains(opts, "remote") || strings.Contains(opts, "network") {
		return false
	}
	return !strings.HasPrefix(partition.Device, "/dev/loop")
}

func diskDeviceID(partition disk.PartitionStat) string {
	if strings.ToLower(partition.Fstype) == "zfs" {
		if idx := strings.Index(partition.Device, "/"); idx != -1 {
			return partition.Device[:idx]
		}
	}
	return partition.Device
}

func interfaceMatchesFilter(name string, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	return matchFilter(name, filters)
}

func isDefaultExcludedNetworkInterface(name string) bool {
	name = strings.ToLower(name)
	for _, prefix := range defaultExcludedNetworkInterfacePrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func includeNetworkInterface(name string, includeFilters []string, excludeFilters []string) bool {
	if len(includeFilters) > 0 && !interfaceMatchesFilter(name, includeFilters) {
		return false
	}
	if len(includeFilters) == 0 && isDefaultExcludedNetworkInterface(name) {
		return false
	}
	return !interfaceMatchesFilter(name, excludeFilters)
}

// selectTrafficInterfaces 决定参与统计的网卡集合。
//
// **累计流量与实时速率必须共用同一个集合**，否则两个数字会互相矛盾（曾出现过：
// 速率按网卡独立基线算、流量按标量汇总算，同一台机器上速率正常而总量翻倍）。
// 因此这里只算一次，两条路径都吃这份结果。
//
// 规则（优先级由上到下）：
//  1. 显式 --nic-include：完全听用户的，只在其中再应用 --nic-exclude。
//     多公网口分走不同线路的机器要靠这个。
//  2. 否则先剔除虚拟/隧道网卡（见 defaultExcludedNetworkInterfacePrefixes）。
//  3. 若剩下的网卡里有承载默认路由的，只统计它们——这正是商家计量的那个口，
//     也能避开内网网卡把内部流量算进去。
//  4. 若默认路由落在被剔除的隧道上（全流量走 VPN 的机器），第 3 步会得到空集，
//     此时退回第 2 步的全部物理网卡：流量终究要从物理口出去，仍是单份计量。
//  5. 最后应用 --nic-exclude。
func selectTrafficInterfaces(names []string, include string, exclude string, defaultRouteNames []string) map[string]bool {
	includeFilters := parseFilterList(include)
	excludeFilters := parseFilterList(exclude)
	selected := make(map[string]bool, len(names))

	if len(includeFilters) > 0 {
		for _, name := range names {
			if includeNetworkInterface(name, includeFilters, excludeFilters) {
				selected[name] = true
			}
		}
		return selected
	}

	candidates := make([]string, 0, len(names))
	for _, name := range names {
		if isDefaultExcludedNetworkInterface(name) {
			continue
		}
		candidates = append(candidates, name)
	}

	if len(defaultRouteNames) > 0 {
		routeSet := make(map[string]bool, len(defaultRouteNames))
		for _, name := range defaultRouteNames {
			if trimmed := strings.ToLower(strings.TrimSpace(name)); trimmed != "" {
				routeSet[trimmed] = true
			}
		}
		preferred := make([]string, 0, len(candidates))
		for _, name := range candidates {
			if routeSet[strings.ToLower(name)] {
				preferred = append(preferred, name)
			}
		}
		if len(preferred) > 0 {
			candidates = preferred
		}
	}

	for _, name := range candidates {
		if interfaceMatchesFilter(name, excludeFilters) {
			continue
		}
		selected[name] = true
	}
	return selected
}

// parseIPv4DefaultRouteInterfaces 从 /proc/net/route 的内容里取出承载默认路由的网卡名。
// 字段序：Iface Destination Gateway Flags RefCnt Use Metric Mask ...
// 默认路由即目标与掩码都是 0.0.0.0。
func parseIPv4DefaultRouteInterfaces(data string) []string {
	var names []string
	for index, line := range strings.Split(data, "\n") {
		if index == 0 {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 8 {
			continue
		}
		if !isZeroHexField(fields[1]) || !isZeroHexField(fields[7]) {
			continue
		}
		names = appendUniqueInterfaceName(names, fields[0])
	}
	return names
}

// parseIPv6DefaultRouteInterfaces 从 /proc/net/ipv6_route 的内容里取出承载默认路由的网卡名。
// 字段序：dest dest_prefixlen src src_prefixlen next_hop metric refcnt use flags dev
// 默认路由即目标地址全零且前缀长度为 0。
func parseIPv6DefaultRouteInterfaces(data string) []string {
	var names []string
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		if !isZeroHexField(fields[0]) || !isZeroHexField(fields[1]) {
			continue
		}
		names = appendUniqueInterfaceName(names, fields[9])
	}
	return names
}

func isZeroHexField(field string) bool {
	if field == "" {
		return false
	}
	return strings.Trim(field, "0") == ""
}

func appendUniqueInterfaceName(names []string, candidate string) []string {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" || strings.EqualFold(candidate, "lo") {
		return names
	}
	for _, existing := range names {
		if strings.EqualFold(existing, candidate) {
			return names
		}
	}
	return append(names, candidate)
}

func procDefaultRouteInterfaces(root string) []string {
	names := []string{}
	if data, err := os.ReadFile(filepath.Join(root, "net", "route")); err == nil {
		for _, name := range parseIPv4DefaultRouteInterfaces(string(data)) {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "net", "ipv6_route")); err == nil {
		for _, name := range parseIPv6DefaultRouteInterfaces(string(data)) {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	return names
}

// outboundRouteInterfaces 是非 Linux 平台的默认路由探测：向公网地址建一个 UDP
// “连接”（不发包）拿到内核选出的源地址，再反查这个地址属于哪块网卡。
func outboundRouteInterfaces() []string {
	names := []string{}
	for _, probe := range []struct{ network, address string }{
		{"udp4", "8.8.8.8:53"},
		{"udp6", "[2001:4860:4860::8888]:53"},
	} {
		ip := outboundIP(probe.network, probe.address)
		if ip == "" {
			continue
		}
		if name := interfaceNameForIP(ip); name != "" {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	return names
}

func interfaceNameForIP(target string) string {
	parsed := net.ParseIP(target)
	if parsed == nil {
		return ""
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range interfaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if ip != nil && ip.Equal(parsed) {
				return iface.Name
			}
		}
	}
	return ""
}

const defaultRouteInterfaceCacheTTL = time.Minute

var (
	defaultRouteInterfaceMu     sync.Mutex
	defaultRouteInterfaceCache  []string
	defaultRouteInterfaceStamp  time.Time
	trafficInterfaceSelectionMu sync.Mutex
	trafficInterfaceSelectionID string
)

// cachedDefaultRouteInterfaces 缓存默认路由网卡，避免每个采样周期都读 /proc 或建探测连接。
// 路由变化（切线路、隧道起落）最迟一分钟后被采纳。
func cachedDefaultRouteInterfaces() []string {
	defaultRouteInterfaceMu.Lock()
	defer defaultRouteInterfaceMu.Unlock()

	if !defaultRouteInterfaceStamp.IsZero() && time.Since(defaultRouteInterfaceStamp) < defaultRouteInterfaceCacheTTL {
		return defaultRouteInterfaceCache
	}

	names := []string{}
	if runtime.GOOS == "linux" {
		names = procDefaultRouteInterfaces("/proc")
	}
	if len(names) == 0 {
		names = outboundRouteInterfaces()
	}

	defaultRouteInterfaceCache = names
	defaultRouteInterfaceStamp = time.Now()
	return names
}

// trafficInterfaceSelection 算出本轮采样参与统计的网卡集合，并在集合变化时打一条日志。
// 「面板上的流量到底算了哪些网卡」是排查口径问题的第一个问题，日志里必须能查到。
func trafficInterfaceSelection(counters []gnet.IOCountersStat) map[string]bool {
	names := make([]string, 0, len(counters))
	for _, counter := range counters {
		names = append(names, counter.Name)
	}
	selected := selectTrafficInterfaces(names, nicInclude, nicExclude, cachedDefaultRouteInterfaces())

	sorted := make([]string, 0, len(selected))
	for name := range selected {
		sorted = append(sorted, name)
	}
	sort.Strings(sorted)
	fingerprint := strings.Join(sorted, ",")

	trafficInterfaceSelectionMu.Lock()
	changed := fingerprint != trafficInterfaceSelectionID
	trafficInterfaceSelectionID = fingerprint
	trafficInterfaceSelectionMu.Unlock()

	if changed {
		if fingerprint == "" {
			logInfof("[config] traffic interfaces: none matched (check --nic-include/--nic-exclude)")
		} else {
			logInfof("[config] traffic interfaces: %s", fingerprint)
		}
	}
	return selected
}

func sumNetworkCounters(counters []gnet.IOCountersStat, selected map[string]bool) (int64, int64) {
	var sent, received int64
	for _, counter := range counters {
		if !selected[counter.Name] {
			continue
		}
		sent += int64(counter.BytesSent)
		received += int64(counter.BytesRecv)
	}
	return sent, received
}

// collectPerInterfaceCounters 按接口名返回参与统计的网卡累计计数。
// 速率计算需要它来做「按接口独立基线」，避免接口集合变化时把某块网卡的
// 历史累计流量误算成一个采样周期内的增量。
func collectPerInterfaceCounters(counters []gnet.IOCountersStat, selected map[string]bool) map[string]interfaceCounters {
	perInterface := make(map[string]interfaceCounters, len(counters))
	for _, counter := range counters {
		if !selected[counter.Name] {
			continue
		}
		perInterface[counter.Name] = interfaceCounters{
			sent: counter.BytesSent,
			recv: counter.BytesRecv,
		}
	}
	return perInterface
}

// networkDelta 计算两次采样之间的收发增量，按接口独立处理：
//   - 只累加「两次采样中都存在」的接口的增量；
//   - 新出现的接口本轮只建基线、计 0，其历史累计流量不会被算成本周期增量；
//   - 单个接口计数器回绕或重置（新值小于旧值）时只重建该接口基线，
//     不影响同一轮里其他接口的正常增量。
func networkDelta(previous, current map[string]interfaceCounters) (int64, int64) {
	var up, down int64
	for name, now := range current {
		last, existed := previous[name]
		if !existed {
			continue
		}
		if now.sent >= last.sent {
			up += int64(now.sent - last.sent)
		}
		if now.recv >= last.recv {
			down += int64(now.recv - last.recv)
		}
	}
	return up, down
}

// ===== 负载可信度判定 =====
//
// LXC 容器上 lxcfs 若没开 lxcfs.loadavg=1，/proc/loadavg 会**直接透传宿主机数值**。
// test2-LXC 实测：1 核容器上报负载 9.29，而容器内 CPU 只有 26%、进程数 17，
// loadavg 的任务总数却是 9500——这个数字只可能来自宿主机。
// 后果是任何「负载 > N」的告警规则在这类容器上长期处于触发态。
//
// 判定只在**容器里**做，物理机 / KVM 一律直接信任 /proc/loadavg，
// 从结构上保证非容器环境零回归。

// 任务总数超过本机可见线程数这么多倍，且绝对差额也够大，才判为宿主机穿透。
// 用线程数而不是进程数比较：容器内跑多线程应用（17 进程 500 线程）时，
// 拿进程数做分母会把正常值误判成穿透。
const loadAverageTaskRatioLimit = 4
const loadAverageTaskAbsoluteGap = 100
const loadAverageTrustCacheTTL = 5 * time.Minute

var (
	loadAverageTrustMu     sync.Mutex
	loadAverageTrustValue  = true
	loadAverageTrustStamp  time.Time
	loadAverageTrustLogged bool
)

// containerRuntimeName 检测容器环境，返回运行时名称，空字符串表示不是容器。
// 只用世界可读的信号：agent 以非 root 用户运行，/proc/1/environ 读不到。
func containerRuntimeName(root string) string {
	if data, err := os.ReadFile(filepath.Join(root, "run", "systemd", "container")); err == nil {
		if name := strings.TrimSpace(string(data)); name != "" {
			return name
		}
	}
	if _, err := os.Stat(filepath.Join(root, ".dockerenv")); err == nil {
		return "docker"
	}
	if _, err := os.Stat(filepath.Join(root, "run", ".containerenv")); err == nil {
		return "podman"
	}
	if data, err := os.ReadFile(filepath.Join(root, "proc", "mounts")); err == nil {
		if strings.Contains(string(data), "lxcfs") {
			return "lxc"
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "proc", "1", "cgroup")); err == nil {
		content := string(data)
		for _, marker := range []string{"/docker/", "/lxc/", "/kubepods", "/podman"} {
			if strings.Contains(content, marker) {
				return strings.Trim(marker, "/")
			}
		}
	}
	return ""
}

// parseLoadAverageTaskTotal 取 /proc/loadavg 第四字段 running/total 里的 total。
func parseLoadAverageTaskTotal(line string) int {
	fields := strings.Fields(line)
	if len(fields) < 4 {
		return 0
	}
	parts := strings.SplitN(fields[3], "/", 2)
	if len(parts) != 2 {
		return 0
	}
	total, err := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err != nil || total < 0 {
		return 0
	}
	return total
}

// countVisibleThreads 统计本 PID 命名空间里可见的线程数（/proc/<pid>/task 的条目数）。
func countVisibleThreads(root string) int {
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	total := 0
	for _, entry := range entries {
		if _, err := strconv.ParseInt(entry.Name(), 10, 64); err != nil {
			continue
		}
		tasks, err := os.ReadDir(filepath.Join(root, entry.Name(), "task"))
		if err != nil {
			// 进程可能在扫描过程中退出；至少按一个线程计。
			total++
			continue
		}
		total += len(tasks)
	}
	return total
}

// loadAverageTrustworthy 判断 /proc/loadavg 是否反映本机（而非宿主机）。
func loadAverageTrustworthy(taskTotal int, visibleThreads int, inContainer bool) bool {
	if !inContainer {
		return true
	}
	// 数据不足时按可信处理：宁可保留一个可能不准的值，也不要凭猜测把好节点的负载抹掉。
	if taskTotal <= 0 || visibleThreads <= 0 {
		return true
	}
	if taskTotal <= visibleThreads*loadAverageTaskRatioLimit {
		return true
	}
	return taskTotal-visibleThreads <= loadAverageTaskAbsoluteGap
}

func evaluateLoadAverageTrust(root string) (bool, string) {
	runtimeName := containerRuntimeName(root)
	if runtimeName == "" {
		return true, ""
	}
	data, err := os.ReadFile(filepath.Join(root, "proc", "loadavg"))
	if err != nil {
		return true, runtimeName
	}
	taskTotal := parseLoadAverageTaskTotal(string(data))
	visibleThreads := countVisibleThreads(filepath.Join(root, "proc"))
	if loadAverageTrustworthy(taskTotal, visibleThreads, true) {
		return true, runtimeName
	}
	return false, fmt.Sprintf("%s container, loadavg reports %d tasks but only %d threads are visible here",
		runtimeName, taskTotal, visibleThreads)
}

// loadAverageTrusted 判断 /proc/loadavg 是否为本机（容器）自己的口径。判定结果缓存，
// 避免每个采样周期都扫 /proc。
func loadAverageTrusted() bool {
	if runtime.GOOS != "linux" {
		return true
	}

	loadAverageTrustMu.Lock()
	defer loadAverageTrustMu.Unlock()

	if !loadAverageTrustStamp.IsZero() && time.Since(loadAverageTrustStamp) < loadAverageTrustCacheTTL {
		return loadAverageTrustValue
	}

	trusted, detail := evaluateLoadAverageTrust("/")
	loadAverageTrustValue = trusted
	loadAverageTrustStamp = time.Now()
	if !trusted && !loadAverageTrustLogged {
		loadAverageTrustLogged = true
		if allowHostLoad {
			logInfof("[capacity] load average is not container-local (%s); --allow-host-load is set, reporting host load", detail)
		} else {
			logWarnf("[capacity] load average is not container-local (%s); reporting load as unavailable", detail)
		}
	}
	if trusted {
		loadAverageTrustLogged = false
	}
	return trusted
}

// loadAverageReportable 决定本轮是否上报负载：本机口径可信，或运维显式
// 允许（--allow-host-load）容器上报宿主机负载（宿主机繁忙时容器同样受影响）。
func loadAverageReportable() bool {
	trusted := loadAverageTrusted()
	return trusted || allowHostLoad
}

// hostLoadScaleFactor 把宿主机负载折算为"本容器核数口径"的系数：
// 前端用 load / cpu_cores 着色，折算后该比值等于宿主机的整体利用率。
// 任一核数无效、或宿主机核数不大于容器核数时不折算（返回 1）。
func hostLoadScaleFactor(containerCores, hostCores int) float64 {
	if containerCores <= 0 || hostCores <= containerCores {
		return 1
	}
	return float64(containerCores) / float64(hostCores)
}

// scaleHostLoadAverage 仅在"取自宿主机的负载 + 配置了宿主机核数"时折算；
// 本机可信的负载一律原样上报。
func scaleHostLoadAverage(avg load.AvgStat) load.AvgStat {
	if !allowHostLoad || hostCPUCores <= 0 || loadAverageTrusted() {
		return avg
	}
	containerCores := 1
	if count, err := cpu.Counts(true); err == nil && count > 0 {
		containerCores = count
	}
	factor := hostLoadScaleFactor(containerCores, hostCPUCores)
	avg.Load1 *= factor
	avg.Load5 *= factor
	avg.Load15 *= factor
	return avg
}

// applyLoadAverage 把 load.Avg() 的三元组写入 report，与 Load1 同门控：
// reportable 为 false（load.Avg() 出错或 loadAverageReportable() 判不可信）
// 时三个字段都保持 nil，序列化成 null。抽成函数方便单测，不读 /proc。
func applyLoadAverage(r *Report, avg load.AvgStat, reportable bool) {
	if r == nil || !reportable {
		return
	}
	load1, load5, load15 := avg.Load1, avg.Load5, avg.Load15
	r.Load = &load1
	r.Load5 = &load5
	r.Load15 = &load15
}

func processCount() int {
	if runtime.GOOS == "linux" {
		if count := processCountFromProc("/proc"); count > 0 {
			return count
		}
	}
	if processes, err := process.Processes(); err == nil {
		return len(processes)
	}
	return 0
}

func isASCIIDigits(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		if name[i] < '0' || name[i] > '9' {
			return false
		}
	}
	return true
}

func processCountFromProc(root string) int {
	f, err := os.Open(root)
	if err != nil {
		return 0
	}
	defer f.Close()
	names, err := f.Readdirnames(0)
	if err != nil {
		return 0
	}
	count := 0
	for _, name := range names {
		if isASCIIDigits(name) {
			count++
		}
	}
	return count
}

func connectionsCount() (int, int) {
	if runtime.GOOS == "linux" {
		if tcp, udp, err := procNetConnectionsCount("/proc"); err == nil {
			return tcp, udp
		}
	}
	tcpConns, tcpErr := gnet.Connections("tcp")
	udpConns, udpErr := gnet.Connections("udp")
	if tcpErr != nil || udpErr != nil {
		return 0, 0
	}
	return len(tcpConns), len(udpConns)
}

func procNetConnectionsCount(root string) (int, int, error) {
	tcp, err := countProcNetFiles(root, "tcp", "tcp6")
	if err != nil {
		return 0, 0, err
	}
	udp, err := countProcNetFiles(root, "udp", "udp6")
	if err != nil {
		return 0, 0, err
	}
	return tcp, udp, nil
}

func countProcNetFiles(root string, names ...string) (int, error) {
	total := 0
	readAny := false
	for _, name := range names {
		count, err := countProcNetFile(filepath.Join(root, "net", name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return 0, err
		}
		total += count
		readAny = true
	}
	if !readAny {
		return 0, fmt.Errorf("no proc net files found under %s", filepath.Join(root, "net"))
	}
	return total, nil
}

var procNetReadBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32*1024)
		return &b
	},
}

func countProcNetFile(path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	bufPtr := procNetReadBufPool.Get().(*[]byte)
	buf := *bufPtr
	defer procNetReadBufPool.Put(bufPtr)

	newlines := 0
	hasTrailingNonSpace := false
	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			newlines += bytes.Count(chunk, []byte{'\n'})
			lastNL := bytes.LastIndexByte(chunk, '\n')
			var tail []byte
			if lastNL >= 0 {
				tail = chunk[lastNL+1:]
				hasTrailingNonSpace = false
			} else {
				tail = chunk
			}
			if !hasTrailingNonSpace {
				for _, b := range tail {
					if b != ' ' && b != '\t' && b != '\r' {
						hasTrailingNonSpace = true
						break
					}
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return 0, readErr
		}
	}
	totalLines := newlines
	if hasTrailingNonSpace {
		totalLines++
	}
	if totalLines <= 1 {
		return 0, nil
	}
	return totalLines - 1, nil
}

var (
	globalGPUDetails []GPUInfo
	gpuDetailsMu     sync.Mutex
)

var (
	cpuDeltaMu   sync.Mutex
	cpuDeltaPrev cpu.TimesStat
	cpuDeltaInit bool
)

func cpuTimesTotal(t cpu.TimesStat) float64 {
	return t.User + t.System + t.Idle + t.Nice + t.Iowait + t.Irq + t.Softirq + t.Steal
}

func cpuTimesBusy(t cpu.TimesStat) float64 {
	return t.User + t.System + t.Nice + t.Irq + t.Softirq + t.Steal
}

// sampledCPUPercent 通过前后两次上报的 /proc/stat 累计时间片差值计算周期平均 CPU 利用率，
// 避免常驻后台协程在空闲模式（如 120 秒上报）下每 1.25 秒唤醒读两次 /proc/stat。
func sampledCPUPercent() float64 {
	times, err := cpu.Times(false)
	if err == nil && len(times) > 0 {
		cur := times[0]
		cpuDeltaMu.Lock()
		prev := cpuDeltaPrev
		hadPrev := cpuDeltaInit
		cpuDeltaPrev = cur
		cpuDeltaInit = true
		cpuDeltaMu.Unlock()

		if hadPrev {
			deltaTotal := cpuTimesTotal(cur) - cpuTimesTotal(prev)
			deltaBusy := cpuTimesBusy(cur) - cpuTimesBusy(prev)
			if deltaTotal > 0 && deltaBusy >= 0 {
				pct := (deltaBusy / deltaTotal) * 100
				if pct > 100 {
					pct = 100
				}
				return pct
			}
		}
	}
	if percent, err := cpu.Percent(0, false); err == nil && len(percent) > 0 {
		return percent[0]
	}
	return 0
}

func collectReportWithInterval(intervalSec int) Report {
	now := time.Now()
	r := Report{Version: Version, ReportInterval: intervalSec, Timestamp: now.UnixMilli()}
	r.GPU = new(float64)
	r.IPv4, r.IPv6 = localIPAddresses()
	if v, ok := appliedPolicyVersion.Load().(string); ok && v != "" {
		r.AppliedPolicyVersion = v
	}
	lastPublicIPProbeStatus.RLock()
	if lastPublicIPProbeStatus.status != nil {
		copyStatus := *lastPublicIPProbeStatus.status
		r.PublicIPProbeStatus = &copyStatus
	}
	lastPublicIPProbeStatus.RUnlock()

	r.CPU = sampledCPUPercent()
	if memory := readMemorySnapshot(); memory.hasRAM {
		r.RAM = int64(memory.ramUsed)
		r.RAMTotal = int64(memory.ramTotal)
		if memory.hasSwap {
			r.Swap = int64(memory.swapUsed)
			r.SwapTotal = int64(memory.swapTotal)
		}
	}
	if loadInfo, err := load.Avg(); err == nil && loadAverageReportable() {
		applyLoadAverage(&r, scaleHostLoadAverage(*loadInfo), true)
	}
	r.Temp = nodeMetrics.temperature(context.Background())
	r.Disk, r.DiskTotal = nodeMetrics.diskUsageTotals(mountInclude, mountExclude)
	if netIO, err := gnet.IOCounters(true); err == nil && len(netIO) > 0 {
		// 只算一次网卡集合，累计流量与实时速率共用，避免两个数字用不同口径。
		selected := trafficInterfaceSelection(netIO)
		rawUp, rawDown := sumNetworkCounters(netIO, selected)
		r.hasRawNetTotals = true
		r.rawNetTotalUp = rawUp
		r.rawNetTotalDown = rawDown
		r.netPerInterface = collectPerInterfaceCounters(netIO, selected)
		r.TrafficSample = buildTrafficSample(r.netPerInterface, now, trafficBootUnix())
	}
	r.ProcessCount = processCount()
	r.Connections, r.ConnectionsUdp = connectionsCount()
	r.Uptime = nodeMetrics.uptime()

	gpuDetailsMu.Lock()
	if enableGPU && len(globalGPUDetails) > 0 {
		_, gpuDetails := detectGPU()
		r.GPUs = gpuDetails
		// 这个节点配置并检测到了 GPU：平均值只统计读得到利用率的卡；一张都读不到
		// （包括这轮刷新失败、列表为空）就如实上报「不可用」，而不是 0%。
		r.GPU = gpuReportAverage(gpuDetails)
	}
	gpuDetailsMu.Unlock()

	return r
}

func (p *reportPreparer) prepareForInterval(interval time.Duration) Report {
	intervalSec := intervalSeconds(interval)
	collect := p.collect
	if collect == nil {
		collect = collectReportWithInterval
	}
	report := collect(intervalSec)
	prepared := p.prepareReportForInterval(report, intervalSec)
	p.attachBasicInfoIfDue(&prepared, time.Now())
	return prepared
}

func prepareReportWithPing(preparer *reportPreparer, pingState *pingReportState, interval time.Duration) Report {
	report := preparer.prepareForInterval(interval)
	if pingState != nil {
		pingState.appendDueResults(&report, time.Now())
	}
	return report
}

func prepareReportsWithPing(preparer *reportPreparer, pingState *pingReportState, interval time.Duration) []Report {
	first := prepareReportWithPing(preparer, pingState, interval)
	return pingState.appendPendingReports(first)
}


func (p *reportPreparer) prepareReportForInterval(report Report, intervalSec int) Report {
	if intervalSec < 1 {
		intervalSec = 1
	}
	report.ReportInterval = intervalSec
	if clientName != "" {
		report.Name = clientName
	}

	var speedTotalUp, speedTotalDown int64
	if report.hasRawNetTotals {
		speedTotalUp = report.rawNetTotalUp
		speedTotalDown = report.rawNetTotalDown
	}

	if !p.ready {
		p.lastNetUp = speedTotalUp
		p.lastNetDown = speedTotalDown
		p.lastNetCountersRaw = report.hasRawNetTotals
		p.lastNetPerInterface = report.netPerInterface
		p.lastTimestampMs = report.Timestamp
		p.ready = true
		return report
	}
	if p.lastNetCountersRaw != report.hasRawNetTotals {
		p.lastNetUp = speedTotalUp
		p.lastNetDown = speedTotalDown
		p.lastNetCountersRaw = report.hasRawNetTotals
		p.lastNetPerInterface = report.netPerInterface
		p.lastTimestampMs = report.Timestamp
		return report
	}

	var upDelta, downDelta int64
	if report.netPerInterface != nil && p.lastNetPerInterface != nil {
		// 按接口独立基线：只累加两次采样都存在的接口的增量。
		// 新接口（隧道/VPN 起来）本轮只建基线，其历史累计流量不会被算成本周期增量。
		upDelta, downDelta = networkDelta(p.lastNetPerInterface, report.netPerInterface)
	} else {
		// 拿不到分接口数据时退回汇总差值，并保留原有的负值钳位。
		upDelta = speedTotalUp - p.lastNetUp
		downDelta = speedTotalDown - p.lastNetDown
		if upDelta < 0 {
			upDelta = 0
		}
		if downDelta < 0 {
			downDelta = 0
		}
	}

	// 速率分母用真实经过的毫秒数，而不是四舍五入后的整数秒：
	// 定时器抖动/网络延迟会把 2.5s 的真实间隔算成 3s，速率被低估约 17%。
	// 上报的 report_interval 字段仍保持整数秒（并受 2s 下限约束）。
	effectiveIntervalMs := float64(intervalSec) * 1000
	if report.Timestamp > 0 && p.lastTimestampMs > 0 {
		elapsedMs := report.Timestamp - p.lastTimestampMs
		if elapsedMs > 0 {
			effectiveIntervalMs = float64(elapsedMs)
		}
	}
	minIntervalMs := float64(minReportInterval / time.Millisecond)
	if effectiveIntervalMs < minIntervalMs {
		effectiveIntervalMs = minIntervalMs
	}
	effectiveIntervalSec := (int64(effectiveIntervalMs) + 500) / 1000
	if effectiveIntervalSec < int64(minReportInterval/time.Second) {
		effectiveIntervalSec = int64(minReportInterval / time.Second)
	}
	report.ReportInterval = int(effectiveIntervalSec)
	report.NetOut = int64(float64(upDelta) * 1000 / effectiveIntervalMs)
	report.NetIn = int64(float64(downDelta) * 1000 / effectiveIntervalMs)
	p.lastNetUp = speedTotalUp
	p.lastNetDown = speedTotalDown
	p.lastNetPerInterface = report.netPerInterface
	p.lastTimestampMs = report.Timestamp

	return report
}

func (p *reportPreparer) attachBasicInfoIfDue(report *Report, now time.Time) {
	if p == nil || report == nil {
		return
	}
	// Basic info is attached once per refresh and never retained for a retry.
	// A failed delivery is covered by the next periodic refresh.
	if p.lastBasicInfoAt.IsZero() || now.Sub(p.lastBasicInfoAt) >= basicInfoRefreshInterval {
		info := getBasicInfo()
		report.BasicInfo = &info
		p.lastBasicInfoAt = now
	}
}


func buildJSONArrayEnvelope(prefix string, rawItems [][]byte, suffix string) []byte {
	total := len(prefix) + len(suffix)
	for i, item := range rawItems {
		if i > 0 {
			total++
		}
		total += len(item)
	}
	buf := make([]byte, 0, total)
	buf = append(buf, prefix...)
	for i, item := range rawItems {
		if i > 0 {
			buf = append(buf, ',')
		}
		buf = append(buf, item...)
	}
	buf = append(buf, suffix...)
	return buf
}

func sendHTTPReportsWithRaw(ctx context.Context, reports []Report, rawItems [][]byte) error {
	if len(reports) == 0 {
		return nil
	}
	if len(reports) > maxReportsPerEnvelope {
		return fmt.Errorf("report envelope exceeds %d reports", maxReportsPerEnvelope)
	}
	endpoint := serverURL + "/api/clients/report"
	var body []byte
	var err error
	if len(rawItems) == len(reports) {
		if len(rawItems) == 1 {
			body = rawItems[0]
		} else {
			body = buildJSONArrayEnvelope(`{"reports":[`, rawItems, `]}`)
		}
	} else {
		payload := any(reports[0])
		if len(reports) > 1 {
			payload = map[string]any{"reports": reports}
		}
		body, err = json.Marshal(payload)
		if err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, agentServerRequestTimeout)
	defer cancel()
	resp, err := postRawJSONResponse(ctx, endpoint, body, token)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpStatusError(resp)
	}
	var accepted struct {
		Success bool
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxHTTPErrorBodyBytes)).Decode(&accepted); err != nil {
		return fmt.Errorf("invalid report acknowledgement: %w", err)
	}
	if !accepted.Success {
		return errors.New("server did not accept the report")
	}
	if len(reports) == 1 {
		logReport("HTTP report accepted", reports[0])
	} else {
		logDebugf("[transport] HTTP report batch accepted: %d reports", len(reports))
	}
	return nil
}

func fetchAgentPolicy(ctx context.Context) (agentPolicy, error) {
	endpoint := serverURL + "/api/clients/policy"
	ctx, cancel := context.WithTimeout(ctx, agentPolicyRequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return agentPolicy{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	setAgentRequestHeaders(req)

	resp, err := agentServerHTTPClient.Do(req)
	if err != nil {
		return agentPolicy{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return agentPolicy{}, httpStatusError(resp)
	}

	var policy agentPolicy
	if err := json.NewDecoder(resp.Body).Decode(&policy); err != nil {
		return agentPolicy{}, err
	}
	if policy.Type != "policy" {
		return agentPolicy{}, fmt.Errorf("unexpected policy type %q", policy.Type)
	}
	if policy.ReportIntervalSec < 1 {
		return agentPolicy{}, fmt.Errorf("invalid policy interval %d", policy.ReportIntervalSec)
	}
	if policy.SampleIntervalSec < 1 {
		policy.SampleIntervalSec = policy.ReportIntervalSec
	}
	return policy, nil
}


func sendWebSocketReportsWithRaw(conn *safeWebSocketConn, reports []Report, rawItems [][]byte) error {
	if len(reports) == 0 {
		return nil
	}
	if len(reports) == 1 {
		if len(rawItems) == 1 {
			payload := buildJSONArrayEnvelope(`{"type":"report","data":`, rawItems, `}`)
			if err := conn.WriteMessage(websocket.TextMessage, payload); err != nil {
				return err
			}
		} else if err := conn.WriteJSON(reportEnvelope{Type: "report", Data: reports[0]}); err != nil {
			return err
		}
		logReport("WebSocket report sent", reports[0])
		return nil
	}
	if len(rawItems) == len(reports) {
		payload := buildJSONArrayEnvelope(`{"type":"reports","reports":[`, rawItems, `]}`)
		if err := conn.WriteMessage(websocket.TextMessage, payload); err != nil {
			return err
		}
	} else if err := conn.WriteJSON(reportsEnvelope{Type: "reports", Reports: reports}); err != nil {
		return err
	}
	logDebugf("[transport] WebSocket report batch sent: %d reports", len(reports))
	return nil
}

func logReport(prefix string, report Report) {
	logDebugf("[transport] %s: CPU %.1f%%, RAM %s/%s, Net in=%dB/s out=%dB/s",
		prefix,
		report.CPU,
		formatMemoryBytes(report.RAM),
		formatMemoryBytes(report.RAMTotal),
		report.NetIn,
		report.NetOut,
	)
}

func formatMemoryBytes(value int64) string {
	if value < 1024*1024*1024 {
		return fmt.Sprintf("%dMiB", value/1024/1024)
	}
	return fmt.Sprintf("%.1fGiB", float64(value)/1024/1024/1024)
}


func postJSONWithContext(ctx context.Context, endpoint string, data interface{}, bearerToken string) error {
	resp, err := postJSONResponse(ctx, endpoint, data, bearerToken)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpStatusError(resp)
	}
	return nil
}

func postJSONResponse(ctx context.Context, endpoint string, data interface{}, bearerToken string) (*http.Response, error) {
	body, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	return postRawJSONResponse(ctx, endpoint, body, bearerToken)
}

func postRawJSONResponse(ctx context.Context, endpoint string, body []byte, bearerToken string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	setAgentRequestHeaders(req)
	return agentServerHTTPClient.Do(req)
}

func httpStatusError(resp *http.Response) error {
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxHTTPErrorBodyBytes+1))
	truncated := len(respBody) > maxHTTPErrorBodyBytes
	if truncated {
		respBody = respBody[:maxHTTPErrorBodyBytes]
	}
	detail := strings.TrimSpace(string(respBody))
	if detail == "" {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if truncated {
		return fmt.Errorf("HTTP %d: %s...(truncated)", resp.StatusCode, detail)
	}
	return fmt.Errorf("HTTP %d: %s", resp.StatusCode, detail)
}

func normalizeServerURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("empty server URL")
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}

	parsed, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("unsupported scheme %q", parsed.Scheme)
	}
	if parsed.Host == "" {
		return "", fmt.Errorf("missing host")
	}
	if parsed.Scheme == "http" && !isLocalHTTPHost(parsed.Hostname()) {
		return "", fmt.Errorf("http server URL is allowed only for localhost")
	}

	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

func isLocalHTTPHost(host string) bool {
	host = strings.ToLower(strings.Trim(host, "[]"))
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func webSocketEndpoint(server string, _ string) (string, error) {
	parsed, err := url.Parse(server)
	if err != nil {
		return "", err
	}

	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	default:
		return "", fmt.Errorf("unsupported scheme %q", parsed.Scheme)
	}

	parsed.Path = strings.TrimRight(parsed.Path, "/") + "/api/clients/report"
	parsed.RawQuery = ""
	return parsed.String(), nil
}


func connectWebSocket(endpoint string, agentToken string) (*safeWebSocketConn, error) {
	dialer := websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
	}
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+agentToken)
	headers.Set("User-Agent", "cf-vps-monitor-agent/"+Version)
	conn, resp, err := dialer.Dial(endpoint, headers)
	if err != nil {
		if resp != nil {
			handshake := &webSocketHandshakeError{status: resp.Status, statusCode: resp.StatusCode}
			if resp.StatusCode == 429 {
				handshake.retryAfter = parseRetryAfterHeader(resp.Header.Get("Retry-After"), time.Now())
				if handshake.retryAfter <= 0 {
					handshake.retryAfter = time.Minute
				}
			}
			return nil, handshake
		}
		return nil, err
	}
	return &safeWebSocketConn{conn: conn}, nil
}

type webSocketHandshakeError struct {
	status     string
	statusCode int
	retryAfter time.Duration
}

func (e *webSocketHandshakeError) Error() string {
	return e.status
}

// parseRetryAfterHeader 支持秒数与 HTTP-date 两种格式，结果限制在 1 秒到 1 小时。
func parseRetryAfterHeader(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	var delay time.Duration
	if seconds, err := strconv.Atoi(value); err == nil {
		delay = time.Duration(seconds) * time.Second
	} else if at, err := http.ParseTime(value); err == nil {
		delay = at.Sub(now)
	} else {
		return 0
	}
	if delay < time.Second {
		delay = time.Second
	}
	if delay > time.Hour {
		delay = time.Hour
	}
	return delay
}

func readWebSocketMessages(conn *safeWebSocketConn, done chan<- error, policies chan<- serverMessage) {
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			done <- err
			return
		}

		var message serverMessage
		if err := json.Unmarshal(raw, &message); err != nil {
			// 不打印原始载荷：可能有敏感字段，也容易被日志注入。
			logWarnThrottled("ws-message", "[transport] WebSocket message rejected: invalid JSON (%d bytes)", len(raw))
			continue
		}
		if message.Type == "error" {
			logWarnThrottled("ws-report-rejected", "[transport] server rejected a report; continuing with new samples")
			continue
		}
		if message.Type == "ack" || message.Type == "policy" {
			if err := conn.renewReadDeadline(); err != nil {
				done <- err
				return
			}
		}
		if message.Type == "ack" {
			logDebugf("[transport] WebSocket ack received: %d", message.Timestamp)
			continue
		}
		if message.Type == "policy" {
			select {
			case policies <- message:
			default:
				logWarnThrottled("ws-policy-queue", "[transport] WebSocket policy dropped: queue full")
			}
			continue
		}
		logDebugf("[transport] WebSocket message type=%s", message.Type)
	}
}
