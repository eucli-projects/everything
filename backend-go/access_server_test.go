package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// startAccessForTest 起一个监听随机端口的外部访问服务，返回端口与一把可用钥匙。
func startAccessForTest(t *testing.T, svc *service) (int, string) {
	t.Helper()
	created, err := svc.createExternalAccessKey("测试密钥")
	if err != nil {
		t.Fatal(err)
	}
	port, err := svc.accessServer.listen(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.accessServer.stop)
	return port, created.Keys[0].Key
}

func postRPC(t *testing.T, port int, key string, body string) (int, map[string]any) {
	t.Helper()
	request, err := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/rpc", port), strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	if key != "" {
		request.Header.Set("Authorization", "Bearer "+key)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	result := map[string]any{}
	if len(bytes.TrimSpace(payload)) > 0 {
		_ = json.Unmarshal(payload, &result)
	}
	return response.StatusCode, result
}

func TestAccessServerRejectsMissingOrInvalidKey(t *testing.T) {
	svc := testService(t)
	port, _ := startAccessForTest(t, svc)

	for _, key := range []string{"", "wrong-key"} {
		status, body := postRPC(t, port, key, `{"method":"everything.search","params":{"query":"x"}}`)
		if status != http.StatusUnauthorized {
			t.Fatalf("key %q status = %d, body = %#v", key, status, body)
		}
	}
}

func TestAccessServerForbidsNonWhitelistedMethods(t *testing.T) {
	svc := testService(t)
	port, key := startAccessForTest(t, svc)

	for _, method := range []string{
		"everything.access.load",
		"everything.access.createKey",
		"everything.setup.get",
		"everything.runtime.restart",
		"everything.openPath",
	} {
		status, body := postRPC(t, port, key, fmt.Sprintf(`{"method":%q,"params":{}}`, method))
		if status != http.StatusForbidden {
			t.Fatalf("method %q status = %d, body = %#v", method, status, body)
		}
	}
}

func TestAccessServerRejectsNonRPCPath(t *testing.T) {
	svc := testService(t)
	port, key := startAccessForTest(t, svc)

	request, err := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/other", port), strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+key)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", response.StatusCode)
	}
}

func TestAccessServerSearchRejectsEmptyQueryViaDispatch(t *testing.T) {
	svc := testService(t)
	port, key := startAccessForTest(t, svc)

	// 空关键词：dispatch 的 searchLocked 直接返回空结果（不发运行时请求）。
	status, body := postRPC(t, port, key, `{"method":"everything.search","params":{"query":""}}`)
	if status != http.StatusOK {
		t.Fatalf("status = %d, body = %#v", status, body)
	}
	if ok, _ := body["ok"].(bool); !ok {
		t.Fatalf("body = %#v", body)
	}
}

func TestStartExternalAccessServerFromSavedConfig(t *testing.T) {
	svc := testService(t)
	port, err := svc.accessServer.listen(0)
	if err != nil {
		t.Fatal(err)
	}
	svc.accessServer.stop()
	doc := emptyExternalAccessDoc()
	doc.Port = port
	if err := svc.saveExternalAccess(doc); err != nil {
		t.Fatal(err)
	}
	if err := svc.startExternalAccessServer(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.accessServer.stop)

	status, _ := postRPC(t, port, "", `{"method":"everything.search","params":{"query":"x"}}`)
	if status != http.StatusUnauthorized {
		t.Fatalf("saved-port server status = %d, want 401", status)
	}
}

func TestStartExternalAccessServerSkipsWhenPortUnset(t *testing.T) {
	svc := testService(t)
	if err := svc.startExternalAccessServer(); err != nil {
		t.Fatal(err)
	}
	if svc.accessServer.port != 0 {
		t.Fatalf("port = %d, want 0 (no listener)", svc.accessServer.port)
	}
}

func TestAccessServerReportsBindFailureAndRecoversOnRetry(t *testing.T) {
	svc := testService(t)
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	occupiedPort := blocker.Addr().(*net.TCPAddr).Port

	doc := emptyExternalAccessDoc()
	doc.Port = occupiedPort
	if err := svc.saveExternalAccess(doc); err != nil {
		_ = blocker.Close()
		t.Fatal(err)
	}

	if err := svc.startExternalAccessServer(); err == nil {
		_ = blocker.Close()
		t.Fatal("expected startup listen to fail when port is occupied")
	}

	loaded, err := svc.loadExternalAccess()
	if err != nil {
		_ = blocker.Close()
		t.Fatal(err)
	}
	if loaded.Port != occupiedPort || loaded.Listening || loaded.ListeningPort != 0 || loaded.Error == "" {
		_ = blocker.Close()
		t.Fatalf("unexpected failed access status: %+v", loaded)
	}

	healthAny, err := svc.dispatchSafe(context.Background(), "everything.health", nil)
	if err != nil {
		_ = blocker.Close()
		t.Fatal(err)
	}
	healthMap, ok := healthAny.(map[string]any)
	if !ok {
		_ = blocker.Close()
		t.Fatalf("unexpected health type: %T", healthAny)
	}
	accessStatus, ok := healthMap["access"].(accessServerStatus)
	if !ok || accessStatus.Listening || accessStatus.Error == "" {
		_ = blocker.Close()
		t.Fatalf("expected health to report access listen failure, got %#v", healthMap["access"])
	}

	// 释放占用端口后重试保存同一端口，应恢复监听并清除错误。
	_ = blocker.Close()
	recovered, err := svc.saveExternalAccessPort(float64(occupiedPort))
	if err != nil {
		t.Fatalf("retry listen after port release failed: %v", err)
	}
	t.Cleanup(svc.accessServer.stop)
	if !recovered.Listening || recovered.ListeningPort != occupiedPort || recovered.Error != "" {
		t.Fatalf("expected recovered listening status, got %+v", recovered)
	}

	raw, err := os.ReadFile(svc.externalAccessPath())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "listening") || strings.Contains(string(raw), "listeningPort") {
		t.Fatalf("runtime listening fields must not be persisted to disk: %s", string(raw))
	}
}

func TestAccessServerHTTPClientDisconnectCancelsSearch(t *testing.T) {
	svc := testService(t)
	started := make(chan struct{})
	canceled := make(chan struct{})
	svc.queries.exec = func(ctx context.Context, _ string, _ indexQuery) (indexPage, error) {
		close(started)
		<-ctx.Done()
		close(canceled)
		return indexPage{}, ctx.Err()
	}

	port, key := startAccessForTest(t, svc)
	clientCtx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(clientCtx, http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/rpc", port), strings.NewReader(`{"method":"everything.search","params":{"query":"slow"}}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)

	done := make(chan error, 1)
	go func() {
		resp, reqErr := http.DefaultClient.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		done <- reqErr
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("HTTP search did not reach index query")
	}
	cancel()

	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("backend search did not cancel when HTTP client disconnected")
	}
	<-done
}
