package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestNvidiaUnavailableFieldsAreNullNotZero(t *testing.T) {
	names, gpus := parseNvidiaGPUOutput("0, NVIDIA vGPU, [N/A], [N/A], [N/A], [N/A]\n1, RTX 4090, 24564, 1024, 0, 41\n")
	if len(names) != 2 || len(gpus) != 2 {
		t.Fatalf("a card with unavailable fields must not be dropped: names=%v gpus=%v", names, gpus)
	}
	virtual, real := gpus[0], gpus[1]
	if virtual.MemTotal != nil || virtual.MemUsed != nil || virtual.Utilization != nil || virtual.Temperature != nil {
		t.Fatalf("unavailable fields must stay nil, got %+v", virtual)
	}
	if real.Utilization == nil || *real.Utilization != 0 {
		t.Fatalf("a measured zero utilization must survive, got %+v", real.Utilization)
	}
	if real.MemTotal == nil || *real.MemTotal != 24564*1024*1024 || real.Temperature == nil || *real.Temperature != 41 {
		t.Fatalf("measured fields must be kept, got %+v", real)
	}
	encoded, err := json.Marshal(virtual)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"mem_total", "mem_used", "utilization", "temperature"} {
		if value, present := decoded[key]; !present || value != nil {
			t.Fatalf("%s must be an explicit null, got %v (present=%v)", key, value, present)
		}
	}
}

func TestAverageGPUUtilizationIgnoresUnknownCards(t *testing.T) {
	forty, sixty := 40.0, 60.0
	if average, ok := averageGPUUtilization([]GPUInfo{{Utilization: &forty}, {}, {Utilization: &sixty}}); !ok || average != 50 {
		t.Fatalf("unknown cards must not drag the average toward zero, got %v %v", average, ok)
	}
	if _, ok := averageGPUUtilization([]GPUInfo{{}, {}}); ok {
		t.Fatal("no known utilization must not produce a measured average")
	}
	zero := 0.0
	if average, ok := averageGPUUtilization([]GPUInfo{{Utilization: &zero}}); !ok || average != 0 {
		t.Fatalf("a measured zero is a real average, got %v %v", average, ok)
	}
}

func TestAMDMissingFieldsStayUnavailable(t *testing.T) {
	_, gpus := parseAMDGPUOutput("GPU[0]\t\t: Card series: Radeon RX 7900\nGPU[0]\t\t: GPU use (%): 12\n")
	if len(gpus) != 1 {
		t.Fatalf("expected one card, got %d", len(gpus))
	}
	if gpus[0].Utilization == nil || *gpus[0].Utilization != 12 {
		t.Fatalf("utilization should be 12, got %+v", gpus[0].Utilization)
	}
	if gpus[0].Temperature != nil || gpus[0].MemTotal != nil || gpus[0].MemUsed != nil {
		t.Fatalf("fields rocm-smi did not print must stay unavailable, got %+v", gpus[0])
	}
}

func TestReportGPUAverageIsNullWhenNoCardReportsUtilization(t *testing.T) {
	if average := gpuReportAverage([]GPUInfo{{}, {}}); average != nil {
		t.Fatalf("no readable utilization must not become a measured average, got %v", *average)
	}
	if average := gpuReportAverage(nil); average != nil {
		t.Fatalf("a failed refresh (no cards) must be unavailable, got %v", *average)
	}
	forty := 40.0
	if average := gpuReportAverage([]GPUInfo{{Utilization: &forty}, {}}); average == nil || *average != 40 {
		t.Fatalf("known cards are averaged, got %v", average)
	}
	zero := 0.0
	if average := gpuReportAverage([]GPUInfo{{Utilization: &zero}}); average == nil || *average != 0 {
		t.Fatalf("a measured zero stays a measured zero, got %v", average)
	}
}

func TestReportGPUJSONContract(t *testing.T) {
	// 没有 GPU 的节点：collectReport 把 GPU 初始化成 0，线路上仍是 "gpu":0。
	zero := 0.0
	withoutGPU, err := json.Marshal(Report{GPU: &zero})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(withoutGPU), `"gpu":0,`) {
		t.Fatalf("a node without a GPU keeps reporting 0, got %s", withoutGPU)
	}
	unavailable, err := json.Marshal(Report{GPU: nil})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(unavailable), `"gpu":null`) {
		t.Fatalf("an unreadable GPU must be an explicit null, got %s", unavailable)
	}
}
