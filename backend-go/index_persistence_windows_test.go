//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"syscall"
	"testing"
)

func TestSetupReplacementFailureKeepsAuthorizationAndPendingWork(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.EnabledAt = "original"
	state.RuntimeSHA256 = "old-hash"
	state.Index.ExcludedFolders = []string{"target"}
	state.PendingIndexUpdate = pendingReindex
	if err := svc.writeSetupStateLocked(state); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(svc.setupPath())
	if err != nil {
		t.Fatal(err)
	}
	// Permit reads and in-place writes but deny replacement. A truncating
	// implementation would damage the authorization despite this open handle.
	path, err := syscall.UTF16PtrFromString(svc.setupPath())
	if err != nil {
		t.Fatal(err)
	}
	handle, err := syscall.CreateFile(path, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(handle)
	next := state.Index
	next.IndexSize = false
	payload, err := json.Marshal(next)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.applyIndexSettingsLocked(payload); err == nil || !strings.Contains(err.Error(), "保存索引设置失败") {
		t.Fatalf("expected save failure before restart, got %v", err)
	}
	if err := svc.recordAppliedIndexLocked(state); err == nil {
		t.Fatal("expected acknowledgment to fail too")
	}
	if status := svc.runtimeStatusFromProbe(state, "1.4.1.1032", nil); !status.Ready {
		t.Fatalf("save failure masked a responsive engine: %+v", status)
	}
	info, err := svc.setupInfoLocked()
	if err != nil || !info.Configured || info.State.PendingIndexUpdate != pendingReindex || !info.State.Index.IndexSize {
		t.Fatalf("healthy probe acknowledged unsuccessful save: %+v (%v)", info, err)
	}
	if after, err := os.ReadFile(svc.setupPath()); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("failed save damaged setup: %s, %v", after, err)
	}
	if entries, err := os.ReadDir(svc.dataDir); err != nil || len(entries) != 1 {
		t.Fatalf("staging files left behind: %v (%v)", entries, err)
	}
}
