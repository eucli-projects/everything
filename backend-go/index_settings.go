package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
)

const (
	pendingRestart = "restart"
	pendingReindex = "reindex"
)

type indexSettings struct {
	IndexSize            bool     `json:"indexSize"`
	IndexDateModified    bool     `json:"indexDateModified"`
	FastPathSort         bool     `json:"fastPathSort"`
	FastSizeSort         bool     `json:"fastSizeSort"`
	FastDateModifiedSort bool     `json:"fastDateModifiedSort"`
	ExcludedFolders      []string `json:"excludedFolders"`
}

func defaultIndexSettings() indexSettings {
	return indexSettings{
		IndexSize:         true,
		IndexDateModified: true,
		ExcludedFolders:   []string{},
	}
}

func normalizeIndexFolder(value string) (string, error) {
	if strings.ContainsAny(value, "\r\n\t\x00\"*?<>|") {
		return "", fmt.Errorf("排除目录含有不支持的字符")
	}
	folder := filepath.FromSlash(strings.TrimSpace(value))
	switch strings.ToLower(folder) {
	case "node_modules", ".git", "target":
		return strings.ToLower(folder), nil
	}
	// Custom rules are specific local directories, never globs or full drives.
	// A saved path on a disconnected volume must remain usable after reconnect.
	if !filepath.IsAbs(folder) || strings.HasPrefix(folder, `\\`) || strings.HasPrefix(folder, "//") {
		return "", fmt.Errorf("请选择本地文件夹的绝对路径：%s", folder)
	}
	folder = filepath.Clean(folder)
	tail := strings.TrimPrefix(folder, filepath.VolumeName(folder))
	if len(tail) <= 1 || strings.Contains(tail, ":") {
		return "", fmt.Errorf("无法排除整个磁盘或无效路径：%s", folder)
	}
	return folder, nil
}

func (settings indexSettings) normalized() (indexSettings, error) {
	if settings.FastSizeSort && !settings.IndexSize {
		return indexSettings{}, fmt.Errorf("大小快速排序需要开启文件大小索引")
	}
	if settings.FastDateModifiedSort && !settings.IndexDateModified {
		return indexSettings{}, fmt.Errorf("修改时间快速排序需要开启修改时间索引")
	}
	folders := make([]string, 0, len(settings.ExcludedFolders))
	seen := make(map[string]bool)
	for _, raw := range settings.ExcludedFolders {
		folder, err := normalizeIndexFolder(raw)
		if err != nil {
			return indexSettings{}, err
		}
		key := strings.ToLower(folder)
		if !seen[key] {
			seen[key] = true
			folders = append(folders, folder)
		}
	}
	slices.SortFunc(folders, func(a, b string) int { return strings.Compare(strings.ToLower(a), strings.ToLower(b)) })
	settings.ExcludedFolders = folders
	return settings, nil
}

// Everything 1.4.1.1032 picks up metadata and fast sorts on restart. Only
// scope changes (including removing the last exclusion) need -reindex.
func (settings indexSettings) changeFrom(old indexSettings) string {
	if !slices.EqualFunc(old.ExcludedFolders, settings.ExcludedFolders, strings.EqualFold) {
		return pendingReindex
	}
	if old.IndexSize != settings.IndexSize || old.IndexDateModified != settings.IndexDateModified ||
		old.FastPathSort != settings.FastPathSort || old.FastSizeSort != settings.FastSizeSort ||
		old.FastDateModifiedSort != settings.FastDateModifiedSort {
		return pendingRestart
	}
	return ""
}

func (state *setupState) stageIndexSettings(next indexSettings) bool {
	change := next.changeFrom(state.Index)
	if change == "" {
		return false
	}
	// Metadata and sort edits must not downgrade a pending scope rebuild.
	if state.PendingIndexUpdate != pendingReindex {
		state.PendingIndexUpdate = change
	}
	state.Index = next
	state.UpdatedAt = nowText()
	return true
}

// Validate only additions. Missing, previously saved paths can still be removed.
func (settings indexSettings) validateAddedFolders(previous indexSettings) error {
	for _, folder := range settings.ExcludedFolders {
		if !filepath.IsAbs(folder) {
			continue
		}
		if slices.ContainsFunc(previous.ExcludedFolders, func(v string) bool { return strings.EqualFold(v, folder) }) {
			continue
		}
		if _, err := normalizeExistingLocalPath(folder, "排除目录", true); err != nil {
			return err
		}
	}
	return nil
}

func (svc *service) applyIndexSettingsLocked(params json.RawMessage) (setupInfo, error) {
	next, err := decodeIndexSettings(params)
	if err != nil {
		return setupInfo{}, err
	}
	info, err := svc.setupInfoLocked()
	if err != nil {
		return setupInfo{}, err
	}
	if !info.Configured {
		return setupInfo{}, fmt.Errorf("请先启用全局索引")
	}
	state := info.State
	if state.stageIndexSettings(next) {
		if err := next.validateAddedFolders(info.State.Index); err != nil {
			return setupInfo{}, err
		}
		if err := svc.writeSetupStateLocked(state); err != nil {
			return setupInfo{}, fmt.Errorf("保存索引设置失败：%w", err)
		}
	}
	if state.PendingIndexUpdate == "" {
		return info, nil
	}
	if err := svc.restartRuntimeOnlyLocked(); err != nil {
		return setupInfo{}, fmt.Errorf("索引设置尚未生效，请重试：%w", err)
	}
	return svc.setupInfoLocked()
}

// Acknowledge only after the runtime has loaded its database. A failed save
// leaves the previous pending marker intact for a later retry.
func (svc *service) recordAppliedIndexLocked(state setupState) error {
	if state.PendingIndexUpdate == "" {
		return nil
	}
	state.PendingIndexUpdate = ""
	state.UpdatedAt = nowText()
	if err := svc.writeSetupStateLocked(state); err != nil {
		return fmt.Errorf("record applied index settings: %w", err)
	}
	return nil
}
