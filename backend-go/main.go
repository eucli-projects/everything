package main

import (
	"context"
	"errors"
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
	token := strings.TrimSpace(os.Getenv("FW_APP_SESSION_TOKEN"))
	if token == "" {
		return errors.New("everything backend missing FW_APP_SESSION_TOKEN")
	}

	svc, err := newService()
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

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("failed to bind local websocket: %w", err)
	}

	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		go handleConnection(conn, svc)
	})}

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

func handleConnection(conn *websocket.Conn, svc *service) {
	connCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer func() { _ = conn.Close() }()

	var writeMu sync.Mutex
	for {
		var frame requestFrame
		if err := conn.ReadJSON(&frame); err != nil {
			return
		}
		if frame.ID == "" || frame.Type != "request" {
			continue
		}

		req := frame
		go func() {
			result, err := svc.dispatchSafe(connCtx, req.Method, req.Params)
			if connCtx.Err() != nil {
				return
			}
			response := responseFrame{ID: req.ID, Type: "response", OK: err == nil, Result: result}
			if err != nil {
				response.Error = map[string]any{"message": err.Error()}
			}
			writeMu.Lock()
			_ = conn.WriteJSON(response)
			writeMu.Unlock()
		}()
	}
}
