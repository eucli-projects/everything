//go:build !windows

package main

import "errors"

var errIndexStatsUnsupported = errors.New("Everything 资源统计仅支持 Windows")

func indexRuntimePID(string) (uint32, error)        { return 0, errIndexStatsUnsupported }
func indexPrivateWorkingSet(uint32) (uint64, error) { return 0, errIndexStatsUnsupported }
func indexFixedDrives() ([]string, error)           { return nil, errIndexStatsUnsupported }
