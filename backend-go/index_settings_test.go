package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestLegacySetupPreservesAuthorizationAndFullScope(t *testing.T) {
	svc := testService(t)
	doc := map[string]any{"schemaVersion": 1, "mode": "global", "instanceName": svc.identity.InstanceName, "enabledAt": "original", "runtimeSha256": "old-hash"}
	if err := writeJSON(svc.setupPath(), doc); err != nil {
		t.Fatal(err)
	}
	state, err := svc.readSetupStateLocked()
	if err != nil {
		t.Fatal(err)
	}
	if state.EnabledAt != "original" || state.RuntimeSHA256 != "old-hash" || state.Index.ExcludedFolders == nil || len(state.Index.ExcludedFolders) > 0 || state.PendingIndexUpdate != pendingRestart {
		t.Fatalf("legacy setup changed: %+v", state)
	}
	if slices.Contains(svc.runtimeArgs(state), "-reindex") {
		t.Fatal("upgrading fast sorts must not force a full reindex")
	}
	lines := strings.Join(state.Index.iniLines(), "\n")
	if !containsAll(lines, "fast_path_sort=0", "fast_size_sort=0", "fast_date_modified_sort=0", "index_size=1", "index_date_modified=1", "exclude_list_enabled=0") {
		t.Fatal(lines)
	}
}

func TestIndexChangeAndRetry(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.PendingIndexUpdate = ""
	if state.stageIndexSettings(state.Index) {
		t.Fatal("unchanged options should not restart")
	}
	options := indexSettings{FastSizeSort: true, FastDateModifiedSort: true, FastPathSort: true, ExcludedFolders: []string{}}
	if !state.stageIndexSettings(options) || state.PendingIndexUpdate != pendingRestart || slices.Contains(svc.runtimeArgs(state), "-reindex") {
		t.Fatal("sort changes require only a restart")
	}
	options.ExcludedFolders = []string{"node_modules"}
	if !state.stageIndexSettings(options) || !slices.Contains(svc.runtimeArgs(state), "-reindex") {
		t.Fatal("missing rebuild after exclusion")
	}
	options.FastPathSort = false
	if !state.stageIndexSettings(options) || state.PendingIndexUpdate != pendingReindex {
		t.Fatal("retry cannot drop a pending rebuild")
	}
	state.PendingIndexUpdate = ""
	options.ExcludedFolders = []string{}
	if !state.stageIndexSettings(options) || !slices.Contains(svc.runtimeArgs(state), "-reindex") {
		t.Fatal("restoring coverage requires rebuild too")
	}
}

func TestIndexINIUsesQuotedFolderNames(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	root := t.TempDir()
	path := filepath.Join(root, "资料, 测试")
	state.Index = indexSettings{FastDateModifiedSort: true, ExcludedFolders: []string{".GIT", "target", "node_modules", "TARGET", path, path + string(filepath.Separator)}}
	if err := svc.writeRuntimeConfigLocked(state); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(svc.runtimeConfigPath())
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if !containsAll(text, "fast_date_modified_sort=1", "fast_path_sort=0", "fast_size_sort=0", "exclude_list_enabled=1", `"node_modules"`, `".git"`, `"target"`, `"`+iniValue(path)+`"`) || strings.Count(text, "资料") != 1 || strings.Count(text, "target") != 1 {
		t.Fatal(text)
	}
	state.Index.ExcludedFolders = []string{"target\r\nallow_http_server=1"}
	if err := svc.writeRuntimeConfigLocked(state); err == nil {
		t.Fatal("line break accepted")
	}
}

func TestApplyIndexRejectsIncompleteOrInvalidInput(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.PendingIndexUpdate = ""
	state.Index.ExcludedFolders = []string{"target"}
	if err := writeJSON(svc.setupPath(), state); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`{}`, `null`, `{"excludedFolders":[]}`, `{"fastPathSort":false,"fastSizeSort":false,"fastDateModifiedSort":false,"excludedFolders":null}`} {
		if _, err := svc.dispatch(context.Background(), "everything.setup.applyIndex", json.RawMessage(bad)); err == nil {
			t.Fatalf("invalid request accepted: %s", bad)
		}
	}
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"..", "", `\\host\share\docs`, `*`, `custom`, file, filepath.Join(t.TempDir(), "absent"), ".git\nfolders=bad", filepath.VolumeName(file) + string(filepath.Separator)} {
		raw, err := json.Marshal(indexSettings{ExcludedFolders: []string{path}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = svc.applyIndexSettingsLocked(raw); err == nil {
			t.Errorf("invalid exclusion: %q", path)
		}
	}
	stored, err := svc.readSetupStateLocked()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(stored.Index.ExcludedFolders, state.Index.ExcludedFolders) || stored.PendingIndexUpdate != "" {
		t.Fatalf("invalid input reached disk: %+v", stored)
	}
}

func TestFailedActivationPersistsRetryAndIsolatesChannel(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.PendingIndexUpdate = ""
	state.EnabledAt = "original"
	if err := writeJSON(svc.setupPath(), state); err != nil {
		t.Fatal(err)
	}
	payload := json.RawMessage(`{"fastPathSort":false,"fastSizeSort":false,"fastDateModifiedSort":true,"excludedFolders":["target",".git","TARGET"]}`)
	// Fake service absent: the test cannot start a real system service or engine.
	if _, err := svc.dispatch(context.Background(), "everything.setup.applyIndex", payload); err == nil {
		t.Fatal("missing service must fail activation")
	}
	stored, err := svc.readSetupStateLocked()
	if err != nil {
		t.Fatal(err)
	}
	if stored.PendingIndexUpdate != pendingReindex || stored.EnabledAt != "original" || !slices.Equal(stored.Index.ExcludedFolders, []string{".git", "target"}) || !stored.Index.FastDateModifiedSort {
		t.Fatalf("not retryable: %+v", stored)
	}
	stored.PendingIndexUpdate = ""
	if err := writeJSON(svc.setupPath(), stored); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.applyIndexSettingsLocked(payload); err != nil {
		t.Fatalf("identical settings restarted engine: %v", err)
	}
	svc.identity, err = identityForChannel(channelDev)
	if err != nil {
		t.Fatal(err)
	}
	other, configured, err := svc.readSetupStateWithFlagLocked()
	if err != nil || configured || len(other.Index.ExcludedFolders) != 0 {
		t.Fatalf("leaked config: %+v (%v)", other, err)
	}
}

func TestPipeCSVContract(t *testing.T) {
	text := "\ufeff\"测试,💚.txt\",\"X:\\目录\",17,2026/12/12 12:12,A\r\nfolder,Y:\\,0,,HD\r\nuncertain,Z:\\,,,\r\n"
	items, err := parseSearchCSV(text)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || items[0].Name != "测试,💚.txt" || items[0].Kind != "file" || items[1].Kind != "folder" || items[2].Kind != "unknown" {
		t.Fatalf("unexpected CSV: %+v", items)
	}
	for _, bad := range []string{"only,four,1,fields", "invalid,invalid,1,2,D,unexpected", "\xff,path,1,2,D"} {
		if _, err := parseSearchCSV(bad); err == nil {
			t.Errorf("accepted malformed output: %q", bad)
		}
	}
	empty, err := parseSearchCSV("")
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatal("empty query result contract")
	}
}
