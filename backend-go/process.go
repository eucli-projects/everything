package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

const (
	externalCommandGrace      = 1500 * time.Millisecond
	webview2UserDataFolderEnv = "WEBVIEW2_USER_DATA_FOLDER"
)

func sanitizeProcessWebViewEnv() {
	_ = os.Unsetenv(webview2UserDataFolderEnv)
}

func sanitizedChildEnv(environ []string) []string {
	filtered := make([]string, 0, len(environ))
	for _, entry := range environ {
		key, _, hasValue := strings.Cut(entry, "=")
		if hasValue && strings.EqualFold(key, webview2UserDataFolderEnv) {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

func newSanitizedCommand(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	cmd.Env = sanitizedChildEnv(os.Environ())
	return cmd
}

func newSanitizedCommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = sanitizedChildEnv(os.Environ())
	return cmd
}

func runCommandOutput(timeout time.Duration, name string, args ...string) (string, error) {
	return runCommandOutputContext(context.Background(), timeout, name, args...)
}

func runCommandOutputContext(parent context.Context, timeout time.Duration, name string, args ...string) (string, error) {
	if timeout <= 0 {
		return "", fmt.Errorf("command timeout must be positive")
	}
	if parent == nil {
		parent = context.Background()
	}
	if err := parent.Err(); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	cmd := newSanitizedCommandContext(ctx, name, args...)
	// Keep successful stdout (including CSV) separate from command diagnostics.
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	text := string(output)
	if err == nil && ctx.Err() == nil {
		return text, nil
	}
	message := strings.TrimSpace(stderr.String())
	if message == "" {
		message = strings.TrimSpace(text)
	}
	if parent.Err() != nil {
		return text, parent.Err()
	}
	if ctx.Err() != nil {
		if message != "" {
			return text, fmt.Errorf("command timed out after %s: %s", timeout, message)
		}
		return text, fmt.Errorf("command timed out after %s", timeout)
	}
	if message != "" {
		return text, fmt.Errorf("%w: %s", err, message)
	}
	return text, err
}

func commandTimeoutWithGrace(operationTimeout time.Duration) time.Duration {
	if operationTimeout <= 0 {
		return externalCommandGrace
	}
	return operationTimeout + externalCommandGrace
}

func timeoutMilliseconds(timeout time.Duration) int64 {
	if timeout <= 0 {
		return 1
	}
	return int64((timeout + time.Millisecond - 1) / time.Millisecond)
}
