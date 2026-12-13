//go:build windows && amd64

package main

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const (
	wmClose     = 0x0010
	wmCopyData  = 0x004a
	hwndMessage = ^uintptr(2) // HWND_MESSAGE (-3), never a visible top-level window
)

var (
	registerClassW  = user32.NewProc("RegisterClassW")
	createWindowExW = user32.NewProc("CreateWindowExW")
	destroyWindow   = user32.NewProc("DestroyWindow")
	defWindowProcW  = user32.NewProc("DefWindowProcW")
	getModuleHandle = kernel32.NewProc("GetModuleHandleW")
	moveMemory      = kernel32.NewProc("RtlMoveMemory")

	// NewCallback allocates a permanent thunk. Use one function and class for
	// the process, not one closure per query. Only live HWNDs retain handlers.
	ipcClass    = sync.OnceValues(registerIPCClass)
	ipcHandlers sync.Map // HWND -> copyDataHandler, invoked only on the owner thread
)

// WNDCLASSW and COPYDATASTRUCT use native x64 alignment, unlike Query2W.
type ipcWindowClass struct {
	style                    uint32
	proc                     uintptr
	classExtra, windowExtra  int32
	module, icon, cursor, bg uintptr
	menu, name               *uint16
}

type copyDataStruct struct {
	id   uintptr
	size uint32
	data *byte
}

type copyDataHandler func(sender uintptr, packet copyDataStruct) uintptr

type registeredIPCClass struct {
	atom   uintptr
	module uintptr
}

func registerIPCClass() (registeredIPCClass, error) {
	module, _, callErr := getModuleHandle.Call(0)
	if module == 0 {
		return registeredIPCClass{}, fmt.Errorf("get IPC window module: %w", callErr)
	}
	name, err := syscall.UTF16PtrFromString("FastWindow.Everything.Query2W")
	if err != nil {
		return registeredIPCClass{}, err
	}
	class := ipcWindowClass{module: module, name: name, proc: syscall.NewCallback(ipcWindowProc)}
	atom, _, callErr := registerClassW.Call(uintptr(unsafe.Pointer(&class)))
	if atom == 0 {
		return registeredIPCClass{}, fmt.Errorf("register IPC window class: %w", callErr)
	}
	return registeredIPCClass{atom: atom, module: module}, nil
}

func ipcWindowProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmClose:
		// Only the owner tears down its window, after the send and wait return.
		return 0
	case wmCopyData:
		handler, ok := ipcHandlers.Load(hwnd)
		if !ok || lParam == 0 {
			return 0
		}
		// LPARAM is not generally a pointer. For WM_COPYDATA Windows owns a
		// COPYDATASTRUCT until this callback returns. Copy only its fixed header;
		// the handler validates ID and length before taking a copy of the body.
		var packet copyDataStruct
		_, _, _ = moveMemory.Call(uintptr(unsafe.Pointer(&packet)), lParam, unsafe.Sizeof(packet))
		return handler.(copyDataHandler)(wParam, packet)
	default:
		result, _, _ := defWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
		return result
	}
}

func withIPCWindow(receive copyDataHandler, run func(hwnd uintptr) error) (err error) {
	class, err := ipcClass()
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hwnd, _, callErr := createWindowExW.Call(0, class.atom, 0, 0, 0, 0, 0, 0, hwndMessage, 0, class.module, 0)
	if hwnd == 0 {
		return fmt.Errorf("create IPC window: %w", callErr)
	}
	ipcHandlers.Store(hwnd, receive)
	defer func() {
		ipcHandlers.Delete(hwnd)
		if ok, _, e := destroyWindow.Call(hwnd); ok == 0 {
			err = errors.Join(err, fmt.Errorf("destroy IPC window: %w", e))
		}
	}()
	return run(hwnd)
}
