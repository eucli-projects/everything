package main

import (
	"errors"
	"flag"
	"path/filepath"
	"strings"
	"testing"
)

func envLookupFromMap(values map[string]string) func(string) (string, bool) {
	return func(key string) (string, bool) {
		val, ok := values[key]
		return val, ok
	}
}

func TestParseRuntimeConfigPrecedenceCLIOverEnvOverDefault(t *testing.T) {
	envDir := filepath.Join(t.TempDir(), "from-env")
	cliDir := filepath.Join(t.TempDir(), "from-cli")
	envPkg := filepath.Join(t.TempDir(), "pkg-env")
	cliPkg := filepath.Join(t.TempDir(), "pkg-cli")

	env := envLookupFromMap(map[string]string{
		envDataDir:      envDir,
		envPackageDir:   envPkg,
		envSessionToken: "env-token",
		envPort:         "21001",
		envChannel:      "dev",
		envInstance:     "env-inst",
	})

	cfgEnv, err := parseRuntimeConfig(nil, env)
	if err != nil {
		t.Fatalf("env-only config failed: %v", err)
	}
	if cfgEnv.DataDir != envDir || cfgEnv.PackageDir != envPkg || cfgEnv.Token != "env-token" ||
		cfgEnv.Port != 21001 || cfgEnv.Channel != "dev" || cfgEnv.Instance != "env-inst" {
		t.Fatalf("unexpected env config: %+v", cfgEnv)
	}

	cfgCLI, err := parseRuntimeConfig([]string{
		"-data-dir", cliDir,
		"-package-dir", cliPkg,
		"-token", "cli-token",
		"-port", "21002",
		"-channel", "release",
		"-instance", "cli-inst",
	}, env)
	if err != nil {
		t.Fatalf("cli override config failed: %v", err)
	}
	if cfgCLI.DataDir != cliDir || cfgCLI.PackageDir != cliPkg || cfgCLI.Token != "cli-token" ||
		cfgCLI.Port != 21002 || cfgCLI.Channel != "release" || cfgCLI.Instance != "cli-inst" {
		t.Fatalf("unexpected cli override config: %+v", cfgCLI)
	}
}

func TestParseRuntimeConfigDefaultsAndRejectsInvalidValues(t *testing.T) {
	dir := t.TempDir()
	pkg := t.TempDir()
	cfg, err := parseRuntimeConfig([]string{
		"-data-dir", dir,
		"-package-dir", pkg,
		"-token", "tok",
	}, envLookupFromMap(nil))
	if err != nil {
		t.Fatalf("default config failed: %v", err)
	}
	if cfg.Port != 0 || cfg.Channel != channelRelease || cfg.Instance != "" {
		t.Fatalf("unexpected default config: %+v", cfg)
	}

	invalidCases := [][]string{
		{"-data-dir", dir, "-package-dir", pkg, "-token", "tok", "-port", "80"},
		{"-data-dir", dir, "-package-dir", pkg, "-token", "tok", "-port", "70000"},
		{"-data-dir", dir, "-package-dir", pkg, "-token", "tok", "-port", "abc"},
		{"-data-dir", dir, "-package-dir", pkg, "-token", "tok", "-port", ""},
		{"-data-dir", dir, "-package-dir", pkg, "-token", "tok", "-channel", "canary"},
		{"-data-dir", dir, "-package-dir", pkg},
		{"-data-dir", dir, "-token", "tok"},
		{"-package-dir", pkg, "-token", "tok"},
		{"-data-dir", dir, "-package-dir", pkg, "-token", "tok", "extra-positional"},
	}
	for _, args := range invalidCases {
		if _, err := parseRuntimeConfig(args, envLookupFromMap(nil)); err == nil {
			t.Fatalf("expected args %v to fail", args)
		}
	}

	if _, err := parseRuntimeConfig([]string{
		"-data-dir", dir,
		"-package-dir", pkg,
		"-token", "tok",
	}, envLookupFromMap(map[string]string{
		envPort: "500",
	})); err == nil || !strings.Contains(err.Error(), envPort) {
		t.Fatalf("expected invalid env port error, got %v", err)
	}
}

func TestParseRuntimeConfigHelpReturnsErrHelp(t *testing.T) {
	if _, err := parseRuntimeConfig([]string{"--help"}, envLookupFromMap(nil)); !errors.Is(err, flag.ErrHelp) {
		t.Fatalf("expected flag.ErrHelp for --help, got %v", err)
	}
}
