package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Probe the actual WS read/dispatch/write loop without a runtime or search engine.
type wsProbe func(context.Context, string) (any, error)

func (probe wsProbe) dispatchSafe(ctx context.Context, method string, _ json.RawMessage) (any, error) {
	return probe(ctx, method)
}

func dialProbe(t *testing.T, probe wsProbe) *websocket.Conn {
	t.Helper()
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err == nil {
			handleConnection(conn, probe)
		}
	}))
	t.Cleanup(server.Close)
	conn, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func sendFrame(t *testing.T, conn *websocket.Conn, id, method string) {
	t.Helper()
	frame := map[string]string{"id": id, "type": "cancel"}
	if method != "" {
		frame["type"] = "request"
		frame["method"] = method
	}
	if err := conn.WriteJSON(frame); err != nil {
		t.Fatal(err)
	}
}

func readReply(t *testing.T, conn *websocket.Conn) responseFrame {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var reply responseFrame
	if err := conn.ReadJSON(&reply); err != nil {
		t.Fatal(err)
	}
	if !reply.OK || reply.Type != "response" {
		t.Fatalf("unexpected reply: %+v", reply)
	}
	return reply
}

func awaitWS[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WS dispatch or cancellation")
		var zero T
		return zero
	}
}

func TestWebSocketCancelOnlyMatchingSearch(t *testing.T) {
	started := make(chan context.Context, 4)
	release := make(chan struct{})
	probe := func(ctx context.Context, method string) (any, error) {
		started <- ctx
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
			return method, nil
		}
	}
	a, b := dialProbe(t, probe), dialProbe(t, probe)
	sendFrame(t, a, "shared", "everything.search")
	target := awaitWS(t, started)
	sendFrame(t, b, "shared", "everything.search")
	otherConn := awaitWS(t, started)
	sendFrame(t, a, "other", "everything.search")
	otherSearch := awaitWS(t, started)
	sendFrame(t, a, "setup", "everything.setup.get")
	setup := awaitWS(t, started)

	sendFrame(t, a, "unknown", "")
	sendFrame(t, a, "setup", "")
	sendFrame(t, a, "shared", "everything.search") // duplicate cannot steal ownership
	sendFrame(t, a, "shared", "")
	sendFrame(t, a, "shared", "")
	awaitWS(t, target.Done())
	for _, ctx := range []context.Context{otherConn, otherSearch, setup} {
		if ctx.Err() != nil {
			t.Fatal("cancel affected an unrelated call")
		}
	}
	close(release)
	want := map[string]string{"setup": "everything.setup.get", "other": "everything.search"}
	for range 2 {
		reply := readReply(t, a)
		if reply.Result != want[reply.ID] {
			t.Fatalf("unexpected reply %+v", reply)
		}
		delete(want, reply.ID)
	}
	if reply := readReply(t, b); reply.ID != "shared" {
		t.Fatalf("unexpected reply %+v", reply)
	}
	awaitWS(t, otherSearch.Done()) // successful calls also release their children
	awaitWS(t, otherConn.Done())
}

func TestWebSocketCancelAndReuseID(t *testing.T) {
	type heldSearch struct {
		context.Context
		release chan struct{}
	}
	started := make(chan heldSearch, 2)
	conn := dialProbe(t, func(ctx context.Context, method string) (any, error) {
		if method != "everything.search" {
			return method, nil
		}
		call := heldSearch{ctx, make(chan struct{})}
		started <- call
		select {
		case <-call.release: // finish late even after cancel
		case <-time.After(3 * time.Second):
		}
		return "stale", nil
	})
	sendFrame(t, conn, "x", "everything.search")
	first := awaitWS(t, started)
	sendFrame(t, conn, "x", "")
	sendFrame(t, conn, "x", "everything.health")
	awaitWS(t, first.Done())
	if reply := readReply(t, conn); reply.ID != "x" || reply.Result != "everything.health" {
		t.Fatalf("replacement call lost: %+v", reply)
	}

	sendFrame(t, conn, "x", "everything.search")
	second := awaitWS(t, started)
	defer close(second.release)
	close(first.release)
	sendFrame(t, conn, "x", "")
	awaitWS(t, second.Done())
	sendFrame(t, conn, "barrier", "everything.health")
	if reply := readReply(t, conn); reply.ID != "barrier" {
		t.Fatalf("stale response leaked: %+v", reply)
	}
}

func TestWebSocketImmediateCancel(t *testing.T) {
	// The read loop must register before launching the worker. It is valid for
	// cancellation to win before dispatch even starts.
	started := make(chan context.Context, 1)
	conn := dialProbe(t, func(ctx context.Context, method string) (any, error) {
		if method == "everything.search" {
			started <- ctx
			<-ctx.Done()
		}
		return method, ctx.Err()
	})
	sendFrame(t, conn, "instant", "everything.search")
	sendFrame(t, conn, "instant", "")
	sendFrame(t, conn, "instant", "everything.health")
	if reply := readReply(t, conn); reply.ID != "instant" || reply.Result != "everything.health" {
		t.Fatalf("immediate cancel did not release ID: %+v", reply)
	}
	select {
	case ctx := <-started:
		awaitWS(t, ctx.Done())
	default:
	}
}

func TestWebSocketDisconnectCancelsSearch(t *testing.T) {
	started := make(chan context.Context, 1)
	conn := dialProbe(t, func(ctx context.Context, _ string) (any, error) {
		started <- ctx
		<-ctx.Done()
		return nil, ctx.Err()
	})
	sendFrame(t, conn, "search", "everything.search")
	ctx := awaitWS(t, started)
	_ = conn.Close()
	awaitWS(t, ctx.Done())
}
