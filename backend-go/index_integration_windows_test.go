//go:build windows && everything_integration

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Run only when explicitly requested. The original engine gets a unique name,
// no volumes or service, and just the local fixture. Never use a user's DB.
func TestPortableIndexLifecycle(t *testing.T) {
	svc := testService(t)
	var err error
	svc.identity, err = identityForChannelWithInstance(channelDev, fmt.Sprintf("probe%d-%d", os.Getpid(), time.Now().UnixNano()))
	if err != nil {
		t.Fatal(err)
	}
	svc.packageDir, err = filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.syncRuntimeBinariesLocked(); err != nil {
		t.Fatal(err)
	}
	scope := t.TempDir()
	marker := "探针, 文件💚.txt"
	for _, rel := range []string{"保留", "node_modules", `子目录\node_modules`, "node_modules2", ".git", "target", "target2", "自定义, 路径"} {
		dir := filepath.Join(scope, rel)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, marker), []byte("verified"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		if err := svc.stopRuntimeLocked(); err != nil {
			t.Error(err)
		}
	})
	state := svc.defaultSetupState()
	rounds := []struct {
		options  indexSettings
		expected int
	}{
		{indexSettings{FastPathSort: true, FastSizeSort: true, FastDateModifiedSort: true}, 8},
		{indexSettings{}, 8},
		{indexSettings{ExcludedFolders: []string{"node_modules", ".git", "target", filepath.Join(scope, "自定义, 路径")}}, 3},
		{indexSettings{}, 8},
	}
	for i, round := range rounds {
		state.stageIndexSettings(round.options)
		if err := svc.stopRuntimeLocked(); err != nil {
			t.Fatal(err)
		}
		if err := svc.writeRuntimeConfigLocked(state); err != nil {
			t.Fatal(err)
		}
		config, err := os.OpenFile(svc.runtimeConfigPath(), os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		_, writeErr := fmt.Fprintf(config, "auto_include_fixed_volumes=0\r\nauto_include_fixed_refs_volumes=0\r\nauto_include_removable_volumes=0\r\nauto_include_removable_refs_volumes=0\r\nfolders=\"%s\"\r\nfolder_monitor_changes=0\r\n", iniValue(scope))
		if err := config.Close(); err != nil {
			t.Fatal(err)
		}
		if writeErr != nil {
			t.Fatal(writeErr)
		}
		args := svc.runtimeArgs(state)
		if err := runDetached(svc.runtimeEverythingExePath(), args...); err != nil {
			t.Fatal(err)
		}
		if err := svc.waitRuntimeReadyLocked(); err != nil {
			t.Fatal(err)
		}
		state.PendingIndexUpdate = ""
		search := func(q, folder string) []searchResult {
			t.Helper()
			params, err := json.Marshal(map[string]string{"query": q, "scopePath": folder})
			if err != nil {
				t.Fatal(err)
			}
			hits, err := svc.search(context.Background(), params)
			if err != nil {
				t.Fatal(err)
			}
			return hits.Results
		}
		hits := search("探针", "")
		t.Logf("round %d, reindex=%t, hits=%d", i, slices.Contains(args, "-reindex"), len(hits))
		if len(hits) != round.expected {
			t.Fatalf("got %d hits, want %d", len(hits), round.expected)
		}
		for _, hit := range hits {
			if hit.Kind != "file" || hit.Name != marker || hit.Size != "8" || hit.ModifiedAt == "" || !strings.HasPrefix(hit.FullPath, scope) {
				t.Fatalf("bad row: %+v", hit)
			}
		}
		if dir := search("node_modules2", scope); len(dir) != 1 || dir[0].Kind != "folder" {
			t.Fatalf("folder query: %+v", dir)
		}
		if kept := search("探针", filepath.Join(scope, "target2")); len(kept) != 1 {
			t.Fatalf("scoped search: %+v", kept)
		}
	}
}
