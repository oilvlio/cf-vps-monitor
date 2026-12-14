package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestAUD30EveryTaskFitsInBoundedResultReports(t *testing.T) {
	previousResolver, previousLog := resolvePublicIPsForPing, log.Writer()
	resolvePublicIPsForPing = func(context.Context, string) ([]net.IP, error) { return nil, errors.New("synthetic probe failure") }
	log.SetOutput(io.Discard)
	t.Cleanup(func() { resolvePublicIPsForPing = previousResolver; log.SetOutput(previousLog) })
	for _, count := range []int{50, 51, 100, 1000} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			state := newPingReportState()
			t.Cleanup(func() {
				if closer, ok := any(state).(interface{ close() }); ok {
					closer.close()
				}
			})
			tasks := make([]PingTask, count)
			for index := range tasks {
				tasks[index] = PingTask{ID: index + 1, Type: "tcp", Target: "fixture.invalid:443", IntervalSec: 120}
			}
			state.applyPolicy(agentPolicy{PingTasks: tasks, PingIntervalSec: 120})
			seen := make(map[int]bool)
			deadline := time.Now().Add(5 * time.Second)
			for len(seen) < count && time.Now().Before(deadline) {
				report := Report{}
				state.appendDueResults(&report, time.Now())
				if len(report.PingResults) > 50 {
					t.Fatalf("report contains %d ping results; the receiver accepts at most 50", len(report.PingResults))
				}
				for _, result := range report.PingResults {
					if result.TaskID < 1 || result.TaskID > count || seen[result.TaskID] {
						t.Fatalf("unexpected/duplicate task %d", result.TaskID)
					}
					seen[result.TaskID] = true
				}
				if len(report.PingResults) == 0 {
					time.Sleep(time.Millisecond)
				}
			}
			if len(seen) != count {
				t.Fatalf("only %d of %d task results were delivered", len(seen), count)
			}
		})
	}
}

func quietProbeFixture(t *testing.T, count int) (*pingReportState, *atomic.Int32) {
	t.Helper()
	previousResolver, previousLog := resolvePublicIPsForPing, log.Writer()
	calls := &atomic.Int32{}
	resolvePublicIPsForPing = func(context.Context, string) ([]net.IP, error) {
		calls.Add(1)
		return nil, errors.New("synthetic probe failure")
	}
	log.SetOutput(io.Discard)
	t.Cleanup(func() { resolvePublicIPsForPing = previousResolver; log.SetOutput(previousLog) })
	state := newPingReportState()
	t.Cleanup(func() {
		if closer, ok := any(state).(interface{ close() }); ok {
			closer.close()
		}
	})
	tasks := make([]PingTask, count)
	for index := range tasks {
		tasks[index] = PingTask{ID: index + 1, Type: "tcp", Target: "fixture.invalid:443", IntervalSec: 120}
	}
	state.applyPolicy(agentPolicy{PingTasks: tasks, PingIntervalSec: 120})
	return state, calls
}

func completedProbeReports(t *testing.T, state *pingReportState, count int) []Report {
	t.Helper()
	var reports []Report
	collected := 0
	stamp := time.Now().UnixMilli()
	deadline := time.Now().Add(5 * time.Second)
	for collected < count && time.Now().Before(deadline) {
		first := Report{Timestamp: stamp, Version: "fixture", ReportInterval: 3}
		state.appendDueResults(&first, time.Now())
		for _, report := range state.appendPendingReports(first) {
			if len(report.PingResults) > 0 {
				reports = append(reports, report)
				collected += len(report.PingResults)
			}
		}
		if collected < count {
			time.Sleep(time.Millisecond)
		}
	}
	if collected != count {
		t.Fatalf("received %d of %d probe results", collected, count)
	}
	return reports
}

func decodeWireReports(raw []byte) ([]Report, error) {
	var envelope struct {
		Data    *Report  `json:"data"`
		Reports []Report `json:"reports"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	if envelope.Reports != nil {
		return envelope.Reports, nil
	}
	if envelope.Data != nil {
		return []Report{*envelope.Data}, nil
	}
	var report Report
	if err := json.Unmarshal(raw, &report); err != nil {
		return nil, err
	}
	return []Report{report}, nil
}

func TestHTTPFailedPingBatchIsNotReplayed(t *testing.T) {
	for _, failure := range []string{"status", "negative", "invalid"} {
		t.Run(failure, func(t *testing.T) {
			state, calls := quietProbeFixture(t, 51)
			reports := completedProbeReports(t, state, 51)
			var received [][]Report
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
				raw, _ := io.ReadAll(request.Body)
				batch, err := decodeWireReports(raw)
				if err != nil {
					t.Error(err)
				}
				received = append(received, batch)
				if len(received) == 1 {
					switch failure {
					case "status":
						w.WriteHeader(503)
					case "negative":
						_, _ = io.WriteString(w, `{"success":false}`)
					case "invalid":
						_, _ = io.WriteString(w, `{`)
					}
					return
				}
				_, _ = io.WriteString(w, `{"success":true}`)
			}))
			defer server.Close()
			oldURL, oldToken := serverURL, token
			serverURL, token = server.URL, "fixture-token"
			defer func() { serverURL, token = oldURL, oldToken }()
			if err := deliverHTTPReportsContext(context.Background(), reports); err == nil {
				t.Fatal("expected HTTP failure")
			}
			state.mu.Lock()
			retained := len(state.pendingPing)
			state.mu.Unlock()
			if retained != 0 {
				t.Fatalf("failed samples retained: %d", retained)
			}
			preparer := &reportPreparer{lastBasicInfoAt: time.Now(), collect: func(interval int) Report {
				return Report{Timestamp: time.Now().UnixMilli(), ReportInterval: interval}
			}}
			fresh := prepareReportsWithPing(preparer, state, 3*time.Second)
			if err := deliverHTTPReportsContext(context.Background(), fresh); err != nil {
				t.Fatal(err)
			}
			if len(received) != 2 {
				t.Fatalf("unexpected attempts: %d", len(received))
			}
			for _, report := range received[1] {
				if len(report.PingResults) != 0 {
					t.Fatal("failed Ping results replayed on next HTTP upload")
				}
			}
			if calls.Load() != 51 {
				t.Fatalf("unexpected probe count: %d", calls.Load())
			}
		})
	}
}

func TestAUD23SlowProbesDoNotBlockReportsAndUseBoundedConcurrency(t *testing.T) {
	previousResolver, previousLog := resolvePublicIPsForPing, log.Writer()
	var active, maximum atomic.Int32
	resolvePublicIPsForPing = func(context.Context, string) ([]net.IP, error) {
		count := active.Add(1)
		for prior := maximum.Load(); count > prior && !maximum.CompareAndSwap(prior, count); prior = maximum.Load() {
		}
		defer active.Add(-1)
		time.Sleep(50 * time.Millisecond)
		return nil, context.DeadlineExceeded
	}
	log.SetOutput(io.Discard)
	t.Cleanup(func() { resolvePublicIPsForPing = previousResolver; log.SetOutput(previousLog) })
	state := newPingReportState()
	t.Cleanup(func() {
		if closer, ok := any(state).(interface{ close() }); ok {
			closer.close()
		}
	})
	tasks := make([]PingTask, 20)
	for index := range tasks {
		tasks[index] = PingTask{ID: index + 1, Type: "tcp", Target: "fixture.invalid:443", IntervalSec: 120}
	}
	state.applyPolicy(agentPolicy{PingTasks: tasks})
	first := Report{}
	started := time.Now()
	state.appendDueResults(&first, time.Now())
	if elapsed := time.Since(started); elapsed > 100*time.Millisecond {
		t.Fatalf("report waited for probe batch: %s", elapsed)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		state.mu.Lock()
		count := len(state.pendingPing)
		state.mu.Unlock()
		if count == 20 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d probes completed", count)
		}
		time.Sleep(time.Millisecond)
	}
	if max := maximum.Load(); max < 2 || max > 4 {
		t.Fatalf("probe concurrency = %d, want 2..4", max)
	}
	last := Report{}
	state.appendDueResults(&last, time.Now())
	if len(first.PingResults)+len(last.PingResults) != 20 {
		t.Fatal("completed ping results were lost")
	}
}

func TestAUD23CommandCancellationStopsActualChild(t *testing.T) {
	if os.Getenv("CF_AUD23_COMMAND_CHILD") == "1" {
		time.Sleep(5 * time.Second)
		return
	}
	t.Setenv("CF_AUD23_COMMAND_CHILD", "1")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err := runBoundedCommand(ctx, 3*time.Second, os.Args[0], "-test.run=^TestAUD23CommandCancellationStopsActualChild$")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("child was not cancelled: %v", err)
	}
	if elapsed := time.Since(started); elapsed > 700*time.Millisecond {
		t.Fatalf("cancelled child still blocked caller: %s", elapsed)
	}
}

func TestAUD23PolicyChangeCancelsOldProbeBeforeStartingReplacement(t *testing.T) {
	previous := resolvePublicIPsForPing
	oldStarted, oldStopped, newStarted := make(chan struct{}), make(chan struct{}), make(chan struct{})
	newRelease := make(chan struct{})
	var overlap atomic.Bool
	resolvePublicIPsForPing = func(ctx context.Context, host string) ([]net.IP, error) {
		if host == "old.invalid" {
			close(oldStarted)
			<-ctx.Done()
			close(oldStopped)
			return nil, ctx.Err()
		}
		select {
		case <-oldStopped:
		default:
			overlap.Store(true)
		}
		close(newStarted)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-newRelease:
			return nil, errors.New("synthetic new result")
		}
	}
	t.Cleanup(func() { resolvePublicIPsForPing = previous })
	state := newPingReportState()
	t.Cleanup(state.close)
	state.applyPolicy(agentPolicy{PingTasks: []PingTask{{ID: 1, Type: "tcp", Target: "old.invalid:443", IntervalSec: 120}}})
	select {
	case <-oldStarted:
	case <-time.After(time.Second):
		t.Fatal("old task did not start")
	}
	state.applyPolicy(agentPolicy{PingTasks: []PingTask{{ID: 1, Type: "tcp", Target: "new.invalid:443", IntervalSec: 120}}})
	select {
	case <-newStarted:
	case <-time.After(time.Second):
		t.Fatal("replacement was not scheduled after cancellation")
	}
	if overlap.Load() {
		t.Fatal("two generations of the same task overlapped")
	}
	report := Report{}
	state.appendDueResults(&report, time.Now())
	if len(report.PingResults) != 0 {
		t.Fatal("cancelled old target leaked a result")
	}
	close(newRelease)
	completedProbeReports(t, state, 1)
}

func TestAUD23BasicReportsContinueWhileTwentyProbesTimeOut(t *testing.T) {
	previous := resolvePublicIPsForPing
	var active, completed atomic.Int32
	resolvePublicIPsForPing = func(ctx context.Context, _ string) ([]net.IP, error) {
		active.Add(1)
		defer active.Add(-1)
		<-ctx.Done()
		completed.Add(1)
		return nil, ctx.Err()
	}
	t.Cleanup(func() { resolvePublicIPsForPing = previous })
	state := newPingReportState()
	t.Cleanup(state.close)
	tasks := make([]PingTask, 20)
	for index := range tasks {
		// Keep launching new waves after each 3s resolution timeout so the
		// next basic report is guaranteed to overlap running probes.
		tasks[index] = PingTask{ID: index + 1, Type: "tcp", Target: "fixture.invalid:443", IntervalSec: 1}
	}
	state.applyPolicy(agentPolicy{PingTasks: tasks})
	reportsSeen := make(chan int64, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		peer, err := (&websocket.Upgrader{}).Upgrade(w, request, nil)
		if err != nil {
			return
		}
		defer peer.Close()
		for {
			_, raw, err := peer.ReadMessage()
			if err != nil {
				return
			}
			reports, err := decodeWireReports(raw)
			if err != nil {
				return
			}
			if len(reports) > 0 {
				reportsSeen <- reports[len(reports)-1].Timestamp
			}
			if err := peer.WriteJSON(serverMessage{Type: "ack"}); err != nil {
				return
			}
		}
	}))
	defer server.Close()
	endpoint, _ := webSocketEndpoint(server.URL, "fixture")
	conn, err := connectWebSocket(endpoint, "fixture")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	preparer := &reportPreparer{lastBasicInfoAt: time.Now(), collect: func(interval int) Report {
		return Report{CPU: 42, Timestamp: time.Now().UnixMilli(), ReportInterval: interval, Version: "fixture"}
	}}
	go func() {
		done <- runWebSocketSession(context.Background(), conn, preparer, state, 2*time.Second, time.Second)
	}()
	defer func() {
		conn.Close()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("report session failed to stop")
		}
	}()
	var first, second int64
	select {
	case first = <-reportsSeen:
	case <-time.After(time.Second):
		t.Fatal("initial basic report was blocked")
	}
	select {
	case second = <-reportsSeen:
	case <-time.After(4 * time.Second):
		t.Fatal("next basic report waited for all twenty timeouts")
	}
	if second <= first {
		t.Fatal("report samples did not advance")
	}
	if completed.Load() >= 20 || active.Load() == 0 {
		t.Fatal("probe fixture was no longer running during the next basic report")
	}
}

func basicInfoDeliveryFixture(t *testing.T) (*reportPreparer, *pingReportState) {
	t.Helper()
	publicIPCache.Lock()
	old4, old6 := publicIPCache.v4, publicIPCache.v6
	exp := time.Now().Add(time.Hour)
	publicIPCache.v4 = publicIPStackCache{ip: "192.0.2.10", ok: true, expiresAt: exp}
	publicIPCache.v6 = publicIPStackCache{ip: "2001:db8::10", ok: true, expiresAt: exp}
	publicIPCache.Unlock()
	oldName := clientName
	clientName = "synthetic-basic-info"
	gpuDetailsMu.Lock()
	oldGPU := globalGPUDetails
	gpuDetailsMu.Unlock()
	t.Cleanup(func() {
		publicIPCache.Lock()
		publicIPCache.v4, publicIPCache.v6 = old4, old6
		publicIPCache.Unlock()
		clientName = oldName
		gpuDetailsMu.Lock()
		globalGPUDetails = oldGPU
		gpuDetailsMu.Unlock()
	})
	var samples int64
	preparer := &reportPreparer{collect: func(seconds int) Report {
		samples++
		return Report{CPU: 12, Timestamp: 1800000000000 + samples*3000, ReportInterval: seconds}
	}}
	state := newPingReportState()
	t.Cleanup(state.close)
	return preparer, state
}

func TestBasicInfoAttachesOnlyAtRefreshWithoutAcknowledgement(t *testing.T) {
	preparer, state := basicInfoDeliveryFixture(t)
	first := prepareReportsWithPing(preparer, state, 3*time.Second)
	if first[0].BasicInfo == nil {
		t.Fatal("fixture did not collect initial basic info")
	}
	// A failed delivery is not retained; the next refresh provides another copy.
	if next := prepareReportsWithPing(preparer, state, 3*time.Second); next[0].BasicInfo != nil {
		t.Fatal("basic info was retained after delivery without a refresh")
	}
	preparer.lastBasicInfoAt = time.Now().Add(-basicInfoRefreshInterval)
	clientName = "synthetic-refreshed-info"
	refreshed := prepareReportsWithPing(preparer, state, 3*time.Second)
	if refreshed[0].BasicInfo == nil || refreshed[0].BasicInfo.Name != "synthetic-refreshed-info" {
		t.Fatal("refresh did not attach the latest basic info")
	}
	if after := prepareReportsWithPing(preparer, state, 3*time.Second); after[0].BasicInfo != nil {
		t.Fatal("basic info was repeated after the refresh")
	}
}

func newAlignmentState(t *testing.T) *pingReportState {
	t.Helper()
	previousResolver, previousLog := resolvePublicIPsForPing, log.Writer()
	resolvePublicIPsForPing = func(context.Context, string) ([]net.IP, error) { return nil, errors.New("synthetic probe failure") }
	log.SetOutput(io.Discard)
	t.Cleanup(func() { resolvePublicIPsForPing = previousResolver; log.SetOutput(previousLog) })
	state := newPingReportState()
	t.Cleanup(state.close)
	return state
}

func waitForPendingResult(t *testing.T, state *pingReportState, taskID int) PingResult {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		state.mu.Lock()
		queue := state.pendingPing[taskID]
		var result PingResult
		if len(queue) > 0 {
			result = queue[0]
		}
		state.mu.Unlock()
		if len(queue) > 0 {
			return result
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("task %d produced no result", taskID)
	return PingResult{}
}

// Probe timestamps are actual start times, without a token-derived grid.
func TestPingResultsKeepActualProbeTimes(t *testing.T) {
	state := newAlignmentState(t)
	const intervalSec = 3600 // 整点网格：两次下发之间几乎不可能跨格，测试不会因时刻而抖动
	task := func(id int) PingTask {
		return PingTask{ID: id, Type: "tcp", Target: "fixture.invalid:443", IntervalSec: intervalSec}
	}
	state.applyPolicy(agentPolicy{PingTasks: []PingTask{task(1)}})
	first := waitForPendingResult(t, state, 1)
	time.Sleep(250 * time.Millisecond)
	state.applyPolicy(agentPolicy{PingTasks: []PingTask{task(1), task(2)}})
	second := waitForPendingResult(t, state, 2)

	if second.Timestamp-first.Timestamp < 200 {
		t.Fatalf("probe times were snapped to a shared grid: %d, %d", first.Timestamp, second.Timestamp)
	}

	// Each task schedules its next probe from its own actual start time.
	state.mu.Lock()
	defer state.mu.Unlock()
	if last := state.scheduler.lastRunByTaskID[2]; last.UnixMilli() != second.Timestamp {
		t.Fatalf("scheduler remembers %d, result stamped %d", last.UnixMilli(), second.Timestamp)
	}
	state.runningPing = map[int]*probeRun{}
	_, due, ok := state.nextPingLocked()
	if !ok || due.UnixMilli() != first.Timestamp+intervalSec*1000 {
		t.Fatalf("next due = %v, want one interval after the slot (%d)", due, first.Timestamp+intervalSec*1000)
	}
}

func TestPublicIPProbePolicySwitch(t *testing.T) {
	publicIPPolicyState.Lock()
	oldMode := publicIPPolicyState.probeMode
	publicIPPolicyState.Unlock()
	publicIPCache.Lock()
	old4, old6 := publicIPCache.v4, publicIPCache.v6
	publicIPCache.Unlock()
	t.Cleanup(func() {
		publicIPPolicyState.Lock()
		publicIPPolicyState.probeMode = oldMode
		publicIPPolicyState.Unlock()
		publicIPCache.Lock()
		publicIPCache.v4, publicIPCache.v6 = old4, old6
		publicIPCache.Unlock()
	})

	preparer := &reportPreparer{lastBasicInfoAt: time.Now()}
	if !applyAgentPolicyMeta(agentPolicy{PublicIPProbe: true}, preparer) {
		t.Fatal("expected auto -> on transition to report enabled")
	}
	mode, _, _, _, _ := currentPublicIPConfig()
	if mode != "on" {
		t.Fatalf("probeMode = %q, want on", mode)
	}
	if !preparer.lastBasicInfoAt.IsZero() {
		t.Fatal("expected lastBasicInfoAt to reset on transition to on")
	}
	if applyAgentPolicyMeta(agentPolicy{PublicIPProbe: true}, preparer) {
		t.Fatal("expected steady on -> on not to trigger transition")
	}

	publicIPCache.Lock()
	exp := time.Now().Add(time.Hour)
	publicIPCache.v4 = publicIPStackCache{ip: "192.0.2.99", ok: true, expiresAt: exp}
	publicIPCache.v6 = publicIPStackCache{ip: "2001:db8::99", ok: true, expiresAt: exp}
	publicIPCache.Unlock()
	if applyAgentPolicyMeta(agentPolicy{
		PublicIP: &struct {
			Probe       string   `json:"probe,omitempty"`
			OkTTLSec    int      `json:"ok_ttl_sec,omitempty"`
			RetryTTLSec int      `json:"retry_ttl_sec,omitempty"`
			V4URLs      []string `json:"v4_urls,omitempty"`
			V6URLs      []string `json:"v6_urls,omitempty"`
		}{Probe: "off"},
	}, preparer) {
		t.Fatal("expected on -> off transition not to trigger immediate probe")
	}
	mode, _, _, _, _ = currentPublicIPConfig()
	if mode != "off" {
		t.Fatalf("probeMode = %q, want off", mode)
	}
	publicIPCache.Lock()
	defer publicIPCache.Unlock()
	if publicIPCache.v4.ip != "" || publicIPCache.v6.ip != "" || !publicIPCache.v4.expiresAt.IsZero() || !publicIPCache.v6.expiresAt.IsZero() {
		t.Fatal("expected publicIPCache to be cleared when disabled")
	}
}
