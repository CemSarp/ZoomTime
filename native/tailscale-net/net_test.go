package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"
)

func TestIsTailscaleIP(t *testing.T) {
	allowed := []string{
		"100.64.0.1",
		"100.100.100.100",
		"100.127.255.254",
		"fd7a:115c:a1e0::1",
		"fd7a:115c:a1e0:ab12:4843:cd96:6251:1234",
	}
	for _, ip := range allowed {
		if !isTailscaleIP(net.ParseIP(ip)) {
			t.Fatalf("expected Tailscale IP %s to be allowed", ip)
		}
	}
	denied := []string{
		"127.0.0.1",
		"192.168.1.5",
		"10.0.0.1",
		"8.8.8.8",
		"100.63.255.255",
		"100.128.0.1",
		"::1",
		"2001:4860:4860::8888",
	}
	for _, ip := range denied {
		if isTailscaleIP(net.ParseIP(ip)) {
			t.Fatalf("expected non-Tailscale IP %s to be denied", ip)
		}
	}
}

func TestValidateDialTarget(t *testing.T) {
	valid := []string{
		"zoomtime-abc123.tail1234.ts.net:8443",
		"my-mac.tailnet-name.ts.net:8443",
		"a.b.ts.net:8443",
	}
	for _, target := range valid {
		if !validateDialTarget(target) {
			t.Fatalf("expected %q to be valid", target)
		}
	}
	invalid := []string{
		"evil.example.com:8443",
		"zoomtime.tail1234.ts.net:443",
		"zoomtime.tail1234.ts.net:80",
		"100.64.0.1:8443",
		"127.0.0.1:8443",
		"ts.net:8443",
		"UPPER.tail1234.ts.net:8443",
		"zoomtime.tail1234.ts.net:8443\r\n",
	}
	for _, target := range invalid {
		if validateDialTarget(target) {
			t.Fatalf("expected %q to be rejected", target)
		}
	}
}

func TestTailscaleOnlyPacketConnFiltersNonTailnet(t *testing.T) {
	inner, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	defer inner.Close()

	wrapped := &tailscaleOnlyPacketConn{PacketConn: inner}
	if _, err := wrapped.WriteTo([]byte("blocked"), &net.UDPAddr{IP: net.IPv4(8, 8, 8, 8), Port: 53}); err == nil {
		t.Fatal("expected WriteTo public IP to fail")
	}
	if _, err := wrapped.WriteTo([]byte("blocked"), &net.UDPAddr{IP: net.IPv4(192, 168, 1, 1), Port: 5000}); err == nil {
		t.Fatal("expected WriteTo LAN IP to fail")
	}
}

func TestBoundedRelayGeneratorCapsAllocations(t *testing.T) {
	gen := &boundedRelayGenerator{
		inner: &tailnetRelayGenerator{
			ip4: netip.MustParseAddr("100.64.0.10"),
			listenPacket: func(_, _ string) (net.PacketConn, error) {
				return net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
			},
		},
		max: 2,
	}
	if err := gen.Validate(); err != nil {
		t.Fatal(err)
	}
	c1, addr1, err := gen.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatal(err)
	}
	if addr1.(*net.UDPAddr).IP.String() != "100.64.0.10" {
		t.Fatalf("unexpected relay IP: %v", addr1)
	}
	c2, _, err := gen.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := gen.AllocatePacketConn("udp4", 0); err == nil {
		t.Fatal("expected 3rd allocation to be rejected by cap")
	}
	_ = c1.Close()
	c3, _, err := gen.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatalf("expected allocation after release to succeed: %v", err)
	}
	_ = c2.Close()
	_ = c3.Close()
}

func TestCountedPacketConnConcurrentCloseIsSafe(t *testing.T) {
	gen := &boundedRelayGenerator{
		inner: &tailnetRelayGenerator{
			ip4: netip.MustParseAddr("100.64.0.10"),
			listenPacket: func(_, _ string) (net.PacketConn, error) {
				return net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
			},
		},
		max: 1,
	}
	if err := gen.Validate(); err != nil {
		t.Fatal(err)
	}
	c, _, err := gen.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = c.Close()
		}()
	}
	wg.Wait()
	// Slot must have been released exactly once so a new allocation succeeds.
	c2, _, err := gen.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatalf("expected slot released cleanly: %v", err)
	}
	_ = c2.Close()
}

func TestDialTunnelAuthAndSplice(t *testing.T) {
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	var dialedTarget string
	var mu sync.Mutex
	dt, err := newDialTunnel("secret-nonce-1234567890", func(ctx context.Context, network, address string) (net.Conn, error) {
		mu.Lock()
		dialedTarget = address
		mu.Unlock()
		return (&net.Dialer{}).DialContext(ctx, "tcp", echoLn.Addr().String())
	})
	if err != nil {
		t.Fatal(err)
	}
	defer dt.Close()

	// 1. Wrong nonce must be rejected.
	cBad, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", dt.Port()), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = cBad.Write([]byte("ZOOMTIME-DIAL wrong-nonce zoomtime.tail123.ts.net:8443\n"))
	resp, _ := bufio.NewReader(cBad).ReadString('\n')
	_ = cBad.Close()
	if resp != "ERR\n" {
		t.Fatalf("expected ERR for bad nonce, got %q", resp)
	}

	// 2. Non-ts.net target must be rejected.
	cBadTarget, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", dt.Port()), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = cBadTarget.Write([]byte("ZOOMTIME-DIAL secret-nonce-1234567890 evil.com:8443\n"))
	resp, _ = bufio.NewReader(cBadTarget).ReadString('\n')
	_ = cBadTarget.Close()
	if resp != "ERR\n" {
		t.Fatalf("expected ERR for bad target, got %q", resp)
	}

	// 3. Valid nonce + valid target splices bidirectionally.
	cGood, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", dt.Port()), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer cGood.Close()
	_, _ = cGood.Write([]byte("ZOOMTIME-DIAL secret-nonce-1234567890 zoomtime-a1b2.tail123.ts.net:8443\n"))
	br := bufio.NewReader(cGood)
	resp, err = br.ReadString('\n')
	if err != nil || resp != "OK\n" {
		t.Fatalf("expected OK, got %q (err=%v)", resp, err)
	}
	_, _ = cGood.Write([]byte("hello-zoomtime"))
	buf := make([]byte, len("hello-zoomtime"))
	if _, err := io.ReadFull(br, buf); err != nil {
		t.Fatal(err)
	}
	if string(buf) != "hello-zoomtime" {
		t.Fatalf("unexpected echo payload: %q", string(buf))
	}
	mu.Lock()
	gotTarget := dialedTarget
	mu.Unlock()
	if gotTarget != "zoomtime-a1b2.tail123.ts.net:8443" {
		t.Fatalf("unexpected dialed target: %q", gotTarget)
	}
}

func TestLocalTurnServerStartsOnLoopback(t *testing.T) {
	srv, err := newLocalTurnServer(
		"user-1234567890abcdef",
		"pass-1234567890abcdef",
		netip.MustParseAddr("100.64.0.10"),
		func(_, _ string) (net.PacketConn, error) {
			return net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if srv.Port() <= 0 {
		t.Fatalf("expected ephemeral loopback port, got %d", srv.Port())
	}
}
