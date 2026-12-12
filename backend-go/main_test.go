package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestValidateVendorManifest(t *testing.T) {
	svc := testService(t)
	files := map[string]string{
		"Everything.exe":         "runtime",
		"es.exe":                 "cli",
		"License.txt":            "license",
		"THIRD_PARTY_NOTICES.md": "notices",
	}
	writeVendor(t, svc.vendorDir(), files)

	status, err := svc.vendorStatusLocked()
	if err != nil {
		t.Fatal(err)
	}
	if !status.Ready || status.RuntimeVersion != "test-runtime" || status.CLIVersion != "test-cli" {
		t.Fatalf("unexpected vendor status: %+v", status)
	}
}

func TestParseSearchCSV(t *testing.T) {
	results, err := parseSearchCSV("file.txt,C:\\Temp,12,2026-01-02 03:04\n")
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 || results[0].Name != "file.txt" || results[0].Path != "C:\\Temp" {
		t.Fatalf("unexpected results: %+v", results)
	}
}

func TestParseSearchCSVRemovesUTF8BOM(t *testing.T) {
	results, err := parseSearchCSV("\ufeff\"@Danm龙 百变手鞠 2K.mp4\",\"D:\\edgedownload\\douyin\",10262384,2026/05/03 08:30\n")
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 {
		t.Fatalf("result count = %d, want 1", len(results))
	}
	if results[0].Name != "@Danm龙 百变手鞠 2K.mp4" || results[0].Path != "D:\\edgedownload\\douyin" {
		t.Fatalf("unexpected UTF-8 result: %+v", results[0])
	}
}

func TestSetupStateRoundTrip(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	state.EnabledAt = nowText()
	if err := writeJSON(svc.setupPath(), state); err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.readSetupStateLocked()
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Mode != setupModeGlobal || loaded.ServiceName != svc.identity.ServiceName {
		t.Fatalf("unexpected setup state: %+v", loaded)
	}
}

func TestIdentityForChannelSeparatesDevAndRelease(t *testing.T) {
	dev, err := identityForChannel(channelDev)
	if err != nil {
		t.Fatal(err)
	}
	release, err := identityForChannel(channelRelease)
	if err != nil {
		t.Fatal(err)
	}
	if dev.InstanceName == release.InstanceName || dev.ServiceName == release.ServiceName || dev.RuntimeDirName == release.RuntimeDirName || dev.SetupFile == release.SetupFile {
		t.Fatalf("dev and release identities must not share system roots: dev=%+v release=%+v", dev, release)
	}
	if !containsAll(dev.InstanceName, "dev") || !containsAll(dev.ServiceName, "dev") {
		t.Fatalf("dev identity must be visibly marked as dev: %+v", dev)
	}
	if !containsAll(release.InstanceName, "release") || !containsAll(release.ServiceName, "release") {
		t.Fatalf("release identity must be visibly marked as release: %+v", release)
	}
}

func TestIdentityWithoutInstanceKeepsDefaultNames(t *testing.T) {
	defaults, err := identityForChannel(channelDev)
	if err != nil {
		t.Fatal(err)
	}
	for _, instance := range []string{"", "   ", "\t"} {
		identity, err := identityForChannelWithInstance(channelDev, instance)
		if err != nil {
			t.Fatal(err)
		}
		if identity != defaults {
			t.Fatalf("empty instance %q must keep default identity: got=%+v want=%+v", instance, identity, defaults)
		}
	}
}

func TestIdentityWithInstanceDerivesIsolatedNames(t *testing.T) {
	defaults, err := identityForChannel(channelDev)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := identityForChannelWithInstance(channelDev, " lease 01/ab:cd ")
	if err != nil {
		t.Fatal(err)
	}
	if identity.InstanceName != "fast-window-everything-dev-lease01abcd" {
		t.Fatalf("instance name = %q", identity.InstanceName)
	}
	if identity.ServiceName != "Everything (fast-window-everything-dev-lease01abcd)" {
		t.Fatalf("service name = %q", identity.ServiceName)
	}
	if identity.SetupFile != "everything-dev-lease01abcd-global-setup.json" {
		t.Fatalf("setup file = %q", identity.SetupFile)
	}
	if identity.RuntimeDirName != "everything-runtime-dev-lease01abcd" {
		t.Fatalf("runtime dir = %q", identity.RuntimeDirName)
	}
	if identity.AccessFile != "everything-access-dev-lease01abcd.json" {
		t.Fatalf("access file = %q", identity.AccessFile)
	}
	if identity.InstanceName == defaults.InstanceName || identity.ServiceName == defaults.ServiceName ||
		identity.SetupFile == defaults.SetupFile || identity.RuntimeDirName == defaults.RuntimeDirName ||
		identity.AccessFile == defaults.AccessFile {
		t.Fatalf("isolated identity must not share any default system root: isolated=%+v defaults=%+v", identity, defaults)
	}
}

func TestIdentityFromEnvironmentUsesInstanceOverride(t *testing.T) {
	t.Setenv("FW_EVERYTHING_CHANNEL", channelDev)
	t.Setenv("FW_EVERYTHING_INSTANCE", "everything-lease")
	identity, err := identityFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	if identity.InstanceName != "fast-window-everything-dev-everything-lease" {
		t.Fatalf("environment instance override not applied: %+v", identity)
	}
}

func TestSetupInfoExposesOnlyGlobalMode(t *testing.T) {
	svc := testService(t)
	info, err := svc.setupInfoLocked()
	if err != nil {
		t.Fatal(err)
	}
	if info.Configured {
		t.Fatal("fresh setup must be unconfigured")
	}
	if len(info.AvailableModes) != 1 || info.AvailableModes[0] != setupModeGlobal {
		t.Fatalf("available modes = %+v, want global only", info.AvailableModes)
	}
	if len(info.RequiresConsent) != 1 || info.RequiresConsent[0] != setupModeGlobal {
		t.Fatalf("requires consent = %+v, want global", info.RequiresConsent)
	}
}

func TestSetupInfoReusesExistingGlobalService(t *testing.T) {
	svc := testService(t)
	writeVendor(t, svc.vendorDir(), map[string]string{
		"Everything.exe":         "runtime",
		"es.exe":                 "cli",
		"License.txt":            "license",
		"THIRD_PARTY_NOTICES.md": "notices",
	})
	svc.serviceOps = fakeGlobalServiceOps{exists: true, executable: svc.runtimeEverythingExePath()}
	info, err := svc.setupInfoLocked()
	if err != nil {
		t.Fatal(err)
	}
	if !info.Configured || info.State.InstanceName != svc.identity.InstanceName || info.State.ServiceName != svc.identity.ServiceName {
		t.Fatalf("unexpected setup info: %+v", info)
	}
}

func TestNormalizeExistingLocalPathRequiresFolder(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file.txt")
	if err := os.WriteFile(file, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := normalizeExistingLocalPath(dir, "test path", true); err != nil {
		t.Fatalf("folder path should pass: %v", err)
	}
	if _, err := normalizeExistingLocalPath(file, "test path", true); err == nil {
		t.Fatal("file path must fail when folder is required")
	}
	if _, err := normalizeExistingLocalPath(file, "test path", false); err != nil {
		t.Fatalf("existing file path should pass when folder is not required: %v", err)
	}
}

func TestRuntimeConfigUsesGlobalIndexOnly(t *testing.T) {
	svc := testService(t)
	state := svc.defaultSetupState()
	if err := svc.writeRuntimeConfigLocked(state); err != nil {
		t.Fatal(err)
	}
	text, err := os.ReadFile(svc.runtimeConfigPath())
	if err != nil {
		t.Fatal(err)
	}
	config := string(text)
	if !containsAll(config, "app_data=0", "run_as_admin=0", "db_location=") {
		t.Fatalf("runtime config missing global runtime settings:\n%s", config)
	}
	if strings.Contains(config, "folders=") || strings.Contains(config, "service_pipe_name") {
		t.Fatalf("runtime config must not include folder or custom pipe settings:\n%s", config)
	}
}

func TestEnsureReadyPreparesControlPlaneWithoutStartingRuntime(t *testing.T) {
	svc := testService(t)
	writeVendor(t, svc.vendorDir(), map[string]string{
		"Everything.exe":         "runtime",
		"es.exe":                 "cli",
		"License.txt":            "license",
		"THIRD_PARTY_NOTICES.md": "notices",
	})
	if err := svc.ensureReady(); err != nil {
		t.Fatal(err)
	}
	if svc.runtimeStartupError == "" {
		t.Fatal("expected runtime startup status to be recorded")
	}
}

func TestEverythingVersionProbeTimeoutBudgetMatchesEsTimeout(t *testing.T) {
	probeTimeout := 5 * time.Second
	args := everythingVersionArgs("everything-test-instance", probeTimeout)
	var cliTimeout string
	for i := 0; i < len(args)-1; i++ {
		if args[i] == "-timeout" {
			cliTimeout = args[i+1]
			break
		}
	}
	if cliTimeout != "5000" {
		t.Fatalf("es timeout = %q, want 5000", cliTimeout)
	}
	if commandTimeoutWithGrace(probeTimeout) <= probeTimeout {
		t.Fatalf("command timeout must outlive es timeout")
	}
}

func TestEverythingSearchArgsUsePathColumn(t *testing.T) {
	args := everythingSearchArgs("everything-test-instance", "everything.exe", 10, `C:\Temp\results.csv`, "")
	if !containsAll(strings.Join(args, "\n"), "-path-column", "everything.exe") {
		t.Fatalf("search args missing expected path output column: %+v", args)
	}
	for _, arg := range args {
		if arg == "-path" {
			t.Fatalf("search args must not use -path search filter for output column: %+v", args)
		}
	}
}

func TestEverythingSearchArgsUseScopePathFilter(t *testing.T) {
	scopePath := `D:\Projects`
	args := everythingSearchArgs("everything-test-instance", "todo.md", 10, `C:\Temp\results.csv`, scopePath)
	joined := strings.Join(args, "\n")
	if !containsAll(joined, "-path-column", "-path", scopePath, "todo.md") {
		t.Fatalf("search args missing scoped search contract: %+v", args)
	}
	for index, arg := range args {
		if arg == "-path" && (index == len(args)-1 || args[index+1] != scopePath) {
			t.Fatalf("search scope path must follow -path: %+v", args)
		}
	}
}

func TestEverythingSearchArgsExportUTF8CSV(t *testing.T) {
	csvPath := `C:\Temp\results.csv`
	args := everythingSearchArgs("everything-test-instance", "中文.mp4", 10, csvPath, "")
	joined := strings.Join(args, "\n")
	if !containsAll(joined, "-export-csv", csvPath, "-utf8-bom", "中文.mp4") {
		t.Fatalf("search args missing UTF-8 export contract: %+v", args)
	}
	for _, arg := range args {
		if arg == "-csv" {
			t.Fatalf("search args must not read console CSV output: %+v", args)
		}
	}
}

func TestSearchTimeoutBudget(t *testing.T) {
	if searchTimeout != 15*time.Second {
		t.Fatalf("search timeout = %s, want 15s", searchTimeout)
	}
	if searchTimeout <= searchConnectTimeout {
		t.Fatalf("search timeout (%s) must exceed es connection timeout (%s)", searchTimeout, searchConnectTimeout)
	}
	if commandTimeoutWithGrace(searchConnectTimeout) <= searchConnectTimeout {
		t.Fatal("external command timeout must outlive es connection timeout")
	}
}

func TestParseSearchCSVUsesAttributesWithoutStat(t *testing.T) {
	results, err := parseSearchCSV("nonexistent-dir,Z:\\Missing,0,2026-01-02 03:04,D\nnonexistent-file.txt,Z:\\Missing,42,2026-01-02 03:04,A\n")
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 2 {
		t.Fatalf("result count = %d, want 2", len(results))
	}
	if results[0].Kind != "folder" || results[1].Kind != "file" {
		t.Fatalf("unexpected kinds: %+v", results)
	}
}

func TestSearchDoesNotBlockHealthAccessOrConcurrentSearch(t *testing.T) {
	svc := testService(t)
	slowStarted := make(chan struct{})
	releaseSlow := make(chan struct{})
	svc.searchExec = func(ctx context.Context, _ time.Duration, _, _, query string, _ int, _ string) (string, error) {
		if query == "slow" {
			close(slowStarted)
			select {
			case <-releaseSlow:
				return "slow.txt,C:\\Temp,10,2026-01-02 03:04,A\n", nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		}
		return "fast.txt,C:\\Temp,20,2026-01-02 03:04,A\n", nil
	}

	slowDone := make(chan error, 1)
	go func() {
		_, err := svc.dispatchSafe(context.Background(), "everything.search", json.RawMessage(`{"query":"slow"}`))
		slowDone <- err
	}()

	select {
	case <-slowStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("slow search did not start")
	}

	// 并发搜索与非搜索 RPC 不应被卡住的慢搜索阻塞。
	fastResult, err := svc.dispatchSafe(context.Background(), "everything.search", json.RawMessage(`{"query":"fast"}`))
	if err != nil {
		t.Fatalf("fast concurrent search failed: %v", err)
	}
	resp, ok := fastResult.(searchResponse)
	if !ok || len(resp.Results) != 1 || resp.Results[0].Name != "fast.txt" {
		t.Fatalf("unexpected fast search result: %#v", fastResult)
	}
	if _, err := svc.dispatchSafe(context.Background(), "everything.access.load", nil); err != nil {
		t.Fatalf("access.load blocked or failed during slow search: %v", err)
	}
	if _, err := svc.dispatchSafe(context.Background(), "everything.setup.get", nil); err != nil {
		t.Fatalf("setup.get blocked or failed during slow search: %v", err)
	}

	close(releaseSlow)
	select {
	case err := <-slowDone:
		if err != nil {
			t.Fatalf("slow search failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("slow search did not finish after release")
	}
}

func TestSearchCancelsWhenCallerContextDisconnects(t *testing.T) {
	svc := testService(t)
	started := make(chan struct{})
	canceledObserved := make(chan struct{})
	svc.searchExec = func(ctx context.Context, _ time.Duration, _, _, _ string, _ int, _ string) (string, error) {
		close(started)
		<-ctx.Done()
		close(canceledObserved)
		return "", ctx.Err()
	}

	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := svc.dispatchSafe(ctx, "everything.search", json.RawMessage(`{"query":"hang"}`))
		errCh <- err
	}()

	<-started
	cancel()

	select {
	case <-canceledObserved:
	case <-time.After(2 * time.Second):
		t.Fatal("searchExec did not observe context cancellation")
	}
	select {
	case err := <-errCh:
		if err == nil || !strings.Contains(err.Error(), "canceled") {
			t.Fatalf("expected canceled error, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("dispatchSafe did not return after cancel")
	}
}

func TestSearchSemaphoreRespectsContextCancellation(t *testing.T) {
	svc := testService(t)
	release := make(chan struct{})
	var wg sync.WaitGroup
	allEntered := make(chan struct{})
	var enteredMu sync.Mutex
	enteredCount := 0
	svc.searchExec = func(ctx context.Context, _ time.Duration, _, _, _ string, _ int, _ string) (string, error) {
		enteredMu.Lock()
		enteredCount++
		if enteredCount == maxConcurrentSearches {
			close(allEntered)
		}
		enteredMu.Unlock()
		select {
		case <-release:
			return "", nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}

	for i := 0; i < maxConcurrentSearches; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = svc.dispatchSafe(context.Background(), "everything.search", json.RawMessage(`{"query":"fill"}`))
		}()
	}
	select {
	case <-allEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("expected search slots to fill")
	}

	waitCtx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := svc.dispatchSafe(waitCtx, "everything.search", json.RawMessage(`{"query":"overflow"}`))
	if err == nil {
		t.Fatal("expected overflow search to fail on deadline")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("overflow search took too long to abort: %s", time.Since(start))
	}

	close(release)
	wg.Wait()
}

func TestWebSocketHandleConnectionDispatchesConcurrently(t *testing.T) {
	svc := testService(t)
	slowStarted := make(chan struct{})
	releaseSlow := make(chan struct{})
	svc.searchExec = func(ctx context.Context, _ time.Duration, _, _, _ string, _ int, _ string) (string, error) {
		close(slowStarted)
		select {
		case <-releaseSlow:
			return "done.txt,C:\\Temp,1,2026-01-02 03:04,A\n", nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}

	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		go handleConnection(conn, svc)
	}))
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if resp != nil && resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}

	if err := conn.WriteJSON(requestFrame{ID: "req-slow", Type: "request", Method: "everything.search", Params: json.RawMessage(`{"query":"slow"}`)}); err != nil {
		t.Fatal(err)
	}
	<-slowStarted

	if err := conn.WriteJSON(requestFrame{ID: "req-fast", Type: "request", Method: "everything.access.load", Params: json.RawMessage(`{}`)}); err != nil {
		t.Fatal(err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var first responseFrame
	if err := conn.ReadJSON(&first); err != nil {
		t.Fatalf("expected fast response before slow finishes: %v", err)
	}
	if first.ID != "req-fast" || !first.OK {
		t.Fatalf("first response = %+v, want req-fast ok", first)
	}

	close(releaseSlow)
	var second responseFrame
	if err := conn.ReadJSON(&second); err != nil {
		t.Fatalf("expected slow response after release: %v", err)
	}
	if second.ID != "req-slow" || !second.OK {
		t.Fatalf("second response = %+v, want req-slow ok", second)
	}
}

func TestShouldWatchStdinEOF(t *testing.T) {
	for _, truthy := range []string{"1", "true", "TRUE", " yes "} {
		if !shouldWatchStdinEOF(truthy) {
			t.Fatalf("expected %q to enable stdin EOF watch", truthy)
		}
	}
	for _, falsy := range []string{"", "0", "false", "no"} {
		if shouldWatchStdinEOF(falsy) {
			t.Fatalf("expected %q to disable stdin EOF watch", falsy)
		}
	}
}

func TestSyncRuntimeBinaryCopiesOnlyWhenHashDiffers(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.exe")
	dst := filepath.Join(dir, "runtime", "dst.exe")
	if err := os.WriteFile(src, []byte("one"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := syncRuntimeBinary(src, dst); err != nil {
		t.Fatal(err)
	}
	bytes, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(bytes) != "one" {
		t.Fatalf("runtime copy = %q, want one", string(bytes))
	}
	if err := os.WriteFile(src, []byte("two"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := syncRuntimeBinary(src, dst); err != nil {
		t.Fatal(err)
	}
	bytes, err = os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(bytes) != "two" {
		t.Fatalf("runtime copy = %q, want two", string(bytes))
	}
}

func TestWindowsServiceNotFoundDetection(t *testing.T) {
	for _, text := range []string{
		"[SC] EnumQueryServicesStatus:OpenService FAILED 1060:",
		"The specified service does not exist as an installed service.",
	} {
		if !isWindowsServiceNotFound(text) {
			t.Fatalf("expected service-not-found detection for %q", text)
		}
	}
	if isWindowsServiceNotFound("Access is denied") {
		t.Fatal("access denied must not be treated as missing service")
	}
}

func TestWindowsServiceBinaryPathParsing(t *testing.T) {
	text := `[SC] QueryServiceConfig SUCCESS

SERVICE_NAME: Everything (fast-window-everything-release)
        TYPE               : 10  WIN32_OWN_PROCESS
        BINARY_PATH_NAME   : "C:\Data\Everything.exe" -svc -instance "fast-window-everything-release"
        DISPLAY_NAME       : Everything (fast-window-everything-release)
`
	path := windowsServiceBinaryPath(text)
	if path != `"C:\Data\Everything.exe" -svc -instance "fast-window-everything-release"` {
		t.Fatalf("binary path = %q", path)
	}
	if exe := serviceBinaryExecutablePath(path); exe != `C:\Data\Everything.exe` {
		t.Fatalf("service executable = %q", exe)
	}
	if !serviceBinaryPathUsesExecutable(path, `C:\Data\Everything.exe`) {
		t.Fatal("expected service path to match executable")
	}
	if serviceBinaryPathUsesExecutable(path, `C:\Other\Everything.exe`) {
		t.Fatal("unexpected match for different executable")
	}
}

func TestWindowsExplorerSelectArgsSeparatePathFromSwitch(t *testing.T) {
	path := `D:\edgedownload\douyin\@jia601 小咕嘎：妈妈在那儿 2K.mp4`
	args := windowsExplorerSelectArgs(path)
	if len(args) != 2 || args[0] != "/select," || args[1] != path {
		t.Fatalf("explorer select args = %+v", args)
	}
}

func TestSanitizedChildEnvStripsWebView2UserDataFolder(t *testing.T) {
	input := []string{
		"PATH=C:\\Windows\\System32",
		"WEBVIEW2_USER_DATA_FOLDER=C:\\poison\\upper",
		"webview2_user_data_folder=C:\\poison\\lower",
		"FW_APP_DATA_DIR=C:\\data",
		"=C:=C:\\work",
	}
	filtered := sanitizedChildEnv(input)
	if len(filtered) != 3 {
		t.Fatalf("filtered env len = %d, want 3 (%v)", len(filtered), filtered)
	}
	for _, entry := range filtered {
		key, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(key, webview2UserDataFolderEnv) {
			t.Fatalf("filtered env must not contain %s: %v", webview2UserDataFolderEnv, filtered)
		}
	}
	if filtered[0] != "PATH=C:\\Windows\\System32" || filtered[1] != "FW_APP_DATA_DIR=C:\\data" || filtered[2] != "=C:=C:\\work" {
		t.Fatalf("unexpected filtered env entries: %v", filtered)
	}

	t.Setenv(webview2UserDataFolderEnv, filepath.Join(t.TempDir(), "poison-child"))
	cmd := newSanitizedCommand("explorer.exe")
	for _, entry := range cmd.Env {
		key, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(key, webview2UserDataFolderEnv) {
			t.Fatalf("child command env leaked %s: %s", webview2UserDataFolderEnv, entry)
		}
	}
}

func TestSanitizeProcessWebViewEnvUnsetsInheritedVariable(t *testing.T) {
	poison := filepath.Join(t.TempDir(), "poison-webview2")
	t.Setenv(webview2UserDataFolderEnv, poison)
	if got, ok := os.LookupEnv(webview2UserDataFolderEnv); !ok || got != poison {
		t.Fatalf("expected %s=%q before sanitize, got %q (ok=%v)", webview2UserDataFolderEnv, poison, got, ok)
	}

	sanitizeProcessWebViewEnv()
	if got, ok := os.LookupEnv(webview2UserDataFolderEnv); ok {
		t.Fatalf("expected %s to be unset after sanitize, got %q", webview2UserDataFolderEnv, got)
	}
}

func testService(t *testing.T) *service {
	t.Helper()
	identity, err := identityForChannel(channelRelease)
	if err != nil {
		t.Fatal(err)
	}
	svc := &service{
		dataDir:    t.TempDir(),
		packageDir: t.TempDir(),
		identity:   identity,
		serviceOps: fakeGlobalServiceOps{},
		searchSem:  make(chan struct{}, maxConcurrentSearches),
		shutdownCh: make(chan struct{}),
	}
	svc.accessServer = newAccessServer(svc)
	return svc
}

type fakeGlobalServiceOps struct {
	exists     bool
	executable string
	err        error
}

func (ops fakeGlobalServiceOps) Exists(string) (bool, error) {
	return ops.exists, ops.err
}

func (ops fakeGlobalServiceOps) EnsureRunning(string, <-chan struct{}) error {
	return ops.err
}

func (ops fakeGlobalServiceOps) UsesExecutable(_, expectedExe string) (bool, error) {
	if ops.err != nil {
		return false, ops.err
	}
	return ops.executable == expectedExe, nil
}

func writeVendor(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := "{\n  \"schemaVersion\": 1,\n  \"name\": \"Everything\",\n  \"architecture\": \"windows-x64\",\n  \"runtimeVersion\": \"test-runtime\",\n  \"cliVersion\": \"test-cli\",\n  \"files\": [\n"
	i := 0
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if i > 0 {
			manifest += ",\n"
		}
		manifest += fmt.Sprintf("    { \"path\": %q, \"sha256\": %q }", name, sha256Text(body))
		i++
	}
	manifest += "\n  ]\n}\n"
	if err := os.WriteFile(filepath.Join(dir, "vendor-manifest.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
}

func sha256Text(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func containsAll(text string, values ...string) bool {
	for _, value := range values {
		if !strings.Contains(text, value) {
			return false
		}
	}
	return true
}
