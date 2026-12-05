package main

import (
	"math"
	"testing"
	"time"
)

func resetCPUSampleForTest(t *testing.T) {
	t.Helper()
	stopCPUSampler()
	t.Cleanup(func() {
		stopCPUSampler()
		cpuSampleBits.Store(0)
		cpuSampleAt.Store(0)
	})
}

func TestCachedCPUPercentRejectsStaleSamples(t *testing.T) {
	resetCPUSampleForTest(t)
	now := time.Now()
	cpuSampleBits.Store(math.Float64bits(37.5))
	cpuSampleAt.Store(now.Add(-time.Second).UnixNano())
	cpuSampleReady.Store(true)

	if value, ok := cachedCPUPercent(now); !ok || value != 37.5 {
		t.Fatalf("fresh sample = (%v, %v), want (37.5, true)", value, ok)
	}

	cpuSampleAt.Store(now.Add(-cpuSampleStaleAfter - time.Millisecond).UnixNano())
	if value, ok := cachedCPUPercent(now); ok {
		t.Fatalf("stale sample = (%v, %v), want unavailable", value, ok)
	}
}

func TestCPUSamplerStopsAndRestarts(t *testing.T) {
	resetCPUSampleForTest(t)

	startCPUSampler()
	deadline := time.Now().Add(cpuSampleWindow + 2*cpuSampleInterval + time.Second)
	for !cpuSampleReady.Load() && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	if !cpuSampleReady.Load() {
		t.Fatal("background sampler did not produce a sample")
	}

	stopCPUSampler()
	if cpuSampleReady.Load() {
		t.Fatal("stopCPUSampler left a ready sample behind")
	}

	// A stopped sampler must be restartable (the old sync.Once implementation
	// silently refused to start again).
	startCPUSampler()
	stopCPUSampler()
}
