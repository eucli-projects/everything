package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"github.com/gorilla/websocket"
)

func main() {
	sanitizeProcessWebViewEnv()
	if err := run(); err != nil {
		log.Printf("fatal %v", err)
		os.Exit(1)
	}
}

func run() error {
	sanitizeProcessWebViewEnv()
	cfg, err := parseRuntimeConfig(os.Args[1:], os.LookupEnv)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Println("usage: everything-backend -data-dir <dir> -package-dir <dir> -token <token> [-port <0|1024-65535>] [-channel <dev|release>] [-instance <name>]")
			return nil
		}
		return err
	}

	dirLock, err := acquireDataDirLock(cfg.DataDir)
	if err != nil {
		return err
	}
	defer func() { _ = dirLock.Close() }()

	svc, err := newServiceFromConfig(cfg)
	if err != nil {
		return err
	}
	if err := svc.ensureReady(); err != nil {
		return err
	}
	defer svc.accessServer.stop()
	if err := svc.startExternalAccessServer(); err != nil {
		log.Printf("外部访问服务未启动：%v", err)
	}

	bindAddr := fmt.Sprintf("127.0.0.1:%d", cfg.Port)
	listener, err := net.Listen("tcp", bindAddr)
	if err != nil {
		return fmt.Errorf("failed to bind local websocket %s: %w", bindAddr, err)
	}

	server := &http.Server{
		Handler: newBackendHTTPHandler(svc, cfg.Token),
	}

	var shutdownOnce sync.Once
	shutdown := func(reason string) {
		shutdownOnce.Do(func() {
			log.Printf("shutting down (%s)", reason)
			svc.requestShutdown()
			svc.accessServer.stop()
			_ = server.Close()
		})
	}

	watchLifecycleShutdown(shutdown)

	addr := listener.Addr().(*net.TCPAddr)
	writeReady(addr.Port)
	log.Printf("ready {\"url\":\"ws://127.0.0.1:%d\"}", addr.Port)

	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func newBackendHTTPHandler(svc *service, token string) http.Handler {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/setup-status" {
			handleInternalSetupStatus(w, r, svc, token)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.URL.Query().Get("token")), []byte(token)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		go handleConnection(conn, svc)
	})
}

func handleInternalSetupStatus(w http.ResponseWriter, r *http.Request, svc *service, token string) {
	provided := strings.TrimSpace(r.Header.Get("X-FW-Session-Token"))
	if subtle.ConstantTimeCompare([]byte(provided), []byte(token)) != 1 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	svc.mu.RLock()
	info, err := svc.setupInfoLocked()
	svc.mu.RUnlock()
	if err != nil {
		http.Error(w, "failed to query setup status", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(struct {
		Configured bool `json:"configured"`
	}{
		Configured: info.Configured,
	})
}

func watchLifecycleShutdown(shutdown func(reason string)) {
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		if sig, ok := <-sigCh; ok {
			shutdown(fmt.Sprintf("signal:%v", sig))
		}
	}()

	if shouldWatchStdinEOF(os.Getenv("FW_APP_WATCH_STDIN_EOF")) {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			shutdown("parent-stdin-eof")
		}()
	}
}

func shouldWatchStdinEOF(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

type wsDispatcher interface {
	dispatchSafe(context.Context, string, json.RawMessage) (any, error)
}

// A distinct owner for each use of an ID, including non-cancellable calls.
type wsCall struct {
	cancelSearch context.CancelFunc
}

func cancelWSSearch(pending *sync.Map, id string) {
	owner, ok := pending.Load(id)
	if !ok {
		return
	}
	call := owner.(*wsCall)
	if call.cancelSearch != nil && pending.CompareAndDelete(id, call) {
		call.cancelSearch()
	}
}

func (call *wsCall) dispatch(ctx context.Context, svc wsDispatcher, frame requestFrame) *responseFrame {
	if call.cancelSearch != nil {
		defer call.cancelSearch()
	}
	if ctx.Err() != nil {
		return nil
	}
	result, err := svc.dispatchSafe(ctx, frame.Method, frame.Params)
	if ctx.Err() != nil {
		return nil // Don't queue discarded results behind another writer.
	}
	response := &responseFrame{ID: frame.ID, Type: "response", OK: err == nil, Result: result}
	if err != nil {
		response.Error = map[string]any{"message": err.Error()}
	}
	return response
}

func handleConnection(conn *websocket.Conn, svc wsDispatcher) {
	connCtx, cancel := context.WithCancel(context.Background())
	defer func() { _ = conn.Close() }()
	defer cancel()

	var pending sync.Map // connection-local ID -> *wsCall
	var writeMu sync.Mutex
	for {
		var frame requestFrame
		if err := conn.ReadJSON(&frame); err != nil {
			return
		}
		if frame.ID == "" {
			continue
		}
		switch frame.Type {
		case "cancel":
			cancelWSSearch(&pending, frame.ID)
			continue
		case "request":
			// Only this reader registers calls. A duplicate must not replace its owner.
			if _, busy := pending.Load(frame.ID); busy {
				continue
			}
		default:
			continue
		}

		ctx := connCtx
		call := &wsCall{}
		if frame.Method == "everything.search" {
			ctx, call.cancelSearch = context.WithCancel(connCtx)
		}
		// Register before dispatch so even an immediately following cancel is effective.
		pending.Store(frame.ID, call)
		go func() {
			response := call.dispatch(ctx, svc, frame)
			if response == nil {
				return
			}
			writeMu.Lock()
			defer writeMu.Unlock()
			// Either cancel or this writer wins, never both. A late completion cannot
			// consume a new call that has since been assigned the same ID.
			if !pending.CompareAndDelete(frame.ID, call) || connCtx.Err() != nil {
				return
			}
			if err := conn.WriteJSON(response); err != nil {
				cancel()
				_ = conn.Close()
			}
		}()
	}
}
