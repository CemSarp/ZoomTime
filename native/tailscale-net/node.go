package main

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

type tailscaleNode struct {
	cfg      startCommand
	out      *emitter
	srv      *tsnet.Server
	dialer   *dialTunnel
	turn     *localTurnServer
	host     *hostProxy

	mu            sync.Mutex
	closed        bool
	lastState     string
	lastAuthURL   string
	dnsName       string
	ip4           netip.Addr
	certAvailable bool
	hostPortWant  int
	hostListening bool
	cancelWatch   context.CancelFunc
	watchDone     chan struct{}
}

func newTailscaleNode(ctx context.Context, cfg startCommand, out *emitter) (*tailscaleNode, error) {
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Chmod(cfg.StateDir, 0o700)

	srv := &tsnet.Server{
		Dir:      cfg.StateDir,
		Hostname: cfg.Hostname,
		Logf:     logger.Discard,
		UserLogf: logger.Discard,
	}
	if err := srv.Start(); err != nil {
		_ = srv.Close()
		return nil, err
	}

	dt, err := newDialTunnel(cfg.DialNonce, srv.Dial)
	if err != nil {
		_ = srv.Close()
		return nil, err
	}

	watchCtx, cancelWatch := context.WithCancel(ctx)
	n := &tailscaleNode{
		cfg:          cfg,
		out:          out,
		srv:          srv,
		dialer:       dt,
		hostPortWant: cfg.HostBackendPort,
		cancelWatch:  cancelWatch,
		watchDone:    make(chan struct{}),
	}

	go n.watchLoop(watchCtx)
	return n, nil
}

func (n *tailscaleNode) watchLoop(ctx context.Context) {
	defer close(n.watchDone)

	lc, err := n.srv.LocalClient()
	if err != nil {
		n.out.emit(statusEvent{State: "error", Message: "Built-in Tailscale local client failed to initialize."})
		return
	}

	watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyInitialStatus)
	if err != nil {
		if ctx.Err() == nil {
			n.out.emit(statusEvent{State: "error", Message: "Built-in Tailscale event stream failed."})
		}
		return
	}
	defer watcher.Close()

	// Kick off Up in background so tsnet initiates control plane login/reconnect.
	go func() {
		_, _ = n.srv.Up(ctx)
	}()

	for {
		notify, err := watcher.Next()
		if err != nil {
			if ctx.Err() == nil {
				n.out.emit(statusEvent{State: "error", Message: "Built-in Tailscale disconnected unexpectedly."})
			}
			return
		}
		n.handleNotify(ctx, notify)
	}
}

func (n *tailscaleNode) handleNotify(ctx context.Context, notify ipn.Notify) {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}

	if notify.BrowseToURL != nil && *notify.BrowseToURL != "" {
		url := strings.TrimSpace(*notify.BrowseToURL)
		if strings.HasPrefix(url, "https://login.tailscale.com/") {
			n.lastAuthURL = url
			n.lastState = "needs-login"
			n.emitLocked("Sign in to Tailscale in your browser to connect ZoomTime.")
		}
	}

	if notify.State != nil {
		switch *notify.State {
		case ipn.NeedsLogin:
			n.lastState = "needs-login"
			n.emitLocked("Sign in to Tailscale in your browser to connect ZoomTime.")
		case ipn.NeedsMachineAuth:
			n.lastState = "needs-login"
			n.emitLocked("Approve this ZoomTime device in your Tailscale admin console.")
		case ipn.Stopped:
			n.lastState = "stopped"
			n.emitLocked("Built-in Tailscale is stopped.")
		case ipn.Starting:
			if n.lastState != "needs-login" {
				n.lastState = "starting"
				n.emitLocked("Connecting built-in Tailscale…")
			}
		case ipn.Running:
			n.lastAuthURL = ""
			n.refreshReadyLocked(ctx)
		}
	}

	if (notify.SelfChange != nil || notify.InitialStatus != nil) && n.lastState == "running" {
		n.refreshReadyLocked(ctx)
	}
	n.mu.Unlock()
}

func (n *tailscaleNode) refreshReadyLocked(ctx context.Context) {
	ip4, _ := n.srv.TailscaleIPs()
	if !ip4.IsValid() {
		n.lastState = "starting"
		n.emitLocked("Waiting for Tailscale private address…")
		return
	}

	lc, err := n.srv.LocalClient()
	if err == nil {
		stCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		st, stErr := lc.StatusWithoutPeers(stCtx)
		cancel()
		if stErr == nil && st != nil && st.Self != nil {
			n.dnsName = strings.TrimSuffix(st.Self.DNSName, ".")
			n.certAvailable = false
			for _, domain := range st.CertDomains {
				if strings.EqualFold(strings.TrimSuffix(domain, "."), n.dnsName) && n.dnsName != "" {
					n.certAvailable = true
					break
				}
			}
		}
	}

	n.ip4 = ip4
	if n.turn == nil {
		ts, err := newLocalTurnServer(
			n.cfg.TurnUser,
			n.cfg.TurnPass,
			ip4,
			func(network, address string) (net.PacketConn, error) {
				return n.srv.ListenPacket(network, address)
			},
		)
		if err != nil {
			n.lastState = "error"
			n.emitLocked("Built-in media bridge could not initialize.")
			return
		}
		n.turn = ts
	}

	if n.hostPortWant > 0 && n.host == nil && n.certAvailable {
		hp, err := newHostProxy(n.srv.ListenTLS, n.hostPortWant)
		if err == nil {
			n.host = hp
			n.hostListening = true
		}
	}

	n.lastState = "running"
	n.emitLocked("Built-in Tailscale connected.")
}

func (n *tailscaleNode) EnableHostListener(backendPort int) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return fmt.Errorf("node closed")
	}
	n.hostPortWant = backendPort
	if n.host != nil {
		if n.host.backendPort == backendPort {
			n.hostListening = true
			n.emitLocked("Built-in Tailscale host listener active.")
			return nil
		}
		n.host.Close()
		n.host = nil
		n.hostListening = false
	}
	if n.lastState != "running" {
		return nil
	}
	if !n.certAvailable {
		return fmt.Errorf("HTTPS certificates not enabled")
	}
	hp, err := newHostProxy(n.srv.ListenTLS, backendPort)
	if err != nil {
		return err
	}
	n.host = hp
	n.hostListening = true
	n.emitLocked("Built-in Tailscale host listener active.")
	return nil
}

func (n *tailscaleNode) DisableHostListener() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.hostPortWant = 0
	if n.host != nil {
		n.host.Close()
		n.host = nil
		n.hostListening = false
		if n.lastState == "running" {
			n.emitLocked("Built-in Tailscale connected.")
		}
	}
}

func (n *tailscaleNode) Logout(ctx context.Context) error {
	n.DisableHostListener()
	lc, err := n.srv.LocalClient()
	if err != nil {
		return err
	}
	if err := lc.Logout(ctx); err != nil {
		return err
	}
	n.mu.Lock()
	if n.turn != nil {
		_ = n.turn.Close()
		n.turn = nil
	}
	n.dnsName = ""
	n.ip4 = netip.Addr{}
	n.certAvailable = false
	n.lastState = "needs-login"
	n.emitLocked("Signed out of built-in Tailscale.")
	n.mu.Unlock()
	return nil
}

func (n *tailscaleNode) emitLocked(message string) {
	ev := statusEvent{
		State:             n.lastState,
		AuthURL:           n.lastAuthURL,
		DNSName:           n.dnsName,
		CertAvailable:     n.certAvailable,
		SignalingDialPort: n.dialer.Port(),
		HostListening:     n.hostListening,
		Message:           message,
	}
	if n.ip4.IsValid() {
		ev.IP4 = n.ip4.String()
	}
	if n.turn != nil {
		ev.TurnPort = n.turn.Port()
	}
	n.out.emit(ev)
}

func (n *tailscaleNode) Close(_ context.Context) error {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return nil
	}
	n.closed = true
	n.cancelWatch()
	hp := n.host
	n.host = nil
	ts := n.turn
	n.turn = nil
	dt := n.dialer
	n.mu.Unlock()

	if hp != nil {
		hp.Close()
	}
	if ts != nil {
		_ = ts.Close()
	}
	if dt != nil {
		dt.Close()
	}
	err := n.srv.Close()
	<-n.watchDone
	return err
}
