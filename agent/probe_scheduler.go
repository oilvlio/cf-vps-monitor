package main

import (
	"context"
	"strings"
	"time"
)

const maxConcurrentProbes = 4

// pingSchedulerLagWarnThreshold 是任务超过采样格多久后提示调度落后。
// 并发已打满时不再无限排队等待，而是让运维看到「探测频率跟不上任务量」。
const pingSchedulerLagWarnThreshold = 30 * time.Second

func probeConcurrencyLimit(taskCount int) int {
	limit := maxConcurrentProbes
	if taskCount > 0 && taskCount < limit {
		limit = taskCount
	}
	if limit < 1 {
		return 1
	}
	return limit
}

type probeRun struct{ cancel context.CancelFunc }

func (s *pingReportState) close() {
	if s == nil {
		return
	}
	s.cancel()
	<-s.probeDone
	s.probeWorkers.Wait()
}

func (s *pingReportState) signalProbeScheduler() {
	if s == nil {
		return
	}
	select {
	case s.probeWake <- struct{}{}:
	default:
	}
}

func (s *pingReportState) runProbeScheduler() {
	defer close(s.probeDone)
	timer := time.NewTimer(time.Hour)
	if !timer.Stop() {
		<-timer.C
	}
	defer timer.Stop()
	for {
		if s.ctx.Err() != nil {
			return
		}
		next := s.launchDueProbes(time.Now())
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		var tick <-chan time.Time
		if !next.IsZero() {
			delay := time.Until(next)
			if delay < time.Millisecond {
				delay = time.Millisecond
			}
			timer.Reset(delay)
			tick = timer.C
		}
		select {
		case <-s.ctx.Done():
			return
		case <-s.probeWake:
		case <-tick:
		}
	}
}

func (s *pingReportState) nextPingLocked() (PingTask, time.Time, bool) {
	var best PingTask
	var due time.Time
	found := false
	for _, task := range s.tasks {
		// Reporting never blocks probes; only avoid overlapping the same task.
		if task.ID <= 0 || s.runningPing[task.ID] != nil {
			continue
		}
		candidate := time.Time{}
		if last, ok := s.scheduler.lastRunByTaskID[task.ID]; ok {
			candidate = last.Add(pingTaskInterval(task))
		}
		if !found || candidate.Before(due) {
			best, due, found = task, candidate, true
		}
	}
	return best, due, found
}

func (s *pingReportState) launchDueProbes(now time.Time) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	limit := probeConcurrencyLimit(len(s.tasks))
	for s.activeProbes < limit && s.ctx.Err() == nil {
		ping, due, hasPing := s.nextPingLocked()
		if !hasPing {
			return time.Time{}
		}
		if due.After(now) {
			return due
		}
		ctx, cancel := context.WithCancel(s.ctx)
		run := &probeRun{cancel: cancel}
		s.activeProbes++
		s.probeWorkers.Add(1)
		s.runningPing[ping.ID] = run
		s.scheduler.lastRunByTaskID[ping.ID] = now
		go s.runPingProbe(ctx, ping, run, now)
	}
	if s.activeProbes >= limit && s.ctx.Err() == nil {
		if ping, due, hasPing := s.nextPingLocked(); hasPing && now.Sub(due) >= pingSchedulerLagWarnThreshold {
			logWarnThrottled("ping-scheduler-lag",
				"[probe] Ping scheduler is behind: task %d overdue by %s with %d/%d probes running",
				ping.ID, now.Sub(due).Round(time.Second), s.activeProbes, limit)
		}
	}
	return time.Time{}
}

// runPingProbe records the actual probe start time; it never replays missed slots.
func (s *pingReportState) runPingProbe(ctx context.Context, task PingTask, run *probeRun, slot time.Time) {
	defer s.probeWorkers.Done()
	defer run.cancel()
	var value float64
	switch strings.ToLower(task.Type) {
	case "icmp":
		value = executeICMPPingWithContext(ctx, task.Target, task.TimeoutMS)
	case "http", "https":
		value = executeHTTPPingWithContext(ctx, task.Target, task.TimeoutMS)
	default:
		value = executeTCPPingWithContext(ctx, task.Target, task.TimeoutMS)
	}
	s.mu.Lock()
	if s.runningPing[task.ID] == run {
		delete(s.runningPing, task.ID)
		if ctx.Err() == nil {
			s.queuePingResultsLocked([]PingResult{{TaskID: task.ID, Value: value, Timestamp: slot.UnixMilli()}})
		}
	}
	s.activeProbes--
	s.mu.Unlock()
	s.signalProbeScheduler()
}
