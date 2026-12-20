package main

import (
	"fmt"
	"strings"

	"tailscale.com/feature/featuretags"
)

func main() {
	// Keep only the minimal subsystems needed by ZoomTime's embedded tsnet node:
	// - netstack: userspace TCP/UDP stack (required by tsnet)
	// - acme + bakedroots: automatic Let's Encrypt TLS certs for host :8443
	// - cachenetmap: fast warm startup without cold control-plane stall
	// - dns: MagicDNS resolution for *.ts.net peers
	// - gro: Generic Receive Offload throughput optimization
	// - ipnbus: instant push state/auth-URL notifications (zero polling)
	// - nattraversal (+ udptransport): direct P2P WireGuard UDP hole punching
	// - portmapper: NAT-PMP/PCP/UPnP direct P2P traversal behind home routers
	// - useproxy: respect macOS system HTTP proxies when present
	// Everything else (including logtail telemetry, ssh, taildrop, drive, kube, etc.) is omitted.
	tags := featuretags.MinTags(
		"netstack",
		"acme",
		"bakedroots",
		"cachenetmap",
		"dns",
		"gro",
		"ipnbus",
		"nattraversal",
		"portmapper",
		"useproxy",
	)
	fmt.Print(strings.Join(tags, ","))
}
