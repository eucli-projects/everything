package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const (
	setupModeGlobal = "global"
)

type setupState struct {
	Index              indexSettings `json:"index"`
	PendingIndexUpdate string        `json:"pendingIndexUpdate"`
	SchemaVersion      int           `json:"schemaVersion"`
	Mode               string        `json:"mode"`
	InstanceName       string        `json:"instanceName"`
	ServiceName        string        `json:"serviceName"`
	RuntimeVersion     string        `json:"runtimeVersion"`
	RuntimeSHA256      string        `json:"runtimeSha256"`
	EnabledAt          string        `json:"enabledAt,omitempty"`
	UpdatedAt          string        `json:"updatedAt"`
}

type setupInfo struct {
	Configured      bool       `json:"configured"`
	State           setupState `json:"state"`
	AvailableModes  []string   `json:"availableModes"`
	RequiresConsent []string   `json:"requiresConsent"`
}

func (svc *service) setupInfoLocked() (setupInfo, error) {
	state, configured, err := svc.readSetupStateWithFlagLocked()
	if err != nil {
		return setupInfo{}, err
	}
	serviceConfigured, err := svc.globalServiceConfiguredLocked()
	if err != nil {
		return setupInfo{}, err
	}
	if serviceConfigured && !configured {
		if err := svc.attachRuntimeFingerprintLocked(&state); err != nil {
			return setupInfo{}, err
		}
	}
	return setupInfo{
		Configured:      configured || serviceConfigured,
		State:           state,
		AvailableModes:  []string{setupModeGlobal},
		RequiresConsent: []string{setupModeGlobal},
	}, nil
}

func (svc *service) readSetupStateLocked() (setupState, error) {
	state, _, err := svc.readSetupStateWithFlagLocked()
	return state, err
}

func (svc *service) readSetupStateWithFlagLocked() (setupState, bool, error) {
	var state setupState
	err := readJSON(svc.setupPath(), &state)
	if errors.Is(err, os.ErrNotExist) {
		return svc.defaultSetupState(), false, nil
	}
	if err != nil {
		return setupState{}, false, fmt.Errorf("read Everything setup failed: %w", err)
	}
	if err := svc.normalizeSetupState(&state); err != nil {
		return setupState{}, false, err
	}
	return state, true, nil
}

func (svc *service) enableGlobalSetupLocked() (setupInfo, error) {
	state, err := svc.readSetupStateLocked()
	if err != nil {
		return setupInfo{}, err
	}
	if err := svc.installOrValidateGlobalServiceLocked(); err != nil {
		return setupInfo{}, err
	}
	if state.EnabledAt == "" {
		state.EnabledAt = nowText()
	}
	state.UpdatedAt = nowText()
	if err := svc.attachRuntimeFingerprintLocked(&state); err != nil {
		return setupInfo{}, err
	}
	if err := svc.writeSetupStateLocked(state); err != nil {
		return setupInfo{}, err
	}
	if err := svc.restartRuntimeOnlyLocked(); err != nil {
		return setupInfo{}, err
	}
	return svc.setupInfoLocked()
}

func (svc *service) setupPath() string {
	return filepath.Join(svc.dataDir, svc.identity.SetupFile)
}

// Authorization and the retry marker live in one file. Never truncate it
// during a save; replace it only after a successful write, sync and close.
func (svc *service) writeSetupStateLocked(state setupState) error {
	if err := svc.normalizeSetupState(&state); err != nil {
		return err
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	path := svc.setupPath()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	temp, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	if _, err = temp.Write(append(data, '\n')); err == nil {
		err = temp.Sync()
	}
	if err = errors.Join(err, temp.Close()); err == nil {
		err = os.Rename(temp.Name(), path)
	}
	if err != nil {
		return errors.Join(err, os.Remove(temp.Name()))
	}
	return nil
}

func (svc *service) defaultSetupState() setupState {
	now := nowText()
	return setupState{
		Index:              defaultIndexSettings(),
		PendingIndexUpdate: pendingRestart,
		SchemaVersion:      1,
		Mode:               setupModeGlobal,
		InstanceName:       svc.identity.InstanceName,
		ServiceName:        svc.identity.ServiceName,
		UpdatedAt:          now,
	}
}

func (svc *service) normalizeSetupState(state *setupState) error {
	if state.SchemaVersion != 1 {
		return fmt.Errorf("Everything setup schemaVersion must be 1")
	}
	if state.InstanceName != svc.identity.InstanceName {
		return fmt.Errorf("Everything setup instanceName mismatch")
	}
	if state.ServiceName == "" {
		state.ServiceName = svc.identity.ServiceName
	}
	if state.ServiceName != svc.identity.ServiceName {
		return fmt.Errorf("Everything setup serviceName mismatch")
	}
	if state.PendingIndexUpdate != "" && state.PendingIndexUpdate != pendingRestart && state.PendingIndexUpdate != pendingReindex {
		return fmt.Errorf("invalid pending index update: %s", state.PendingIndexUpdate)
	}
	index, err := state.Index.normalized()
	if err != nil {
		return err
	}
	state.Index = index
	switch state.Mode {
	case setupModeGlobal:
	default:
		return fmt.Errorf("Everything setup mode unsupported: %s", state.Mode)
	}
	return nil
}

func (svc *service) attachRuntimeFingerprintLocked(state *setupState) error {
	manifest, err := svc.validateVendorLocked()
	if err != nil {
		return err
	}
	hash, err := sha256File(svc.vendorEverythingExePath())
	if err != nil {
		return err
	}
	state.RuntimeVersion = manifest.RuntimeVersion
	state.RuntimeSHA256 = hash
	return nil
}
