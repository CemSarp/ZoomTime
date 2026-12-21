package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	maxHostConnections  = 16
	maxDialConnections  = 16
	dialHandshakeLimit  = 512
	spliceBufferSize    = 32 * 1024
	halfCloseTimeout    = 5 * time.Second
	tlsHandshakeTimeout = 20 * time.Second
)

var (
	validTailnetTarget = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net:8443$`)
	copyBufPool        = sync.Pool{
		New: func() any {
			b := make([]byte, spliceBufferSize)
			return &b
		},
	}
)

func validateDialTarget(target string) bool {
	return len(target) <= 260 && validTailnetTarget.MatchString(target)
}

func setTCPNoDelay(c net.Conn) {
	if tc, ok := c.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
}

func spliceConns(a, b net.Conn) {
	setTCPNoDelay(a)
	setTCPNoDelay(b)

	var wg sync.WaitGroup
	wg.Add(2)
	pipe := func(dst, src net.Conn) {
		defer wg.Done()
		bufPtr := copyBufPool.Get().(*[]byte)
		defer copyBufPool.Put(bufPtr)
		_, _ = io.CopyBuffer(dst, src, *bufPtr)
		if tc, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
		// Bound half-open peer hang after one direction reaches EOF.
		_ = dst.SetReadDeadline(time.Now().Add(halfCloseTimeout))
	}
	go pipe(a, b)
	go pipe(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}

type connTracker struct {
	mu     sync.Mutex
	closed bool
	conns  map[net.Conn]struct{}
}

func newConnTracker() *connTracker {
	return &connTracker{conns: make(map[net.Conn]struct{})}
}

func (t *connTracker) add(c net.Conn) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return false
	}
	t.conns[c] = struct{}{}
	return true
}

func (t *connTracker) remove(c net.Conn) {
	t.mu.Lock()
	delete(t.conns, c)
	t.mu.Unlock()
}

func (t *connTracker) closeAll() {
	t.mu.Lock()
	t.closed = true
	conns := make([]net.Conn, 0, len(t.conns))
	for c := range t.conns {
		conns = append(conns, c)
	}
	clear(t.conns)
	t.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
}

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

// dialTunnel accepts authenticated loopback TCP connections from Node's SignalingClient
// and splices them raw into tsnet.Dial so Node performs end-to-end TLS verification.
type dialTunnel struct {
	nonce    []byte
	dial     dialFunc
	listener net.Listener
	sem      chan struct{}
	ctx      context.Context
	cancel   context.CancelFunc
	tracker  *connTracker
	once     sync.Once
}

func newDialTunnel(nonce string, dial dialFunc) (*dialTunnel, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	dt := &dialTunnel{
		nonce:    []byte(nonce),
		dial:     dial,
		listener: ln,
		sem:      make(chan struct{}, maxDialConnections),
		ctx:      ctx,
		cancel:   cancel,
		tracker:  newConnTracker(),
	}
	go dt.serve()
	return dt, nil
}

func (dt *dialTunnel) Port() int {
	if addr, ok := dt.listener.Addr().(*net.TCPAddr); ok {
		return addr.Port
	}
	return 0
}

func (dt *dialTunnel) serve() {
	for {
		conn, err := dt.listener.Accept()
		if err != nil {
			if dt.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			select {
			case <-dt.ctx.Done():
				return
			case <-time.After(50 * time.Millisecond):
				continue
			}
		}
		select {
		case dt.sem <- struct{}{}:
			go func(c net.Conn) {
				defer func() { <-dt.sem }()
				dt.handleConn(c)
			}(conn)
		default:
			_ = conn.Close()
		}
	}
}

func (dt *dialTunnel) handleConn(local net.Conn) {
	if !dt.tracker.add(local) {
		_ = local.Close()
		return
	}
	defer dt.tracker.remove(local)

	_ = local.SetReadDeadline(time.Now().Add(4 * time.Second))
	// Bound memory read on the handshake line to dialHandshakeLimit bytes.
	br := bufio.NewReaderSize(io.LimitReader(local, dialHandshakeLimit), dialHandshakeLimit)
	line, err := br.ReadString('\n')
	if err != nil || len(line) > dialHandshakeLimit {
		_ = local.Close()
		return
	}
	// Clear handshake read deadline BEFORE dialing tsnet (which can take up to 10s).
	_ = local.SetReadDeadline(time.Time{})

	fields := strings.Fields(strings.TrimRight(line, "\r\n"))
	if len(fields) != 3 ||
		fields[0] != "ZOOMTIME-DIAL" ||
		subtle.ConstantTimeCompare([]byte(fields[1]), dt.nonce) != 1 ||
		!validateDialTarget(fields[2]) {
		_ = local.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_, _ = local.Write([]byte("ERR\n"))
		_ = local.Close()
		return
	}

	dialCtx, cancel := context.WithTimeout(dt.ctx, 10*time.Second)
	remote, err := dt.dial(dialCtx, "tcp", fields[2])
	cancel()
	if err != nil {
		_ = local.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_, _ = local.Write([]byte("ERR\n"))
		_ = local.Close()
		return
	}
	if !dt.tracker.add(remote) {
		_ = remote.Close()
		_ = local.Close()
		return
	}
	defer dt.tracker.remove(remote)

	_ = local.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, err := local.Write([]byte("OK\n")); err != nil {
		_ = remote.Close()
		_ = local.Close()
		return
	}
	_ = local.SetWriteDeadline(time.Time{})

	// If any buffered bytes arrived immediately after the handshake line, flush them first.
	if br.Buffered() > 0 {
		buffered := make([]byte, br.Buffered())
		if _, err := io.ReadFull(br, buffered); err != nil {
			_ = remote.Close()
			_ = local.Close()
			return
		}
		if _, err := remote.Write(buffered); err != nil {
			_ = remote.Close()
			_ = local.Close()
			return
		}
	}

	spliceConns(local, remote)
}

func (dt *dialTunnel) Close() {
	dt.once.Do(func() {
		dt.cancel()
		_ = dt.listener.Close()
		dt.tracker.closeAll()
	})
}

// hostProxy terminates TLS on :8443 inside the tailnet and completes the TLS handshake
// BEFORE dialing ZoomTime's loopback WebSocket server, preventing ACME provisioning
// from racing with Node's 5s headersTimeout and preventing unauthenticated slot exhaustion.
type hostProxy struct {
	backendPort int
	listener    net.Listener
	sem         chan struct{}
	ctx         context.Context
	cancel      context.CancelFunc
	tracker     *connTracker
	once        sync.Once
}

func newHostProxy(ln net.Listener, backendPort int) *hostProxy {
	ctx, cancel := context.WithCancel(context.Background())
	hp := &hostProxy{
		backendPort: backendPort,
		listener:    ln,
		sem:         make(chan struct{}, maxHostConnections),
		ctx:         ctx,
		cancel:      cancel,
		tracker:     newConnTracker(),
	}
	go hp.serve()
	return hp
}

func (hp *hostProxy) serve() {
	target := fmt.Sprintf("127.0.0.1:%d", hp.backendPort)
	for {
		remote, err := hp.listener.Accept()
		if err != nil {
			if hp.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			select {
			case <-hp.ctx.Done():
				return
			case <-time.After(50 * time.Millisecond):
				continue
			}
		}
		select {
		case hp.sem <- struct{}{}:
			go func(r net.Conn) {
				defer func() { <-hp.sem }()
				hp.handleRemote(r, target)
			}(remote)
		default:
			_ = remote.Close()
		}
	}
}

func (hp *hostProxy) handleRemote(remote net.Conn, target string) {
	if !hp.tracker.add(remote) {
		_ = remote.Close()
		return
	}
	defer hp.tracker.remove(remote)

	if tc, ok := remote.(*tls.Conn); ok {
		hsCtx, cancel := context.WithTimeout(hp.ctx, tlsHandshakeTimeout)
		err := tc.HandshakeContext(hsCtx)
		cancel()
		if err != nil {
			_ = remote.Close()
			return
		}
	}

	dialCtx, cancel := context.WithTimeout(hp.ctx, 5*time.Second)
	local, err := (&net.Dialer{}).DialContext(dialCtx, "tcp", target)
	cancel()
	if err != nil {
		_ = remote.Close()
		return
	}
	if !hp.tracker.add(local) {
		_ = local.Close()
		_ = remote.Close()
		return
	}
	defer hp.tracker.remove(local)

	spliceConns(remote, local)
}

func (hp *hostProxy) Close() {
	hp.once.Do(func() {
		hp.cancel()
		_ = hp.listener.Close()
		hp.tracker.closeAll()
	})
}
