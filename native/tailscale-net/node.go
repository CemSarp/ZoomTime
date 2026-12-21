package main

import (
	"context"
	"crypto/tls"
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
	cfg    startCommand
	out    *emitter
	srv    *tsnet.Server
	dialer *dialTunnel

	mu             sync.Mutex
	closed         bool
	ipnState       ipn.State
	lastState      string
	lastAuthURL    string
	dnsName        string
	ip4            netip.Addr
	certAvailable  bool
	hostPortWant   int
	host           *hostProxy
	hostListening  bool
	turn           *localTurnServer
	certWarmDomain string
	lastEmitted    statusEvent
	hasEmitted     bool
	cancelWatch    context.CancelFunc
	watchDone      chan struct{}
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
	var shouldRefresh bool
	var hostToClose *hostProxy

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
		n.ipnState = *notify.State
		switch n.ipnState {
		case ipn.NeedsLogin:
			hostToClose = n.detachHostLocked()
			n.lastState = "needs-login"
			n.emitLocked("Sign in to Tailscale in your browser to connect ZoomTime.")
		case ipn.NeedsMachineAuth:
			hostToClose = n.detachHostLocked()
			n.lastState = "needs-login"
			n.emitLocked("Approve this ZoomTime device in your Tailscale admin console.")
		case ipn.Stopped:
			hostToClose = n.detachHostLocked()
			n.lastState = "stopped"
			n.emitLocked("Built-in Tailscale is stopped.")
		case ipn.Starting:
			hostToClose = n.detachHostLocked()
			if n.lastState != "needs-login" {
				n.lastState = "starting"
				n.emitLocked("Connecting built-in Tailscale…")
			}
		case ipn.Running:
			n.lastAuthURL = ""
			shouldRefresh = true
		}
	}

	// Also refresh on SelfChange / InitialStatus whenever ipnState is Running
	// (fixes livelock when ipn.Running arrives before IPv4 assignment!).
	if !shouldRefresh && n.ipnState == ipn.Running && (notify.SelfChange != nil || notify.InitialStatus != nil) {
		shouldRefresh = true
	}

	// Fast-path seed dnsName/certDomains directly from notify when available (zero RPC).
	if notify.InitialStatus != nil && notify.InitialStatus.Self != nil {
		n.applySelfMetaLocked(notify.InitialStatus.Self.DNSName, notify.InitialStatus.CertDomains)
	} else if notify.SelfChange != nil && notify.SelfChange.Name != "" {
		n.applySelfMetaLocked(notify.SelfChange.Name, n.srv.CertDomains())
	}
	n.mu.Unlock()

	if hostToClose != nil {
		hostToClose.Close()
	}
	if shouldRefresh {
		n.refreshReady(ctx)
	}
}

func (n *tailscaleNode) applySelfMetaLocked(rawDNS string, certDomains []string) {
	dns := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(rawDNS), "."))
	if dns != "" {
		n.dnsName = dns
	}
	certOK := false
	if n.dnsName != "" {
		for _, d := range certDomains {
			if strings.EqualFold(strings.TrimSuffix(strings.TrimSpace(d), "."), n.dnsName) {
				certOK = true
				break
			}
		}
	}
	n.certAvailable = certOK
}

func (n *tailscaleNode) detachHostLocked() *hostProxy {
	hp := n.host
	n.host = nil
	n.hostListening = false
	return hp
}

func (n *tailscaleNode) refreshReady(ctx context.Context) {
	ip4, _ := n.srv.TailscaleIPs()
	if !ip4.IsValid() {
		n.mu.Lock()
		if !n.closed {
			n.lastState = "starting"
			n.emitLocked("Waiting for Tailscale private address…")
		}
		n.mu.Unlock()
		return
	}

	// Only query StatusWithoutPeers if we do not yet have dnsName or certDomains in memory.
	n.mu.Lock()
	needMeta := n.dnsName == "" || !n.certAvailable
	n.mu.Unlock()

	if needMeta {
		if lc, err := n.srv.LocalClient(); err == nil {
			stCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			st, stErr := lc.StatusWithoutPeers(stCtx)
			cancel()
			if stErr == nil && st != nil && st.Self != nil {
				n.mu.Lock()
				if !n.closed {
					n.applySelfMetaLocked(st.Self.DNSName, st.CertDomains)
				}
				n.mu.Unlock()
			}
		}
	}

	// Ensure loopback TURN server exists and matches current Tailscale IPv4 (no lock held).
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	oldTurn := n.turn
	needNewTurn := oldTurn == nil || oldTurn.IP4() != ip4
	if needNewTurn {
		n.turn = nil
	}
	n.ip4 = ip4
	n.mu.Unlock()

	if needNewTurn {
		if oldTurn != nil {
			_ = oldTurn.Close()
		}
		ts, err := newLocalTurnServer(
			n.cfg.TurnUser,
			n.cfg.TurnPass,
			ip4,
			func(network, address string) (net.PacketConn, error) {
				return n.srv.ListenPacket(network, address)
			},
		)
		if err != nil {
			n.mu.Lock()
			if !n.closed {
				n.lastState = "error"
				n.emitLocked("Built-in media bridge could not initialize.")
			}
			n.mu.Unlock()
			return
		}
		n.mu.Lock()
		if n.closed {
			n.mu.Unlock()
			_ = ts.Close()
			return
		}
		n.turn = ts
		n.mu.Unlock()
	}

	// Reconcile host listener outside n.mu.
	var wantPort int
	var certOK bool
	var dnsName string
	var hostToClose *hostProxy
	var needStartHost bool

	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	wantPort = n.hostPortWant
	certOK = n.certAvailable
	dnsName = n.dnsName
	if !certOK && n.host != nil {
		hostToClose = n.detachHostLocked()
	} else if wantPort > 0 && certOK && (n.host == nil || n.host.backendPort != wantPort) {
		hostToClose = n.detachHostLocked()
		needStartHost = true
	}
	shouldWarm := wantPort > 0 && certOK && dnsName != "" && n.certWarmDomain != dnsName
	if shouldWarm {
		n.certWarmDomain = dnsName
	}
	n.lastState = "running"
	n.emitLocked("Built-in Tailscale connected.")
	n.mu.Unlock()

	if hostToClose != nil {
		hostToClose.Close()
	}
	if needStartHost {
		_ = n.startHostListenerUnlocked(wantPort)
	}
	if shouldWarm {
		go n.warmCertificate(ctx, dnsName)
	}
}

func (n *tailscaleNode) warmCertificate(ctx context.Context, dnsName string) {
	lc, err := n.srv.LocalClient()
	if err != nil {
		return
	}
	warmCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	_, _, _ = lc.CertPair(warmCtx, dnsName)
}

func (n *tailscaleNode) startHostListenerUnlocked(backendPort int) error {
	lc, err := n.srv.LocalClient()
	if err != nil {
		return err
	}
	rawLn, err := n.srv.Listen("tcp", ":8443")
	if err != nil {
		return err
	}
	tlsLn := tls.NewListener(rawLn, &tls.Config{
		MinVersion:     tls.VersionTLS12,
		GetCertificate: lc.GetCertificate,
	})
	hp := newHostProxy(tlsLn, backendPort)

	var replaced *hostProxy
	n.mu.Lock()
	if n.closed || n.hostPortWant != backendPort || n.ipnState != ipn.Running || !n.certAvailable {
		n.mu.Unlock()
		hp.Close()
		return nil
	}
	replaced = n.host
	n.host = hp
	n.hostListening = true
	n.emitLocked("Built-in Tailscale host listener active.")
	n.mu.Unlock()

	if replaced != nil {
		replaced.Close()
	}
	return nil
}

func (n *tailscaleNode) EnableHostListener(ctx context.Context, backendPort int) error {
	var hostToClose *hostProxy
	var dnsName string
	var shouldWarm bool

	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return fmt.Errorf("node closed")
	}
	n.hostPortWant = backendPort
	if n.host != nil && n.host.backendPort == backendPort {
		n.hostListening = true
		n.emitLocked("Built-in Tailscale host listener active.")
		n.mu.Unlock()
		return nil
	}
	if n.host != nil {
		hostToClose = n.detachHostLocked()
	}
	if n.ipnState != ipn.Running || n.lastState != "running" {
		n.mu.Unlock()
		if hostToClose != nil {
			hostToClose.Close()
		}
		return nil
	}
	if !n.certAvailable {
		n.mu.Unlock()
		if hostToClose != nil {
			hostToClose.Close()
		}
		return fmt.Errorf("HTTPS certificates not enabled")
	}
	dnsName = n.dnsName
	if dnsName != "" && n.certWarmDomain != dnsName {
		n.certWarmDomain = dnsName
		shouldWarm = true
	}
	n.mu.Unlock()

	if hostToClose != nil {
		hostToClose.Close()
	}
	if err := n.startHostListenerUnlocked(backendPort); err != nil {
		return err
	}
	if shouldWarm {
		go n.warmCertificate(ctx, dnsName)
	}
	return nil
}

func (n *tailscaleNode) DisableHostListener() {
	n.mu.Lock()
	n.hostPortWant = 0
	hp := n.detachHostLocked()
	if hp != nil && n.lastState == "running" {
		n.emitLocked("Built-in Tailscale connected.")
	}
	n.mu.Unlock()
	if hp != nil {
		hp.Close()
	}
}

func (n *tailscaleNode) Wake() {
	sys := n.srv.Sys()
	if sys == nil {
		return
	}
	if nm, ok := sys.NetMon.GetOK(); ok && nm != nil {
		nm.InjectEvent()
	}
	if ms, ok := sys.MagicSock.GetOK(); ok && ms != nil {
		ms.Rebind()
		ms.ReSTUN("zoomtime-wake")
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
	ts := n.turn
	n.turn = nil
	n.dnsName = ""
	n.ip4 = netip.Addr{}
	n.certAvailable = false
	n.certWarmDomain = ""
	n.lastAuthURL = ""
	n.lastState = "needs-login"
	n.emitLocked("Signed out of built-in Tailscale.")
	n.mu.Unlock()

	if ts != nil {
		_ = ts.Close()
	}

	// Re-apply WantRunning + stable Hostname and start interactive login so a fresh
	// BrowseToURL is generated immediately instead of leaving the node stranded.
	mp := &ipn.MaskedPrefs{
		Prefs: ipn.Prefs{
			WantRunning: true,
			Hostname:    n.cfg.Hostname,
		},
		WantRunningSet: true,
		HostnameSet:    true,
	}
	_, _ = lc.EditPrefs(ctx, mp)
	_ = lc.StartLoginInteractive(ctx)
	return nil
}

func (n *tailscaleNode) emitCurrentWithMessage(message string) {
	n.mu.Lock()
	if !n.closed {
		n.emitLocked(message)
	}
	n.mu.Unlock()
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
	if n.hasEmitted && ev == n.lastEmitted {
		return
	}
	n.lastEmitted = ev
	n.hasEmitted = true
	n.out.emit(ev)
}

func (n *tailscaleNode) Close() error {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return nil
	}
	n.closed = true
	n.cancelWatch()
	hp := n.detachHostLocked()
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
