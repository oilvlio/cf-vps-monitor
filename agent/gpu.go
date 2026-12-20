package main

import (
	"context"
	"fmt"
	"os/exec"
	"sort"
	"strconv"
	"strings"
)

type GPUInfo struct {
	DeviceIndex int    `json:"device_index"`
	DeviceName  string `json:"device_name"`
	// 下面四项为 nil 表示该指标不可用，序列化为 null；不能用 0 代替，
	// 否则「读不到」会被展示成 0% 利用率或 0°C。
	MemTotal    *int64   `json:"mem_total"`
	MemUsed     *int64   `json:"mem_used"`
	Utilization *float64 `json:"utilization"`
	Temperature *int     `json:"temperature"`
}

// gpuReportAverage 是上报里的顶层 gpu 值：一张卡都读不到利用率时返回 nil。
func gpuReportAverage(gpus []GPUInfo) *float64 {
	average, ok := averageGPUUtilization(gpus)
	if !ok {
		return nil
	}
	return &average
}

// averageGPUUtilization 只统计读得到利用率的卡；全部不可用时返回 false，
// 调用方据此不要把 0 当成测得的平均值。
func averageGPUUtilization(gpus []GPUInfo) (float64, bool) {
	var total float64
	var known int
	for _, gpu := range gpus {
		if gpu.Utilization == nil {
			continue
		}
		total += *gpu.Utilization
		known++
	}
	if known == 0 {
		return 0, false
	}
	return total / float64(known), true
}


func detectGPU() (string, []GPUInfo) {
	var names []string
	var details []GPUInfo

	// Try NVIDIA
	if nvidiaNames, nvidiaDetails := detectNvidiaGPU(); len(nvidiaDetails) > 0 {
		names = append(names, nvidiaNames...)
		details = append(details, nvidiaDetails...)
	}

	// Try AMD
	if amdNames, amdDetails := detectAMDGPU(); len(amdDetails) > 0 {
		names = append(names, amdNames...)
		details = append(details, amdDetails...)
	}

	return strings.Join(names, "; "), details
}

func parseOptionalGPUInt(value string) (int64, bool) {
	value = strings.TrimSpace(value)
	if value == "" || strings.EqualFold(value, "[N/A]") || strings.EqualFold(value, "N/A") {
		return 0, false
	}
	if parsed, err := strconv.ParseInt(value, 10, 64); err == nil {
		return parsed, true
	}
	if parsed, err := strconv.ParseFloat(value, 64); err == nil {
		return int64(parsed), true
	}
	return 0, false
}

func parseOptionalGPUFloat(value string) (float64, bool) {
	value = strings.TrimSpace(value)
	if value == "" || strings.EqualFold(value, "[N/A]") || strings.EqualFold(value, "N/A") {
		return 0, false
	}
	if parsed, err := strconv.ParseFloat(value, 64); err == nil {
		return parsed, true
	}
	return 0, false
}

func parseNvidiaGPUOutput(output string) ([]string, []GPUInfo) {
	var names []string
	var details []GPUInfo

	lines := strings.Split(strings.TrimSpace(output), "\n")
	for _, line := range lines {
		parts := strings.SplitN(line, ",", 6)
		if len(parts) < 6 {
			continue
		}
		for i := range parts {
			parts[i] = strings.TrimSpace(parts[i])
		}

		index, err := strconv.Atoi(parts[0])
		if err != nil {
			continue
		}
		name := parts[1]
		if name == "" {
			continue
		}
		// 单项字段不可用（常见于虚拟 GPU、消费卡的 ECC/温度或利用率）时
		// 只把该字段记为「不可用」（null），不能因此丢掉整张卡，也不能记成 0。
		memTotal, memTotalOK := parseOptionalGPUInt(parts[2])
		memUsed, memUsedOK := parseOptionalGPUInt(parts[3])
		util, utilOK := parseOptionalGPUFloat(parts[4])
		temp, tempOK := parseOptionalGPUInt(parts[5])
		for field, ok := range map[string]bool{
			"memory.total": memTotalOK,
			"memory.used":  memUsedOK,
			"utilization":  utilOK,
			"temperature":  tempOK,
		} {
			if !ok {
				logWarnThrottled("nvidia-gpu-field-"+field,
					"[gpu] nvidia-smi returned no usable %s for GPU[%d] %s; reporting it as unavailable", field, index, name)
			}
		}

		info := GPUInfo{DeviceIndex: index, DeviceName: name}
		if memTotalOK {
			value := memTotal * 1024 * 1024 // MiB to bytes
			info.MemTotal = &value
		}
		if memUsedOK {
			value := memUsed * 1024 * 1024
			info.MemUsed = &value
		}
		if utilOK {
			info.Utilization = &util
		}
		if tempOK {
			value := int(temp)
			info.Temperature = &value
		}
		names = append(names, name)
		details = append(details, info)
	}

	return names, details
}

// GPU 指标允许为 nil（读不到时序列化为 null），日志里要按「不可用」打印，
// 不能直接解引用，否则一张虚拟卡就能让整个 agent 编译失败/崩溃。
func formatOptionalFloat(value *float64) string {
	if value == nil {
		return "n/a"
	}
	return strconv.FormatFloat(*value, 'f', 1, 64)
}

func formatOptionalMiB(value *int64) string {
	if value == nil {
		return "n/a"
	}
	return strconv.FormatInt(*value/1024/1024, 10)
}

func formatOptionalInt(value *int) string {
	if value == nil {
		return "n/a"
	}
	return strconv.Itoa(*value)
}

func detectNvidiaGPU() ([]string, []GPUInfo) {
	nvidiaSmi, err := exec.LookPath("nvidia-smi")
	if err != nil {
		return nil, nil
	}

	output, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, nvidiaSmi,
		"--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu",
		"--format=csv,noheader,nounits",
	)
	if err != nil {
		logFailure("nvidia-smi", "[gpu] nvidia-smi query", err)
		return nil, nil
	}
	logRecovered("nvidia-smi", "[gpu] nvidia-smi query")

	names, details := parseNvidiaGPUOutput(string(output))
	for _, detail := range details {
		logDebugf("[gpu] GPU[%d] %s: util=%s%% mem=%s/%sMiB temp=%sC",
			detail.DeviceIndex,
			detail.DeviceName,
			formatOptionalFloat(detail.Utilization),
			formatOptionalMiB(detail.MemUsed),
			formatOptionalMiB(detail.MemTotal),
			formatOptionalInt(detail.Temperature),
		)
	}

	return names, details
}

func parseNumberPrefix(value string) (float64, error) {
	fields := strings.Fields(strings.TrimSpace(value))
	if len(fields) == 0 {
		return 0, fmt.Errorf("empty number")
	}
	return strconv.ParseFloat(strings.TrimSuffix(fields[0], "%"), 64)
}

func parseIntPrefix(value string) (int64, error) {
	parsed, err := parseNumberPrefix(value)
	if err != nil {
		return 0, err
	}
	return int64(parsed), nil
}

func parseAMDGPUOutput(output string) ([]string, []GPUInfo) {
	gpus := map[int]*GPUInfo{}
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "GPU[") {
			continue
		}
		closeIdx := strings.Index(line, "]")
		colonIdx := strings.Index(line, ":")
		if closeIdx < 4 || colonIdx < 0 || colonIdx <= closeIdx {
			continue
		}
		index, err := strconv.Atoi(strings.TrimSpace(line[4:closeIdx]))
		if err != nil {
			continue
		}
		gpu := gpus[index]
		if gpu == nil {
			gpu = &GPUInfo{DeviceIndex: index, DeviceName: "AMD GPU"}
			gpus[index] = gpu
		}
		field := strings.TrimSpace(line[colonIdx+1:])
		fieldName, fieldValue, ok := strings.Cut(field, ":")
		if !ok {
			continue
		}
		fieldName = strings.TrimSpace(fieldName)
		fieldValue = strings.TrimSpace(fieldValue)
		switch {
		case strings.EqualFold(fieldName, "Card series"):
			if fieldValue != "" {
				gpu.DeviceName = fieldValue
			}
		case strings.EqualFold(fieldName, "GPU use (%)"):
			if value, err := parseNumberPrefix(fieldValue); err == nil {
				gpu.Utilization = &value
			}
		case strings.EqualFold(fieldName, "VRAM Total Used Memory (B)"):
			if value, err := parseIntPrefix(fieldValue); err == nil {
				gpu.MemUsed = &value
			}
		case strings.EqualFold(fieldName, "VRAM Total Memory (B)"):
			if value, err := parseIntPrefix(fieldValue); err == nil {
				gpu.MemTotal = &value
			}
		case strings.HasPrefix(fieldName, "Temperature") && strings.Contains(fieldName, "(C)"):
			if value, err := parseNumberPrefix(fieldValue); err == nil {
				temperature := int(value)
				gpu.Temperature = &temperature
			}
		}
	}

	if len(gpus) == 0 {
		return []string{"AMD GPU"}, []GPUInfo{{DeviceIndex: 0, DeviceName: "AMD GPU"}}
	}

	indexes := make([]int, 0, len(gpus))
	for index := range gpus {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)

	names := make([]string, 0, len(indexes))
	details := make([]GPUInfo, 0, len(indexes))
	for _, index := range indexes {
		detail := *gpus[index]
		names = append(names, detail.DeviceName)
		details = append(details, detail)
	}
	return names, details
}

func detectAMDGPU() ([]string, []GPUInfo) {
	rocmSmi, err := exec.LookPath("rocm-smi")
	if err != nil {
		return nil, nil
	}

	output, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, rocmSmi, "--showproductname", "--showmeminfo", "vram", "--showuse", "--showtemp")
	if err != nil {
		logFailure("rocm-smi", "[gpu] rocm-smi query", err)
		return nil, nil
	}
	logRecovered("rocm-smi", "[gpu] rocm-smi query")

	return parseAMDGPUOutput(string(output))
}

// ==================== Ping Execution ====================

