package main

import (
	"context"
	"errors"
	"math"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
)

// Keep OS reads at this boundary so metric scope can be checked before a
// filesystem or a physical sensor is sampled.
type nodeMetricSource struct {
	platform   string
	root       string
	partitions func(bool) ([]disk.PartitionStat, error)
	diskUsage  func(string) (*disk.UsageStat, error)
	hostUptime func() (uint64, error)
}

var (
	hostContainerizedOnce sync.Once
	hostContainerizedVal  bool

	partitionCacheMu      sync.Mutex
	partitionCacheEntries []disk.PartitionStat
	partitionCacheAt      time.Time
)

const partitionCacheTTL = 60 * time.Second

func cachedHostPartitions(all bool) ([]disk.PartitionStat, error) {
	if !all {
		return disk.Partitions(false)
	}
	now := time.Now()
	partitionCacheMu.Lock()
	if len(partitionCacheEntries) > 0 && now.Sub(partitionCacheAt) < partitionCacheTTL {
		cached := append([]disk.PartitionStat(nil), partitionCacheEntries...)
		partitionCacheMu.Unlock()
		return cached, nil
	}
	partitionCacheMu.Unlock()

	partitions, err := disk.Partitions(true)
	if err != nil {
		return nil, err
	}
	partitionCacheMu.Lock()
	partitionCacheEntries = append([]disk.PartitionStat(nil), partitions...)
	partitionCacheAt = time.Now()
	partitionCacheMu.Unlock()
	return partitions, nil
}

var nodeMetrics = nodeMetricSource{
	platform:   runtime.GOOS,
	root:       "/",
	partitions: cachedHostPartitions,
	diskUsage:  boundedDiskUsage,
	hostUptime: func() (uint64, error) {
		info, err := host.Info()
		if err != nil {
			return 0, err
		}
		return info.Uptime, nil
	},
}

// A stuck statfs cannot be cancelled by context on every platform. Keep one
// worker per mount point occupied until it actually returns, so a hung statfs
// only times out its own mount instead of poisoning every later reading.
var diskUsageSlots = struct {
	sync.Mutex
	byMount map[string]chan struct{}
}{byMount: make(map[string]chan struct{})}

var readDiskUsage = disk.UsageWithContext

func diskUsageSlot(name string) chan struct{} {
	diskUsageSlots.Lock()
	defer diskUsageSlots.Unlock()
	slot, ok := diskUsageSlots.byMount[name]
	if !ok {
		slot = make(chan struct{}, 1)
		diskUsageSlots.byMount[name] = slot
	}
	return slot
}

func boundedDiskUsage(name string) (*disk.UsageStat, error) {
	slot := diskUsageSlot(name)
	select {
	case slot <- struct{}{}:
	default:
		return nil, context.DeadlineExceeded
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	type result struct {
		usage *disk.UsageStat
		err   error
	}
	done := make(chan result, 1)
	go func() {
		defer func() { <-slot }()
		usage, err := readDiskUsage(ctx, name)
		done <- result{usage, err}
	}()
	select {
	case value := <-done:
		return value.usage, value.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s nodeMetricSource) containerized() bool {
	if s.platform != "linux" {
		return false
	}
	if s.root == "/" && s.platform == runtime.GOOS {
		hostContainerizedOnce.Do(func() {
			hostContainerizedVal = s.detectContainerized()
		})
		return hostContainerizedVal
	}
	return s.detectContainerized()
}

func (s nodeMetricSource) detectContainerized() bool {
	if data, err := os.ReadFile(filepath.Join(s.root, "run", "systemd", "container")); err == nil {
		if name := strings.TrimSpace(string(data)); name != "" && name != "none" {
			return true
		}
	}
	for _, marker := range []string{".dockerenv", "run/.containerenv", "dev/.lxc-boot-id"} {
		if _, err := os.Stat(filepath.Join(s.root, filepath.FromSlash(marker))); err == nil {
			return true
		}
	}
	for _, name := range []string{"self", "1"} {
		data, err := os.ReadFile(filepath.Join(s.root, "proc", name, "cgroup"))
		if err == nil && detectContainerFromCgroup(string(data)) != "" {
			return true
		}
	}
	// The LXC host also mounts LXCFS, normally at /var/lib/lxcfs. Only
	// virtualization of a specific proc/sys file identifies a container.
	if data, err := os.ReadFile(filepath.Join(s.root, "proc", "mounts")); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 3 && lxcfsContainerMetricMount(fields[1], fields[2]) {
				return true
			}
		}
	}
	if mounts, ok := s.mounts(); ok {
		for _, mount := range mounts {
			if lxcfsContainerMetricMount(mount.point, mount.fstype) {
				return true
			}
		}
	}
	return false
}

func lxcfsContainerMetricMount(point, fstype string) bool {
	if fstype != "fuse.lxcfs" {
		return false
	}
	switch point {
	case "/proc/cpuinfo", "/proc/diskstats", "/proc/loadavg", "/proc/meminfo",
		"/proc/slabinfo", "/proc/stat", "/proc/swaps", "/proc/uptime",
		"/sys/devices/system/cpu", "/sys/devices/system/cpu/online":
		return true
	}
	return false
}

type nodeMetricMount struct {
	root, point, fstype, source string
}

func (s nodeMetricSource) mounts() ([]nodeMetricMount, bool) {
	data, err := os.ReadFile(filepath.Join(s.root, "proc", "self", "mountinfo"))
	if err != nil {
		return nil, false
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	var mounts []nodeMetricMount
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.SplitN(line, " - ", 2)
		if len(parts) != 2 {
			return nil, false
		}
		before, after := strings.Fields(parts[0]), strings.Fields(parts[1])
		if len(before) < 6 || len(after) < 3 {
			return nil, false
		}
		mount := nodeMetricMount{
			root: unescape.Replace(before[3]), point: unescape.Replace(before[4]),
			fstype: after[0], source: unescape.Replace(after[1]),
		}
		if !path.IsAbs(mount.root) || !path.IsAbs(mount.point) {
			return nil, false
		}
		mounts = append(mounts, mount)
	}
	return mounts, len(mounts) > 0
}

// Report the selected filesystems exactly as statfs sees them. Virtualized
// roots often show the host filesystem; that is the same value ordinary
// probes report, and it is intentionally not replaced by a directory scan.
func (s nodeMetricSource) diskUsageTotals(include, exclude string) (*int64, *int64) {
	partitions, err := s.partitions(true)
	if err != nil {
		return nil, nil
	}
	selected := selectDiskPartitions(partitions, include, exclude)

	explicitInclude := strings.TrimSpace(include) != ""
	var samples []*disk.UsageStat
	deviceMap := map[string]*disk.UsageStat{}
	type failedMount struct {
		deviceID   string
		mountpoint string
		err        error
	}
	var failed []failedMount
	for _, partition := range selected {
		usage, err := s.diskUsage(partition.Mountpoint)
		if err != nil || usage == nil {
			if err == nil {
				err = errors.New("empty statfs result")
			}
			failed = append(failed, failedMount{deviceID: diskDeviceID(partition), mountpoint: partition.Mountpoint, err: err})
			continue
		}
		if usage.Used > math.MaxInt64 || usage.Total > math.MaxInt64 {
			used, total := int64(0), int64(0)
			return &used, &total
		}
		if explicitInclude {
			samples = append(samples, usage)
			continue
		}
		deviceID := diskDeviceID(partition)
		if existing, ok := deviceMap[deviceID]; ok && existing.Total >= usage.Total {
			continue
		}
		deviceMap[deviceID] = usage
	}
	for _, usage := range deviceMap {
		samples = append(samples, usage)
	}
	// 读不到的挂载点不能悄悄从总量里消失：剩下的挂载点加起来会得到一个偏小的
	// 容量，看起来像真实数据。默认模式下同一块设备的绑定挂载只要有一个读成功，
	// 就不算丢；其余情况整体按「不可用」上报，并记一条节流的告警说明是哪个挂载点。
	var lost []string
	for _, mount := range failed {
		if _, covered := deviceMap[mount.deviceID]; covered && !explicitInclude {
			continue
		}
		lost = append(lost, mount.mountpoint)
		logWarnThrottled("disk-incomplete-"+mount.mountpoint,
			"[disk] disk usage for %s could not be read (%v); reporting disk totals as unavailable instead of a partial sum", mount.mountpoint, mount.err)
	}
	if len(lost) > 0 || (len(samples) == 0 && len(selected) > 0) {
		return nil, nil
	}

	var usedDisk, totalDisk int64
	for _, usage := range samples {
		if int64(usage.Used) > math.MaxInt64-usedDisk || int64(usage.Total) > math.MaxInt64-totalDisk {
			used, total := int64(0), int64(0)
			return &used, &total
		}
		usedDisk += int64(usage.Used)
		totalDisk += int64(usage.Total)
	}
	return &usedDisk, &totalDisk
}

func (s nodeMetricSource) uptime() *int64 {
	if s.containerized() {
		mounts, ok := s.mounts()
		if !ok {
			return nil
		}
		trusted := false
		for _, mount := range mounts {
			if mount.point != "/proc/uptime" {
				continue
			}
			if mount.fstype != "fuse.lxcfs" {
				return nil
			}
			trusted = true
		}
		if !trusted {
			return nil
		}
		// gopsutil v4 uses sysinfo on Linux, which bypasses LXCFS.
		// Missing or invalid LXCFS data must not fall back to host uptime.
		data, err := os.ReadFile(filepath.Join(s.root, "proc", "uptime"))
		if err != nil {
			return nil
		}
		fields := strings.Fields(string(data))
		if len(fields) == 0 {
			return nil
		}
		seconds, err := strconv.ParseFloat(fields[0], 64)
		if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds >= float64(math.MaxInt64) {
			return nil
		}
		uptime := int64(seconds)
		return &uptime
	}
	value, err := s.hostUptime()
	if err != nil || value > math.MaxInt64 {
		return nil
	}
	uptime := int64(value)
	return &uptime
}

func (s nodeMetricSource) temperature(ctx context.Context) *float64 {
	if s.containerized() {
		// Containers share the physical CPU; a valid hwmon sensor still
		// describes that shared host hardware, not a container temperature.
		return nil
	}
	return nodeTemperatureSampler.sample(ctx)
}
