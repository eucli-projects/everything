package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestIndexRequestRequiresOneExactPolicy(t *testing.T) {
	const valid = `{"indexSize":false,"indexDateModified":false,"fastPathSort":true,"fastSizeSort":false,"fastDateModifiedSort":false,"excludedFolders":[]}`
	settings, err := decodeIndexSettings(json.RawMessage("\n" + valid + "\t"))
	if err != nil || settings.IndexSize || settings.IndexDateModified || !settings.FastPathSort || settings.ExcludedFolders == nil {
		t.Fatalf("valid explicit false values lost: %+v, %v", settings, err)
	}
	for _, bad := range []string{
		`null`, `[]`, valid + `{}`, valid + ` trailing`,
		strings.Replace(valid, `"indexSize":false,`, "", 1),
		strings.Replace(valid, `"indexDateModified":false,`, "", 1),
		strings.Replace(valid, `"indexSize":false,"indexDateModified":false,`, "", 1),
		strings.Replace(valid, `"fastSizeSort":false,`, "", 1),
		strings.Replace(valid, `"indexSize":false`, `"indexSize":null`, 1),
		strings.Replace(valid, `"indexDateModified":false`, `"indexDateModified":0`, 1),
		strings.Replace(valid, `"fastPathSort":true`, `"fastPathSort":"true"`, 1),
		strings.Replace(valid, `"fastSizeSort":false`, `"fastSizeSort":true`, 1),
		strings.Replace(valid, `"fastDateModifiedSort":false`, `"fastDateModifiedSort":true`, 1),
		strings.Replace(valid, `"indexSize"`, `"IndexSize"`, 1),
		strings.Replace(valid, `{`, `{"indexSize":true,`, 1),
		strings.Replace(valid, `{`, `{"excludedFolders":["target"],`, 1),
		strings.Replace(valid, `{`, `{"indexRecentChanges":false,`, 1),
		strings.Replace(valid, `[]`, `null`, 1),
		strings.Replace(valid, `[]`, `[null]`, 1),
		strings.Replace(valid, `[]`, `[42]`, 1),
		strings.Replace(valid, `[]`, "[\"C:\\bad\xff\"]", 1),
	} {
		if _, err := decodeIndexSettings(json.RawMessage(bad)); err == nil {
			t.Errorf("accepted invalid request %q", bad)
		}
	}
}

func TestManualMetadataChangeOnLegacyAuthorization(t *testing.T) {
	svc := testService(t)
	legacy := map[string]any{
		"schemaVersion": 1, "mode": setupModeGlobal, "instanceName": svc.identity.InstanceName,
		"serviceName": svc.identity.ServiceName, "enabledAt": "original", "updatedAt": "earlier",
		"runtimeVersion": "1.4.1.1032", "runtimeSha256": "old-hash",
	}
	if err := writeJSON(svc.setupPath(), legacy); err != nil {
		t.Fatal(err)
	}
	next := defaultIndexSettings()
	next.IndexDateModified = false
	payload, err := json.Marshal(next)
	if err != nil {
		t.Fatal(err)
	}
	check := func(pending string) setupState {
		t.Helper()
		info, err := svc.setupInfoLocked()
		state := info.State
		if err != nil || !info.Configured || state.PendingIndexUpdate != pending || state.Index.changeFrom(next) != "" ||
			state.EnabledAt != "original" || state.RuntimeVersion != "1.4.1.1032" || state.RuntimeSHA256 != "old-hash" ||
			state.InstanceName != svc.identity.InstanceName || state.ServiceName != svc.identity.ServiceName {
			t.Fatalf("lost legacy authorization or requested policy: %+v (%v)", info, err)
		}
		return state
	}
	// No fake service is running. The initial edit and an identical retry
	// must both try activation, even if the previous engine still responds.
	for range 2 {
		if _, err := svc.applyIndexSettingsLocked(payload); err == nil || !strings.Contains(err.Error(), "尚未生效") {
			t.Fatalf("expected a restart attempt: %v", err)
		}
		state := check(pendingRestart)
		if status := svc.runtimeStatusFromProbe(state, "1.4.1.1032", nil); !status.Ready {
			t.Fatalf("a failed update must not hide a live engine: %+v", status)
		}
	}
	if err := svc.recordAppliedIndexLocked(check(pendingRestart)); err != nil {
		t.Fatal(err)
	}
	check("")
}

func TestExistingIndexSetupMigratesWithoutLosingFoldersOrConsent(t *testing.T) {
	svc := testService(t)
	offline := filepath.Join(t.TempDir(), "未连接, 目录")
	doc := map[string]any{
		"schemaVersion": 1, "mode": setupModeGlobal, "instanceName": svc.identity.InstanceName,
		"enabledAt": "original", "runtimeVersion": "1.4.1.1032", "runtimeSha256": "old-hash",
		"pendingIndexUpdate": "",
		"index": map[string]any{
			"fastPathSort": true, "fastSizeSort": true, "fastDateModifiedSort": false,
			"excludedFolders": []string{"target", offline, ".git"},
		},
	}
	if err := writeJSON(svc.setupPath(), doc); err != nil {
		t.Fatal(err)
	}
	info, err := svc.setupInfoLocked()
	if err != nil || !info.Configured || info.State.PendingIndexUpdate != "" {
		t.Fatalf("old setup not recognized: %+v, %v", info, err)
	}
	index := info.State.Index
	if !index.IndexSize || !index.IndexDateModified || !index.FastPathSort || !index.FastSizeSort || index.FastDateModifiedSort ||
		len(index.ExcludedFolders) != 3 || !slices.Contains(index.ExcludedFolders, offline) || !slices.Contains(index.ExcludedFolders, ".git") || !slices.Contains(index.ExcludedFolders, "target") {
		t.Fatalf("old index changed: %+v", index)
	}
	index.IndexSize, index.FastSizeSort = false, false
	payload, err := json.Marshal(index)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.applyIndexSettingsLocked(payload); err == nil || !strings.Contains(err.Error(), "尚未生效") {
		t.Fatalf("offline folder must not prevent staging: %v", err)
	}
	migrated, err := svc.readSetupStateLocked()
	if err != nil {
		t.Fatal(err)
	}
	if migrated.PendingIndexUpdate != pendingRestart || slices.Contains(svc.runtimeArgs(migrated), "-reindex") ||
		migrated.Index.changeFrom(index) != "" || migrated.EnabledAt != "original" || migrated.RuntimeSHA256 != "old-hash" ||
		migrated.RuntimeVersion != "1.4.1.1032" || migrated.ServiceName != svc.identity.ServiceName {
		t.Fatalf("migration lost authorization or index: %+v", migrated)
	}
	var saved struct {
		Index json.RawMessage `json:"index"`
	}
	if err := readJSON(svc.setupPath(), &saved); err != nil {
		t.Fatal(err)
	}
	if policy, err := decodeIndexSettings(saved.Index); err != nil || policy.changeFrom(index) != "" {
		t.Fatalf("save didn't write a full six-field policy: %s (%v)", saved.Index, err)
	}
}

func TestInvalidSetupNeverBecomesAuthorizationOrGetsReplaced(t *testing.T) {
	svc := testService(t)
	auth := fmt.Sprintf(`"schemaVersion":1,"mode":"global","instanceName":%q`, svc.identity.InstanceName)
	valid, err := json.Marshal(defaultIndexSettings())
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		`null`, `{}`, `{"schemaVersion":1}`, `{"mode":"global"}`, `{"instanceName":"wrong"}`,
		`{` + auth + `,"serviceName":"wrong"}`, `{` + auth + `,"mode":"global"}`,
		`{` + auth + `,"pendingIndexUpdate":"reindex"}`, `{` + auth + `,"index":null}`,
		`{` + auth + `,"Index":` + string(valid) + `}`, `{` + auth + `,"index":{}}`,
		`{` + auth + `,"index":` + string(valid) + `,"pendingIndexUpdate":null}`,
		`{` + auth + `,"index":` + string(valid) + `,"pendingIndexUpdate":"unknown"}`,
		`{` + auth + `,"index":` + strings.Replace(string(valid), `"indexSize":true,`, "", 1) + `}`,
		`{` + auth + `,"index":` + strings.Replace(string(valid), `"indexSize":true`, `"indexSize":null`, 1) + `}`,
		`{` + auth + `,"index":` + strings.Replace(string(valid), `"indexSize":true`, `"indexSize":false,"indexSize":true`, 1) + `}`,
		`{` + auth + `,"index":`,
		`{` + auth + `,"index":{"indexSize":false,"indexDateModified":true,"fastPathSort":false,"fastSizeSort":true,"fastDateModifiedSort":false,"excludedFolders":[]}}`,
	} {
		if err := os.WriteFile(svc.setupPath(), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, configured, err := svc.readSetupStateWithFlagLocked(); err == nil || configured {
			t.Errorf("invalid setup accepted: %s", bad)
		}
		if _, err := svc.applyIndexSettingsLocked(valid); err == nil {
			t.Errorf("applied to invalid setup: %s", bad)
		}
		if after, err := os.ReadFile(svc.setupPath()); err != nil || !bytes.Equal(after, []byte(bad)) {
			t.Fatalf("invalid setup was overwritten: %s, %v", after, err)
		}
	}
}
