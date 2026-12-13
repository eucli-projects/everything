//go:build windows && amd64

package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"
)

// Only windows owned by the test process participate. No instance lookup,
// engine, filesystem index, service, or executable is used by these tests.
type capturedQuery struct {
	hwnd   uintptr
	id     uint32
	offset uint32
}

func (q capturedQuery) send(sender uintptr, id uint32, b []byte) bool {
	packet := copyDataStruct{id: uintptr(id), size: uint32(len(b)), data: &b[0]}
	var handled uintptr
	ok, _, _ := runtimeMessageTimeout.Call(q.hwnd, wmCopyData, sender, uintptr(unsafe.Pointer(&packet)), 2, 1000, uintptr(unsafe.Pointer(&handled)))
	runtime.KeepAlive(b)
	return ok != 0 && handled != 0
}

func testIPCWindow(t *testing.T, onQuery func(capturedQuery) uintptr) uintptr {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	ready := make(chan uintptr, 1)
	done := make(chan error, 1)
	go func() {
		accept := func(sender uintptr, packet copyDataStruct) uintptr {
			if packet.id != 18 || packet.size < 30 || packet.data == nil {
				return 0
			}
			data := unsafe.Slice(packet.data, packet.size)
			le := binary.LittleEndian
			if le.Uint32(data) != uint32(sender) {
				return 0
			}
			return onQuery(capturedQuery{hwnd: sender, id: le.Uint32(data[4:]), offset: le.Uint32(data[12:])})
		}
		done <- withIPCWindow(accept, func(hwnd uintptr) error {
			ready <- hwnd
			return waitIPCReply(ctx, hwnd, func() bool { return false })
		})
	}()
	select {
	case hwnd := <-ready:
		t.Cleanup(func() {
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Errorf("test HWND: %v", err)
				}
			case <-time.After(2 * time.Second):
				t.Error("test window did not exit")
			}
		})
		return hwnd
	case err := <-done:
		cancel()
		t.Fatal(err)
	case <-ctx.Done():
		cancel()
		t.Fatal(ctx.Err())
	}
	return 0
}

func takeQuery(t *testing.T, queries <-chan capturedQuery) capturedQuery {
	t.Helper()
	select {
	case q := <-queries:
		return q
	case <-time.After(2 * time.Second):
		t.Fatal("test window did not receive Query2W")
		return capturedQuery{}
	}
}

func assertReleased(t *testing.T, hwnd uintptr) {
	t.Helper()
	alive, _, _ := user32.NewProc("IsWindow").Call(hwnd)
	if _, bound := ipcHandlers.Load(hwnd); alive != 0 || bound {
		t.Errorf("reply window %#x still live or bound", hwnd)
	}
}

func TestIPCConcurrentIndependentReplies(t *testing.T) {
	requests := make(chan capturedQuery, maxConcurrentSearches)
	engine := testIPCWindow(t, func(q capturedQuery) uintptr { requests <- q; return 1 })
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	done := make(chan error, maxConcurrentSearches)
	for i := range uint32(maxConcurrentSearches) {
		go func() {
			page, err := queryIndexWindow(ctx, engine, indexQuery{Text: "💚", Limit: 1, Offset: i})
			if err == nil && (page.Total != i+10 || len(page.Results) != 1 || page.Results[0].Name != "测试, 💚") {
				err = fmt.Errorf("crossed replies on page %d: %+v", i, page)
			}
			done <- err
		}()
	}
	var pending [maxConcurrentSearches]capturedQuery
	for i := range pending {
		pending[i] = takeQuery(t, requests)
	}
	for i := len(pending) - 1; i >= 0; i-- {
		q := pending[i]
		data := list2Data(list2Row("测试, 💚", "dir", 100, 0, 32))
		binary.LittleEndian.PutUint32(data, q.offset+10)
		binary.LittleEndian.PutUint32(data[8:], q.offset)
		other := pending[(i+1)%len(pending)]
		if q.send(engine, other.id, data) || q.send(other.hwnd, q.id, data) {
			t.Fatal("unrelated response accepted")
		}
		if !q.send(engine, q.id, data) {
			t.Fatal("valid asynchronous reply not accepted")
		}
	}
	for range pending {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	for _, q := range pending {
		assertReleased(t, q.hwnd)
	}
}

func TestIPCReentrantReplyAndRejectedRequest(t *testing.T) {
	engine := testIPCWindow(t, func(q capturedQuery) uintptr {
		if q.offset == 0 && q.send(0, q.id, list2Header(317, 0, 0)) {
			return 1
		}
		return 0
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	page, err := queryIndexWindow(ctx, engine, indexQuery{})
	if err != nil || page.Total != 317 {
		t.Fatalf("inline response: %+v, %v", page, err)
	}
	if _, err := queryIndexWindow(ctx, engine, indexQuery{Offset: 1, Limit: 10}); err == nil || ctx.Err() != nil {
		t.Fatalf("negative ACK should fail immediately: %v", err)
	}
}

func TestIPCCancelDeadlineAndLateReply(t *testing.T) {
	requests := make(chan capturedQuery, 1)
	engine := testIPCWindow(t, func(q capturedQuery) uintptr { requests <- q; return 1 })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	svc := testService(t)
	svc.queries.exec = func(ctx context.Context, _ string, req indexQuery) (indexPage, error) {
		return queryIndexWindow(ctx, engine, req)
	}
	done := make(chan error, 1)
	go func() {
		_, err := svc.queries.query(ctx, svc.identity.InstanceName, indexQuery{Text: "slow", Limit: 1})
		done <- err
	}()
	old := takeQuery(t, requests)
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("context cancellation did not interrupt IPC wait")
	}
	svc.requestShutdown()
	assertReleased(t, old.hwnd)
	data := list2Header(19, 0, 0)
	deadline, stop := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer stop()
	go func() {
		_, err := queryIndexWindow(deadline, engine, indexQuery{})
		done <- err
	}()
	next := takeQuery(t, requests)
	if next.id == old.id || next.send(engine, old.id, data) {
		t.Fatal("late reply delivered to a new query")
	}
	if err := <-done; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("no reply: %v", err)
	}
	assertReleased(t, next.hwnd)
}

func TestIPCCancelWhileWaitingForACK(t *testing.T) {
	entered := make(chan capturedQuery, 1)
	release := make(chan struct{})
	engine := testIPCWindow(t, func(q capturedQuery) uintptr {
		entered <- q
		select {
		case <-release:
		case <-time.After(2 * time.Second):
		}
		return 1
	})
	svc := testService(t)
	svc.queries.exec = func(ctx context.Context, _ string, req indexQuery) (indexPage, error) {
		return queryIndexWindow(ctx, engine, req)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := svc.queries.query(ctx, svc.identity.InstanceName, indexQuery{Text: "held ACK", Limit: 1})
		done <- err
	}()
	q := takeQuery(t, entered)
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("want cancellation during send: %v", err)
		}
	case <-time.After(time.Second):
		t.Error("caller blocked in SendMessageTimeoutW after cancellation")
	}
	close(release)
	svc.requestShutdown()
	assertReleased(t, q.hwnd)
}

func TestIPCRejectsOversizeBeforeCopy(t *testing.T) {
	var b byte
	for _, packet := range []copyDataStruct{
		{id: 5, size: 20}, {id: 5, size: 19, data: &b}, {id: 5, size: ^uint32(0), data: &b},
	} {
		reply := queryReply{id: 5, maxBytes: 20}
		if reply.receive(0, packet) != 0 || !errors.Is(reply.err, errInvalidList) || reply.data != nil {
			t.Fatalf("invalid WM_COPYDATA: %+v", reply)
		}
	}
	if _, err := countIndexMatches(context.Background(), "  ", ""); err == nil {
		t.Fatal("must never use the default instance")
	}
}

func TestIPCUnavailableDoesNotWaitForRuntimeLock(t *testing.T) {
	svc := testService(t)
	identity, err := identityForChannelWithInstance(channelDev, fmt.Sprintf("absent-%d", time.Now().UnixNano()))
	if err != nil {
		t.Fatal(err)
	}
	svc.identity = identity
	svc.runtimeStartupError = "isolated engine not running"
	search := func() error {
		_, err := svc.search(context.Background(), []byte(`{"query":"probe"}`))
		return err
	}
	if err := search(); !errors.Is(err, errIndexUnavailable) || !strings.Contains(err.Error(), svc.runtimeStartupError) {
		t.Fatalf("missing named IPC endpoint should report startup cause, not touch CLI: %v", err)
	}
	svc.mu.Lock()
	defer svc.mu.Unlock()
	done := make(chan error, 1)
	go func() { done <- search() }()
	select {
	case err := <-done:
		if !errors.Is(err, errIndexUnavailable) {
			t.Fatalf("expected missing named window: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("query diagnostics blocked on runtime restart lock")
	}
}
