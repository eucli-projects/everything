package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	envDataDir      = "FW_APP_DATA_DIR"
	envPackageDir   = "FW_APP_PACKAGE_DIR"
	envSessionToken = "FW_APP_SESSION_TOKEN"
	envPort         = "FW_APP_PORT"
	envChannel      = "FW_EVERYTHING_CHANNEL"
	envInstance     = "FW_EVERYTHING_INSTANCE"
	minUsablePort   = 1024
	maxUsablePort   = 65535
)

type runtimeConfig struct {
	DataDir    string
	PackageDir string
	Token      string
	Port       int
	Channel    string
	Instance   string
}

func parseRuntimeConfig(args []string, lookupEnv func(string) (string, bool)) (runtimeConfig, error) {
	fs := flag.NewFlagSet("everything-backend", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	var flagDataDir string
	var flagPackageDir string
	var flagToken string
	var flagPort string
	var flagChannel string
	var flagInstance string

	fs.StringVar(&flagDataDir, "data-dir", "", "isolated data directory path")
	fs.StringVar(&flagPackageDir, "package-dir", "", "package directory containing vendor/everything")
	fs.StringVar(&flagToken, "token", "", "session token for local websocket auth")
	fs.StringVar(&flagPort, "port", "", "loopback port (0 for ephemeral, or 1024-65535)")
	fs.StringVar(&flagChannel, "channel", "", "Everything channel (dev or release)")
	fs.StringVar(&flagInstance, "instance", "", "optional isolated Everything instance suffix")

	if err := fs.Parse(args); err != nil {
		return runtimeConfig{}, fmt.Errorf("invalid cli arguments: %w", err)
	}
	if fs.NArg() > 0 {
		return runtimeConfig{}, fmt.Errorf("unexpected positional arguments: %v", fs.Args())
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})

	absDataDir, err := resolveRequiredAbsDir(
		visited["data-dir"], flagDataDir, envDataDir, lookupEnv,
		"everything backend missing data dir (-data-dir or FW_APP_DATA_DIR)",
		"resolve data dir failed",
	)
	if err != nil {
		return runtimeConfig{}, err
	}

	absPackageDir, err := resolveRequiredAbsDir(
		visited["package-dir"], flagPackageDir, envPackageDir, lookupEnv,
		"everything backend missing package dir (-package-dir or FW_APP_PACKAGE_DIR)",
		"resolve package dir failed",
	)
	if err != nil {
		return runtimeConfig{}, err
	}

	token := resolveStringOption(visited["token"], flagToken, envSessionToken, lookupEnv)
	if token == "" {
		return runtimeConfig{}, errors.New("everything backend missing session token (-token or FW_APP_SESSION_TOKEN)")
	}

	port, err := resolvePortOption(visited["port"], flagPort, envPort, lookupEnv)
	if err != nil {
		return runtimeConfig{}, err
	}

	rawChannel := resolveStringOption(visited["channel"], flagChannel, envChannel, lookupEnv)
	channel, err := normalizeIdentityChannel(rawChannel)
	if err != nil {
		return runtimeConfig{}, err
	}

	instance := resolveStringOption(visited["instance"], flagInstance, envInstance, lookupEnv)

	return runtimeConfig{
		DataDir:    absDataDir,
		PackageDir: absPackageDir,
		Token:      token,
		Port:       port,
		Channel:    channel,
		Instance:   instance,
	}, nil
}

func resolveStringOption(cliVisited bool, cliValue, envKey string, lookupEnv func(string) (string, bool)) string {
	if cliVisited {
		return strings.TrimSpace(cliValue)
	}
	if v, ok := lookupEnv(envKey); ok {
		return strings.TrimSpace(v)
	}
	return ""
}

func resolveRequiredAbsDir(
	cliVisited bool,
	cliValue, envKey string,
	lookupEnv func(string) (string, bool),
	missingMsg, resolveErrPrefix string,
) (string, error) {
	raw := resolveStringOption(cliVisited, cliValue, envKey, lookupEnv)
	if raw == "" {
		return "", errors.New(missingMsg)
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", fmt.Errorf("%s: %w", resolveErrPrefix, err)
	}
	return abs, nil
}

func resolvePortOption(cliVisited bool, cliValue, envKey string, lookupEnv func(string) (string, bool)) (int, error) {
	if cliVisited {
		return parsePortSpec(cliValue, "-port")
	}
	if v, ok := lookupEnv(envKey); ok && strings.TrimSpace(v) != "" {
		return parsePortSpec(v, envKey)
	}
	return 0, nil
}

func parsePortSpec(raw string, source string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, fmt.Errorf("%s cannot be empty", source)
	}
	port, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, fmt.Errorf("invalid %s %q: must be an integer", source, raw)
	}
	if port != 0 && (port < minUsablePort || port > maxUsablePort) {
		return 0, fmt.Errorf("invalid %s %d: must be 0 or %d-%d", source, port, minUsablePort, maxUsablePort)
	}
	return port, nil
}
