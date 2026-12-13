//go:build windows && amd64

package main

import (
	"context"
	"errors"
	"fmt"
	"syscall"
	"time"
	"unsafe"
)

var (
	createEventW = kernel32.NewProc("CreateEventW")
	setEvent     = kernel32.NewProc("SetEvent")
	peekMessageW = user32.NewProc("PeekMessageW")
	waitMessages = user32.NewProc("MsgWaitForMultipleObjectsEx")
)

// WM_COPYDATA is sent, never posted. PeekMessage delivers sent messages
// synchronously; don't drain unrelated posted messages from a pooled Go thread.
func waitIPCReply(ctx context.Context, hwnd uintptr, ready func() bool) (err error) {
	if ready() {
		return ctx.Err() // The reply can arrive reentrantly during the send.
	}
	event, _, callErr := createEventW.Call(0, 1, 0, 0)
	if event == 0 {
		return fmt.Errorf("create IPC cancellation event: %w", callErr)
	}
	signaled := make(chan error, 1)
	stop := context.AfterFunc(ctx, func() {
		if ok, _, e := setEvent.Call(event); ok == 0 {
			signaled <- fmt.Errorf("signal IPC cancellation: %w", e)
			return
		}
		signaled <- nil
	})
	defer func() {
		if !stop() {
			err = errors.Join(err, <-signaled) // Never close a handle under SetEvent.
		}
		if e := syscall.CloseHandle(syscall.Handle(event)); e != nil {
			err = errors.Join(err, fmt.Errorf("close IPC cancellation event: %w", e))
		}
	}()
	return pumpIPCMessages(ctx, hwnd, event, ready)
}

func pumpIPCMessages(ctx context.Context, hwnd, event uintptr, ready func() bool) error {
	const (
		qsSendMessage      = 0x0040
		pmQSSendMessage    = qsSendMessage << 16
		mwmoInputAvailable = 0x0004
	)
	deadline, ok := ctx.Deadline()
	if !ok {
		return errors.New("IPC wait requires a deadline")
	}
	var msg [6]uintptr // sizeof(MSG) on Win64; contents are unused (PM_NOREMOVE).
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		_, _, _ = peekMessageW.Call(uintptr(unsafe.Pointer(&msg)), hwnd, 0, 0, pmQSSendMessage)
		if ready() {
			return ctx.Err()
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return context.DeadlineExceeded
		}
		status, _, err := waitMessages.Call(1, uintptr(unsafe.Pointer(&event)), uintptr(timeoutMilliseconds(remaining)), qsSendMessage, mwmoInputAvailable)
		switch status {
		case syscall.WAIT_OBJECT_0:
			return ctx.Err()
		case syscall.WAIT_OBJECT_0 + 1:
			continue
		case syscall.WAIT_TIMEOUT:
			return context.DeadlineExceeded
		default:
			return fmt.Errorf("wait for IPC reply (status %#x): %w", status, err)
		}
	}
}
