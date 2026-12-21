package main

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"

	"github.com/pion/logging"
	"github.com/pion/turn/v4"
)

const (
	turnRealm          = "zoomtime.local"
	turnMaxAllocations = 16
	turnSocketBufBytes = 4 << 20 // 4 MiB loopback buffer prevents HD keyframe burst drops
	turnInboundMTU     = 2048    // Accommodates DTLS 1.3 / post-quantum handshakes over lo0
)

var (
	tailscaleCGNAT           = netip.MustParsePrefix("100.64.0.0/10")
	tailscaleIPv6            = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
	errNonTailnetDestination = errors.New("destination is outside the private Tailscale network")
)

func isTailscaleIP(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	addr = addr.Unmap()
	return tailscaleCGNAT.Contains(addr) || tailscaleIPv6.Contains(addr)
}

func isTailscaleAddr(addr net.Addr) bool {
	if addr == nil {
		return false
	}
	switch v := addr.(type) {
	case *net.UDPAddr:
		return isTailscaleIP(v.IP)
	case *net.TCPAddr:
		return isTailscaleIP(v.IP)
	default:
		host, _, err := net.SplitHostPort(addr.String())
		if err != nil {
			return false
		}
		parsed, err := netip.ParseAddr(host)
		if err != nil {
			return false
		}
		parsed = parsed.Unmap()
		return tailscaleCGNAT.Contains(parsed) || tailscaleIPv6.Contains(parsed)
	}
}

// tailscaleOnlyPacketConn guarantees the loopback TURN bridge can ONLY exchange
// UDP packets with peers inside the private Tailscale CGNAT / ULA address space.
type tailscaleOnlyPacketConn struct {
	net.PacketConn
}

func (c *tailscaleOnlyPacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	if !isTailscaleAddr(addr) {
		return 0, errNonTailnetDestination
	}
	return c.PacketConn.WriteTo(p, addr)
}

func (c *tailscaleOnlyPacketConn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, addr, err := c.PacketConn.ReadFrom(p)
		if err != nil {
			return n, addr, err
		}
		if isTailscaleAddr(addr) {
			return n, addr, nil
		}
	}
}

type listenPacketFunc func(network, address string) (net.PacketConn, error)

type tailnetRelayGenerator struct {
	ip4          netip.Addr
	listenPacket listenPacketFunc
}

func (g *tailnetRelayGenerator) Validate() error {
	if !g.ip4.IsValid() || !g.ip4.Is4() {
		return errors.New("valid Tailscale IPv4 address is required")
	}
	if g.listenPacket == nil {
		return errors.New("packet listener is required")
	}
	return nil
}

func (g *tailnetRelayGenerator) AllocatePacketConn(network string, _ int) (net.PacketConn, net.Addr, error) {
	if network != "udp4" && network != "udp" {
		return nil, nil, fmt.Errorf("unsupported relay network: %s", network)
	}
	pc, err := g.listenPacket("udp4", fmt.Sprintf("%s:0", g.ip4.String()))
	if err != nil {
		return nil, nil, err
	}
	ua, ok := pc.LocalAddr().(*net.UDPAddr)
	if !ok || ua.Port <= 0 {
		_ = pc.Close()
		return nil, nil, errors.New("allocated relay socket has invalid UDP port")
	}
	relayAddr := &net.UDPAddr{
		IP:   net.IP(g.ip4.AsSlice()),
		Port: ua.Port,
	}
	return &tailscaleOnlyPacketConn{PacketConn: pc}, relayAddr, nil
}

func (g *tailnetRelayGenerator) AllocateConn(_ string, _ int) (net.Conn, net.Addr, error) {
	return nil, nil, errors.New("TCP TURN relay is disabled")
}

// localTurnServer exposes an authenticated loopback-only TURN-UDP server on 127.0.0.1
// that allocates UDP sockets directly on tsnet's userspace network.
type localTurnServer struct {
	server *turn.Server
	conn   *net.UDPConn
	ip4    netip.Addr
	port   int
}

func newLocalTurnServer(username, password string, ip4 netip.Addr, listenPacket listenPacketFunc) (*localTurnServer, error) {
	udpConn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		return nil, err
	}
	_ = udpConn.SetReadBuffer(turnSocketBufBytes)
	_ = udpConn.SetWriteBuffer(turnSocketBufBytes)

	authKey := turn.GenerateAuthKey(username, turnRealm, password)
	expectedUser := []byte(username)

	// Disable pion/turn logging completely: prevents synchronous os.Stderr writes
	// on packet forwarding goroutines and eliminates pipe-buffer deadlock risk.
	silentLogger := logging.NewDefaultLoggerFactory()
	silentLogger.DefaultLogLevel = logging.LogLevelDisabled
	silentLogger.Writer = io.Discard

	srv, err := turn.NewServer(turn.ServerConfig{
		Realm:         turnRealm,
		InboundMTU:    turnInboundMTU,
		LoggerFactory: silentLogger,
		AuthHandler: func(user, realm string, _ net.Addr) ([]byte, bool) {
			if realm != turnRealm || subtle.ConstantTimeCompare([]byte(user), expectedUser) != 1 {
				return nil, false
			}
			return authKey, true
		},
		PacketConnConfigs: []turn.PacketConnConfig{
			{
				PacketConn: udpConn,
				PermissionHandler: func(_ net.Addr, peerIP net.IP) bool {
					return isTailscaleIP(peerIP)
				},
				RelayAddressGenerator: &boundedRelayGenerator{
					inner: &tailnetRelayGenerator{
						ip4:          ip4,
						listenPacket: listenPacket,
					},
					max: turnMaxAllocations,
				},
			},
		},
	})
	if err != nil {
		_ = udpConn.Close()
		return nil, err
	}

	ua, ok := udpConn.LocalAddr().(*net.UDPAddr)
	if !ok || ua.Port <= 0 {
		_ = srv.Close()
		return nil, errors.New("loopback TURN socket has invalid port")
	}
	return &localTurnServer{
		server: srv,
		conn:   udpConn,
		ip4:    ip4,
		port:   ua.Port,
	}, nil
}

func (s *localTurnServer) Port() int {
	return s.port
}

func (s *localTurnServer) IP4() netip.Addr {
	return s.ip4
}

func (s *localTurnServer) Close() error {
	if s.server != nil {
		return s.server.Close()
	}
	if s.conn != nil {
		return s.conn.Close()
	}
	return nil
}

// boundedRelayGenerator caps concurrent UDP relay allocations to prevent resource leaks.
type boundedRelayGenerator struct {
	inner turn.RelayAddressGenerator
	max   int
	sem   chan struct{}
}

func (b *boundedRelayGenerator) Validate() error {
	b.sem = make(chan struct{}, b.max)
	return b.inner.Validate()
}

func (b *boundedRelayGenerator) AllocatePacketConn(network string, requestedPort int) (net.PacketConn, net.Addr, error) {
	select {
	case b.sem <- struct{}{}:
	default:
		return nil, nil, errors.New("maximum media relay allocations reached")
	}
	pc, addr, err := b.inner.AllocatePacketConn(network, requestedPort)
	if err != nil {
		<-b.sem
		return nil, nil, err
	}
	return &countedPacketConn{PacketConn: pc, release: func() { <-b.sem }}, addr, nil
}

func (b *boundedRelayGenerator) AllocateConn(network string, requestedPort int) (net.Conn, net.Addr, error) {
	return b.inner.AllocateConn(network, requestedPort)
}

type countedPacketConn struct {
	net.PacketConn
	release func()
	once    sync.Once
}

func (c *countedPacketConn) Close() error {
	c.once.Do(c.release)
	return c.PacketConn.Close()
}
