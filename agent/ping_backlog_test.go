package main

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"testing"
	"time"
)

func backlogState(t *testing.T) *pingReportState {
	t.Helper()
	state := newPingReportState()
	t.Cleanup(state.close)
	return state
}

func queueResults(state *pingReportState, taskID int, stamps ...int64) {
	state.mu.Lock()
	defer state.mu.Unlock()
	for _, stamp := range stamps {
		state.queuePingResultsLocked([]PingResult{{TaskID: taskID, Value: float64(stamp), Timestamp: stamp}})
	}
}

func TestPingBacklogDrainsIntoNextReportWithoutAcknowledgement(t *testing.T) {
	state := backlogState(t)
	queueResults(state, 1, 1000, 2000, 3000)
	queueResults(state, 2, 1000, 2000)

	first := Report{Timestamp: 5000}
	state.appendDueResults(&first, time.Now())
	reports := state.appendPendingReports(first)
	if len(reports) != 1 {
		t.Fatalf("expected all 5 results packed into 1 report, got %d", len(reports))
	}
	if len(reports[0].PingResults) != 5 {
		t.Fatalf("report has %d results, want 5", len(reports[0].PingResults))
	}
	gotByTask := map[int][]int64{}
	for _, result := range reports[0].PingResults {
		gotByTask[result.TaskID] = append(gotByTask[result.TaskID], result.Timestamp)
	}
	wantByTask := map[int][]int64{1: {1000, 2000, 3000}, 2: {1000, 2000}}
	for taskID, want := range wantByTask {
		got := gotByTask[taskID]
		if len(got) != len(want) {
			t.Fatalf("task %d has %d results, want %d", taskID, len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("task %d result %d has timestamp %d, want %d", taskID, i, got[i], want[i])
			}
		}
	}

	state.mu.Lock()
	left := len(state.pendingPing)
	state.mu.Unlock()
	if left != 0 {
		t.Fatalf("%d tasks remain after taking the batch", left)
	}
	next := Report{Timestamp: 6000}
	state.appendDueResults(&next, time.Now())
	if len(next.PingResults) != 0 {
		t.Fatal("old samples were replayed")
	}
}

func TestPingBacklogDropsOldestWhenFull(t *testing.T) {
	previousLog := log.Writer()
	log.SetOutput(io.Discard)
	t.Cleanup(func() { log.SetOutput(previousLog) })
	state := backlogState(t)
	for stamp := int64(1); stamp <= maxBufferedPingResultsPerTask+5; stamp++ {
		queueResults(state, 1, stamp)
	}
	state.mu.Lock()
	queue := state.pendingPing[1]
	state.mu.Unlock()
	if len(queue) != maxBufferedPingResultsPerTask {
		t.Fatalf("backlog holds %d results, want %d", len(queue), maxBufferedPingResultsPerTask)
	}
	if queue[0].Timestamp != 6 || queue[len(queue)-1].Timestamp != maxBufferedPingResultsPerTask+5 {
		t.Fatalf("wrong results kept: first=%d last=%d", queue[0].Timestamp, queue[len(queue)-1].Timestamp)
	}
}

func TestPingBatchOverflowDropsWithoutCreatingLaterWork(t *testing.T) {
	state := backlogState(t)
	state.mu.Lock()
	for id := 1; id <= 300; id++ {
		for stamp := int64(1); stamp <= 60; stamp++ {
			state.queuePingResultsLocked([]PingResult{{TaskID: id, Timestamp: stamp}})
		}
	}
	state.mu.Unlock()
	first := Report{}
	state.appendDueResults(&first, time.Now())
	reports := state.appendPendingReports(first)
	if len(reports) != maxReportsPerEnvelope {
		t.Fatalf("unbounded batch: %d", len(reports))
	}
	for _, report := range reports {
		if len(report.PingResults) > maxPingResultsPerReport {
			t.Fatal("oversize report")
		}
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	if len(state.pendingPing) != 0 {
		t.Fatal("overflow retained for future upload")
	}
}

func TestPingProbeContinuesBetweenReports(t *testing.T) {
	previousResolver, previousLog := resolvePublicIPsForPing, log.Writer()
	resolvePublicIPsForPing = func(context.Context, string) ([]net.IP, error) { return nil, errors.New("synthetic probe failure") }
	log.SetOutput(io.Discard)
	t.Cleanup(func() { resolvePublicIPsForPing = previousResolver; log.SetOutput(previousLog) })
	state := backlogState(t)
	state.applyPolicy(agentPolicy{PingTasks: []PingTask{{ID: 1, Type: "tcp", Target: "fixture.invalid:443", IntervalSec: 1}}, PingIntervalSec: 1})

	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		state.mu.Lock()
		count := len(state.pendingPing[1])
		state.mu.Unlock()
		if count >= 3 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	state.mu.Lock()
	queue := append([]PingResult(nil), state.pendingPing[1]...)
	state.mu.Unlock()
	if len(queue) < 3 {
		t.Fatalf("only %d results were probed without any acknowledgement", len(queue))
	}
	for index := 1; index < len(queue); index++ {
		gap := queue[index].Timestamp - queue[index-1].Timestamp
		if gap < 950 || gap > 1500 {
			t.Fatalf("probe spacing %dms does not follow the 1s interval", gap)
		}
	}
}
