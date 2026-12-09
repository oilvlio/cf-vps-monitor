package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// Bound memory and request size; no sample survives an attempted upload.
const maxPingResultsPerReport = 50
const maxBufferedPingResultsPerTask = 60
const maxReportsPerEnvelope = 300
const maxReportEnvelopeBytes = 480 * 1024

func reportBatch(reports []Report) ([]Report, int, error) {
	batch, _, count, err := reportBatchWithRaw(reports)
	return batch, count, err
}

func reportBatchWithRaw(reports []Report) ([]Report, [][]byte, int, error) {
	prepared := append([]Report(nil), reports[:min(len(reports), maxReportsPerEnvelope)]...)
	// Count UTF-8 JSON bytes once per sample, including envelope and commas.
	size := len(`{"type":"reports","reports":[]}`)
	raw := make([][]byte, 0, len(prepared))
	count := 0
	for _, report := range prepared {
		encoded, err := json.Marshal(report)
		if err != nil {
			return nil, nil, 0, err
		}
		nextBytes := size + len(encoded)
		if count > 0 {
			nextBytes++
		}
		if nextBytes > maxReportEnvelopeBytes {
			if count == 0 {
				return nil, nil, 0, fmt.Errorf("single report exceeds %d bytes", maxReportEnvelopeBytes)
			}
			break
		}
		raw = append(raw, encoded)
		size, count = nextBytes, count+1
	}
	return prepared[:count], raw, count, nil
}

// appendBounded keeps only the newest max items. Both transports deliberately
// use the same lossy policy: a stalled upload must not grow Agent memory.
func appendBounded[T any](buffer, incoming []T, max int) []T {
	if max <= 0 {
		return nil
	}
	buffer = append(buffer, incoming...)
	if len(buffer) <= max {
		return buffer
	}
	return append([]T(nil), buffer[len(buffer)-max:]...)
}

func samePingProbe(a, b PingTask) bool {
	return strings.EqualFold(a.Type, b.Type) && a.Target == b.Target
}

func (s *pingReportState) invalidateResultsForPolicyLocked(pings []PingTask) {
	pingByID := make(map[int]PingTask, len(pings))
	for _, task := range pings {
		pingByID[task.ID] = task
	}
	for _, old := range s.tasks {
		if next, ok := pingByID[old.ID]; !ok || !samePingProbe(old, next) {
			if running := s.runningPing[old.ID]; running != nil {
				running.cancel()
			}
			delete(s.pendingPing, old.ID)
			delete(s.scheduler.lastRunByTaskID, old.ID)
		}
	}
}

// Buffer only until the next report. Overflow drops the oldest probe result.
func (s *pingReportState) queuePingResultsLocked(results []PingResult) {
	for _, result := range results {
		s.pendingPing[result.TaskID] = appendBounded(s.pendingPing[result.TaskID], []PingResult{result}, maxBufferedPingResultsPerTask)
	}
}

// Each report carries at most one result per task, matching server validation.
// Taking a result consumes it immediately, regardless of the network outcome.
func (s *pingReportState) appendPendingResultsLocked(report *Report) {
	for id, queue := range s.pendingPing {
		if len(report.PingResults) >= maxPingResultsPerReport {
			break
		}
		if len(queue) == 0 {
			delete(s.pendingPing, id)
			continue
		}
		report.PingResults = append(report.PingResults, queue[0])
		if len(queue) == 1 {
			delete(s.pendingPing, id)
		} else {
			s.pendingPing[id] = queue[1:]
		}
	}
}

func (s *pingReportState) appendPendingReports(first Report) []Report {
	reports := []Report{first}
	if s == nil {
		return reports
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for len(s.pendingPing) > 0 && len(reports) < maxReportsPerEnvelope {
		next := first
		next.PingResults = nil
		next.BasicInfo = nil
		s.appendPendingResultsLocked(&next)
		if len(next.PingResults) > 0 {
			reports = append(reports, next)
		}
	}
	clear(s.pendingPing) // Excess results are dropped, never saved for a later retry.
	return reports
}

// A stalled upload schedule may drop old reports; there is no delivery backlog.
func boundReportBuffer(reports []Report) []Report {
	return appendBounded([]Report(nil), reports, maxReportsPerEnvelope)
}

func deliverHTTPReports(reports []Report) error {
	return deliverHTTPReportsContext(context.Background(), reports)
}

func deliverHTTPReportsContext(ctx context.Context, reports []Report) error {
	delivered := false
	for len(reports) > 0 {
		batch, rawItems, count, err := reportBatchWithRaw(reports)
		if err != nil {
			logFailure("http-report-delivery", "[transport] HTTP report delivery", err)
			return err
		}
		if err := sendHTTPReportsWithRaw(ctx, batch, rawItems); err != nil {
			logFailure("http-report-delivery", "[transport] HTTP report delivery", err)
			return err
		}
		delivered = true
		reports = reports[count:]
	}
	if delivered {
		logRecovered("http-report-delivery", "[transport] HTTP report delivery")
	}
	return nil
}
