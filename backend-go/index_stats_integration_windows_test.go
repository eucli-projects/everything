//go:build windows && amd64 && everything_integration

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Opt-in only. Use the portable test configuration (no service or indexed
// volumes). The real parser must distinguish near-misses on both OR arms.
func TestPortableIndexStats(t *testing.T) {
	svc := testService(t)
	var err error
	svc.identity, err = identityForChannelWithInstance(channelDev, fmt.Sprintf("stats%d-%d", os.Getpid(), time.Now().UnixNano()))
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
	root := t.TempDir()
	const name = "Café, C++! [v2] 💚"
	parent := filepath.Join(root, "项目", name)
	child := filepath.Join(parent, "target")
	for _, rel := range []string{
		"target/sample", "target2/sample", "tárget/sample", "files/target",
		"项目/" + name + "/sample", "项目/" + name + "/target/sample",
		"项目/" + name + "2/sample", "项目/Cafe, C++! [v2] 💚/sample", "其他/" + name + "/sample",
	} {
		path := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("sample"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	state := svc.defaultSetupState()
	startPortableIndex(t, svc, state, root)
	if err := svc.recordAppliedIndexLocked(state); err != nil {
		t.Fatal(err)
	}
	params, err := json.Marshal(map[string][]string{"excludedFolders": {"target", "TARGET", parent, child}})
	if err != nil {
		t.Fatal(err)
	}
	data, err := svc.dispatch(context.Background(), "everything.index.stats", params)
	if err != nil {
		t.Fatal(err)
	}
	stats := data.(indexResourceStats)
	want := map[string]uint32{"target": 4, parent: 4, child: 2}
	if stats.InstanceName != svc.identity.InstanceName || len(stats.Rules) != len(want) || stats.UnionCount == nil || *stats.UnionCount != 6 {
		t.Fatalf("wrong named instance or union: %+v", stats)
	}
	for _, rule := range stats.Rules {
		n, ok := want[rule.Folder]
		if !ok || rule.Count == nil || *rule.Count != n {
			t.Fatalf("%q: count %v, want %d", rule.Folder, rule.Count, n)
		}
		delete(want, rule.Folder)
	}
	if stats.PrivateWorkingSetBytes == nil && stats.MemoryError == "" {
		t.Fatal("missing explanation for unavailable private working set")
	}
}
