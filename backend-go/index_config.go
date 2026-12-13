package main

import (
	"os"
	"strings"
)

func iniFlag(value bool) string {
	if value {
		return "1"
	}
	return "0"
}

func (cfg indexSettings) iniLines() []string {
	// Everything uses a quoted comma-separated list with doubled backslashes.
	quoted := make([]string, 0, len(cfg.ExcludedFolders))
	for _, path := range cfg.ExcludedFolders {
		quoted = append(quoted, `"`+iniValue(path)+`"`)
	}
	return []string{
		"index_size=" + iniFlag(cfg.IndexSize),
		"index_date_modified=" + iniFlag(cfg.IndexDateModified),
		"index_recent_changes=1",
		"fast_path_sort=" + iniFlag(cfg.FastPathSort),
		"fast_size_sort=" + iniFlag(cfg.FastSizeSort),
		"fast_date_modified_sort=" + iniFlag(cfg.FastDateModifiedSort),
		"exclude_list_enabled=" + iniFlag(len(quoted) > 0),
		"exclude_folders=" + strings.Join(quoted, ","),
	}
}

func (svc *service) writeRuntimeConfigLocked(setup setupState) error {
	settings, err := setup.Index.normalized()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(svc.runtimeDir(), 0o755); err != nil {
		return err
	}
	lines := []string{
		"[Everything]",
		"app_data=0",
		"run_as_admin=0",
		"run_in_background=1",
		"show_tray_icon=0",
		"check_for_updates_on_startup=0",
		"allow_multiple_windows=0",
		"allow_http_server=0",
		"db_location=" + iniValue(svc.runtimeDir()),
	}
	lines = append(lines, settings.iniLines()...)
	return os.WriteFile(svc.runtimeConfigPath(), []byte(strings.Join(lines, "\r\n")+"\r\n"), 0o644)
}

func iniValue(value string) string {
	return strings.ReplaceAll(value, `\`, `\\`)
}
