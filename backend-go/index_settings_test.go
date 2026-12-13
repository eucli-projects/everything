package main

import (
	"bytes"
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
	before, err := os.ReadFile(svc.setupPath())
	if err != nil {
		t.Fatal(err)
	}
	info, err := svc.setupInfoLocked()
	if err != nil || !info.Configured {
		t.Fatalf("existing authorization not recognized: %+v (%v)", info, err)
	}
	state := info.State
	if state.EnabledAt != "original" || state.RuntimeSHA256 != "old-hash" || state.Index.ExcludedFolders == nil || len(state.Index.ExcludedFolders) > 0 || state.PendingIndexUpdate != pendingRestart {
		t.Fatalf("legacy setup changed: %+v", state)
	}
	if slices.Contains(svc.runtimeArgs(state), "-reindex") {
		t.Fatal("upgrading fast sorts must not force a full reindex")
	}
	// A successful probe must not cause App.connect to restart a running
	// pre-upgrade instance, or acknowledge a policy it has not loaded.
	svc.runtimeStartupError = "Everything runtime has not been started yet"
	status := svc.runtimeStatusFromProbe(state, "1.4.1.1032", nil)
	if !status.Ready || status.Error != "" || status.Version != "1.4.1.1032" {
		t.Fatalf("healthy legacy runtime would be restarted: %+v", status)
	}
	if after, err := os.ReadFile(svc.setupPath()); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("health check must not migrate setup: %s (%v)", after, err)
	}
	payload, err := json.Marshal(state.Index)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.applyIndexSettingsLocked(payload); err == nil || !strings.Contains(err.Error(), "尚未生效") {
		t.Fatalf("explicit apply must still attempt activation: %v", err)
	}
	if after, err := os.ReadFile(svc.setupPath()); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("failed explicit apply changed old setup: %s (%v)", after, err)
	}
	lines := strings.Join(state.Index.iniLines(), "\n")
	if !containsAll(lines, "fast_path_sort=0", "fast_size_sort=0", "fast_date_modified_sort=0", "index_size=1", "index_date_modified=1", "index_recent_changes=1", "exclude_list_enabled=0") {
		t.Fatal(lines)
	}
	if err := svc.recordAppliedIndexLocked(state); err != nil {
		t.Fatal(err)
	}
	applied, saved, err := svc.readSetupStateWithFlagLocked()
	if err != nil || !saved || applied.PendingIndexUpdate != "" || applied.EnabledAt != "original" ||
		applied.RuntimeSHA256 != "old-hash" || applied.Index.changeFrom(state.Index) != "" {
		t.Fatalf("legacy authorization did not survive acknowledgment: %+v, %v", applied, err)
	}
}

func TestIndexChangeAndRetry(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.PendingIndexUpdate = ""
	if state.stageIndexSettings(state.Index) {
		t.Fatal("unchanged options should not restart")
	}
	options := state.Index
	options.FastSizeSort, options.FastDateModifiedSort, options.FastPathSort = true, true, true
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
	options.IndexSize, options.FastSizeSort = false, false
	if !state.stageIndexSettings(options) || state.PendingIndexUpdate != pendingReindex || !slices.Contains(svc.runtimeArgs(state), "-reindex") {
		t.Fatal("metadata edits must preserve a pending scope rebuild")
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
	state.Index.FastDateModifiedSort = true
	state.Index.ExcludedFolders = []string{".GIT", "target", "node_modules", "TARGET", path, path + string(filepath.Separator)}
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
	payload := json.RawMessage(`{"indexSize":false,"indexDateModified":true,"fastPathSort":false,"fastSizeSort":false,"fastDateModifiedSort":true,"excludedFolders":["target",".git","TARGET"]}`)
	// Fake service absent: the test cannot start a real system service or engine.
	if _, err := svc.dispatch(context.Background(), "everything.setup.applyIndex", payload); err == nil {
		t.Fatal("missing service must fail activation")
	}
	stored, err := svc.readSetupStateLocked()
	if err != nil {
		t.Fatal(err)
	}
	if stored.PendingIndexUpdate != pendingReindex || stored.EnabledAt != "original" || stored.Index.IndexSize || !stored.Index.IndexDateModified || !slices.Equal(stored.Index.ExcludedFolders, []string{".git", "target"}) || !stored.Index.FastDateModifiedSort {
		t.Fatalf("not retryable: %+v", stored)
	}
	if status := svc.runtimeStatusFromProbe(stored, "1.4.1.1032", nil); !status.Ready || status.Error != "" {
		t.Fatalf("a pending scope change is not a failed probe: %+v", status)
	}
	if status := svc.runtimeStatusFromProbe(stored, "", os.ErrNotExist); status.Ready || status.Error == "" {
		t.Fatalf("unreachable engine should be started on connect: %+v", status)
	}
	if _, err := svc.applyIndexSettingsLocked(payload); err == nil || !strings.Contains(err.Error(), "尚未生效") {
		t.Fatalf("same request must retry pending work: %v", err)
	}
	if err := svc.recordAppliedIndexLocked(stored); err != nil {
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

func TestMetadataIndexLifecycle(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	if !state.Index.IndexSize || !state.Index.IndexDateModified || state.Index.FastPathSort || state.Index.FastSizeSort || state.Index.FastDateModifiedSort || state.Index.ExcludedFolders == nil || len(state.Index.ExcludedFolders) != 0 {
		t.Fatalf("unsafe defaults: %+v", state.Index)
	}
	if err := svc.recordAppliedIndexLocked(state); err != nil {
		t.Fatal(err)
	}
	for _, round := range []struct {
		size, date       bool
		iniSize, iniDate string
	}{
		{false, true, "index_size=0", "index_date_modified=1"},
		{false, false, "index_size=0", "index_date_modified=0"},
		{true, false, "index_size=1", "index_date_modified=0"},
		{true, true, "index_size=1", "index_date_modified=1"},
	} {
		next := defaultIndexSettings()
		next.IndexSize, next.IndexDateModified = round.size, round.date
		payload, err := json.Marshal(next)
		if err != nil {
			t.Fatal(err)
		}
		// Only the fake service is present. A restart fails after staging.
		if _, err := svc.applyIndexSettingsLocked(payload); err == nil || !strings.Contains(err.Error(), "尚未生效") {
			t.Fatalf("expected staged policy: %v", err)
		}
		pending, err := svc.readSetupStateLocked()
		if err != nil {
			t.Fatal(err)
		}
		if pending.PendingIndexUpdate != pendingRestart || slices.Contains(svc.runtimeArgs(pending), "-reindex") {
			t.Fatalf("metadata-only changes require a restart without -reindex: %+v", pending)
		}
		if err := svc.writeRuntimeConfigLocked(pending); err != nil {
			t.Fatal(err)
		}
		ini, err := os.ReadFile(svc.runtimeConfigPath())
		if err != nil {
			t.Fatal(err)
		}
		if !containsAll(string(ini), round.iniSize, round.iniDate, "index_recent_changes=1", "exclude_list_enabled=0", "exclude_folders=\r\n") {
			t.Fatalf("unexpected INI: %s", ini)
		}
		if err := svc.recordAppliedIndexLocked(pending); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			applied, err := svc.readSetupStateLocked()
			if err != nil {
				t.Fatal(err)
			}
			if applied.Index.changeFrom(next) != "" || applied.PendingIndexUpdate != "" || slices.Contains(svc.runtimeArgs(applied), "-reindex") {
				t.Fatalf("ordinary startup lost policy or rebuilt: %+v", applied)
			}
			if err := svc.recordAppliedIndexLocked(applied); err != nil {
				t.Fatal(err)
			}
		}
	}
}
