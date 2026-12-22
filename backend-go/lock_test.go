package main

import (
	"strings"
	"testing"
)

func TestAcquireDataDirLockExclusiveAndReacquirable(t *testing.T) {
	dir := t.TempDir()

	first, err := acquireDataDirLock(dir)
	if err != nil {
		t.Fatalf("first lock acquire failed: %v", err)
	}

	if second, err := acquireDataDirLock(dir); err == nil {
		_ = second.Close()
		_ = first.Close()
		t.Fatal("expected second concurrent lock on same data dir to fail")
	} else if !strings.Contains(err.Error(), errCodeDataDirInUse) {
		_ = first.Close()
		t.Fatalf("expected error containing %s, got: %v", errCodeDataDirInUse, err)
	}

	if err := first.Close(); err != nil {
		t.Fatalf("close first lock failed: %v", err)
	}

	reacquired, err := acquireDataDirLock(dir)
	if err != nil {
		t.Fatalf("reacquire after close failed: %v", err)
	}
	if err := reacquired.Close(); err != nil {
		t.Fatalf("close reacquired lock failed: %v", err)
	}
}
