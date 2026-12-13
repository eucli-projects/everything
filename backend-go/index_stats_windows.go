//go:build windows

package main

import (
	"errors"
	"fmt"
	"path/filepath"
	"syscall"
	"unsafe"
)

var (
	indexProcessMemoryInfo = kernel32.NewProc("K32GetProcessMemoryInfo")
	indexLogicalDrives     = kernel32.NewProc("GetLogicalDrives")
	indexDriveType         = kernel32.NewProc("GetDriveTypeW")
)

func indexRuntimePID(instance string) (uint32, error) {
	hwnd, err := runtimeWindow(instance)
	if err != nil {
		return 0, err
	}
	if hwnd == 0 {
		return 0, fmt.Errorf("找不到专属 Everything 实例窗口")
	}
	var pid uint32
	thread, _, callErr := runtimeWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if thread == 0 || pid == 0 {
		return 0, fmt.Errorf("无法识别专属实例窗口所属进程：%w", callErr)
	}
	return pid, nil
}

// PROCESS_MEMORY_COUNTERS_EX2, psapi.h. PrivateUsage is private *commit*,
// not resident memory. Older systems may only populate the EX prefix.
type indexMemoryCounters struct {
	Size                       uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
	PrivateUsage               uintptr
	PrivateWorkingSetSize      uintptr
	SharedCommitUsage          uint64
}

func (m indexMemoryCounters) privateBytes() (uint64, error) {
	if m.Size != uint32(unsafe.Sizeof(m)) || m.PrivateWorkingSetSize == 0 || m.PrivateWorkingSetSize > m.WorkingSetSize {
		return 0, fmt.Errorf("Windows 未提供有效的进程私有工作集（PROCESS_MEMORY_COUNTERS_EX2）")
	}
	return uint64(m.PrivateWorkingSetSize), nil
}

func indexPrivateWorkingSet(pid uint32) (size uint64, err error) {
	// K32GetProcessMemoryInfo accepts limited query rights even when the
	// elevated engine denies PROCESS_QUERY_INFORMATION to the desktop UI.
	const processQueryLimitedInformation = 0x1000 // PROCESS_QUERY_LIMITED_INFORMATION
	process, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return 0, fmt.Errorf("无法打开专属实例进程：%w", err)
	}
	defer func() {
		if closeErr := syscall.CloseHandle(process); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("关闭实例进程句柄失败：%w", closeErr))
		}
	}()
	var counters indexMemoryCounters
	counters.Size = uint32(unsafe.Sizeof(counters))
	ok, _, callErr := indexProcessMemoryInfo.Call(uintptr(process), uintptr(unsafe.Pointer(&counters)), uintptr(counters.Size))
	if ok == 0 {
		return 0, fmt.Errorf("Windows 无法读取进程私有工作集：%w", callErr)
	}
	return counters.privateBytes()
}

// Query the logical-drive mask and drive types only, never volume contents.
func indexFixedDrives() ([]string, error) {
	const driveFixed = 3
	mask, _, callErr := indexLogicalDrives.Call()
	if mask == 0 {
		return nil, fmt.Errorf("无法获取本机逻辑盘：%w", callErr)
	}
	var roots []string
	for letter := 'A'; letter <= 'Z'; letter++ {
		if mask&(1<<(letter-'A')) == 0 {
			continue
		}
		root := [4]uint16{uint16(letter), ':', filepath.Separator, 0}
		kind, _, _ := indexDriveType.Call(uintptr(unsafe.Pointer(&root[0])))
		if kind == driveFixed {
			roots = append(roots, string(letter)+`:\`)
		}
	}
	return roots, nil
}
