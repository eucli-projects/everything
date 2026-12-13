package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSearchRPCPagination(t *testing.T) {
	svc := testService(t)
	svc.queries.exec = func(ctx context.Context, instance string, req indexQuery) (indexPage, error) {
		deadline, timed := ctx.Deadline()
		if !timed || time.Until(deadline) > searchTimeout || instance != svc.identity.InstanceName {
			return indexPage{}, fmt.Errorf("invalid query budget or instance: %s, %s", deadline, instance)
		}
		if req != (indexQuery{Text: "📁.txt", Limit: 500, Offset: 123}) {
			return indexPage{}, fmt.Errorf("unexpected query: %+v", req)
		}
		return indexPage{Total: 124, Results: []searchResult{{Name: "📁.txt"}}}, nil
	}
	port, key := startAccessForTest(t, svc)
	status, body := postRPC(t, port, key, `{"method":"everything.search","params":{"query":" 📁.txt ","limit":9999,"offset":123}}`)
	resp, ok := body["result"].(map[string]any)
	if status != http.StatusOK || !ok || resp["total"] != float64(124) || resp["offset"] != float64(123) ||
		resp["limit"] != float64(500) || resp["query"] != "📁.txt" || resp["scopePath"] != "" {
		t.Fatalf("HTTP search: %d %#v", status, body)
	}
}

func TestEmptyQueryPolicyAndInvalidOffset(t *testing.T) {
	svc := testService(t)
	svc.queries.exec = func(context.Context, string, indexQuery) (indexPage, error) {
		t.Error("should not contact the runtime")
		return indexPage{}, errors.New("unexpected request")
	}
	for _, offset := range []string{"-1", "1.5", `"2"`, "true", "null", "4294967296", "[]"} {
		_, err := svc.search(context.Background(), json.RawMessage(`{"offset":`+offset+`}`))
		if err == nil || !strings.Contains(err.Error(), "offset") {
			t.Errorf("offset %q accepted: %v", offset, err)
		}
	}
	empty, err := svc.search(context.Background(), json.RawMessage(`{"query":"   ","offset":4294967295}`))
	if err != nil || empty.Query != "" || empty.Total != 0 || empty.Offset != math.MaxUint32 || empty.Limit != 120 || empty.Results == nil || len(empty.Results) != 0 {
		t.Fatalf("empty response: %+v, %v", empty, err)
	}
	defaults, err := svc.search(context.Background(), nil)
	if err != nil || defaults.Offset != 0 || defaults.Total != 0 || defaults.Results == nil {
		t.Fatalf("default response: %+v, %v", defaults, err)
	}
}

func TestScopedAdvancedSearch(t *testing.T) {
	svc := testService(t)
	scope := t.TempDir()
	q := `<"a|b" | 子目录> | <size:>1kb dm:<today> | regex:"(a|b)>"`
	svc.queries.exec = func(_ context.Context, _ string, req indexQuery) (indexPage, error) {
		want := `diacritics:path:"` + scope + `\" <` + q + `>`
		if req.Text != want || req.Offset != 4 || req.Limit != 1 {
			return indexPage{}, fmt.Errorf("wrong scope expression: %q, want %q", req.Text, want)
		}
		return indexPage{Total: 7, Results: []searchResult{{FullPath: filepath.Join(scope, "子目录", "a")}}}, nil
	}
	params, err := json.Marshal(map[string]any{"query": q, "scopePath": scope, "limit": 1, "offset": 4})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.search(context.Background(), params)
	if err != nil || page.Query != q || page.Total != 7 || page.ScopePath != scope || page.Offset != 4 || len(page.Results) != 1 {
		t.Fatalf("scoped page: %+v, %v", page, err)
	}
	for _, bad := range []string{`file:> | other`, `"broken`, `<foo`, `a>|<b`, `size:>1kb >| unrelated`} {
		if _, err := scopedSearchText(bad, scope); err == nil {
			t.Errorf("group escape accepted: %q", bad)
		}
	}
	svc.queries.exec = func(context.Context, string, indexQuery) (indexPage, error) {
		return indexPage{Total: 7, Results: []searchResult{{FullPath: filepath.Join(scope+"2", "a")}}}, nil
	}
	if result, err := svc.search(context.Background(), params); err == nil || len(result.Results) != 0 || result.Total != 0 {
		t.Fatalf("leaked out-of-scope data: %+v, %v", result, err)
	}
}

func TestServiceShutdownDrainsWorkersAndRejectsNewQueries(t *testing.T) {
	svc := testService(t)
	entered := make(chan struct{}, maxConcurrentSearches)
	freed := make(chan struct{}, maxConcurrentSearches)
	svc.queries.exec = func(ctx context.Context, _ string, _ indexQuery) (indexPage, error) {
		entered <- struct{}{}
		<-ctx.Done()
		freed <- struct{}{}
		return indexPage{}, ctx.Err()
	}
	search := func() error {
		_, err := svc.search(context.Background(), json.RawMessage(`{"query":"test"}`))
		return err
	}
	done := make(chan error, maxConcurrentSearches+1)
	for i := 0; i <= maxConcurrentSearches; i++ {
		go func() { done <- search() }()
	}
	for range maxConcurrentSearches {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("requests did not fill all slots")
		}
	}
	if maxConcurrentSearches != 4 {
		t.Fatal("unexpected search budget")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := countIndexMatches(ctx, "", ""); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("count must share slots: %v", err)
	}
	stopped := make(chan struct{})
	go func() {
		svc.requestShutdown()
		close(stopped)
	}()
	select {
	case <-stopped:
		if len(freed) != maxConcurrentSearches {
			t.Fatalf("shutdown returned before releasing native resources: %d", len(freed))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown deadlocked")
	}
	for i := 0; i <= maxConcurrentSearches; i++ {
		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("query returned %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("queued query survived shutdown")
		}
	}
	if err := search(); !errors.Is(err, context.Canceled) {
		t.Fatalf("post-shutdown request: %v", err)
	}
}
