package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestIndexStatsDraftScope(t *testing.T) {
	for _, bad := range []string{
		`null`, `{}`, `{"ExcludedFolders":[]}`, `{"excludedFolders":[],"excludedFolders":["target"]}`,
		`{"excludedFolders":[]} {}`, `{"excludedFolders":null}`, `{"excludedFolders":[],"query":"*"}`,
		`{"excludedFolders":["relative"]}`, `{"excludedFolders":["node_modules|target"]}`,
		`{"excludedFolders":["//host/share/docs"]}`, `{"excludedFolders":["/"]}`,
	} {
		if _, err := decodeIndexStats(json.RawMessage(bad)); err == nil {
			t.Errorf("accepted unsafe scope: %s", bad)
		}
	}
	normalized, err := decodeIndexStats(json.RawMessage(`{"excludedFolders":["TARGET", " .git ","target"]}`))
	if err != nil || !slices.Equal(normalized.ExcludedFolders, []string{".git", "target"}) {
		t.Fatalf("unexpected normalized draft: %+v %v", normalized, err)
	}
}

func TestIndexStatsNeedsAppliedSettingsAndExistingNewFolders(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.PendingIndexUpdate = pendingReindex
	if err := svc.writeSetupStateLocked(state); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.dispatch(context.Background(), "everything.index.stats", json.RawMessage(`{"excludedFolders":[]}`)); err == nil || !strings.Contains(err.Error(), "待生效") {
		t.Fatalf("treated pending changes as applied: %v", err)
	}
	state.PendingIndexUpdate = ""
	if err := svc.writeSetupStateLocked(state); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{svc.setupPath(), filepath.Join(t.TempDir(), "missing")} {
		payload, err := json.Marshal(map[string][]string{"excludedFolders": {path}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.dispatch(context.Background(), "everything.index.stats", payload); err == nil || !strings.Contains(err.Error(), "排除目录") {
			t.Fatalf("accepted file or missing directory: %s (%v)", path, err)
		}
	}
}

func TestIndexStatsCountsVisibleUnionOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "project")
	child := filepath.Join(path, "sub")
	draft := []string{".git", "target", path, child}
	stats := indexResourceStats{InstanceName: "probe-only"}
	queries := []string{indexFolderQuery("target"), indexFolderQuery(path), indexFolderQuery(child)}
	expected := []string{"", `diacritics:path:"B:"`, `diacritics:path:"Z:"`, queries[0], queries[1], queries[2], strings.Join(queries, "|")}
	answers := []uint32{1000, 200, 700, 50, 120, 10, 140}
	var calls []string
	count := func(_ context.Context, instance, query string) (uint32, error) {
		if instance != stats.InstanceName || len(calls) >= len(answers) {
			t.Fatalf("unexpected IPC request: %s: %s", instance, query)
		}
		calls = append(calls, query)
		return answers[len(calls)-1], nil
	}
	if err := stats.countEntries(context.Background(), count, []string{`B:\`, `Z:\`}, []string{".GIT"}, draft); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(calls, expected) || stats.TotalCount != 1000 || len(stats.Drives) != 2 || stats.Drives[1].Count != 700 {
		t.Fatalf("wrong requests or drive sample: %q %+v", calls, stats)
	}
	if len(stats.Rules) != 4 || stats.Rules[0].Count != nil || *stats.Rules[1].Count != 50 || *stats.Rules[2].Count != 120 || *stats.Rules[3].Count != 10 || *stats.UnionCount != 140 {
		t.Fatalf("invalid rule counts or summed overlapping hits: %+v", stats)
	}
}

func TestIndexStatsAlreadyExcludedIsNotZero(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "project")
	saved := []string{".git", parent}
	covered := []string{".git", filepath.Join(t.TempDir(), ".GIT", "deep"), filepath.Join(parent, "child")}
	var stats indexResourceStats
	err := stats.countRules(func(string, string) (uint32, error) {
		t.Fatal("queried an invisible scope")
		return 0, nil
	}, saved, covered)
	if err != nil || stats.UnionCount != nil || len(stats.Rules) != len(covered) {
		t.Fatalf("unmeasurable union: %+v %v", stats, err)
	}
	for _, rule := range stats.Rules {
		if rule.Count != nil {
			t.Fatalf("treated applied exclusion as measurable: %s", rule.Folder)
		}
	}
	for _, path := range []string{parent + "2", filepath.Join(t.TempDir(), ".github", "deep"), "target"} {
		if alreadyExcluded(path, saved) {
			t.Errorf("falsely covered: %s", path)
		}
	}
	calls := 0
	err = stats.countRules(func(string, string) (uint32, error) {
		calls++
		return 0, nil
	}, saved, []string{"target"})
	if err != nil || calls != 1 || stats.UnionCount == nil || *stats.UnionCount != 0 {
		t.Fatalf("actual empty match must be distinguishable: %+v %v", stats, err)
	}
}

func TestIndexStatsNoEstimateFromInconsistentCounts(t *testing.T) {
	for _, counts := range [][]uint32{{100, 70, 40, 69}, {100, 60, 60, 101}, {100, 30, 30, 65}} {
		var stats indexResourceStats
		count := func(context.Context, string, string) (uint32, error) {
			n := counts[0]
			counts = counts[1:]
			return n, nil
		}
		if err := stats.countEntries(context.Background(), count, nil, nil, []string{".git", "target"}); err == nil || stats.UnionCount != nil {
			t.Errorf("accepted inconsistent counts: %+v", stats)
		}
	}
}

func TestIndexStatsStopsOnErrorOrCancellation(t *testing.T) {
	var stats indexResourceStats
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	count := func(context.Context, string, string) (uint32, error) {
		calls++
		cancel()
		return 123, nil
	}
	if err := stats.countEntries(ctx, count, nil, nil, []string{"target"}); !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatalf("cancellation lost: %v, %d calls", err, calls)
	}
	expired, stop := context.WithTimeout(context.Background(), -time.Second)
	defer stop()
	if err := stats.countEntries(expired, count, nil, nil, nil); !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Fatalf("timeout lost: %v, %d calls", err, calls)
	}
	failure := errors.New("IPC failed")
	failed := func(context.Context, string, string) (uint32, error) { return 0, failure }
	if err := stats.countEntries(context.Background(), failed, nil, nil, nil); !errors.Is(err, failure) {
		t.Fatalf("count error lost: %v", err)
	}
}

func TestIndexStatsRPCIsInternalOnly(t *testing.T) {
	svc := testService(t)
	const method = "everything.index.stats"
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := svc.dispatch(ctx, method, json.RawMessage(`{"excludedFolders":[]}`)); !errors.Is(err, context.Canceled) {
		t.Fatalf("internal method not routed or ignored cancellation: %v", err)
	}
	access, err := svc.createExternalAccessKey("test")
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/rpc", strings.NewReader(`{"method":"everything.index.stats","params":{"excludedFolders":[]}}`))
	request.Header.Set("Authorization", "Bearer "+access.Keys[0].Key)
	reply := httptest.NewRecorder()
	svc.accessServer.handle(reply, request)
	if reply.Code != http.StatusForbidden {
		t.Fatalf("HTTP stats: %d, want forbidden", reply.Code)
	}
}

func TestIndexStatsUsesSharedHeaderOnlyClient(t *testing.T) {
	svc := testService(t)
	stats := indexResourceStats{InstanceName: svc.identity.InstanceName}
	svc.queries.exec = func(ctx context.Context, instance string, req indexQuery) (indexPage, error) {
		_, timed := ctx.Deadline()
		if !timed || instance != svc.identity.InstanceName || req.Limit != 0 || req.Offset != 0 || req.fields() != 0 || req.maxReplyBytes() != list2HeaderBytes {
			return indexPage{}, fmt.Errorf("expected timed count on named instance, got %s: %+v", instance, req)
		}
		switch req.Text {
		case "":
			return indexPage{Total: 15_000_000}, nil
		case indexFolderQuery("target"):
			return indexPage{Total: 500_000}, nil
		default:
			return indexPage{}, fmt.Errorf("unexpected count query: %q", req.Text)
		}
	}
	err := stats.countEntries(context.Background(), svc.queries.count, nil, nil, []string{"target"})
	if err != nil || stats.TotalCount != 15_000_000 || stats.UnionCount == nil || *stats.UnionCount != 500_000 {
		t.Fatalf("header-only sample: %+v, %v", stats, err)
	}
	svc.requestShutdown()
	if _, err := svc.queries.count(context.Background(), stats.InstanceName, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("service count survived shutdown: %v", err)
	}
}
