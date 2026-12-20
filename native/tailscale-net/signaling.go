package main

import (
	"bufio"
	"context"
	"crypto/subtle"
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
		} else {
			_ = dst.SetDeadline(time.Now())
		}
	}
	go pipe(a, b)
	go pipe(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

// dialTunnel accepts authenticated loopback TCP connections from Node's SignalingClient
// and splices them raw into tsnet.Dial so Node performs end-to-end TLS verification.
type dialTunnel struct {
	nonce    []byte
	dial     dialFunc
	listener net.Listener
	sem      chan struct{}
	closed   chan struct{}
	once     sync.Once
}

func newDialTunnel(nonce string, dial dialFunc) (*dialTunnel, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	dt := &dialTunnel{
		nonce:    []byte(nonce),
		dial:     dial,
		listener: ln,
		sem:      make(chan struct{}, maxDialConnections),
		closed:   make(chan struct{}),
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
			select {
			case <-dt.closed:
				return
			default:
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
	_ = local.SetDeadline(time.Now().Add(4 * time.Second))
	br := bufio.NewReaderSize(local, dialHandshakeLimit)
	line, err := br.ReadString('\n')
	if err != nil || len(line) > dialHandshakeLimit {
		_ = local.Close()
		return
	}
	fields := strings.Fields(strings.TrimRight(line, "\r\n"))
	if len(fields) != 3 ||
		fields[0] != "ZOOMTIME-DIAL" ||
		subtle.ConstantTimeCompare([]byte(fields[1]), dt.nonce) != 1 ||
		!validateDialTarget(fields[2]) {
		_, _ = local.Write([]byte("ERR\n"))
		_ = local.Close()
		return
	}

	dialCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	remote, err := dt.dial(dialCtx, "tcp", fields[2])
	cancel()
	if err != nil {
		_, _ = local.Write([]byte("ERR\n"))
		_ = local.Close()
		return
	}

	if _, err := local.Write([]byte("OK\n")); err != nil {
		_ = remote.Close()
		_ = local.Close()
		return
	}
	_ = local.SetDeadline(time.Time{})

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
		close(dt.closed)
		_ = dt.listener.Close()
	})
}

// hostProxy terminates TLS on :8443 inside the tailnet via tsnet.ListenTLS
// and splices raw TCP straight to ZoomTime's loopback WebSocket server.
type hostProxy struct {
	backendPort int
	listener    net.Listener
	sem         chan struct{}
	closed      chan struct{}
	once        sync.Once
}

type listenTLSFunc func(network, addr string) (net.Listener, error)

func newHostProxy(listenTLS listenTLSFunc, backendPort int) (*hostProxy, error) {
	ln, err := listenTLS("tcp", ":8443")
	if err != nil {
		return nil, err
	}
	hp := &hostProxy{
		backendPort: backendPort,
		listener:    ln,
		sem:         make(chan struct{}, maxHostConnections),
		closed:      make(chan struct{}),
	}
	go hp.serve()
	return hp, nil
}

func (hp *hostProxy) serve() {
	target := fmt.Sprintf("127.0.0.1:%d", hp.backendPort)
	for {
		remote, err := hp.listener.Accept()
		if err != nil {
			select {
			case <-hp.closed:
				return
			default:
				continue
			}
		}
		select {
		case hp.sem <- struct{}{}:
			go func(r net.Conn) {
				defer func() { <-hp.sem }()
				local, err := net.DialTimeout("tcp", target, 5*time.Second)
				if err != nil {
					_ = r.Close()
					return
				}
				spliceConns(r, local)
			}(remote)
		default:
			_ = remote.Close()
		}
	}
}

func (hp *hostProxy) Close() {
	hp.once.Do(func() {
		close(hp.closed)
		_ = hp.listener.Close()
	})
}
