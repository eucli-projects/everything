//go:build !windows

package main

import (
	"fmt"
	"time"
)

func runtimeDatabaseReady(string, time.Duration) (bool, error) {
	return false, fmt.Errorf("Everything runtime requires Windows")
}
func (svc *service) stopRuntimeLocked() error {
	return fmt.Errorf("Everything runtime requires Windows")
}
