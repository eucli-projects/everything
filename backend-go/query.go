package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const (
	defaultSearchLimit = 120
	maxSearchLimit     = 500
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
	Offset    uint32         `json:"offset"`
	Total     uint32         `json:"total"`
	Results   []searchResult `json:"results"`
}

func (svc *service) search(ctx context.Context, params json.RawMessage) (searchResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return searchResponse{}, svc.searchError(err)
	}
	response, err := parseSearchRequest(params)
	if err != nil || response.Query == "" {
		return response, err
	}
	text, err := scopedSearchText(response.Query, response.ScopePath)
	if err != nil {
		return searchResponse{}, err
	}
	request := indexQuery{Text: text, Limit: uint32(response.Limit), Offset: response.Offset}
	page, err := svc.queries.query(ctx, svc.identity.InstanceName, request)
	if err != nil {
		return searchResponse{}, svc.searchError(err)
	}
	if err := validateSearchScope(response.ScopePath, page.Results); err != nil {
		return searchResponse{}, err
	}
	response.Total, response.Results = page.Total, page.Results
	return response, nil
}

func parseSearchRequest(params json.RawMessage) (searchResponse, error) {
	var payload struct {
		Query     string          `json:"query"`
		Limit     int             `json:"limit"`
		ScopePath string          `json:"scopePath"`
		Offset    json.RawMessage `json:"offset"`
	}
	if len(params) != 0 {
		if err := json.Unmarshal(params, &payload); err != nil {
			return searchResponse{}, fmt.Errorf("invalid search payload: %w", err)
		}
	}
	var offset uint64
	if payload.Offset != nil {
		// A JSON null is not a number (unmarshalling straight to uint32 accepts it).
		value, err := strconv.ParseUint(string(payload.Offset), 10, 32)
		if err != nil {
			return searchResponse{}, fmt.Errorf("search offset must be an integer from 0 to 4294967295")
		}
		offset = value
	}
	scope := strings.TrimSpace(payload.ScopePath)
	if scope != "" {
		path, err := normalizeExistingLocalPath(scope, "search scope path", true)
		if err != nil {
			return searchResponse{}, err
		}
		scope = path
	}
	return searchResponse{
		Query: strings.TrimSpace(payload.Query), Limit: normalizeLimit(payload.Limit),
		ScopePath: scope, Offset: uint32(offset), Results: []searchResult{},
	}, nil
}

func (svc *service) searchError(err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("Everything search timed out: %w", err)
	}
	if errors.Is(err, context.Canceled) {
		return fmt.Errorf("Everything search canceled: %w", err)
	}
	// A rebuild can own mu for minutes. Diagnostics must never extend the query budget.
	if errors.Is(err, errIndexUnavailable) && svc.mu.TryRLock() {
		defer svc.mu.RUnlock()
		if message := strings.TrimSpace(svc.runtimeStartupError); message != "" {
			return fmt.Errorf("Everything runtime is not ready: %s (%w)", message, err)
		}
	}
	return fmt.Errorf("Everything search failed: %w", err)
}

// The lifecycle CLI still reports a missing runtime with exit code 8.
func isEverythingIPCNotFound(message string) bool {
	lower := strings.ToLower(message)
	return strings.Contains(lower, "ipc window not found") || strings.Contains(lower, "error 8:")
}

func normalizeLimit(value int) int {
	if value <= 0 {
		return defaultSearchLimit
	}
	return min(value, maxSearchLimit)
}
