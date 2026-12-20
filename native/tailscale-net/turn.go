package main

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"net"
	"net/netip"

	"github.com/pion/turn/v4"
)

const (
	turnRealm          = "zoomtime.local"
	turnMaxAllocations = 16
	turnSocketBufBytes = 4 << 20 // 4 MiB loopback buffer prevents HD keyframe burst drops
)

var (
	tailscaleCGNAT = netip.MustParsePrefix("100.64.0.0/10")
	tailscaleIPv6  = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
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
		return 0, errors.New("destination is outside the private Tailscale network")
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
	relayPort := 0
	if ua, ok := pc.LocalAddr().(*net.UDPAddr); ok {
		relayPort = ua.Port
	}
	relayAddr := &net.UDPAddr{
		IP:   net.IP(g.ip4.AsSlice()),
		Port: relayPort,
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

	srv, err := turn.NewServer(turn.ServerConfig{
		Realm:      turnRealm,
		InboundMTU: 1500,
		AuthHandler: func(user, realm string, _ net.Addr) ([]byte, bool) {
			if realm != turnRealm || subtle.ConstantTimeCompare([]byte(user), expectedUser) != 1 {
				return nil, false
			}
			return authKey, true
		},
		QuotaHandler: func(_ string, _ string, _ net.Addr) bool {
			return true
		},
		PacketConnConfigs: []turn.PacketConnConfig{
			{
				PacketConn: udpConn,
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

	port := 0
	if ua, ok := udpConn.LocalAddr().(*net.UDPAddr); ok {
		port = ua.Port
	}
	return &localTurnServer{
		server: srv,
		conn:   udpConn,
		port:   port,
	}, nil
}

func (s *localTurnServer) Port() int {
	return s.port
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
	closed  bool
}

func (c *countedPacketConn) Close() error {
	if !c.closed {
		c.closed = true
		c.release()
	}
	return c.PacketConn.Close()
}
