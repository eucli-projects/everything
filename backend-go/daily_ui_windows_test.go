//go:build windows && amd64 && everything_integration && everything_daily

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
)

// Only the self-isolated verify-daily runner owns this profile. The already
// running production sidecar reads setup on demand. No test switch is exposed
// through the product RPC.
func dailyService(t *testing.T) *service {
	t.Helper()
	id, sessionID := os.Getenv("EVERYTHING_DAILY_INSTANCE"), os.Getenv("EVERYTHING_DAILY_SESSION_ID")
	data, tmp := os.Getenv("EVERYTHING_DAILY_DATA_DIR"), os.Getenv("EVERYTHING_DAILY_TEMP_DIR")
	if !strings.HasPrefix(id, "everything-daily-") || id != sanitizeIdentityInstance(id) || sessionID == "" ||
		!filepath.IsAbs(data) || !strings.EqualFold(filepath.Clean(os.TempDir()), filepath.Clean(tmp)) ||
		filepath.Base(filepath.Dir(data)) != sessionID || filepath.Base(data) != "data" || filepath.Join(filepath.Dir(data), "temp") != filepath.Clean(tmp) {
		t.Fatal("daily UI requires a fresh isolated Everything test session")
	}
	svc := testService(t)
	var err error
	svc.identity, err = identityForChannelWithInstance(channelDev, id)
	if err != nil {
		t.Fatal(err)
	}
	svc.packageDir, err = filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	svc.dataDir = data
	for _, file := range []string{svc.setupPath(), svc.runtimeDir()} {
		if _, err = os.Lstat(file); !os.IsNotExist(err) {
			t.Fatal("fixture may not reuse a previous index or configuration")
		}
	}
	if err = svc.syncRuntimeBinariesLocked(); err != nil {
		t.Fatal(err)
	}
	return svc
}

func dailySamples(t *testing.T) string {
	t.Helper()
	scope := t.TempDir()
	put := func(name string) {
		file := filepath.Join(scope, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 47; i++ {
		put(fmt.Sprintf("fwalpha-%03d.txt", i))
	}
	put("north-中文💚,test.txt")
	// 4 + 4 + 6, minus two rows shared by node_modules and .git.
	for _, file := range []string{"node_modules/x", "node_modules/.git/x", "项目/.git/x", "target/x", "target/sub/y", "other/target/x", "other/target2/keep", "same-name-file/target"} {
		put(file)
	}
	return scope
}

func TestDailySearchUI(t *testing.T) {
	svc := dailyService(t)
	scope := dailySamples(t)
	state := svc.defaultSetupState()
	app := startPortableIndex(t, svc, state, scope)
	if err := svc.recordAppliedIndexLocked(state); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(os.Getenv("EVERYTHING_DAILY_EVIDENCE_DIR"), "fixture.pid"), []byte(fmt.Sprint(app.cmd.Process.Pid)), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	browser := exec.CommandContext(ctx, "node", filepath.Join(svc.packageDir, ".dev-tools", "general-verification-tools", "verify-daily", "browser.mjs"))
	browser.Dir = svc.packageDir
	browser.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	browser.Stdout = os.Stdout
	browser.Stderr = os.Stderr
	if err := browser.Start(); err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() { finished <- browser.Wait() }()
	observe := time.NewTicker(150 * time.Millisecond)
	defer observe.Stop()
	for {
		select {
		case err := <-finished:
			if err != nil {
				t.Fatalf("headless UI: %v", err)
			}
			return
		case <-observe.C:
			if !app.checkHidden(t) {
				observe.Stop()
			}
		}
	}
}
