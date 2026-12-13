//go:build windows

package main

import (
	"errors"
	"fmt"
	"syscall"
	"time"
	"unsafe"
)

var (
	findRuntimeWindow     = user32.NewProc("FindWindowW")
	runtimeWindowPID      = user32.NewProc("GetWindowThreadProcessId")
	runtimeMessageTimeout = user32.NewProc("SendMessageTimeoutW")
)

// Only the app's named instance, never the user's default Everything window.
func runtimeWindow(instance string) (uintptr, error) {
	if instance == "" {
		return 0, fmt.Errorf("missing Everything instance name")
	}
	name, err := syscall.UTF16PtrFromString("EVERYTHING_TASKBAR_NOTIFICATION_(" + instance + ")")
	if err != nil {
		return 0, err
	}
	hwnd, _, _ := findRuntimeWindow.Call(uintptr(unsafe.Pointer(name)), 0)
	return hwnd, nil
}

// The version can be queried during a rebuild. Use the official 1.4 SDK
// EVERYTHING_IPC_IS_DB_LOADED signal before acknowledging a policy change.
func runtimeDatabaseReady(instance string, timeout time.Duration) (bool, error) {
	const (
		wmIpc       = 0x0400
		isDBLoaded  = 401
		abortIfHung = 2
	)
	hwnd, err := runtimeWindow(instance)
	if err != nil || hwnd == 0 {
		return false, err
	}
	var ready uintptr
	ok, _, callErr := runtimeMessageTimeout.Call(hwnd, wmIpc, isDBLoaded, 0, abortIfHung, uintptr(timeoutMilliseconds(timeout)), uintptr(unsafe.Pointer(&ready)))
	if ok == 0 {
		return false, fmt.Errorf("query Everything database readiness: %w", callErr)
	}
	return ready != 0, nil
}

func (svc *service) stopRuntimeLocked() (err error) {
	hwnd, err := runtimeWindow(svc.identity.InstanceName)
	if err != nil || hwnd == 0 {
		return err
	}
	var pid uint32
	if thread, _, callErr := runtimeWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid))); thread == 0 {
		return fmt.Errorf("identify Everything runtime: %w", callErr)
	}
	process, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, pid)
	if err != nil {
		return fmt.Errorf("wait for Everything runtime: %w", err)
	}
	defer func() {
		if closeErr := syscall.CloseHandle(process); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("close Everything wait handle: %w", closeErr))
		}
	}()
	if _, err := runCommandOutput(runtimeCommandTimeout, svc.runtimeEsExePath(), "-instance", svc.identity.InstanceName, "-exit"); err != nil && !isEverythingIPCNotFound(err.Error()) {
		return fmt.Errorf("stop Everything runtime: %w", err)
	}
	result, err := syscall.WaitForSingleObject(process, uint32(runtimeCommandTimeout/time.Millisecond))
	if err != nil {
		return fmt.Errorf("wait for Everything runtime exit: %w", err)
	}
	if result != syscall.WAIT_OBJECT_0 {
		return fmt.Errorf("Everything runtime did not exit in time")
	}
	return nil
}
