package main

import (
	"context"
	"fmt"
	"math"
	"net"
	"reflect"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type PingTask struct {
	ID          int    `json:"id"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Target      string `json:"target"`
	IntervalSec int    `json:"interval_sec"`
	// TimeoutMS 是该任务的高延迟阈值（毫秒）；超过阈值后按 komari-agent 方式最多补测 3 次。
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

const (
	pingHighLatencyRetries = 3
	pingRetryDropRatio     = 0.8
	minPingAttemptTimeout  = 3 * time.Second
)

func pingAttemptTimeout(threshold time.Duration) time.Duration {
	if threshold > minPingAttemptTimeout {
		return threshold
	}
	return minPingAttemptTimeout
}

func pingRetryDropThresholdMS(threshold time.Duration) float64 {
	return float64(threshold) / float64(time.Millisecond) * pingRetryDropRatio
}

// measurePingWithRetry 按 komari-agent 的高延迟补测机制判定单次探测结果：
// 首次测量超过 threshold 时最多补测 pingHighLatencyRetries 次；
// 若补测回到阈值内且对 TCP 而言较首测下降超过阈值的 80%，则判定为重传/丢包(-1)。
func measurePingWithRetry(parent context.Context, pingType string, threshold time.Duration, measure func() (float64, error)) (float64, error) {
	latency, err := measure()
	if err != nil {
		return -1, err
	}
	thresholdMS := float64(threshold) / float64(time.Millisecond)
	if latency <= thresholdMS || pingHighLatencyRetries <= 0 {
		return latency, nil
	}
	firstLatency := latency
	dropThresholdMS := pingRetryDropThresholdMS(threshold)
	for i := 0; i < pingHighLatencyRetries; i++ {
		if parent.Err() != nil {
			return -1, parent.Err()
		}
		second, err2 := measure()
		if err2 != nil {
			return -1, err2
		}
		if second <= thresholdMS {
			if pingType == "tcp" && firstLatency-second > dropThresholdMS {
				return -1, fmt.Errorf("suspicious retransmission detected (first=%.1fms, retry=%.1fms, drop=%.1fms > %.1fms)", firstLatency, second, firstLatency-second, dropThresholdMS)
			}
			return second, nil
		}
		if i == pingHighLatencyRetries-1 {
			return -1, fmt.Errorf("latency remains above %s after %d retries (last=%.1fms)", threshold, pingHighLatencyRetries, second)
		}
	}
	return -1, fmt.Errorf("latency remains above %s after %d retries", threshold, pingHighLatencyRetries)
}

func executeICMPProbeOnce(parent context.Context, target string, ips []net.IP, timeout time.Duration) (float64, error) {
	var lastOutput []byte
	var lastErr error
	for _, ip := range ips {
		if parent.Err() != nil {
			return -1, parent.Err()
		}
		program, args, err := icmpPingCommand(runtime.GOOS, ip, timeout)
		if err != nil {
			logWarnThrottled("icmp-command", "[probe] ICMP command unavailable for %q: %v", target, err)
			return -1, err
		}
		started := time.Now()
		output, err := runBoundedCommand(parent, timeout, program, args...)
		elapsed := time.Since(started)
		if err == nil {
			if rtt, ok := parseICMPRTTMillis(output); ok {
				return rtt, nil
			}
			// 假 ping/精简输出没有 RTT 字段时退回进程耗时，保持向后兼容。
			return float64(elapsed) / float64(time.Millisecond), nil
		}
		lastOutput, lastErr = output, err
	}
	return -1, fmt.Errorf("%v: %s", lastErr, strings.TrimSpace(string(lastOutput)))
}

func executeICMPPingWithContext(parent context.Context, target string, timeoutMS int) float64 {
	threshold := normalizePingTimeout(timeoutMS)
	// DNS 只用于取得目标 IP，不参与延迟计时；单独限时避免域名解析无限挂起。
	resolveCtx, cancelResolve := context.WithTimeout(parent, pingResolveTimeout)
	ips, err := resolvePublicIPsForPing(resolveCtx, target)
	cancelResolve()
	if err != nil {
		logWarnThrottled("icmp-resolve-"+target, "[probe] ICMP target resolution failed for %q: %v", target, err)
		return -1
	}
	value, err := measurePingWithRetry(parent, "icmp", threshold, func() (float64, error) {
		return executeICMPProbeOnce(parent, target, ips, threshold)
	})
	if err != nil {
		if parent.Err() == nil {
			// 单次探测超时是每轮例行的可自愈失败；按 DEBUG 记录，避免刷屏。
			logDebugf("[probe] ICMP ping failed for %q (threshold %s): %v", target, threshold, err)
		}
		return -1
	}
	return value
}

// executeTCPPingWithContext 是调度器实际使用的 TCP 延迟测量。
// 单次拨号采用至少 3s 的上限以便捕获超过 timeout_ms 的高延迟并触发补测；
// 首次测量超过 timeout_ms 后最多补测 3 次，补测回到阈值内且下降超过阈值 80% 时记丢包(-1)。
func executeTCPPingWithContext(ctx context.Context, target string, timeoutMS int) float64 {
	threshold := normalizePingTimeout(timeoutMS)
	attemptTimeout := pingAttemptTimeout(threshold)
	address, host, port, err := normalizeTCPTargetAddress(target)
	if err != nil {
		if ctx.Err() == nil {
			logDebugf("[probe] TCP ping failed for %q (threshold %s): %v", target, threshold, err)
		}
		return -1
	}
	// 名称解析不计入 TCP 连接延迟，也不占用任务超时预算。
	resolveCtx, cancelResolve := context.WithTimeout(ctx, pingResolveTimeout)
	ips, err := resolvePublicIPsForPing(resolveCtx, host)
	cancelResolve()
	if err != nil {
		if ctx.Err() == nil {
			logDebugf("[probe] TCP ping failed for %q (threshold %s): DNS resolution for %s: %v", target, threshold, address, err)
		}
		return -1
	}
	value, err := measurePingWithRetry(ctx, "tcp", threshold, func() (float64, error) {
		return dialTCPProbeWithContext(ctx, address, ips, port, attemptTimeout)
	})
	if err != nil {
		if ctx.Err() == nil {
			// 单次连接超时或重传判定同样属于可自愈的例行失败。
			logDebugf("[probe] TCP ping failed for %q (threshold %s): %v", target, threshold, err)
		}
		return -1
	}
	return value
}

func dialTCPProbeWithContext(parent context.Context, address string, ips []net.IP, port string, timeout time.Duration) (float64, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	started := time.Now()
	conn, err := dialResolvedTCP(ctx, "tcp", ips, port, timeout)
	elapsed := time.Since(started)
	if err != nil {
		return -1, fmt.Errorf("TCP connect to %s: %w", address, err)
	}
	_ = conn.Close()
	return float64(elapsed) / float64(time.Millisecond), nil
}

// ==================== Original Functions (Enhanced) ====================

