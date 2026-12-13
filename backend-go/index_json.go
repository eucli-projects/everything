package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"unicode/utf8"
)

// A replace operation must never silently drop an exclusion or coerce a flag.
// Unlike encoding/json's struct matching, keys here are exact and unique.
// On return fields contains only the fields absent from the document.
func readSetupObject(data []byte, fields map[string]any) error {
	if !utf8.Valid(data) || !json.Valid(data) {
		return fmt.Errorf("expected a single UTF-8 JSON value")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return fmt.Errorf("expected a JSON object")
	}
	for d.More() {
		token, err := d.Token()
		if err != nil {
			return err
		}
		key := token.(string) // json.Valid and the opening delimiter establish object syntax.
		dst, ok := fields[key]
		if !ok {
			return fmt.Errorf("unknown or duplicate field %q", key)
		}
		var value json.RawMessage
		if err := d.Decode(&value); err != nil {
			return err
		}
		if bytes.Equal(value, []byte("null")) {
			return fmt.Errorf("field %q cannot be null", key)
		}
		if err := json.Unmarshal(value, dst); err != nil {
			return fmt.Errorf("invalid %s: %w", key, err)
		}
		delete(fields, key)
	}
	return nil
}

func decodeIndexSettings(params json.RawMessage) (indexSettings, error) {
	settings, err := parseIndexFields(params, false)
	if err != nil {
		return indexSettings{}, err
	}
	return settings.normalized()
}

func parseIndexFields(data []byte, allowLegacy bool) (indexSettings, error) {
	settings := defaultIndexSettings()
	fields := map[string]any{
		"indexSize":            &settings.IndexSize,
		"indexDateModified":    &settings.IndexDateModified,
		"fastPathSort":         &settings.FastPathSort,
		"fastSizeSort":         &settings.FastSizeSort,
		"fastDateModifiedSort": &settings.FastDateModifiedSort,
		"excludedFolders":      &settings.ExcludedFolders,
	}
	if err := readSetupObject(data, fields); err != nil {
		return indexSettings{}, fmt.Errorf("invalid index settings: %w", err)
	}
	// Only the prior four-field disk format implicitly indexed both columns.
	// Partial policies, including a single missing flag, are not that format.
	legacy := len(fields) == 2 && fields["indexSize"] != nil && fields["indexDateModified"] != nil
	if len(fields) == 0 || (allowLegacy && legacy) {
		return settings, nil
	}
	return indexSettings{}, fmt.Errorf("incomplete index settings")
}

func (state *setupState) UnmarshalJSON(data []byte) error {
	// Don't prefill authorization fields. Only an actual v1 document for
	// this instance can pass normalizeSetupState, never {} or null.
	var index json.RawMessage
	next := setupState{PendingIndexUpdate: pendingRestart}
	fields := map[string]any{
		"index":              &index,
		"pendingIndexUpdate": &next.PendingIndexUpdate,
		"schemaVersion":      &next.SchemaVersion,
		"mode":               &next.Mode,
		"instanceName":       &next.InstanceName,
		"serviceName":        &next.ServiceName,
		"runtimeVersion":     &next.RuntimeVersion,
		"runtimeSha256":      &next.RuntimeSHA256,
		"enabledAt":          &next.EnabledAt,
		"updatedAt":          &next.UpdatedAt,
	}
	if err := readSetupObject(data, fields); err != nil {
		return err
	}
	if index == nil {
		if fields["pendingIndexUpdate"] == nil {
			return fmt.Errorf("pendingIndexUpdate without index settings")
		}
		// v0.1.9: keep the original authorization and full search scope.
		next.Index = defaultIndexSettings()
	} else {
		settings, err := parseIndexFields(index, true)
		if err != nil {
			return err
		}
		next.Index = settings
	}
	*state = next
	return nil
}
