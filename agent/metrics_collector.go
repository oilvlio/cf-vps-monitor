package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	gnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

func getBasicInfo() BasicInfo {
	info := BasicInfo{
		Arch:    runtime.GOARCH,
		OS:      runtime.GOOS,
		Version: Version,
	}
	if clientName != "" {
		info.Name = clientName
	}
	info.IPv4, info.IPv6 = localIPAddresses()

	if hostInfo, err := host.Info(); err == nil {
		info.KernelVersion = hostInfo.KernelVersion
		info.OS = strings.TrimSpace(hostInfo.Platform + " " + hostInfo.PlatformVersion)
		if runtime.GOOS == "linux" {
			info.OS = linuxOSName("/etc/os-release")
		}
		info.Virtualization = detectVirtualization(hostInfo.VirtualizationSystem)
	}
	if uptime := nodeMetrics.uptime(); uptime != nil {
		info.Uptime = *uptime
	}
	if cpuName, cpuCores := readCPUBasicInfo(); cpuName != "" || cpuCores > 0 {
		info.CPUName = cpuName
		info.CPUCores = cpuCores
	}
	if memory := readMemorySnapshot(); memory.hasRAM {
		info.MemTotal = int64(memory.ramTotal)
		if memory.hasSwap {
			info.SwapTotal = int64(memory.swapTotal)
		}
	}
	if _, diskTotal := nodeMetrics.diskUsageTotals(mountInclude, mountExclude); diskTotal != nil {
		info.DiskTotal = *diskTotal
	}

	// GPU detection（默认关闭，--enable-gpu 才探测；关闭时完全跳过：不出子进程，也不上报 GPU 字段）
	var gpuName string
	var gpuDetails []GPUInfo
	if enableGPU {
		gpuName, gpuDetails = detectGPU()
	}
	info.GPUName = gpuName

	// Store detailed GPU info globally for reports
	gpuDetailsMu.Lock()
	globalGPUDetails = gpuDetails
	gpuDetailsMu.Unlock()

	return info
}

func linuxOSName(osReleasePath string) string {
	data, err := os.ReadFile(osReleasePath)
	if err != nil {
		return "Linux"
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "PRETTY_NAME=") {
			return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), `"`)
		}
	}
	return "Linux"
}

func detectVirtualization(current string) string {
	if runtime.GOOS != "linux" {
		return current
	}
	if data, err := os.ReadFile("/run/systemd/container"); err == nil {
		if virt := strings.TrimSpace(string(data)); virt != "" && virt != "none" {
			return virt
		}
	}
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil {
		if container := detectContainerFromCgroup(string(data)); container != "" {
			return container
		}
	}
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return "docker"
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return "container"
	}
	if _, err := os.Stat("/dev/.lxc-boot-id"); err == nil {
		return "lxc"
	}
	if current != "" {
		return current
	}
	return "none"
}

func detectContainerFromCgroup(data string) string {
	lower := strings.ToLower(data)
	switch {
	case strings.Contains(lower, "/lxc/"):
		return "lxc"
	case strings.Contains(lower, "/docker/") || strings.Contains(lower, "/docker-") || strings.Contains(lower, "/cri-containerd/"):
		return "docker"
	case strings.Contains(lower, "/libpod") || strings.Contains(lower, "/podman"):
		return "podman"
	case strings.Contains(lower, "/kubepods"):
		return "kubernetes"
	case strings.Contains(lower, "/crio-"):
		return "container"
	default:
		return ""
	}
}

func readCPUBasicInfo() (string, int) {
	cpuName := "Unknown"
	if cpuInfo, err := cpu.Info(); err == nil && len(cpuInfo) > 0 {
		cpuName = strings.TrimSpace(cpuInfo[0].ModelName)
		if cpuName == "" {
			cpuName = strings.TrimSpace(cpuInfo[0].VendorID + " " + cpuInfo[0].Family)
		}
	}
	if cpuName == "" || cpuName == "Unknown" {
		if name, err := readCPUNameFromProc("/proc/cpuinfo"); err == nil && name != "" {
			cpuName = name
		}
	}
	cores := 1
	if count, err := cpu.Counts(true); err == nil && count > 0 {
		cores = count
	}
	return cpuName, cores
}

func readCPUNameFromProc(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "Model\t") || strings.HasPrefix(line, "Hardware\t") ||
			strings.HasPrefix(line, "Processor\t") || strings.HasPrefix(line, "model name") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				return strings.TrimSpace(parts[1]), nil
			}
		}
	}
	return "", nil
}

func readMemorySnapshot() memorySnapshot {
	snapshot := memorySnapshot{}
	if runtime.GOOS == "linux" {
		procMem, _ := readProcMeminfo("/proc/meminfo")
		cgroup := readCgroupMemory("/sys/fs/cgroup", "/proc/self/cgroup")
		snapshot = mergeMemorySnapshot(procMem, cgroup, isLinuxContainer())
	}
	if !snapshot.hasRAM {
		if memInfo, err := mem.VirtualMemory(); err == nil {
			snapshot.ramUsed = memInfo.Used
			snapshot.ramTotal = memInfo.Total
			snapshot.hasRAM = true
		}
	}
	if !snapshot.hasSwap {
		if swapInfo, err := mem.SwapMemory(); err == nil {
			snapshot.swapUsed = swapInfo.Used
			snapshot.swapTotal = swapInfo.Total
			snapshot.hasSwap = true
		}
	}
	if snapshot.ramUsed > snapshot.ramTotal {
		snapshot.ramUsed = snapshot.ramTotal
	}
	if snapshot.swapUsed > snapshot.swapTotal {
		snapshot.swapUsed = snapshot.swapTotal
	}
	return snapshot
}

func mergeMemorySnapshot(procMem memorySnapshot, cgroup memorySnapshot, containerized bool) memorySnapshot {
	snapshot := procMem
	if cgroup.hasRAM {
		snapshot.ramUsed = cgroup.ramUsed
		snapshot.ramTotal = cgroup.ramTotal
		snapshot.hasRAM = true
	}
	if containerized && cgroup.hasRAM && procMem.hasSwap {
		snapshot.swapUsed = procMem.swapUsed
		snapshot.swapTotal = procMem.swapTotal
		snapshot.hasSwap = true
		if snapshot.swapTotal > snapshot.ramTotal*4 {
			snapshot.swapUsed = 0
			snapshot.swapTotal = 0
		}
	} else if cgroup.hasSwap {
		snapshot.swapUsed = cgroup.swapUsed
		snapshot.swapTotal = cgroup.swapTotal
		snapshot.hasSwap = true
	} else if containerized && cgroup.hasRAM {
		snapshot.swapUsed = 0
		snapshot.swapTotal = 0
		snapshot.hasSwap = true
	}
	if snapshot.ramUsed > snapshot.ramTotal {
		snapshot.ramUsed = snapshot.ramTotal
	}
	if snapshot.swapUsed > snapshot.swapTotal {
		snapshot.swapUsed = snapshot.swapTotal
	}
	return snapshot
}

func isLinuxContainer() bool {
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil && detectContainerFromCgroup(string(data)) != "" {
		return true
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return true
	}
	if _, err := os.Stat("/dev/.lxc-boot-id"); err == nil {
		return true
	}
	return false
}

func readProcMeminfo(path string) (memorySnapshot, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return memorySnapshot{}, err
	}
	return parseProcMeminfo(string(data)), nil
}

func parseProcMeminfo(data string) memorySnapshot {
	values := map[string]uint64{}
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		value, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		values[strings.TrimSuffix(fields[0], ":")] = value * 1024
	}

	total := values["MemTotal"]
	free := values["MemFree"]
	cached := values["Cached"]
	reclaimable := values["SReclaimable"]
	buffers := values["Buffers"]
	shmem := values["Shmem"]
	swapTotal, hasSwapTotal := values["SwapTotal"]
	swapFree := values["SwapFree"]
	swapCached := values["SwapCached"]

	snapshot := memorySnapshot{}
	if total > 0 {
		usedDiff := free + cached + reclaimable + buffers
		if total >= usedDiff {
			snapshot.ramUsed = total - usedDiff
		} else {
			snapshot.ramUsed = total - free
		}
		snapshot.ramUsed += shmem
		snapshot.ramTotal = total
		snapshot.hasRAM = true
	}
	if hasSwapTotal {
		usedDiff := swapFree + swapCached
		if swapTotal >= usedDiff {
			snapshot.swapUsed = swapTotal - usedDiff
		} else {
			snapshot.swapUsed = swapTotal - swapFree
		}
		snapshot.swapTotal = swapTotal
		snapshot.hasSwap = true
	}
	return snapshot
}

func parseFilterList(value string) []string {
	parts := strings.Split(value, ",")
	filters := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part != "" {
			filters = append(filters, part)
		}
	}
	return filters
}

func matchFilter(value string, filters []string) bool {
	for _, filter := range filters {
		if filter == value {
			return true
		}
		if matched, err := filepath.Match(filter, value); err == nil && matched {
			return true
		}
	}
	return false
}

func partitionMatchesFilter(partition disk.PartitionStat, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	return matchFilter(partition.Mountpoint, filters) ||
		matchFilter(partition.Device, filters) ||
		matchFilter(partition.Fstype, filters)
}

// partitionExcluded 是排除规则的匹配：设备名、文件系统类型仍按整串匹配，
// 挂载点则按路径边界匹配——规则 /boot 会同时排除 /boot 和 /boot/efi，
// 但不会误伤 /bootstrap；通配符规则（例如 /mnt/*）同样作用于更深层的子挂载点。
// 根目录 "/" 只匹配根挂载点本身，不会当成所有挂载点的祖先。
func partitionExcluded(partition disk.PartitionStat, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	if matchFilter(partition.Device, filters) || matchFilter(partition.Fstype, filters) {
		return true
	}
	cleaned := make([]string, 0, len(filters))
	for _, filter := range filters {
		if trimmed := strings.TrimRight(filter, `/\`); trimmed != "" {
			filter = trimmed
		}
		cleaned = append(cleaned, filter)
	}
	if matchFilter(partition.Mountpoint, cleaned) {
		return true
	}
	for dir := filepath.Dir(partition.Mountpoint); dir != "" && dir != "."; {
		parent := filepath.Dir(dir)
		if parent == dir {
			break // dir 已是根目录，不作为祖先参与匹配
		}
		if matchFilter(dir, cleaned) {
			return true
		}
		dir = parent
	}
	return false
}

func selectDiskPartitions(partitions []disk.PartitionStat, include string, exclude string) []disk.PartitionStat {
	includeFilters := parseFilterList(include)
	excludeFilters := parseFilterList(exclude)
	selected := make([]disk.PartitionStat, 0, len(partitions))
	for _, partition := range partitions {
		if len(includeFilters) > 0 && !partitionMatchesFilter(partition, includeFilters) {
			continue
		}
		if len(includeFilters) == 0 && !isKomariPhysicalDisk(partition) {
			continue
		}
		if partitionExcluded(partition, excludeFilters) {
			continue
		}
		selected = append(selected, partition)
	}
	return selected
}

func isKomariPhysicalDisk(partition disk.PartitionStat) bool {
	if partition.Mountpoint == "/" {
		return true
	}
	mountpoint := strings.ToLower(partition.Mountpoint)
	for _, prefix := range []string{
		"/tmp", "/var/tmp", "/dev", "/run", "/var/lib/containers", "/var/lib/docker",
		"/proc", "/sys", "/sys/fs/cgroup", "/etc/resolv.conf", "/etc/host", "/etc/hosts",
		"/etc/hostname", "/nix/store",
	} {
		if mountpoint == prefix || strings.HasPrefix(mountpoint, prefix+"/") {
			return false
		}
	}

	fstype := strings.ToLower(partition.Fstype)
	if fstype == "autofs" && !strings.HasPrefix(partition.Device, "/dev/") {
		return false
	}
	if fstype == "fuseblk" {
		return true
	}
	for _, fs := range []string{
		"tmpfs", "devtmpfs", "udev", "nfs", "cifs", "smb", "vboxsf", "9p", "fuse",
		"overlay", "proc", "devpts", "sysfs", "cgroup", "mqueue", "hugetlbfs",
		"debugfs", "binfmt_misc", "securityfs",
	} {
		if fstype == fs || strings.HasPrefix(fstype, fs) {
			return false
		}
	}

	opts := strings.ToLower(strings.Join(partition.Opts, ","))
	if strings.Contains(opts, "remote") || strings.Contains(opts, "network") {
		return false
	}
	return !strings.HasPrefix(partition.Device, "/dev/loop")
}

func diskDeviceID(partition disk.PartitionStat) string {
	if strings.ToLower(partition.Fstype) == "zfs" {
		if idx := strings.Index(partition.Device, "/"); idx != -1 {
			return partition.Device[:idx]
		}
	}
	return partition.Device
}

func interfaceMatchesFilter(name string, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	return matchFilter(name, filters)
}

func isDefaultExcludedNetworkInterface(name string) bool {
	name = strings.ToLower(name)
	for _, prefix := range defaultExcludedNetworkInterfacePrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func includeNetworkInterface(name string, includeFilters []string, excludeFilters []string) bool {
	if len(includeFilters) > 0 && !interfaceMatchesFilter(name, includeFilters) {
		return false
	}
	if len(includeFilters) == 0 && isDefaultExcludedNetworkInterface(name) {
		return false
	}
	return !interfaceMatchesFilter(name, excludeFilters)
}

// selectTrafficInterfaces 决定参与统计的网卡集合。
//
// **累计流量与实时速率必须共用同一个集合**，否则两个数字会互相矛盾（曾出现过：
// 速率按网卡独立基线算、流量按标量汇总算，同一台机器上速率正常而总量翻倍）。
// 因此这里只算一次，两条路径都吃这份结果。
//
// 规则（优先级由上到下）：
//  1. 显式 --nic-include：完全听用户的，只在其中再应用 --nic-exclude。
//     多公网口分走不同线路的机器要靠这个。
//  2. 否则先剔除虚拟/隧道网卡（见 defaultExcludedNetworkInterfacePrefixes）。
//  3. 若剩下的网卡里有承载默认路由的，只统计它们——这正是商家计量的那个口，
//     也能避开内网网卡把内部流量算进去。
//  4. 若默认路由落在被剔除的隧道上（全流量走 VPN 的机器），第 3 步会得到空集，
//     此时退回第 2 步的全部物理网卡：流量终究要从物理口出去，仍是单份计量。
//  5. 最后应用 --nic-exclude。
func selectTrafficInterfaces(names []string, include string, exclude string, defaultRouteNames []string) map[string]bool {
	includeFilters := parseFilterList(include)
	excludeFilters := parseFilterList(exclude)
	selected := make(map[string]bool, len(names))

	if len(includeFilters) > 0 {
		for _, name := range names {
			if includeNetworkInterface(name, includeFilters, excludeFilters) {
				selected[name] = true
			}
		}
		return selected
	}

	candidates := make([]string, 0, len(names))
	for _, name := range names {
		if isDefaultExcludedNetworkInterface(name) {
			continue
		}
		candidates = append(candidates, name)
	}

	if len(defaultRouteNames) > 0 {
		routeSet := make(map[string]bool, len(defaultRouteNames))
		for _, name := range defaultRouteNames {
			if trimmed := strings.ToLower(strings.TrimSpace(name)); trimmed != "" {
				routeSet[trimmed] = true
			}
		}
		preferred := make([]string, 0, len(candidates))
		for _, name := range candidates {
			if routeSet[strings.ToLower(name)] {
				preferred = append(preferred, name)
			}
		}
		if len(preferred) > 0 {
			candidates = preferred
		}
	}

	for _, name := range candidates {
		if interfaceMatchesFilter(name, excludeFilters) {
			continue
		}
		selected[name] = true
	}
	return selected
}

// parseIPv4DefaultRouteInterfaces 从 /proc/net/route 的内容里取出承载默认路由的网卡名。
// 字段序：Iface Destination Gateway Flags RefCnt Use Metric Mask ...
// 默认路由即目标与掩码都是 0.0.0.0。
func parseIPv4DefaultRouteInterfaces(data string) []string {
	var names []string
	for index, line := range strings.Split(data, "\n") {
		if index == 0 {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 8 {
			continue
		}
		if !isZeroHexField(fields[1]) || !isZeroHexField(fields[7]) {
			continue
		}
		names = appendUniqueInterfaceName(names, fields[0])
	}
	return names
}

// parseIPv6DefaultRouteInterfaces 从 /proc/net/ipv6_route 的内容里取出承载默认路由的网卡名。
// 字段序：dest dest_prefixlen src src_prefixlen next_hop metric refcnt use flags dev
// 默认路由即目标地址全零且前缀长度为 0。
func parseIPv6DefaultRouteInterfaces(data string) []string {
	var names []string
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		if !isZeroHexField(fields[0]) || !isZeroHexField(fields[1]) {
			continue
		}
		names = appendUniqueInterfaceName(names, fields[9])
	}
	return names
}

func isZeroHexField(field string) bool {
	if field == "" {
		return false
	}
	return strings.Trim(field, "0") == ""
}

func appendUniqueInterfaceName(names []string, candidate string) []string {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" || strings.EqualFold(candidate, "lo") {
		return names
	}
	for _, existing := range names {
		if strings.EqualFold(existing, candidate) {
			return names
		}
	}
	return append(names, candidate)
}

func procDefaultRouteInterfaces(root string) []string {
	names := []string{}
	if data, err := os.ReadFile(filepath.Join(root, "net", "route")); err == nil {
		for _, name := range parseIPv4DefaultRouteInterfaces(string(data)) {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "net", "ipv6_route")); err == nil {
		for _, name := range parseIPv6DefaultRouteInterfaces(string(data)) {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	return names
}

// outboundRouteInterfaces 是非 Linux 平台的默认路由探测：向公网地址建一个 UDP
// “连接”（不发包）拿到内核选出的源地址，再反查这个地址属于哪块网卡。
func outboundRouteInterfaces() []string {
	names := []string{}
	for _, probe := range []struct{ network, address string }{
		{"udp4", "8.8.8.8:53"},
		{"udp6", "[2001:4860:4860::8888]:53"},
	} {
		ip := outboundIP(probe.network, probe.address)
		if ip == "" {
			continue
		}
		if name := interfaceNameForIP(ip); name != "" {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	return names
}

func interfaceNameForIP(target string) string {
	parsed := net.ParseIP(target)
	if parsed == nil {
		return ""
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range interfaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if ip != nil && ip.Equal(parsed) {
				return iface.Name
			}
		}
	}
	return ""
}

const defaultRouteInterfaceCacheTTL = time.Minute

var (
	defaultRouteInterfaceMu     sync.Mutex
	defaultRouteInterfaceCache  []string
	defaultRouteInterfaceStamp  time.Time
	trafficInterfaceSelectionMu sync.Mutex
	trafficInterfaceSelectionID string
)

// cachedDefaultRouteInterfaces 缓存默认路由网卡，避免每个采样周期都读 /proc 或建探测连接。
// 路由变化（切线路、隧道起落）最迟一分钟后被采纳。
func cachedDefaultRouteInterfaces() []string {
	defaultRouteInterfaceMu.Lock()
	defer defaultRouteInterfaceMu.Unlock()

	if !defaultRouteInterfaceStamp.IsZero() && time.Since(defaultRouteInterfaceStamp) < defaultRouteInterfaceCacheTTL {
		return defaultRouteInterfaceCache
	}

	names := []string{}
	if runtime.GOOS == "linux" {
		names = procDefaultRouteInterfaces("/proc")
	}
	if len(names) == 0 {
		names = outboundRouteInterfaces()
	}

	defaultRouteInterfaceCache = names
	defaultRouteInterfaceStamp = time.Now()
	return names
}

// trafficInterfaceSelection 算出本轮采样参与统计的网卡集合，并在集合变化时打一条日志。
// 「面板上的流量到底算了哪些网卡」是排查口径问题的第一个问题，日志里必须能查到。
func trafficInterfaceSelection(counters []gnet.IOCountersStat) map[string]bool {
	names := make([]string, 0, len(counters))
	for _, counter := range counters {
		names = append(names, counter.Name)
	}
	selected := selectTrafficInterfaces(names, nicInclude, nicExclude, cachedDefaultRouteInterfaces())

	sorted := make([]string, 0, len(selected))
	for name := range selected {
		sorted = append(sorted, name)
	}
	sort.Strings(sorted)
	fingerprint := strings.Join(sorted, ",")

	trafficInterfaceSelectionMu.Lock()
	changed := fingerprint != trafficInterfaceSelectionID
	trafficInterfaceSelectionID = fingerprint
	trafficInterfaceSelectionMu.Unlock()

	if changed {
		if fingerprint == "" {
			logInfof("[config] traffic interfaces: none matched (check --nic-include/--nic-exclude)")
		} else {
			logInfof("[config] traffic interfaces: %s", fingerprint)
		}
	}
	return selected
}

func sumNetworkCounters(counters []gnet.IOCountersStat, selected map[string]bool) (int64, int64) {
	var sent, received int64
	for _, counter := range counters {
		if !selected[counter.Name] {
			continue
		}
		sent += int64(counter.BytesSent)
		received += int64(counter.BytesRecv)
	}
	return sent, received
}

// collectPerInterfaceCounters 按接口名返回参与统计的网卡累计计数。
// 速率计算需要它来做「按接口独立基线」，避免接口集合变化时把某块网卡的
// 历史累计流量误算成一个采样周期内的增量。
func collectPerInterfaceCounters(counters []gnet.IOCountersStat, selected map[string]bool) map[string]interfaceCounters {
	perInterface := make(map[string]interfaceCounters, len(counters))
	for _, counter := range counters {
		if !selected[counter.Name] {
			continue
		}
		perInterface[counter.Name] = interfaceCounters{
			sent: counter.BytesSent,
			recv: counter.BytesRecv,
		}
	}
	return perInterface
}

// networkDelta 计算两次采样之间的收发增量，按接口独立处理：
//   - 只累加「两次采样中都存在」的接口的增量；
//   - 新出现的接口本轮只建基线、计 0，其历史累计流量不会被算成本周期增量；
//   - 单个接口计数器回绕或重置（新值小于旧值）时只重建该接口基线，
//     不影响同一轮里其他接口的正常增量。
func networkDelta(previous, current map[string]interfaceCounters) (int64, int64) {
	var up, down int64
	for name, now := range current {
		last, existed := previous[name]
		if !existed {
			continue
		}
		if now.sent >= last.sent {
			up += int64(now.sent - last.sent)
		}
		if now.recv >= last.recv {
			down += int64(now.recv - last.recv)
		}
	}
	return up, down
}

// ===== 负载可信度判定 =====
//
// LXC 容器上 lxcfs 若没开 lxcfs.loadavg=1，/proc/loadavg 会**直接透传宿主机数值**。
// test2-LXC 实测：1 核容器上报负载 9.29，而容器内 CPU 只有 26%、进程数 17，
// loadavg 的任务总数却是 9500——这个数字只可能来自宿主机。
// 后果是任何「负载 > N」的告警规则在这类容器上长期处于触发态。
//
// 判定只在**容器里**做，物理机 / KVM 一律直接信任 /proc/loadavg，
// 从结构上保证非容器环境零回归。

// 任务总数超过本机可见线程数这么多倍，且绝对差额也够大，才判为宿主机穿透。
// 用线程数而不是进程数比较：容器内跑多线程应用（17 进程 500 线程）时，
// 拿进程数做分母会把正常值误判成穿透。
const loadAverageTaskRatioLimit = 4
const loadAverageTaskAbsoluteGap = 100
const loadAverageTrustCacheTTL = 5 * time.Minute

var (
	loadAverageTrustMu     sync.Mutex
	loadAverageTrustValue  = true
	loadAverageTrustStamp  time.Time
	loadAverageTrustLogged bool
)

// containerRuntimeName 检测容器环境，返回运行时名称，空字符串表示不是容器。
// 只用世界可读的信号：agent 以非 root 用户运行，/proc/1/environ 读不到。
func containerRuntimeName(root string) string {
	if data, err := os.ReadFile(filepath.Join(root, "run", "systemd", "container")); err == nil {
		if name := strings.TrimSpace(string(data)); name != "" {
			return name
		}
	}
	if _, err := os.Stat(filepath.Join(root, ".dockerenv")); err == nil {
		return "docker"
	}
	if _, err := os.Stat(filepath.Join(root, "run", ".containerenv")); err == nil {
		return "podman"
	}
	if data, err := os.ReadFile(filepath.Join(root, "proc", "mounts")); err == nil {
		if strings.Contains(string(data), "lxcfs") {
			return "lxc"
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "proc", "1", "cgroup")); err == nil {
		content := string(data)
		for _, marker := range []string{"/docker/", "/lxc/", "/kubepods", "/podman"} {
			if strings.Contains(content, marker) {
				return strings.Trim(marker, "/")
			}
		}
	}
	return ""
}

// parseLoadAverageTaskTotal 取 /proc/loadavg 第四字段 running/total 里的 total。
func parseLoadAverageTaskTotal(line string) int {
	fields := strings.Fields(line)
	if len(fields) < 4 {
		return 0
	}
	parts := strings.SplitN(fields[3], "/", 2)
	if len(parts) != 2 {
		return 0
	}
	total, err := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err != nil || total < 0 {
		return 0
	}
	return total
}

// countVisibleThreads 统计本 PID 命名空间里可见的线程数（/proc/<pid>/task 的条目数）。
func countVisibleThreads(root string) int {
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	total := 0
	for _, entry := range entries {
		if _, err := strconv.ParseInt(entry.Name(), 10, 64); err != nil {
			continue
		}
		tasks, err := os.ReadDir(filepath.Join(root, entry.Name(), "task"))
		if err != nil {
			// 进程可能在扫描过程中退出；至少按一个线程计。
			total++
			continue
		}
		total += len(tasks)
	}
	return total
}

// loadAverageTrustworthy 判断 /proc/loadavg 是否反映本机（而非宿主机）。
func loadAverageTrustworthy(taskTotal int, visibleThreads int, inContainer bool) bool {
	if !inContainer {
		return true
	}
	// 数据不足时按可信处理：宁可保留一个可能不准的值，也不要凭猜测把好节点的负载抹掉。
	if taskTotal <= 0 || visibleThreads <= 0 {
		return true
	}
	if taskTotal <= visibleThreads*loadAverageTaskRatioLimit {
		return true
	}
	return taskTotal-visibleThreads <= loadAverageTaskAbsoluteGap
}

func evaluateLoadAverageTrust(root string) (bool, string) {
	runtimeName := containerRuntimeName(root)
	if runtimeName == "" {
		return true, ""
	}
	data, err := os.ReadFile(filepath.Join(root, "proc", "loadavg"))
	if err != nil {
		return true, runtimeName
	}
	taskTotal := parseLoadAverageTaskTotal(string(data))
	visibleThreads := countVisibleThreads(filepath.Join(root, "proc"))
	if loadAverageTrustworthy(taskTotal, visibleThreads, true) {
		return true, runtimeName
	}
	return false, fmt.Sprintf("%s container, loadavg reports %d tasks but only %d threads are visible here",
		runtimeName, taskTotal, visibleThreads)
}

// loadAverageTrusted 判断 /proc/loadavg 是否为本机（容器）自己的口径。判定结果缓存，
// 避免每个采样周期都扫 /proc。
func loadAverageTrusted() bool {
	if runtime.GOOS != "linux" {
		return true
	}

	loadAverageTrustMu.Lock()
	defer loadAverageTrustMu.Unlock()

	if !loadAverageTrustStamp.IsZero() && time.Since(loadAverageTrustStamp) < loadAverageTrustCacheTTL {
		return loadAverageTrustValue
	}

	trusted, detail := evaluateLoadAverageTrust("/")
	loadAverageTrustValue = trusted
	loadAverageTrustStamp = time.Now()
	if !trusted && !loadAverageTrustLogged {
		loadAverageTrustLogged = true
		if allowHostLoad {
			logInfof("[capacity] load average is not container-local (%s); --allow-host-load is set, reporting host load", detail)
		} else {
			logWarnf("[capacity] load average is not container-local (%s); reporting load as unavailable", detail)
		}
	}
	if trusted {
		loadAverageTrustLogged = false
	}
	return trusted
}

// loadAverageReportable 决定本轮是否上报负载：本机口径可信，或运维显式
// 允许（--allow-host-load）容器上报宿主机负载（宿主机繁忙时容器同样受影响）。
func loadAverageReportable() bool {
	trusted := loadAverageTrusted()
	return trusted || allowHostLoad
}

// hostLoadScaleFactor 把宿主机负载折算为"本容器核数口径"的系数：
// 前端用 load / cpu_cores 着色，折算后该比值等于宿主机的整体利用率。
// 任一核数无效、或宿主机核数不大于容器核数时不折算（返回 1）。
func hostLoadScaleFactor(containerCores, hostCores int) float64 {
	if containerCores <= 0 || hostCores <= containerCores {
		return 1
	}
	return float64(containerCores) / float64(hostCores)
}

// scaleHostLoadAverage 仅在"取自宿主机的负载 + 配置了宿主机核数"时折算；
// 本机可信的负载一律原样上报。
func scaleHostLoadAverage(avg load.AvgStat) load.AvgStat {
	if !allowHostLoad || hostCPUCores <= 0 || loadAverageTrusted() {
		return avg
	}
	containerCores := 1
	if count, err := cpu.Counts(true); err == nil && count > 0 {
		containerCores = count
	}
	factor := hostLoadScaleFactor(containerCores, hostCPUCores)
	avg.Load1 *= factor
	avg.Load5 *= factor
	avg.Load15 *= factor
	return avg
}

// applyLoadAverage 把 load.Avg() 的三元组写入 report，与 Load1 同门控：
// reportable 为 false（load.Avg() 出错或 loadAverageReportable() 判不可信）
// 时三个字段都保持 nil，序列化成 null。抽成函数方便单测，不读 /proc。
func applyLoadAverage(r *Report, avg load.AvgStat, reportable bool) {
	if r == nil || !reportable {
		return
	}
	load1, load5, load15 := avg.Load1, avg.Load5, avg.Load15
	r.Load = &load1
	r.Load5 = &load5
	r.Load15 = &load15
}

func processCount() int {
	if runtime.GOOS == "linux" {
		if count := processCountFromProc("/proc"); count > 0 {
			return count
		}
	}
	if processes, err := process.Processes(); err == nil {
		return len(processes)
	}
	return 0
}

func isASCIIDigits(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		if name[i] < '0' || name[i] > '9' {
			return false
		}
	}
	return true
}

func processCountFromProc(root string) int {
	f, err := os.Open(root)
	if err != nil {
		return 0
	}
	defer f.Close()
	names, err := f.Readdirnames(0)
	if err != nil {
		return 0
	}
	count := 0
	for _, name := range names {
		if isASCIIDigits(name) {
			count++
		}
	}
	return count
}

func connectionsCount() (int, int) {
	if runtime.GOOS == "linux" {
		if tcp, udp, err := procNetConnectionsCount("/proc"); err == nil {
			return tcp, udp
		}
	}
	tcpConns, tcpErr := gnet.Connections("tcp")
	udpConns, udpErr := gnet.Connections("udp")
	if tcpErr != nil || udpErr != nil {
		return 0, 0
	}
	return len(tcpConns), len(udpConns)
}

func procNetConnectionsCount(root string) (int, int, error) {
	tcp, err := countProcNetFiles(root, "tcp", "tcp6")
	if err != nil {
		return 0, 0, err
	}
	udp, err := countProcNetFiles(root, "udp", "udp6")
	if err != nil {
		return 0, 0, err
	}
	return tcp, udp, nil
}

func countProcNetFiles(root string, names ...string) (int, error) {
	total := 0
	readAny := false
	for _, name := range names {
		count, err := countProcNetFile(filepath.Join(root, "net", name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return 0, err
		}
		total += count
		readAny = true
	}
	if !readAny {
		return 0, fmt.Errorf("no proc net files found under %s", filepath.Join(root, "net"))
	}
	return total, nil
}

var procNetReadBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32*1024)
		return &b
	},
}

func countProcNetFile(path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	bufPtr := procNetReadBufPool.Get().(*[]byte)
	buf := *bufPtr
	defer procNetReadBufPool.Put(bufPtr)

	newlines := 0
	hasTrailingNonSpace := false
	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			newlines += bytes.Count(chunk, []byte{'\n'})
			lastNL := bytes.LastIndexByte(chunk, '\n')
			var tail []byte
			if lastNL >= 0 {
				tail = chunk[lastNL+1:]
				hasTrailingNonSpace = false
			} else {
				tail = chunk
			}
			if !hasTrailingNonSpace {
				for _, b := range tail {
					if b != ' ' && b != '\t' && b != '\r' {
						hasTrailingNonSpace = true
						break
					}
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return 0, readErr
		}
	}
	totalLines := newlines
	if hasTrailingNonSpace {
		totalLines++
	}
	if totalLines <= 1 {
		return 0, nil
	}
	return totalLines - 1, nil
}

var (
	globalGPUDetails []GPUInfo
	gpuDetailsMu     sync.Mutex
)

var (
	cpuDeltaMu   sync.Mutex
	cpuDeltaPrev cpu.TimesStat
	cpuDeltaInit bool
)

func cpuTimesTotal(t cpu.TimesStat) float64 {
	return t.User + t.System + t.Idle + t.Nice + t.Iowait + t.Irq + t.Softirq + t.Steal
}

func cpuTimesBusy(t cpu.TimesStat) float64 {
	return t.User + t.System + t.Nice + t.Irq + t.Softirq + t.Steal
}

// sampledCPUPercent 通过前后两次上报的 /proc/stat 累计时间片差值计算周期平均 CPU 利用率，
// 避免常驻后台协程在空闲模式（如 120 秒上报）下每 1.25 秒唤醒读两次 /proc/stat。
func sampledCPUPercent() float64 {
	times, err := cpu.Times(false)
	if err == nil && len(times) > 0 {
		cur := times[0]
		cpuDeltaMu.Lock()
		prev := cpuDeltaPrev
		hadPrev := cpuDeltaInit
		cpuDeltaPrev = cur
		cpuDeltaInit = true
		cpuDeltaMu.Unlock()

		if hadPrev {
			deltaTotal := cpuTimesTotal(cur) - cpuTimesTotal(prev)
			deltaBusy := cpuTimesBusy(cur) - cpuTimesBusy(prev)
			if deltaTotal > 0 && deltaBusy >= 0 {
				pct := (deltaBusy / deltaTotal) * 100
				if pct > 100 {
					pct = 100
				}
				return pct
			}
		}
	}
	if percent, err := cpu.Percent(0, false); err == nil && len(percent) > 0 {
		return percent[0]
	}
	return 0
}

func collectReportWithInterval(intervalSec int) Report {
	now := time.Now()
	r := Report{Version: Version, ReportInterval: intervalSec, Timestamp: now.UnixMilli()}
	r.GPU = new(float64)
	r.IPv4, r.IPv6 = localIPAddresses()
	if v, ok := appliedPolicyVersion.Load().(string); ok && v != "" {
		r.AppliedPolicyVersion = v
	}
	lastPublicIPProbeStatus.RLock()
	if lastPublicIPProbeStatus.status != nil {
		copyStatus := *lastPublicIPProbeStatus.status
		r.PublicIPProbeStatus = &copyStatus
	}
	lastPublicIPProbeStatus.RUnlock()

	r.CPU = sampledCPUPercent()
	if memory := readMemorySnapshot(); memory.hasRAM {
		r.RAM = int64(memory.ramUsed)
		r.RAMTotal = int64(memory.ramTotal)
		if memory.hasSwap {
			r.Swap = int64(memory.swapUsed)
			r.SwapTotal = int64(memory.swapTotal)
		}
	}
	if loadInfo, err := load.Avg(); err == nil && loadAverageReportable() {
		applyLoadAverage(&r, scaleHostLoadAverage(*loadInfo), true)
	}
	r.Temp = nodeMetrics.temperature(context.Background())
	r.Disk, r.DiskTotal = nodeMetrics.diskUsageTotals(mountInclude, mountExclude)
	if netIO, err := gnet.IOCounters(true); err == nil && len(netIO) > 0 {
		// 只算一次网卡集合，累计流量与实时速率共用，避免两个数字用不同口径。
		selected := trafficInterfaceSelection(netIO)
		rawUp, rawDown := sumNetworkCounters(netIO, selected)
		r.hasRawNetTotals = true
		r.rawNetTotalUp = rawUp
		r.rawNetTotalDown = rawDown
		r.netPerInterface = collectPerInterfaceCounters(netIO, selected)
		r.TrafficSample = buildTrafficSample(r.netPerInterface, now, trafficBootUnix())
	}
	r.ProcessCount = processCount()
	r.Connections, r.ConnectionsUdp = connectionsCount()
	r.Uptime = nodeMetrics.uptime()

	gpuDetailsMu.Lock()
	if enableGPU && len(globalGPUDetails) > 0 {
		_, gpuDetails := detectGPU()
		r.GPUs = gpuDetails
		// 这个节点配置并检测到了 GPU：平均值只统计读得到利用率的卡；一张都读不到
		// （包括这轮刷新失败、列表为空）就如实上报「不可用」，而不是 0%。
		r.GPU = gpuReportAverage(gpuDetails)
	}
	gpuDetailsMu.Unlock()

	return r
}

func (p *reportPreparer) prepareForInterval(interval time.Duration) Report {
	intervalSec := intervalSeconds(interval)
	collect := p.collect
	if collect == nil {
		collect = collectReportWithInterval
	}
	report := collect(intervalSec)
	prepared := p.prepareReportForInterval(report, intervalSec)
	p.attachBasicInfoIfDue(&prepared, time.Now())
	return prepared
}

func prepareReportWithPing(preparer *reportPreparer, pingState *pingReportState, interval time.Duration) Report {
	report := preparer.prepareForInterval(interval)
	if pingState != nil {
		pingState.appendDueResults(&report, time.Now())
	}
	return report
}

func prepareReportsWithPing(preparer *reportPreparer, pingState *pingReportState, interval time.Duration) []Report {
	first := prepareReportWithPing(preparer, pingState, interval)
	return pingState.appendPendingReports(first)
}


func (p *reportPreparer) prepareReportForInterval(report Report, intervalSec int) Report {
	if intervalSec < 1 {
		intervalSec = 1
	}
	report.ReportInterval = intervalSec
	if clientName != "" {
		report.Name = clientName
	}

	var speedTotalUp, speedTotalDown int64
	if report.hasRawNetTotals {
		speedTotalUp = report.rawNetTotalUp
		speedTotalDown = report.rawNetTotalDown
	}

	if !p.ready {
		p.lastNetUp = speedTotalUp
		p.lastNetDown = speedTotalDown
		p.lastNetCountersRaw = report.hasRawNetTotals
		p.lastNetPerInterface = report.netPerInterface
		p.lastTimestampMs = report.Timestamp
		p.ready = true
		return report
	}
	if p.lastNetCountersRaw != report.hasRawNetTotals {
		p.lastNetUp = speedTotalUp
		p.lastNetDown = speedTotalDown
		p.lastNetCountersRaw = report.hasRawNetTotals
		p.lastNetPerInterface = report.netPerInterface
		p.lastTimestampMs = report.Timestamp
		return report
	}

	var upDelta, downDelta int64
	if report.netPerInterface != nil && p.lastNetPerInterface != nil {
		// 按接口独立基线：只累加两次采样都存在的接口的增量。
		// 新接口（隧道/VPN 起来）本轮只建基线，其历史累计流量不会被算成本周期增量。
		upDelta, downDelta = networkDelta(p.lastNetPerInterface, report.netPerInterface)
	} else {
		// 拿不到分接口数据时退回汇总差值，并保留原有的负值钳位。
		upDelta = speedTotalUp - p.lastNetUp
		downDelta = speedTotalDown - p.lastNetDown
		if upDelta < 0 {
			upDelta = 0
		}
		if downDelta < 0 {
			downDelta = 0
		}
	}

	// 速率分母用真实经过的毫秒数，而不是四舍五入后的整数秒：
	// 定时器抖动/网络延迟会把 2.5s 的真实间隔算成 3s，速率被低估约 17%。
	// 上报的 report_interval 字段仍保持整数秒（并受 2s 下限约束）。
	effectiveIntervalMs := float64(intervalSec) * 1000
	if report.Timestamp > 0 && p.lastTimestampMs > 0 {
		elapsedMs := report.Timestamp - p.lastTimestampMs
		if elapsedMs > 0 {
			effectiveIntervalMs = float64(elapsedMs)
		}
	}
	minIntervalMs := float64(minReportInterval / time.Millisecond)
	if effectiveIntervalMs < minIntervalMs {
		effectiveIntervalMs = minIntervalMs
	}
	effectiveIntervalSec := (int64(effectiveIntervalMs) + 500) / 1000
	if effectiveIntervalSec < int64(minReportInterval/time.Second) {
		effectiveIntervalSec = int64(minReportInterval / time.Second)
	}
	report.ReportInterval = int(effectiveIntervalSec)
	report.NetOut = int64(float64(upDelta) * 1000 / effectiveIntervalMs)
	report.NetIn = int64(float64(downDelta) * 1000 / effectiveIntervalMs)
	p.lastNetUp = speedTotalUp
	p.lastNetDown = speedTotalDown
	p.lastNetPerInterface = report.netPerInterface
	p.lastTimestampMs = report.Timestamp

	return report
}

func (p *reportPreparer) attachBasicInfoIfDue(report *Report, now time.Time) {
	if p == nil || report == nil {
		return
	}
	// Basic info is attached once per refresh and never retained for a retry.
	// A failed delivery is covered by the next periodic refresh.
	if p.lastBasicInfoAt.IsZero() || now.Sub(p.lastBasicInfoAt) >= basicInfoRefreshInterval {
		info := getBasicInfo()
		report.BasicInfo = &info
		p.lastBasicInfoAt = now
	}
}


