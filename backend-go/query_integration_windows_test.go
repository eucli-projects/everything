//go:build windows && amd64 && everything_integration

package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// Reuse the first fixture-only instance of TestPortableIndexLifecycle. No
// separate launch, service, default instance, or host volume is involved.
func verifyPortableQuery2W(t *testing.T, svc *service, root string, expected []searchResult) {
	t.Helper()
	ctx := context.Background()
	search := func(text, scope string, offset, limit int) searchResponse {
		t.Helper()
		params, err := json.Marshal(map[string]any{"query": text, "scopePath": scope, "offset": offset, "limit": limit})
		if err != nil {
			t.Fatal(err)
		}
		page, err := svc.search(ctx, params)
		if err != nil {
			t.Fatalf("query %q offset %d: %v", text, offset, err)
		}
		if page.Offset != uint32(offset) || page.Results == nil || len(page.Results) > limit {
			t.Fatalf("invalid page: %+v", page)
		}
		return page
	}
	first := search("探针", "", 0, 3)
	next := search("探针", "", 3, 10)
	past := search("探针", "", len(expected)+7, 3)
	if first.Total != uint32(len(expected)) || next.Total != first.Total || past.Total != first.Total || len(past.Results) != 0 ||
		!slices.Equal(first.Results, expected[:3]) || !slices.Equal(next.Results, expected[3:]) {
		t.Fatalf("page boundaries: %+v, %+v, %+v", first, next, past)
	}
	all := search("*", "", 0, maxSearchLimit)
	for term, want := range map[string]uint32{"": all.Total, "探针": first.Total, "file:": first.Total, "ext:absent": 0} {
		total, err := countIndexMatches(ctx, svc.identity.InstanceName, term)
		if err != nil || total != want {
			t.Fatalf("count %q = %d (%v), want %d", term, total, err, want)
		}
	}
	if empty := search("", "", 0, 1); empty.Total != 0 || len(empty.Results) != 0 || all.Total <= first.Total {
		t.Fatalf("empty RPC vs count all: %+v, total=%d", empty, all.Total)
	}
	for _, sub := range []string{"target", "自定义, 路径"} {
		scope := filepath.Join(root, sub)
		for _, q := range []string{`missing | 探针`, `<missing | "文件💚"> size:>1`, `探针 | node_modules2`} {
			page := search(q, scope, 0, 1)
			if page.Total != 1 || len(page.Results) != 1 || !strings.EqualFold(page.Results[0].Path, scope) {
				t.Fatalf("scoped OR %q in %q: %+v", q, sub, page)
			}
		}
	}
	for _, row := range expected {
		stat, err := os.Stat(row.FullPath)
		if err != nil || row.Size != strconv.FormatInt(stat.Size(), 10) || row.ModifiedAt != stat.ModTime().Format("2006/01/02 15:04") {
			t.Fatalf("file metadata: %+v (%v)", row, err)
		}
	}
	for _, text := range []string{"探针", "node_modules2"} {
		checkESColumns(t, svc, text, search(text, "", 0, maxSearchLimit).Results)
	}
	// Compare independent responses on the same engine, not just serialized calls.
	for i := range maxConcurrentSearches {
		t.Run(strconv.Itoa(i), func(t *testing.T) {
			t.Parallel()
			page, err := svc.queries.query(ctx, svc.identity.InstanceName, indexQuery{Text: "探针", Limit: 1, Offset: uint32(i)})
			if err != nil || page.Total != first.Total || len(page.Results) != 1 || page.Results[0] != expected[i] {
				t.Errorf("concurrent page %d: %+v (%v)", i, page, err)
			}
		})
	}
}

// Test-only reference for the old five-column CLI contract, never a fallback.
func checkESColumns(t *testing.T, svc *service, text string, rows []searchResult) {
	t.Helper()
	output, err := runCommandOutput(searchTimeout, svc.runtimeEsExePath(),
		"-instance", svc.identity.InstanceName, "-timeout", "5000", "-cp", "65001", "-csv", "-no-header",
		"-name", "-path-column", "-size", "-date-modified", "-attributes", "-n", "500", text)
	if err != nil {
		t.Fatal(err)
	}
	reader := csv.NewReader(strings.NewReader(strings.TrimPrefix(output, "\ufeff")))
	reader.FieldsPerRecord = 5
	records, err := reader.ReadAll()
	if err != nil || len(records) != len(rows) || len(rows) == 0 {
		t.Fatalf("ES reference for %q: %d vs %d (%v)", text, len(records), len(rows), err)
	}
	for i, record := range records {
		kind := "file"
		if strings.TrimSpace(record[4]) == "" {
			kind = "unknown"
		} else if strings.ContainsAny(record[4], "Dd") {
			kind = "folder"
		}
		want := searchResult{Name: record[0], Path: record[1], FullPath: filepath.Join(record[1], record[0]), Size: record[2], ModifiedAt: record[3], Kind: kind}
		if rows[i] != want {
			t.Fatalf("%q row %d: Query2W=%+v ES=%+v", text, i, rows[i], want)
		}
	}
}
