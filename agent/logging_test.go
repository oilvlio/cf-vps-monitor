package main

import (
	"bytes"
	"errors"
	"log"
	"strings"
	"testing"
	"time"
)

func TestParseLogLevel(t *testing.T) {
	for input, want := range map[string]int32{
		"": logLevelInfo, "info": logLevelInfo, " DEBUG ": logLevelDebug,
		"warn": logLevelWarn, "Warning": logLevelWarn, "error": logLevelError,
	} {
		got, err := parseLogLevel(input)
		if err != nil || got != want {
			t.Fatalf("parseLogLevel(%q) = %d, %v; want %d", input, got, err, want)
		}
	}
	if _, err := parseLogLevel("verbose"); err == nil {
		t.Fatal("unknown level must be rejected")
	}
}

func TestLogLevelsFilterAndRoute(t *testing.T) {
	var out, errOut bytes.Buffer
	prevOut, prevErr, prevLevel := stdoutLogger, stderrLogger, currentLogLevel.Load()
	stdoutLogger, stderrLogger = log.New(&out, "", 0), log.New(&errOut, "", 0)
	t.Cleanup(func() { stdoutLogger, stderrLogger = prevOut, prevErr; currentLogLevel.Store(prevLevel) })

	currentLogLevel.Store(logLevelInfo)
	logDebugf("routine %d", 1)
	logInfof("started")
	logWarnf("slow")
	logAt(logLevelError, "broken")
	if got := out.String(); got != "INFO started\n" {
		t.Fatalf("stdout = %q; want only the INFO line", got)
	}
	if got := errOut.String(); got != "WARN slow\nERROR broken\n" {
		t.Fatalf("stderr = %q; want WARN and ERROR lines", got)
	}

	out.Reset()
	currentLogLevel.Store(logLevelDebug)
	logDebugf("routine %d", 2)
	if !strings.Contains(out.String(), "DEBUG routine 2") {
		t.Fatalf("debug level must emit debug lines on stdout, got %q", out.String())
	}

	out.Reset()
	errOut.Reset()
	currentLogLevel.Store(logLevelError)
	logInfof("hidden")
	logWarnf("hidden")
	logAt(logLevelError, "shown")
	if out.Len() != 0 || errOut.String() != "ERROR shown\n" {
		t.Fatalf("error level leaked lines: stdout=%q stderr=%q", out.String(), errOut.String())
	}
}

func TestPolicyLogsOnlyWhenPingConfigurationChanges(t *testing.T) {
	var out bytes.Buffer
	previousLogger, previousLevel := stdoutLogger, currentLogLevel.Load()
	stdoutLogger = log.New(&out, "", 0)
	currentLogLevel.Store(logLevelInfo)
	t.Cleanup(func() { stdoutLogger = previousLogger; currentLogLevel.Store(previousLevel) })

	// No scheduler goroutine is needed to check policy application and logging.
	state := &pingReportState{intervalSec: defaultPingIntervalSec, scheduler: newPingTaskScheduler()}
	policy := agentPolicy{
		PingIntervalSec:   120,
		PingPolicyVersion: "v1",
		PingTasks:         []PingTask{{ID: 1, Type: "tcp", Target: "example.com:443"}},
	}
	check := func(name string, wantLog bool) {
		t.Helper()
		out.Reset()
		state.applyPolicy(policy)
		wantCount := 0
		if wantLog {
			wantCount = 1
		}
		if count := strings.Count(out.String(), "INFO [probe] policy updated:"); count != wantCount {
			t.Fatalf("%s: policy log = %q, want log=%t", name, out.String(), wantLog)
		}
	}

	check("initial tasks", true)
	check("identical refresh", false)
	policy.PingTasks[0].IntervalSec = 120
	policy.PingTasks[0].TimeoutMS = int(normalizePingTimeout(0).Milliseconds())
	check("equivalent normalized tasks", false)
	policy.PingPolicyVersion = "v2"
	check("version change", true)
	policy.PingIntervalSec = 180
	check("interval change", true)
	policy.PingTasks[0].Target = "example.com:80"
	check("task change", true)
	policy.PingTasks = nil
	check("clear tasks", true)
	if !strings.Contains(out.String(), "0 ping task(s)") {
		t.Fatalf("clearing tasks must be visible, got %q", out.String())
	}
	check("repeated empty policy", false)
}

func clearThrottledWarnings() {
	throttledWarnings.Lock()
	throttledWarnings.last = make(map[string]time.Time)
	throttledWarnings.Unlock()
}

func TestThrottledLogsRespectLevelAndRate(t *testing.T) {
	var out, errOut bytes.Buffer
	prevOut, prevErr, prevLevel := stdoutLogger, stderrLogger, currentLogLevel.Load()
	stdoutLogger, stderrLogger = log.New(&out, "", 0), log.New(&errOut, "", 0)
	clearThrottledWarnings()
	t.Cleanup(func() {
		stdoutLogger, stderrLogger = prevOut, prevErr
		currentLogLevel.Store(prevLevel)
		clearThrottledWarnings()
	})

	currentLogLevel.Store(logLevelInfo)
	logWarnThrottled("test-warn", "warn once")
	logWarnThrottled("test-warn", "warn twice")
	logWarnThrottled("test-warn-other", "warn other")
	logErrorThrottled("test-error", "error once")
	logErrorThrottled("test-error", "error twice")

	if got := errOut.String(); got != "WARN warn once\nWARN warn other\nERROR error once\n" {
		t.Fatalf("stderr = %q; want one WARN per key and one ERROR", got)
	}

	// 被级别过滤时不占用节流额度：先 ERROR 级别下尝试 WARN，再回到 INFO 仍应记录。
	out.Reset()
	errOut.Reset()
	clearThrottledWarnings()
	currentLogLevel.Store(logLevelError)
	logWarnThrottled("test-filtered", "should be hidden")
	currentLogLevel.Store(logLevelInfo)
	logWarnThrottled("test-filtered", "should appear")
	if got := errOut.String(); got != "WARN should appear\n" {
		t.Fatalf("filtered throttled warning consumed the window: stderr = %q", got)
	}
	if out.Len() != 0 {
		t.Fatalf("unexpected stdout: %q", out.String())
	}
}

func clearFailureStates() {
	failureStates.Lock()
	failureStates.states = make(map[string]*failureState)
	failureStates.Unlock()
}

func TestFailureEscalationAndRecovery(t *testing.T) {
	var out, errOut bytes.Buffer
	prevOut, prevErr, prevLevel := stdoutLogger, stderrLogger, currentLogLevel.Load()
	stdoutLogger, stderrLogger = log.New(&out, "", 0), log.New(&errOut, "", 0)
	clearThrottledWarnings()
	clearFailureStates()
	t.Cleanup(func() {
		stdoutLogger, stderrLogger = prevOut, prevErr
		currentLogLevel.Store(prevLevel)
		clearThrottledWarnings()
		clearFailureStates()
	})

	currentLogLevel.Store(logLevelDebug)
	boom := errors.New("boom")

	// 阈值之前只记 DEBUG：偶发失败属于例行噪音。
	for i := 1; i < failureWarnThreshold; i++ {
		logFailure("test-op", "[test] op", boom)
	}
	if got, want := out.String(), "DEBUG [test] op failed (1/3): boom\nDEBUG [test] op failed (2/3): boom\n"; got != want {
		t.Fatalf("stdout = %q; want %q", got, want)
	}
	if errOut.Len() != 0 {
		t.Fatalf("failures below the threshold must not reach stderr: %q", errOut.String())
	}

	// 跨过阈值时立刻 WARN 一次（边沿触发）。
	out.Reset()
	logFailure("test-op", "[test] op", boom)
	if got, want := errOut.String(), "WARN [test] op failed 3 times in a row: boom\n"; got != want {
		t.Fatalf("stderr = %q; want %q", got, want)
	}

	// 之后同一条故障按 5 分钟节流，不重复刷屏。
	errOut.Reset()
	logFailure("test-op", "[test] op", boom)
	if errOut.Len() != 0 {
		t.Fatalf("repeated failure must be throttled, got %q", errOut.String())
	}

	// 恢复：清除计数并打一条 INFO（因为此前已升级到 WARN）。
	out.Reset()
	errOut.Reset()
	logRecovered("test-op", "[test] op")
	if got, want := out.String(), "INFO [test] op recovered after 4 consecutive failures\n"; got != want {
		t.Fatalf("stdout = %q; want %q", got, want)
	}
	if errOut.Len() != 0 {
		t.Fatalf("recovery must not write to stderr: %q", errOut.String())
	}

	// 恢复后计数归零：再次失败从 1/3 重新开始，并且可以重新升级。
	out.Reset()
	logFailure("test-op", "[test] op", boom)
	if got := out.String(); !strings.Contains(got, "DEBUG [test] op failed (1/3): boom") {
		t.Fatalf("failure count was not reset after recovery: %q", got)
	}
	if _, exists := failureStates.states["test-op"]; !exists {
		t.Fatal("failure state must be recreated after a new failure")
	}
}

func TestFailureWarningNotThrottledByFilteredLevel(t *testing.T) {
	var out, errOut bytes.Buffer
	prevOut, prevErr, prevLevel := stdoutLogger, stderrLogger, currentLogLevel.Load()
	stdoutLogger, stderrLogger = log.New(&out, "", 0), log.New(&errOut, "", 0)
	clearThrottledWarnings()
	clearFailureStates()
	t.Cleanup(func() {
		stdoutLogger, stderrLogger = prevOut, prevErr
		currentLogLevel.Store(prevLevel)
		clearThrottledWarnings()
		clearFailureStates()
	})

	boom := errors.New("boom")
	out.Reset()
	currentLogLevel.Store(logLevelError)
	for i := 0; i < failureWarnThreshold; i++ {
		logFailure("test-filtered-failure", "[test] op", boom)
	}
	if out.Len() != 0 || errOut.Len() != 0 {
		t.Fatalf("filtered failures leaked: stdout=%q stderr=%q", out.String(), errOut.String())
	}

	// 级别放宽后，持续失败应立即可见，而不是继续等待被过滤时占用的节流窗口。
	currentLogLevel.Store(logLevelInfo)
	logFailure("test-filtered-failure", "[test] op", boom)
	if got := errOut.String(); !strings.Contains(got, "still failing (4 consecutive failures)") {
		t.Fatalf("persistent failure must warn immediately after the level widens, got %q", got)
	}
}

func TestRecoveredBelowThresholdStaysDebug(t *testing.T) {
	var out bytes.Buffer
	prevOut, prevLevel := stdoutLogger, currentLogLevel.Load()
	stdoutLogger = log.New(&out, "", 0)
	currentLogLevel.Store(logLevelDebug)
	clearFailureStates()
	t.Cleanup(func() {
		stdoutLogger = prevOut
		currentLogLevel.Store(prevLevel)
		clearFailureStates()
	})

	logFailure("test-flaky", "[test] flaky", errors.New("blip"))
	out.Reset()
	logRecovered("test-flaky", "[test] flaky")
	if got := out.String(); !strings.Contains(got, "DEBUG [test] flaky recovered after 1 consecutive failures") {
		t.Fatalf("self-healed failure must stay at DEBUG, got %q", got)
	}
	if strings.Contains(out.String(), "INFO") {
		t.Fatalf("self-healed failure must not be reported as an INFO recovery: %q", out.String())
	}
}
