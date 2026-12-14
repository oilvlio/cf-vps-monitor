package main

import (
	"errors"
	"testing"

	"github.com/shirou/gopsutil/v4/disk"
)

func mountpoints(partitions []disk.PartitionStat) []string {
	result := make([]string, 0, len(partitions))
	for _, partition := range partitions {
		result = append(result, partition.Mountpoint)
	}
	return result
}

func TestMountExcludeUsesPathBoundary(t *testing.T) {
	partitions := []disk.PartitionStat{
		{Device: "/dev/sda1", Mountpoint: "/", Fstype: "ext4"},
		{Device: "/dev/sda2", Mountpoint: "/boot", Fstype: "ext4"},
		{Device: "/dev/sda3", Mountpoint: "/boot/efi", Fstype: "vfat"},
		{Device: "/dev/sdb1", Mountpoint: "/bootstrap", Fstype: "ext4"},
		{Device: "/dev/sdc1", Mountpoint: "/mnt/a", Fstype: "ext4"},
		{Device: "/dev/sdc2", Mountpoint: "/mnt/a/b", Fstype: "ext4"},
	}
	for _, tc := range []struct {
		name    string
		exclude string
		want    []string
	}{
		{"a mount pattern also covers the mounts below it", "/boot", []string{"/", "/bootstrap", "/mnt/a", "/mnt/a/b"}},
		{"a trailing slash does not change the boundary", "/boot/", []string{"/", "/bootstrap", "/mnt/a", "/mnt/a/b"}},
		{"a sibling with the same prefix is not touched", "/boot/efi", []string{"/", "/boot", "/bootstrap", "/mnt/a", "/mnt/a/b"}},
		{"a glob covers deeper mounts too", "/mnt/*", []string{"/", "/boot", "/boot/efi", "/bootstrap"}},
		{"root excludes only the root mount", "/", []string{"/boot", "/boot/efi", "/bootstrap", "/mnt/a", "/mnt/a/b"}},
		{"device and filesystem patterns still match the whole value", "vfat,/dev/sdb1", []string{"/", "/boot", "/mnt/a", "/mnt/a/b"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := mountpoints(selectDiskPartitions(partitions, "", tc.exclude))
			if len(got) != len(tc.want) {
				t.Fatalf("exclude %q kept %v, want %v", tc.exclude, got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Fatalf("exclude %q kept %v, want %v", tc.exclude, got, tc.want)
				}
			}
		})
	}
}

func diskSource(partitions []disk.PartitionStat, usage func(string) (*disk.UsageStat, error)) nodeMetricSource {
	return nodeMetricSource{
		partitions: func(bool) ([]disk.PartitionStat, error) { return partitions, nil },
		diskUsage:  usage,
	}
}

func TestDiskTotalsAreUnavailableWhenAMountCannotBeRead(t *testing.T) {
	partitions := []disk.PartitionStat{
		{Device: "/dev/sda1", Mountpoint: "/", Fstype: "ext4"},
		{Device: "/dev/sdb1", Mountpoint: "/data", Fstype: "xfs"},
	}
	source := diskSource(partitions, func(name string) (*disk.UsageStat, error) {
		if name == "/data" {
			return nil, errors.New("statfs timed out")
		}
		return &disk.UsageStat{Used: 20, Total: 100}, nil
	})
	if used, total := source.diskUsageTotals("", ""); used != nil || total != nil {
		t.Fatalf("a partial sum must not be reported as the node total, got %v %v", used, total)
	}
	// 用户用规则排除掉有问题的挂载点后，剩下的就是完整的总量。
	used, total := source.diskUsageTotals("", "/data")
	if used == nil || total == nil || *used != 20 || *total != 100 {
		t.Fatalf("excluding the unreadable mount restores a complete total, got %v %v", used, total)
	}
}

func TestDiskTotalsIgnoreAFailedBindMountOfAReadableDevice(t *testing.T) {
	partitions := []disk.PartitionStat{
		{Device: "/dev/sda1", Mountpoint: "/", Fstype: "ext4"},
		{Device: "/dev/sda1", Mountpoint: "/var/bind", Fstype: "ext4"},
	}
	source := diskSource(partitions, func(name string) (*disk.UsageStat, error) {
		if name == "/var/bind" {
			return nil, errors.New("permission denied")
		}
		return &disk.UsageStat{Used: 20, Total: 100}, nil
	})
	used, total := source.diskUsageTotals("", "")
	if used == nil || total == nil || *used != 20 || *total != 100 {
		t.Fatalf("the same device was read through another mount, got %v %v", used, total)
	}
}

func TestDiskTotalsWithExplicitIncludeRequireEveryMount(t *testing.T) {
	partitions := []disk.PartitionStat{
		{Device: "/dev/sda1", Mountpoint: "/", Fstype: "ext4"},
		{Device: "/dev/sda1", Mountpoint: "/shared", Fstype: "ext4"},
	}
	source := diskSource(partitions, func(name string) (*disk.UsageStat, error) {
		if name == "/shared" {
			return nil, errors.New("statfs timed out")
		}
		return &disk.UsageStat{Used: 20, Total: 100}, nil
	})
	if used, total := source.diskUsageTotals("/,/shared", ""); used != nil || total != nil {
		t.Fatalf("every explicitly included mount is expected, got %v %v", used, total)
	}
}
