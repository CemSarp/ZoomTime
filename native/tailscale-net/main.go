package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"
)

type startCommand struct {
	Type            string `json:"type"`
	StateDir        string `json:"stateDir"`
	Hostname        string `json:"hostname"`
	TurnUser        string `json:"turnUser"`
	TurnPass        string `json:"turnPass"`
	DialNonce       string `json:"dialNonce"`
	HostBackendPort int    `json:"hostBackendPort"`
}

type controlCommand struct {
	Type            string `json:"type"`
	Port            int    `json:"port,omitempty"`
	StateDir        string `json:"stateDir,omitempty"`
	Hostname        string `json:"hostname,omitempty"`
	TurnUser        string `json:"turnUser,omitempty"`
	TurnPass        string `json:"turnPass,omitempty"`
	DialNonce       string `json:"dialNonce,omitempty"`
	HostBackendPort int    `json:"hostBackendPort,omitempty"`
}

type statusEvent struct {
	Type              string `json:"type"`
	State             string `json:"state"`
	AuthURL           string `json:"authUrl,omitempty"`
	DNSName           string `json:"dnsName,omitempty"`
	IP4               string `json:"ip4,omitempty"`
	CertAvailable     bool   `json:"certAvailable,omitempty"`
	SignalingDialPort int    `json:"signalingDialPort,omitempty"`
	TurnPort          int    `json:"turnPort,omitempty"`
	HostListening     bool   `json:"hostListening,omitempty"`
	Message           string `json:"message,omitempty"`
}

type emitter struct {
	mu  sync.Mutex
	out io.Writer
}

func (e *emitter) emit(ev statusEvent) {
	e.mu.Lock()
	defer e.mu.Unlock()
	ev.Type = "status"
	data, err := json.Marshal(ev)
	if err != nil {
		return
	}
	_, _ = e.out.Write(append(data, '\n'))
}

func main() {
	// Keep embedded sidecar memory lean alongside Electron while idle.
	debug.SetMemoryLimit(64 << 20)
	debug.SetGCPercent(50)

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	out := &emitter{out: os.Stdout}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 16*1024), 64*1024)

	if !scanner.Scan() {
		return
	}
	var cfg startCommand
	if err := json.Unmarshal(scanner.Bytes(), &cfg); err != nil || cfg.Type != "start" {
		out.emit(statusEvent{State: "error", Message: "Invalid startup configuration."})
		os.Exit(1)
	}
	if strings.TrimSpace(cfg.StateDir) == "" || strings.TrimSpace(cfg.Hostname) == "" {
		out.emit(statusEvent{State: "error", Message: "Missing embedded Tailscale state configuration."})
		os.Exit(1)
	}
	if len(cfg.TurnUser) < 16 || len(cfg.TurnPass) < 16 || len(cfg.DialNonce) < 16 {
		out.emit(statusEvent{State: "error", Message: "Missing session authentication material."})
		os.Exit(1)
	}

	out.emit(statusEvent{State: "starting", Message: "Starting built-in Tailscale…"})

	node, err := newTailscaleNode(ctx, cfg, out)
	if err != nil {
		out.emit(statusEvent{State: "error", Message: "Built-in Tailscale could not start."})
		os.Exit(1)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer shutCancel()
		_ = node.Close(shutCtx)
	}()

	cmdCh := make(chan controlCommand, 16)
	eofCh := make(chan struct{})
	go func() {
		defer close(eofCh)
		for scanner.Scan() {
			var cmd controlCommand
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
				continue
			}
			select {
			case cmdCh <- cmd:
			case <-ctx.Done():
				return
			}
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-eofCh:
			// Parent closed stdin pipe (or exited): terminate immediately so no orphan remains.
			cancel()
			return
		case cmd := <-cmdCh:
			switch cmd.Type {
			case "enable-host-listener":
				port := cmd.Port
				if port <= 0 || port > 65535 {
					port = 47831
				}
				if err := node.EnableHostListener(port); err != nil && !errors.Is(err, context.Canceled) {
					out.emit(statusEvent{
						State:   "error",
						Message: fmt.Sprintf("Could not start built-in host HTTPS listener: %s", sanitizeUserError(err)),
					})
				}
			case "disable-host-listener":
				node.DisableHostListener()
			case "logout":
				logoutCtx, logoutCancel := context.WithTimeout(ctx, 10*time.Second)
				err := node.Logout(logoutCtx)
				logoutCancel()
				if err != nil {
					out.emit(statusEvent{State: "error", Message: "Could not sign out of built-in Tailscale."})
				}
			case "stop":
				cancel()
				return
			}
		}
	}
}

func sanitizeUserError(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if strings.Contains(strings.ToLower(msg), "https") || strings.Contains(strings.ToLower(msg), "cert") {
		return "enable HTTPS certificates in your Tailscale DNS settings, then retry."
	}
	return "check your Tailscale connection and retry."
}
