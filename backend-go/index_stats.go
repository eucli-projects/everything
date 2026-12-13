package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

const indexStatsTimeout = 20 * time.Second

type indexCountFunc func(ctx context.Context, instance, query string) (uint32, error)

type indexResourceStats struct {
	InstanceName           string            `json:"instanceName"`
	SampledAt              string            `json:"sampledAt"`
	TotalCount             uint32            `json:"totalCount"`
	PrivateWorkingSetBytes *uint64           `json:"privateWorkingSetBytes"`
	MemoryError            string            `json:"memoryError,omitempty"`
	Drives                 []indexDriveStats `json:"drives"`
	DrivesError            string            `json:"drivesError,omitempty"`
	Rules                  []indexRuleStats  `json:"rules"`
	UnionCount             *uint32           `json:"unionCount"`
}

type indexDriveStats struct {
	Root  string `json:"root"`
	Count uint32 `json:"count"`
}

type indexRuleStats struct {
	Folder string `json:"folder"`
	// nil means the entire scope is already excluded, not that it was empty.
	Count *uint32 `json:"count"`
}

func decodeIndexStats(params json.RawMessage) (indexSettings, error) {
	draft := defaultIndexSettings()
	fields := map[string]any{"excludedFolders": &draft.ExcludedFolders}
	if err := readSetupObject(params, fields); err != nil {
		return indexSettings{}, fmt.Errorf("无效的索引统计参数：%w", err)
	}
	if len(fields) != 0 {
		return indexSettings{}, fmt.Errorf("统计需要明确指定 excludedFolders")
	}
	return draft.normalized()
}

// Read the applied policy once. Never hold the service lock across IPC or wait
// behind a restart that may take minutes. A pending policy is not a baseline.
func (svc *service) appliedIndexSettings() (indexSettings, error) {
	if !svc.mu.TryRLock() {
		return indexSettings{}, fmt.Errorf("搜索引擎正在更新，请稍后重新统计")
	}
	defer svc.mu.RUnlock()
	state, err := svc.readSetupStateLocked()
	if err != nil {
		return indexSettings{}, err
	}
	if state.PendingIndexUpdate != "" {
		return indexSettings{}, fmt.Errorf("请先应用待生效的索引设置，再统计资源")
	}
	return state.Index, nil
}

func (svc *service) indexStats(ctx context.Context, params json.RawMessage, count indexCountFunc) (indexResourceStats, error) {
	ctx, cancel := context.WithTimeout(ctx, indexStatsTimeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return indexResourceStats{}, err
	}
	draft, err := decodeIndexStats(params)
	if err != nil {
		return indexResourceStats{}, err
	}
	applied, err := svc.appliedIndexSettings()
	if err != nil {
		return indexResourceStats{}, err
	}
	if err := draft.validateAddedFolders(applied); err != nil {
		return indexResourceStats{}, err
	}
	stats, err := sampleIndexStats(ctx, svc.identity.InstanceName, applied.ExcludedFolders, draft.ExcludedFolders, count)
	if errors.Is(err, context.DeadlineExceeded) {
		return indexResourceStats{}, fmt.Errorf("索引统计超时，请稍后重试：%w", err)
	}
	return stats, err
}

func sampleIndexStats(ctx context.Context, instance string, applied, draft []string, count indexCountFunc) (indexResourceStats, error) {
	if err := ctx.Err(); err != nil {
		return indexResourceStats{}, err
	}
	deadline, _ := ctx.Deadline()
	ready, err := runtimeDatabaseReady(instance, minDuration(runtimeStatusTimeout, time.Until(deadline)))
	if err != nil {
		return indexResourceStats{}, fmt.Errorf("无法确认索引状态：%w", err)
	}
	if !ready {
		return indexResourceStats{}, fmt.Errorf("专属 Everything 实例的索引尚未就绪")
	}

	stats := indexResourceStats{InstanceName: instance, SampledAt: nowText()}
	pid, err := indexRuntimePID(instance)
	if err != nil {
		stats.MemoryError = err.Error()
	} else if size, err := indexPrivateWorkingSet(pid); err != nil {
		stats.MemoryError = err.Error()
	} else {
		stats.PrivateWorkingSetBytes = &size
	}
	roots, err := indexFixedDrives()
	if err != nil {
		stats.DrivesError = err.Error()
	}
	if err := stats.countEntries(ctx, count, roots, applied, draft); err != nil {
		return indexResourceStats{}, err
	}
	// A restart can replace the window between queries. Do not combine samples
	// from different processes even if the new instance has the same name.
	if pid != 0 {
		current, err := indexRuntimePID(instance)
		if err != nil || current != pid {
			return indexResourceStats{}, fmt.Errorf("统计期间专属实例已变化，请重新统计")
		}
	}
	return stats, nil
}
