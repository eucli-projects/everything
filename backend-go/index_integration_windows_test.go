//go:build windows && amd64 && everything_integration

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

	defaults := defaultIndexSettings()
	fast := defaults
	fast.FastSizeSort, fast.FastDateModifiedSort, fast.FastPathSort = true, true, true
	excluded := defaults
	excluded.ExcludedFolders = []string{"node_modules", ".git", "target", filepath.Join(scope, "自定义, 路径")}
	rounds := []struct {
		options  indexSettings
		expected int
		rebuild  bool
	}{
		{fast, 8, false},
		{defaults, 8, false},
		{indexSettings{IndexDateModified: true}, 8, false},
		{indexSettings{}, 8, false},
		{indexSettings{}, 8, false}, // cold startup with both columns already off
		{indexSettings{IndexSize: true}, 8, false},
		{defaults, 8, false},
		{excluded, 3, true},
		{defaults, 8, true},
		{defaults, 8, false},
	}
	var previous *portableIndex
	for i, round := range rounds {
		if previous != nil {
			previous.close(t)
			if t.Failed() {
				t.FailNow()
			}
		}
		state, err := svc.readSetupStateLocked()
		if err != nil {
			t.Fatal(err)
		}
		if state.stageIndexSettings(round.options) {
			if err := svc.writeSetupStateLocked(state); err != nil {
				t.Fatal(err)
			}
		}
		state, err = svc.readSetupStateLocked()
		if err != nil {
			t.Fatal(err)
		}
		if rebuild := slices.Contains(svc.runtimeArgs(state), "-reindex"); rebuild != round.rebuild {
			t.Fatalf("round %d: unexpected -reindex=%t", i, rebuild)
		}
		previous = startPortableIndex(t, svc, state, scope)
		size, date := cachedPortableMetadata(t, svc, scope, marker)
		if size != round.options.IndexSize || date != round.options.IndexDateModified {
			t.Fatalf("round %d: actual cached size=%t date=%t; wanted %+v", i, size, date, round.options)
		}
		if err := svc.recordAppliedIndexLocked(state); err != nil {
			t.Fatal(err)
		}
		hits := searchPortableIndex(t, svc, "探针", "")
		t.Logf("round %d: reindex=%t cached size=%t date=%t hits=%d", i, round.rebuild, size, date, len(hits))
		if len(hits) != round.expected {
			t.Fatalf("got %d hits, want %d", len(hits), round.expected)
		}
		for _, hit := range hits {
			if hit.Kind != "file" || hit.Name != marker || hit.Size != "8" || hit.ModifiedAt == "" || !strings.HasPrefix(hit.FullPath, scope) {
				t.Fatalf("bad row: %+v", hit)
			}
		}
		if i == 0 {
			t.Run("Query2W", func(t *testing.T) { verifyPortableQuery2W(t, svc, scope, hits) })
		}
		if dir := searchPortableIndex(t, svc, "node_modules2", scope); len(dir) != 1 || dir[0].Kind != "folder" {
			t.Fatalf("folder query: %+v", dir)
		}
	}
}

func searchPortableIndex(t *testing.T, svc *service, q, folder string) []searchResult {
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

// With change monitoring disabled, indexed values remain at the DB snapshot
// while unindexed values follow the file on disk. Checking that ES returns a
// non-empty column alone cannot tell whether a policy actually took effect.
func cachedPortableMetadata(t *testing.T, svc *service, scope, marker string) (size, date bool) {
	t.Helper()
	folder := filepath.Join(scope, "target2")
	path := filepath.Join(folder, marker)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	read := func() searchResult {
		t.Helper()
		hits := searchPortableIndex(t, svc, "探针", folder)
		if len(hits) != 1 || hits[0].Size == "" || hits[0].ModifiedAt == "" {
			t.Fatalf("scoped metadata query: %+v", hits)
		}
		return hits[0]
	}
	write := func(content string, modified time.Time) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	before := read()
	write("different size", info.ModTime().AddDate(-2, 0, 0))
	after := read()
	write("verified", info.ModTime())
	return before.Size == after.Size, before.ModifiedAt == after.ModifiedAt
}
