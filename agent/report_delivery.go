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
	prepared := append([]Report(nil), reports[:min(len(reports), maxReportsPerEnvelope)]...)
	for index := range prepared {
		prepared[index] = currentReportBasicInfo(prepared[index])
	}
	prepared = attachTrafficImport(prepared)
	// Count UTF-8 JSON bytes once per sample, including envelope and commas.
	bytes := len(`{"type":"reports","reports":[]}`)
	count := 0
	for _, report := range prepared {
		encoded, err := json.Marshal(report)
		if err != nil {
			return nil, 0, err
		}
		nextBytes := bytes + len(encoded)
		if count > 0 {
			nextBytes++
		}
		if nextBytes > maxReportEnvelopeBytes {
			if count == 0 {
				return nil, 0, fmt.Errorf("single report exceeds %d bytes", maxReportEnvelopeBytes)
			}
			break
		}
		bytes, count = nextBytes, count+1
	}
	return prepared[:count], count, nil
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
		queue := append(s.pendingPing[result.TaskID], result)
		if len(queue) > maxBufferedPingResultsPerTask {
			queue = append([]PingResult(nil), queue[len(queue)-maxBufferedPingResultsPerTask:]...)
		}
		s.pendingPing[result.TaskID] = queue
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
		next.basicInfoOwner, next.basicInfoRevision = nil, 0
		s.appendPendingResultsLocked(&next)
		if len(next.PingResults) > 0 {
			reports = append(reports, next)
		}
	}
	clear(s.pendingPing) // Excess results are dropped, never saved for a later retry.
	return reports
}

func acknowledgeBasicInfo(reports []Report) {
	for _, report := range reports {
		if owner := report.basicInfoOwner; owner != nil && report.BasicInfo != nil {
			owner.basicInfoMu.Lock()
			if owner.basicInfoRevision == report.basicInfoRevision {
				owner.pendingBasicInfo = nil
			}
			owner.basicInfoMu.Unlock()
		}
	}
}

func currentReportBasicInfo(report Report) Report {
	if owner := report.basicInfoOwner; owner != nil {
		owner.basicInfoMu.Lock()
		if owner.pendingBasicInfo == nil || owner.basicInfoRevision != report.basicInfoRevision {
			report.BasicInfo = nil
			report.basicInfoOwner, report.basicInfoRevision = nil, 0
		}
		owner.basicInfoMu.Unlock()
	}
	return report
}

// A stalled upload schedule may drop old reports; there is no delivery backlog.
func boundReportBuffer(reports []Report) []Report {
	if len(reports) > maxReportsPerEnvelope {
		return append([]Report(nil), reports[len(reports)-maxReportsPerEnvelope:]...)
	}
	return reports
}

func deliverHTTPReports(reports []Report) error {
	return deliverHTTPReportsContext(context.Background(), reports)
}

func deliverHTTPReportsContext(ctx context.Context, reports []Report) error {
	delivered := false
	for len(reports) > 0 {
		batch, count, err := reportBatch(reports)
		if err != nil {
			logFailure("http-report-delivery", "[transport] HTTP report delivery", err)
			return err
		}
		if err := sendHTTPReports(ctx, batch); err != nil {
			logFailure("http-report-delivery", "[transport] HTTP report delivery", err)
			return err
		}
		acknowledgeBasicInfo(batch)
		delivered = true
		reports = reports[count:]
	}
	if delivered {
		logRecovered("http-report-delivery", "[transport] HTTP report delivery")
	}
	return nil
}
