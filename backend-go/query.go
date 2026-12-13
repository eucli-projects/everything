package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	defaultSearchLimit   = 120
	maxSearchLimit       = 500
	searchConnectTimeout = 5 * time.Second
	searchTimeout        = 15 * time.Second
)

type searchResult struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	FullPath   string `json:"fullPath"`
	Kind       string `json:"kind"`
	Size       string `json:"size"`
	ModifiedAt string `json:"modifiedAt"`
}

type searchResponse struct {
	Query     string         `json:"query"`
	Limit     int            `json:"limit"`
	ScopePath string         `json:"scopePath"`
	Results   []searchResult `json:"results"`
}

func (svc *service) search(ctx context.Context, params json.RawMessage) (searchResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var payload struct {
		Query     string `json:"query"`
		Limit     int    `json:"limit"`
		ScopePath string `json:"scopePath"`
	}
	if err := json.Unmarshal(params, &payload); err != nil && len(params) > 0 {
		return searchResponse{}, fmt.Errorf("invalid search payload: %w", err)
	}
	query := strings.TrimSpace(payload.Query)
	scopePath, err := normalizeSearchScopePath(payload.ScopePath)
	if err != nil {
		return searchResponse{}, err
	}
	limit := normalizeLimit(payload.Limit)
	if query == "" {
		return searchResponse{Query: query, Limit: limit, ScopePath: scopePath, Results: []searchResult{}}, nil
	}

	release, err := svc.acquireSearchSlot(ctx)
	if err != nil {
		return searchResponse{}, fmt.Errorf("Everything search canceled: %w", err)
	}
	defer release()

	esPath := svc.runtimeEsExePath()
	runSearch := svc.searchExec
	if runSearch == nil {
		if _, statErr := os.Stat(esPath); statErr != nil {
			message := strings.TrimSpace(svc.getRuntimeStartupError())
			if message == "" {
				message = statErr.Error()
			}
			return searchResponse{}, fmt.Errorf("Everything runtime is not ready: %s", message)
		}
		runSearch = runEverythingSearchCSV
	}

	text, err := runSearch(ctx, searchTimeout, esPath, svc.identity.InstanceName, query, limit, scopePath)
	if err != nil {
		if ctx.Err() != nil {
			return searchResponse{}, fmt.Errorf("Everything search canceled: %w", ctx.Err())
		}
		if isEverythingIPCNotFound(err.Error()) {
			if startupErr := strings.TrimSpace(svc.getRuntimeStartupError()); startupErr != "" {
				return searchResponse{}, fmt.Errorf("Everything runtime is not ready: %s (%w)", startupErr, err)
			}
		}
		return searchResponse{}, fmt.Errorf("Everything search failed: %w", err)
	}
	results, err := parseSearchCSVContext(ctx, text)
	if err != nil {
		return searchResponse{}, err
	}
	return searchResponse{Query: query, Limit: limit, ScopePath: scopePath, Results: results}, nil
}

func runEverythingSearchCSV(ctx context.Context, timeout time.Duration, esPath string, instance string, query string, limit int, scopePath string) (string, error) {
	args := everythingSearchArgs(instance, query, limit, scopePath)
	return runCommandOutputContext(ctx, timeout, esPath, args...)
}

func isEverythingIPCNotFound(message string) bool {
	lower := strings.ToLower(message)
	return strings.Contains(lower, "ipc window not found") || strings.Contains(lower, "error 8:")
}

func everythingSearchArgs(instance string, query string, limit int, scopePath string) []string {
	args := []string{
		"-instance", instance,
		"-timeout", strconv.FormatInt(timeoutMilliseconds(searchConnectTimeout), 10),
		// ES otherwise uses the console/system code page, which can lose Unicode names.
		"-cp", "65001",
		"-csv",
		"-no-header",
		"-name",
		"-path-column",
		"-size",
		"-date-modified",
		"-attributes",
		"-n", strconv.Itoa(limit),
	}
	if strings.TrimSpace(scopePath) != "" {
		args = append(args, "-path", scopePath)
	}
	return append(args, query)
}

func normalizeSearchScopePath(value string) (string, error) {
	path := strings.TrimSpace(value)
	if path == "" {
		return "", nil
	}
	return normalizeExistingLocalPath(path, "search scope path", true)
}

func parseSearchCSV(text string) ([]searchResult, error) {
	return parseSearchCSVContext(context.Background(), text)
}

func parseSearchCSVContext(ctx context.Context, text string) ([]searchResult, error) {
	if !utf8.ValidString(text) {
		return nil, fmt.Errorf("Everything search output must be UTF-8")
	}
	reader := csv.NewReader(strings.NewReader(strings.TrimPrefix(text, "\ufeff")))
	reader.FieldsPerRecord = 5
	reader.ReuseRecord = true
	results := make([]searchResult, 0)
	for {
		if ctx != nil && ctx.Err() != nil {
			return nil, fmt.Errorf("Everything search canceled: %w", ctx.Err())
		}
		record, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("parse Everything search output failed: %w", err)
		}
		name, path := record[0], record[1]
		fullPath := filepath.Join(path, name)
		kind := resultKindFromAttributes(record[4])
		results = append(results, searchResult{
			Name:       name,
			Path:       path,
			FullPath:   fullPath,
			Kind:       kind,
			Size:       record[2],
			ModifiedAt: record[3],
		})
	}
	return results, nil
}

func resultKindFromAttributes(attrs string) string {
	trimmed := strings.TrimSpace(attrs)
	if trimmed == "" {
		return "unknown"
	}
	if strings.ContainsAny(trimmed, "Dd") {
		return "folder"
	}
	return "file"
}

func normalizeLimit(value int) int {
	if value <= 0 {
		return defaultSearchLimit
	}
	if value > maxSearchLimit {
		return maxSearchLimit
	}
	return value
}
