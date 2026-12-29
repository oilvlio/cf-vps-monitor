package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

func runHTTPReporter(ctx context.Context) {
	runHTTPReporterWithPreparer(ctx, &reportPreparer{})
}

func runHTTPReporterWithPreparer(ctx context.Context, preparer *reportPreparer) {
	runHTTPReporterWithState(ctx, preparer, nil)
}

func runHTTPReporterWithState(ctx context.Context, preparer *reportPreparer, pingState *pingReportState) {
	logInfof("[transport] HTTP reporter started")
	if pingState == nil {
		pingState = newPingReportState()
		defer pingState.close()
	}
	currentSampleInterval := normalizeReportDuration(time.Duration(reportInterval * float64(time.Second)))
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
		if time.Now().After(policyExpiresAt) {
			if newPolicy, err := fetchAgentPolicy(ctx); err == nil {
				logRecovered("http-policy-fetch", "[transport] HTTP policy fetch")
				policy = newPolicy
				// Pick TTL: use service-provided idle_policy_ttl_sec, otherwise default 120s.
				ttl := policy.IdlePolicyTTL
				if ttl < 1 {
					ttl = 120
				}
				policyExpiresAt = time.Now().Add(time.Duration(ttl) * time.Second)
				pingState.applyPolicy(policy)
				applyAgentPolicyMeta(policy, preparer)
				nextSampleInterval, nextUploadInterval := policyDurations(policy)
				if nextSampleInterval != currentSampleInterval || nextUploadInterval != currentUploadInterval {
					currentSampleInterval = nextSampleInterval
					currentUploadInterval = nextUploadInterval
					reportInterval = currentSampleInterval.Seconds()
					nextSampleAt = time.Now()
					nextUploadAt = time.Now().Add(currentUploadInterval)
					logInfof("[transport] HTTP policy: mode=%s sample=%s upload=%s cache=%ds",
						policy.Mode,
						currentSampleInterval,
						currentUploadInterval,
						ttl,
					)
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
				if policyExpiresAt.IsZero() {
					policyExpiresAt = time.Now().Add(30 * time.Second)
				} else {
					policyExpiresAt = time.Now().Add(60 * time.Second)
				}
			}
		}

		pending = appendBounded(pending, prepareReportsWithPing(preparer, pingState, currentSampleInterval), maxReportsPerEnvelope)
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
				if !runHTTPFallback(ctx, preparer, pingState, &failureStreak) {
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
			time.Duration(reportInterval*float64(time.Second)),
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
			if !runHTTPFallback(ctx, preparer, pingState, &failureStreak) {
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
func runHTTPFallback(parent context.Context, preparer *reportPreparer, pingState *pingReportState, failureStreak *int) bool {
	logWarnf("[transport] WebSocket unstable (%d failures); falling back to HTTP for %s", *failureStreak, webSocketHTTPFallbackDuration)
	fallbackCtx, cancel := context.WithTimeout(parent, webSocketHTTPFallbackDuration)
	defer cancel()
	runHTTPReporterWithState(fallbackCtx, preparer, pingState)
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
			if err := validatePolicyIntervals(policy); err != nil {
				logWarnThrottled("ws-policy-invalid", "[transport] WebSocket policy rejected: %v", err)
				continue
			}
			pingState.applyPolicy(policy)
			probeEnabledNow := applyAgentPolicyMeta(policy, preparer)
			triggerImmediateReport := policy.ReportNow || probeEnabledNow
			nextInterval, nextUploadInterval := policyDurations(policy)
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
			reportInterval = currentInterval.Seconds()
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
			conn.CloseGracefully("Agent shutting down")
			return ctx.Err()
		case err := <-done:
			return err
		}
	}
}

func policyDurations(policy agentPolicy) (time.Duration, time.Duration) {
	sample := time.Duration(policy.SampleIntervalMs) * time.Millisecond
	upload := time.Duration(policy.ReportIntervalMs) * time.Millisecond
	return normalizeReportDuration(sample), normalizeReportDuration(upload)
}

func validatePolicyIntervals(policy agentPolicy) error {
	if policy.ReportIntervalMs < 1 {
		return fmt.Errorf("invalid policy report interval %dms", policy.ReportIntervalMs)
	}
	if policy.SampleIntervalMs < 1 {
		return fmt.Errorf("invalid policy sample interval %dms", policy.SampleIntervalMs)
	}
	return nil
}

func normalizeReportDuration(interval time.Duration) time.Duration {
	if interval < minReportInterval {
		return minReportInterval
	}
	return interval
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
	if err := validatePolicyIntervals(policy); err != nil {
		return agentPolicy{}, err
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
