//go:build windows && amd64

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

var nextReplyID atomic.Uint32

func queryIndex(ctx context.Context, instance string, req indexQuery) (indexPage, error) {
	if strings.TrimSpace(instance) == "" {
		return indexPage{}, fmt.Errorf("missing Everything instance name")
	}
	engine, err := runtimeWindow(instance)
	if err != nil {
		return indexPage{}, err
	}
	if engine == 0 {
		return indexPage{}, fmt.Errorf("%w: %s", errIndexUnavailable, instance)
	}
	return queryIndexWindow(ctx, engine, req)
}

// One short-lived reply window per in-flight query. A distinct reply ID also
// protects a later query if Windows reuses an HWND after cancellation.
func queryIndexWindow(ctx context.Context, engine uintptr, req indexQuery) (indexPage, error) {
	reply := queryReply{engine: engine, id: nextReplyID.Add(1), maxBytes: req.maxReplyBytes(), canceled: ctx.Done()}
	err := withIPCWindow(reply.receive, func(hwnd uintptr) error {
		data, err := req.marshalQuery2(uint32(hwnd), reply.id)
		if err != nil {
			return err
		}
		if err := sendQuery2(ctx, engine, hwnd, data); err != nil {
			return err
		}
		return waitIPCReply(ctx, hwnd, reply.ready)
	})
	if err != nil {
		return indexPage{}, err
	}
	if reply.err != nil {
		return indexPage{}, reply.err
	}
	return req.decodeList2(ctx, reply.data)
}

type queryReply struct {
	engine   uintptr
	id       uint32
	maxBytes uint32
	canceled <-chan struct{}
	data     []byte
	err      error
}

func (r *queryReply) ready() bool { return r.data != nil || r.err != nil }

func (r *queryReply) receive(sender uintptr, packet copyDataStruct) uintptr {
	if packet.id != uintptr(r.id) || r.ready() || (sender != 0 && sender != r.engine) {
		return 0
	}
	select {
	case <-r.canceled:
		return 0
	default:
	}
	if packet.data == nil || packet.size < list2HeaderBytes || packet.size > r.maxBytes {
		r.err = fmt.Errorf("%w: WM_COPYDATA length %d", errInvalidList, packet.size)
		return 0
	}
	r.data = bytes.Clone(unsafe.Slice(packet.data, packet.size))
	return 1
}

func sendQuery2(ctx context.Context, engine, hwnd uintptr, data []byte) error {
	const (
		smtoAbortIfHung = 0x0002
		smtoErrorOnExit = 0x0020
		errorTimeout    = syscall.Errno(1460)
	)
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return fmt.Errorf("IPC send requires a deadline")
	}
	remaining := min(time.Until(deadline), searchConnectTimeout)
	if remaining <= 0 {
		return context.DeadlineExceeded
	}
	packet := copyDataStruct{id: query2W, size: uint32(len(data)), data: &data[0]}
	var accepted uintptr
	// Do not use SMTO_BLOCK: Everything may reply before acknowledging the query.
	sent, _, callErr := runtimeMessageTimeout.Call(engine, wmCopyData, hwnd, uintptr(unsafe.Pointer(&packet)),
		smtoAbortIfHung|smtoErrorOnExit, uintptr(timeoutMilliseconds(remaining)), uintptr(unsafe.Pointer(&accepted)))
	runtime.KeepAlive(data)
	if err := ctx.Err(); err != nil {
		return err
	}
	if sent == 0 {
		if errors.Is(callErr, errorTimeout) {
			return fmt.Errorf("Everything Query2W acknowledgement after %s: %w", remaining, context.DeadlineExceeded)
		}
		return win32CallError("send Everything Query2W failed", callErr)
	}
	if accepted == 0 {
		return fmt.Errorf("Everything rejected Query2W")
	}
	return nil
}
