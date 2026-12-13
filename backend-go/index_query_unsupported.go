//go:build !windows || !amd64

package main

import (
	"context"
	"fmt"
)

func queryIndex(context.Context, string, indexQuery) (indexPage, error) {
	return indexPage{}, fmt.Errorf("Everything Query2W requires Windows x64")
}
