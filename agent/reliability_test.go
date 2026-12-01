package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/shirou/gopsutil/v4/disk"
)

func TestDiskUsageTimeoutBoundsBlockedMount(t *testing.T) {
	previous := readDiskUsage
	release := make(chan struct{})
	finished := make(chan struct{})
	readDiskUsage = func(context.Context, string) (*disk.UsageStat, error) {
		defer close(finished)
		<-release
		return &disk.UsageStat{Total: 100}, nil
	}
	defer func() { close(release); <-finished; readDiskUsage = previous }()
	started := time.Now()
	if usage, err := boundedDiskUsage("/blocked"); usage != nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("usage=%v err=%v", usage, err)
	}
	if time.Since(started) > 4*time.Second {
		t.Fatal("statfs exceeded timeout")
	}
	started = time.Now()
	if _, err := boundedDiskUsage("/blocked"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if time.Since(started) > time.Second {
		t.Fatal("the same blocked mount spawned or waited for another worker")
	}
}

func TestDiskUsageHungMountDoesNotBlockHealthyMount(t *testing.T) {
	previous := readDiskUsage
	release := make(chan struct{})
	entered := make(chan struct{})
	readDiskUsage = func(_ context.Context, name string) (*disk.UsageStat, error) {
		if name == "/hung" {
			close(entered)
			<-release
			return &disk.UsageStat{Total: 1}, nil
		}
		return &disk.UsageStat{Total: 200, Used: 50}, nil
	}
	defer func() { readDiskUsage = previous }()
	hungDone := make(chan struct{})
	go func() {
		defer close(hungDone)
		_, _ = boundedDiskUsage("/hung")
	}()
	<-entered
	started := time.Now()
	usage, err := boundedDiskUsage("/healthy")
	if err != nil || usage == nil || usage.Total != 200 {
		t.Fatalf("usage=%v err=%v", usage, err)
	}
	if time.Since(started) > time.Second {
		t.Fatal("a hung mount delayed an independent mount")
	}
	close(release)
	<-hungDone
}

func TestDiskExclusionUsesPathBoundary(t *testing.T) {
	for _, mount := range []string{"/tmp-data", "/device", "/runtime", "/var/lib/docker-data"} {
		if !isKomariPhysicalDisk(disk.PartitionStat{Mountpoint: mount, Device: "/dev/sda1", Fstype: "ext4"}) {
			t.Fatalf("excluded unrelated path %s", mount)
		}
	}
	for _, mount := range []string{
		"/var/lib/docker/overlay2", "/etc/hosts", "/etc/hostname", "/etc/host", "/etc/resolv.conf",
	} {
		if isKomariPhysicalDisk(disk.PartitionStat{Mountpoint: mount, Device: "/dev/sda1", Fstype: "ext4"}) {
			t.Fatalf("included excluded mount %s", mount)
		}
	}
}

func TestReportBatchUsesEncodedBytes(t *testing.T) {
	reports := make([]Report, 20)
	for i := range reports {
		reports[i].BasicInfo = &BasicInfo{OS: strings.Repeat("中", 20000)}
	}
	for len(reports) > 0 {
		batch, count, err := reportBatch(nil, reports)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(reportsEnvelope{Type: "reports", Reports: batch})
		if err != nil || count == 0 || len(encoded) > maxReportEnvelopeBytes {
			t.Fatalf("invalid batch count=%d bytes=%d err=%v", count, len(encoded), err)
		}
		if count == len(reports) && len(reports) == 20 {
			t.Fatal("large reports were not split")
		}
		reports = reports[count:]
	}
}

func TestPendingReportsBoundPreservesLatestAndReleasesResults(t *testing.T) {
	s := &pingReportState{pendingPing: map[int][]*queuedPingResult{1: {{sequence: 1, leased: true}}}}
	reports := make([]Report, maxPendingReports+1)
	reports[0] = Report{PingResults: []PingResult{{TaskID: 1}}, pingResultSeqs: []uint64{1}}
	reports[len(reports)-1].CPU = 42
	bounded := s.boundPendingReports(reports)
	if len(bounded) != maxPendingReports || bounded[len(bounded)-1].CPU != 42 || s.pendingPing[1][0].leased {
		t.Fatal("pending queue bound lost latest sample or probe lease")
	}
}
