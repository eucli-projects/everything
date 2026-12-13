//go:build windows

package main

import (
	"errors"
	"os"
	"strings"
	"syscall"
	"testing"
	"unsafe"
)

func TestIndexStatsRequiresPrivateResidentBytes(t *testing.T) {
	m := indexMemoryCounters{PrivateUsage: 6000, WorkingSetSize: 4000, PrivateWorkingSetSize: 2500}
	m.Size = uint32(unsafe.Sizeof(m))
	if n, err := m.privateBytes(); n != 2500 || err != nil {
		t.Fatalf("private working set: %d, %v", n, err)
	}
	for _, n := range []uintptr{0, 4001} {
		m.PrivateWorkingSetSize = n
		if got, err := m.privateBytes(); got != 0 || err == nil {
			t.Fatalf("mixed private commit or total working set into sample: %d, %v", got, err)
		}
	}
	m.PrivateWorkingSetSize, m.Size = 2500, uint32(unsafe.Offsetof(m.PrivateWorkingSetSize))
	if _, err := m.privateBytes(); err == nil {
		t.Fatal("accepted truncated EX record")
	}
}

func TestIndexStatsWindowsProcess(t *testing.T) {
	// Exercise the OS binding on the test process only, never an engine.
	n, err := indexPrivateWorkingSet(uint32(os.Getpid()))
	if err != nil {
		if errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
			t.Fatalf("limited query must permit reading the test process: %v", err)
		}
		if n != 0 || !strings.Contains(err.Error(), "私有工作集") {
			t.Fatalf("invalid unavailable result: %d, %v", n, err)
		}
		t.Skipf("private working set unavailable: %v", err)
	}
	if n == 0 || n%uint64(os.Getpagesize()) != 0 {
		t.Fatalf("not private resident pages: %d", n)
	}
}

func TestIndexStatsFolderBoundaries(t *testing.T) {
	const custom = `X:\源码, C++!\$work.(v2) [a]{b}^& été 💚`
	for _, tc := range []struct {
		rule string
		want string
	}{
		{".GIT", `<diacritics:folder:wfn:".git"|diacritics:path:"\.git\">`},
		{"node_modules", `<diacritics:folder:wfn:"node_modules"|diacritics:path:"\node_modules\">`},
		{"target", `<diacritics:folder:wfn:"target"|diacritics:path:"\target\">`},
		{`Q:/docs/target/`, `<diacritics:folder:path:wfn:"Q:\docs\target"|diacritics:path:"Q:\docs\target\">`},
		{custom, `<diacritics:folder:path:wfn:"` + custom + `"|diacritics:path:"` + custom + `\">`},
	} {
		folder, err := normalizeIndexFolder(tc.rule)
		if err != nil {
			t.Fatal(err)
		}
		if got := indexFolderQuery(folder); got != tc.want || !balancedSearchGroup(got) {
			t.Errorf("scope %q: got %q, want %q", tc.rule, got, tc.want)
		}
	}
}
