package main

import (
	"context"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

var Version = "dev"

const basicInfoRefreshInterval = 30 * time.Minute
const defaultPingIntervalSec = 120
const minReportInterval = time.Second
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

// Ping 任务的超时是探测的高延迟阈值（默认 1000ms），与服务端下发的 timeout_ms 一致；
// 首次超过阈值后最多补测 3 次，TCP 补测回到阈值内且较首测下降超过阈值的 80% 时记为丢包（-1）。
// DNS 解析单独限时，不计入延迟，也不受任务超时影响。
const defaultPingTimeoutMS = 1000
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
	reportInterval      float64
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
		probeMode string // "auto" | "on" | "off"
		okTTL     time.Duration
		retryTTL  time.Duration
		v4URLs    []string
		v6URLs    []string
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
	NetIn     int64  `json:"net_in"`
	NetOut    int64  `json:"net_out"`
	// TrafficSample 是各网卡的累计读数，服务端据此换算增量并记入每日流量。
	TrafficSample        *TrafficSample       `json:"traffic_sample,omitempty"`
	ProcessCount         int                  `json:"process_count"`
	Connections          int                  `json:"connections"`
	ConnectionsUdp       int                  `json:"connections_udp"`
	Uptime               *int64               `json:"uptime"`
	Version              string               `json:"version"`
	Name                 string               `json:"name,omitempty"`
	ReportInterval       int                  `json:"report_interval,omitempty"`
	Timestamp            int64                `json:"timestamp,omitempty"`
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
	SampleIntervalMs  int        `json:"sample_interval_ms,omitempty"`
	ReportIntervalMs  int        `json:"report_interval_ms,omitempty"`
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
	flag.Float64Var(&reportInterval, "interval", 120, "Report interval in seconds")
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

	if !(reportInterval >= 1 && reportInterval < float64(1<<63)/float64(time.Second)) {
		reportInterval = minReportInterval.Seconds()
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
		if credentialFile == "" {
			logFatalf("[config] --credential-file is required")
		}
		value, err := enrollAgent(serverURL, enrollmentCode, credentialFile, token)
		if err != nil {
			logFatalf("[config] %v", err)
		}
		fmt.Println(value)
		return
	}
	reportMode = strings.ToLower(strings.TrimSpace(reportMode))

	if token == "" {
		logFatalf("[config] missing token: pass --token or set CF_MONITOR_TOKEN")
	}

	logInfof("CF VPS Monitor Agent %s", Version)
	logInfof("[config] server: %s", serverURL)
	logInfof("[config] interval: %gs", reportInterval)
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
		if parsed, err := strconv.ParseFloat(v, 64); err == nil && parsed > 0 {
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
