//go:build windows && amd64 && everything_integration

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// Own the process, not just its name. Only rounds of a single test share a DB.
type portableIndex struct {
	svc    *service
	cmd    *exec.Cmd
	exited chan struct{}
	closed bool
}

func startPortableIndex(t *testing.T, svc *service, state setupState, scope string) *portableIndex {
	t.Helper()
	id := svc.identity
	if id.Channel != channelDev || !strings.HasPrefix(id.InstanceName, everythingInstancePrefix+"-dev-") {
		t.Fatal("fixture requires a named development instance")
	}
	if window, err := runtimeWindow(id.InstanceName); err != nil || window != 0 {
		t.Fatalf("expected an unused instance: %v", err)
	}
	rel, err := filepath.Rel(os.TempDir(), scope)
	if err != nil || !filepath.IsLocal(rel) || rel == "." || strings.ContainsAny(scope, "\r\n\"\x00") {
		t.Fatal("scope must be a private test directory")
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
	cmd := newSanitizedCommand(svc.runtimeEverythingExePath(), svc.runtimeArgs(state)...)
	cmd.Dir = svc.runtimeBinDir()
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	app := &portableIndex{svc: svc, cmd: cmd, exited: make(chan struct{})}
	go func() { _ = cmd.Wait(); close(app.exited) }()
	t.Cleanup(func() { app.close(t) })
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-app.exited:
			t.Fatalf("test engine exited at startup: %v", cmd.ProcessState)
		default:
		}
		if !app.checkHidden(t) {
			t.FailNow()
		}
		loaded, err := runtimeDatabaseReady(id.InstanceName, 500*time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		if loaded {
			if !app.checkOwner(t) {
				t.FailNow()
			}
			app.checkScope(t, scope)
			t.Logf("isolated index ready: %s pid=%d", id.InstanceName, cmd.Process.Pid)
			return app
		}
		if !waitRuntimeInterval(60*time.Millisecond, svc.shutdownCh) {
			t.Fatal("fixture canceled")
		}
	}
	t.Fatal("isolated index readiness timeout")
	return nil
}

func (app *portableIndex) checkScope(t *testing.T, scope string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	// Ask the engine itself, not the UI (which can hide rows).
	page, err := app.svc.queries.query(ctx, app.svc.identity.InstanceName, indexQuery{Text: "*", Limit: 128})
	if err != nil || page.Total == 0 || page.Total > 128 || len(page.Results) != int(page.Total) {
		t.Fatalf("unexpected fixture coverage: total=%d err=%v", page.Total, err)
	}
	for _, row := range page.Results {
		rel, err := filepath.Rel(scope, row.FullPath)
		if err != nil || !filepath.IsLocal(rel) {
			t.Fatal("unexpected item outside fixture")
		}
	}
}

var (
	enumTestWindows     = user32.NewProc("EnumWindows")
	isTestWindowVisible = user32.NewProc("IsWindowVisible")
	testVisibleCallback = syscall.NewCallback(func(hwnd, pid uintptr) uintptr {
		var owner uint32
		runtimeWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&owner)))
		if uintptr(owner) == pid {
			if visible, _, _ := isTestWindowVisible.Call(hwnd); visible != 0 {
				return 0
			}
		}
		return 1
	})
)

func (app *portableIndex) checkHidden(t *testing.T) bool {
	t.Helper()
	if ok, _, _ := enumTestWindows.Call(testVisibleCallback, uintptr(app.cmd.Process.Pid)); ok == 0 {
		t.Errorf("visible test window or failed enumeration (pid %d)", app.cmd.Process.Pid)
		return false
	}
	return true
}

func (app *portableIndex) checkOwner(t *testing.T) bool {
	t.Helper()
	pid, err := indexRuntimePID(app.svc.identity.InstanceName)
	if err != nil || int(pid) != app.cmd.Process.Pid {
		t.Errorf("refusing foreign window (expected pid %d): %v", app.cmd.Process.Pid, err)
		return false
	}
	return true
}

func (app *portableIndex) close(t *testing.T) {
	t.Helper()
	if app.closed {
		return
	}
	app.closed = true
	select {
	case <-app.exited:
		t.Errorf("test engine exited unexpectedly: %v", app.cmd.ProcessState)
		return
	default:
	}
	app.checkHidden(t)
	if !app.checkOwner(t) {
		return
	}
	if err := app.svc.stopRuntimeLocked(); err != nil {
		t.Errorf("graceful fixture shutdown: %v", err)
		return
	}
	select {
	case <-app.exited:
		if !app.cmd.ProcessState.Success() {
			t.Errorf("test engine failed: %v", app.cmd.ProcessState)
		}
	case <-time.After(3 * time.Second):
		t.Error("test engine did not exit")
	}
}
