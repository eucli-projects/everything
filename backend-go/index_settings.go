package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
)

// Scope changes require a rebuild even when the last exclusion is removed:
// an existing Everything 1.4 DB can otherwise keep the old, incomplete file list.
const (
	pendingRestart = "restart"
	pendingReindex = "reindex"
)

type indexSettings struct {
	FastPathSort         bool     `json:"fastPathSort"`
	FastSizeSort         bool     `json:"fastSizeSort"`
	FastDateModifiedSort bool     `json:"fastDateModifiedSort"`
	ExcludedFolders      []string `json:"excludedFolders"`
}

func decodeIndexSettings(params json.RawMessage) (indexSettings, error) {
	// This operation replaces the whole policy. An omitted field must not silently
	// restore previously excluded folders or change an unrelated sort option.
	var in struct {
		FastPathSort         *bool    `json:"fastPathSort"`
		FastSizeSort         *bool    `json:"fastSizeSort"`
		FastDateModifiedSort *bool    `json:"fastDateModifiedSort"`
		ExcludedFolders      []string `json:"excludedFolders"`
	}
	decoder := json.NewDecoder(bytes.NewReader(params))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&in); err != nil {
		return indexSettings{}, fmt.Errorf("invalid index settings: %w", err)
	}
	if in.FastPathSort == nil || in.FastSizeSort == nil || in.FastDateModifiedSort == nil || in.ExcludedFolders == nil {
		return indexSettings{}, fmt.Errorf("incomplete index settings")
	}
	settings := indexSettings{
		FastPathSort: *in.FastPathSort, FastSizeSort: *in.FastSizeSort,
		FastDateModifiedSort: *in.FastDateModifiedSort, ExcludedFolders: in.ExcludedFolders,
	}
	return settings.normalized()
}

func normalizeIndexFolder(value string) (string, error) {
	if strings.ContainsAny(value, "\r\n\t\x00\"*?<>|") {
		return "", fmt.Errorf("排除目录含有不支持的字符")
	}
	folder := strings.TrimSpace(value)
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

func (state *setupState) stageIndexSettings(next indexSettings) bool {
	old := state.Index
	if !slices.EqualFunc(old.ExcludedFolders, next.ExcludedFolders, strings.EqualFold) {
		state.PendingIndexUpdate = pendingReindex
	} else if old.FastPathSort == next.FastPathSort && old.FastSizeSort == next.FastSizeSort && old.FastDateModifiedSort == next.FastDateModifiedSort {
		return false
	} else if state.PendingIndexUpdate != pendingReindex {
		state.PendingIndexUpdate = pendingRestart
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
		if err := writeJSON(svc.setupPath(), state); err != nil {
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
