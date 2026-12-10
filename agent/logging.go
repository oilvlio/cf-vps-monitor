package main

import (
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Log levels, from most to least verbose.
const (
	logLevelDebug int32 = iota
	logLevelInfo
	logLevelWarn
	logLevelError
)

var logLevelNames = [...]string{"DEBUG", "INFO", "WARN", "ERROR"}

// Routine per-report traffic (every "report sent" / "ack received") is DEBUG,
// so the default INFO level only records lifecycle events and problems.
var currentLogLevel atomic.Int32

var (
	// DEBUG and INFO go to stdout; WARN and ERROR go to stderr.
	stdoutLogger = log.New(os.Stdout, "", log.LstdFlags)
	stderrLogger = log.New(os.Stderr, "", log.LstdFlags)
)

func init() {
	currentLogLevel.Store(logLevelInfo)
}

// parseLogLevel accepts debug, info, warn/warning and error (case-insensitive).
func parseLogLevel(value string) (int32, error) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "debug":
		return logLevelDebug, nil
	case "", "info":
		return logLevelInfo, nil
	case "warn", "warning":
		return logLevelWarn, nil
	case "error":
		return logLevelError, nil
	}
	return logLevelInfo, fmt.Errorf("invalid log level %q, expected debug, info, warn or error", value)
}

func logAt(level int32, format string, args ...any) {
	if level < currentLogLevel.Load() {
		return
	}
	logger := stdoutLogger
	if level >= logLevelWarn {
		logger = stderrLogger
	}
	logger.Output(3, logLevelNames[level]+" "+fmt.Sprintf(format, args...))
}

func logDebugf(format string, args ...any) { logAt(logLevelDebug, format, args...) }
func logInfof(format string, args ...any)  { logAt(logLevelInfo, format, args...) }
func logWarnf(format string, args ...any)  { logAt(logLevelWarn, format, args...) }
func logErrorf(format string, args ...any) { logAt(logLevelError, format, args...) }

// logWarnThrottled 把同一个 key 的告警限制为每 5 分钟最多一条。
// 轮询型采集（GPU、CPU 温度等）失败时每个采样周期都会走同一条路径，
// 不节流会把日志刷满并掩盖真正的新问题。
var throttledWarnings = struct {
	sync.Mutex
	last map[string]time.Time
}{last: make(map[string]time.Time)}

const throttledWarningInterval = 5 * time.Minute

// logThrottled 把同一个 key 的日志限制为每 5 分钟最多一条，并按 level 输出。
// 高频、可自愈的失败不应每个周期都刷一条；先判断是否被级别过滤，避免无谓占用额度。
func logThrottled(level int32, key, format string, args ...any) {
	if level < currentLogLevel.Load() {
		return
	}
	now := time.Now()
	throttledWarnings.Lock()
	if last, ok := throttledWarnings.last[key]; ok && now.Sub(last) < throttledWarningInterval {
		throttledWarnings.Unlock()
		return
	}
	throttledWarnings.last[key] = now
	throttledWarnings.Unlock()
	logAt(level, format, args...)
}

func logWarnThrottled(key, format string, args ...any) {
	logThrottled(logLevelWarn, key, format, args...)
}

// logErrorThrottled 用于丢数据等严重但不至于退出的问题：仍然要节流，
// 避免持续故障时把日志和 stderr 刷满。
func logErrorThrottled(key, format string, args ...any) {
	logThrottled(logLevelError, key, format, args...)
}

// resetThrottled 清除某个 key 的节流窗口，让下一轮故障可以立即告警。
func resetThrottled(key string) {
	throttledWarnings.Lock()
	delete(throttledWarnings.last, key)
	throttledWarnings.Unlock()
}

// recordThrottle 为 key 打开一个新的节流窗口。
func recordThrottle(key string) {
	throttledWarnings.Lock()
	throttledWarnings.last[key] = time.Now()
	throttledWarnings.Unlock()
}

// failureWarnThreshold 是「可自愈失败」升级为 WARN 前允许的连续失败次数。
// 单次超时、一次连接失败通常会自动重试成功，记 DEBUG 即可；只有连续失败
// 才说明问题持续存在，值得让人看一眼。
const failureWarnThreshold = 3

type failureState struct {
	count  int
	warned bool
}

var failureStates = struct {
	sync.Mutex
	states map[string]*failureState
}{states: make(map[string]*failureState)}

// logFailure 记录 key 的一次连续失败并分级输出：
//   - 未到阈值：DEBUG（每条都记，便于 debug 级别排查）
//   - 刚跨过阈值：WARN（边沿触发，只打一次）
//   - 阈值之后：按 key 节流的 WARN（持续故障不刷屏）
//
// label 应包含组件前缀，例如 "[transport] WebSocket connect"。
func logFailure(key, label string, err error) {
	failureStates.Lock()
	state := failureStates.states[key]
	if state == nil {
		state = &failureState{}
		failureStates.states[key] = state
	}
	state.count++
	count := state.count
	firstWarning := count >= failureWarnThreshold && !state.warned
	if firstWarning {
		state.warned = true
	}
	failureStates.Unlock()

	switch {
	case count < failureWarnThreshold:
		logDebugf("%s failed (%d/%d): %v", label, count, failureWarnThreshold, err)
	case firstWarning:
		// 升级那一条不受节流限制，但要在同一把 key 上开窗，
		// 否则紧随其后的失败会立刻再打一条，等于没有节流。
		// 若当前级别把 WARN 过滤掉了，则不要占用窗口。
		if currentLogLevel.Load() <= logLevelWarn {
			recordThrottle(key)
		}
		logWarnf("%s failed %d times in a row: %v", label, count, err)
	default:
		logWarnThrottled(key, "%s still failing (%d consecutive failures): %v", label, count, err)
	}
}

// logRecovered 在成功后清除 key 的失败计数。若之前的失败已经升级到 WARN，
// 用一条 INFO 标记恢复；否则保持 DEBUG，避免把一次自动重试成功当成事件。
// 同时清除节流窗口，使下一次故障可以立刻告警，而不是继续等待旧窗口。
func logRecovered(key, label string) {
	failureStates.Lock()
	state, ok := failureStates.states[key]
	if !ok {
		failureStates.Unlock()
		return
	}
	delete(failureStates.states, key)
	failureStates.Unlock()

	resetThrottled(key)
	if state.warned {
		logInfof("%s recovered after %d consecutive failures", label, state.count)
	} else {
		logDebugf("%s recovered after %d consecutive failures", label, state.count)
	}
}

// logFatalf always logs (regardless of level) and exits with status 1.
func logFatalf(format string, args ...any) {
	stderrLogger.Output(2, logLevelNames[logLevelError]+" "+fmt.Sprintf(format, args...))
	os.Exit(1)
}
