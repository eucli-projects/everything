//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

const (
	dataDirLockFileName     = ".everything.lock"
	errCodeDataDirInUse     = "EVERYTHING_DATA_DIR_IN_USE"
	lockfileFailImmediately = 0x00000001
	lockfileExclusiveLock   = 0x00000002
)

var (
	procLockFileEx   = kernel32.NewProc("LockFileEx")
	procUnlockFileEx = kernel32.NewProc("UnlockFileEx")
)

type dataDirLock struct {
	file *os.File
}

func acquireDataDirLock(dataDir string) (*dataDirLock, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, fmt.Errorf("create data dir for lock failed: %w", err)
	}
	lockPath := filepath.Join(dataDir, dataDirLockFileName)
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, fmt.Errorf("open data dir lock %s failed: %w", lockPath, err)
	}

	var overlapped syscall.Overlapped
	r1, _, callErr := procLockFileEx.Call(
		file.Fd(),
		uintptr(lockfileExclusiveLock|lockfileFailImmediately),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&overlapped)),
	)
	if r1 == 0 {
		_ = file.Close()
		return nil, fmt.Errorf("%s: data dir %s is already locked by another instance (%w)", errCodeDataDirInUse, dataDir, callErr)
	}

	return &dataDirLock{file: file}, nil
}

func (l *dataDirLock) Close() error {
	if l == nil || l.file == nil {
		return nil
	}
	var overlapped syscall.Overlapped
	_, _, _ = procUnlockFileEx.Call(
		l.file.Fd(),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&overlapped)),
	)
	err := l.file.Close()
	l.file = nil
	return err
}
