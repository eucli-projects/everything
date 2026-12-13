package main

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

const (
	maxConcurrentSearches = 4
	searchConnectTimeout  = 5 * time.Second
	searchTimeout         = 15 * time.Second
)

var (
	errIndexUnavailable = errors.New("named Everything IPC window not found")
	// One process-wide budget, including counts and canceled sends still in Win32.
	indexSlots = make(chan struct{}, maxConcurrentSearches)
)

type indexQuery struct {
	Text   string
	Offset uint32
	Limit  uint32 // Query2 max=0 requests only the total, not an unbounded page.
}

type indexPage struct {
	Total   uint32
	Results []searchResult
}

type indexClient struct {
	exec     func(context.Context, string, indexQuery) (indexPage, error)
	shutdown <-chan struct{}
	admit    sync.Mutex
	active   sync.WaitGroup
}

// countIndexMatches deliberately bypasses the UI's empty-query policy: "" counts
// the entire named index. No item data is requested or enumerated.
func countIndexMatches(ctx context.Context, instance, query string) (uint32, error) {
	client := indexClient{exec: queryIndex}
	return client.count(ctx, instance, query)
}

func (client *indexClient) count(ctx context.Context, instance, query string) (uint32, error) {
	page, err := client.query(ctx, instance, indexQuery{Text: query})
	return page.Total, err
}

func (client *indexClient) query(ctx context.Context, instance string, req indexQuery) (indexPage, error) {
	ctx, cancel := context.WithTimeout(ctx, searchTimeout)
	defer cancel()
	select {
	case <-ctx.Done():
		return indexPage{}, ctx.Err()
	case <-client.shutdown:
		return indexPage{}, context.Canceled
	case indexSlots <- struct{}{}:
	}

	// SendMessageTimeoutW is synchronous and cannot be interrupted by Go. Let
	// the caller leave immediately, but keep the slot until all HWNDs are gone.
	type outcome struct {
		page indexPage
		err  error
	}
	done := make(chan outcome, 1)
	go func() {
		defer func() { <-indexSlots }()
		page, err := client.execute(ctx, instance, req)
		done <- outcome{page, err}
	}()
	select {
	case <-ctx.Done():
		return indexPage{}, ctx.Err()
	case <-client.shutdown:
		return indexPage{}, context.Canceled
	case reply := <-done:
		if err := ctx.Err(); err != nil {
			return indexPage{}, err
		}
		return reply.page, reply.err
	}
}

func (client *indexClient) execute(ctx context.Context, instance string, req indexQuery) (indexPage, error) {
	client.admit.Lock()
	select {
	case <-client.shutdown:
		client.admit.Unlock()
		return indexPage{}, context.Canceled
	default:
		client.active.Add(1)
		client.admit.Unlock()
	}
	defer client.active.Done()
	if err := ctx.Err(); err != nil {
		return indexPage{}, err
	}
	if req.Limit > maxSearchLimit {
		return indexPage{}, fmt.Errorf("Everything page exceeds %d items", maxSearchLimit)
	}
	return client.exec(ctx, instance, req)
}

// Called after closing shutdown. Workers that have not entered execute yet
// will see the closed channel before creating any native resources.
func (client *indexClient) wait() {
	client.admit.Lock()
	defer client.admit.Unlock()
	client.active.Wait()
}
