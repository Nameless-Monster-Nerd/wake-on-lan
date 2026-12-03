package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// findIP returns the IPv4 address currently used by mac on the local network.
func findIP(ctx context.Context, mac net.HardwareAddr) (string, error) {
	if ip, ok := lookupARP(ctx, mac); ok {
		return ip, nil
	}

	// Not cached: make the kernel ARP for every neighbour, then look again.
	// A sleepy or Wi-Fi device can miss a request, so try a few times.
	for range 5 {
		probeSubnets()
		select {
		case <-time.After(time.Second):
		case <-ctx.Done():
			return "", ctx.Err()
		}
		if ip, ok := lookupARP(ctx, mac); ok {
			return ip, nil
		}
	}
	return "", fmt.Errorf("no IP found for %s (is the machine on and on this network?)", mac)
}

// lookupARP reads /proc/net/arp on Linux and falls back to "arp -an" elsewhere.
func lookupARP(ctx context.Context, mac net.HardwareAddr) (string, bool) {
	table, err := os.ReadFile("/proc/net/arp")
	if err != nil {
		if table, err = exec.CommandContext(ctx, "arp", "-an").Output(); err != nil {
			return "", false
		}
	}
	return parseARP(table, mac)
}

// parseARP finds the line holding mac and returns the IPv4 address on that line.
func parseARP(table []byte, mac net.HardwareAddr) (string, bool) {
	for _, line := range bytes.Split(table, []byte("\n")) {
		var ip string
		var found bool
		for _, field := range strings.Fields(string(line)) {
			field = strings.Trim(field, "()")
			if parsed := net.ParseIP(field); parsed != nil && parsed.To4() != nil {
				ip = field
			} else if sameMAC(field, mac) {
				found = true
			}
		}
		if found && ip != "" {
			return ip, true
		}
	}
	return "", false
}

// sameMAC compares by value because macOS prints "0a" as "a".
func sameMAC(s string, mac net.HardwareAddr) bool {
	parts := strings.Split(s, ":")
	if len(parts) != len(mac) {
		return false
	}
	for i, part := range parts {
		b, err := strconv.ParseUint(part, 16, 8)
		if err != nil || byte(b) != mac[i] {
			return false
		}
	}
	return true
}

// probeSubnets sends a tiny UDP packet to each address on the private networks
// this host is attached to. Networks larger than /24 are limited to our own /24.
func probeSubnets() {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return
	}
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok {
			continue
		}
		ip := ipNet.IP.To4()
		if ip == nil || !ip.IsPrivate() {
			continue
		}
		base := binary.BigEndian.Uint32(ip) &^ 0xFF
		for i := uint32(1); i < 255; i++ {
			target := make(net.IP, 4)
			binary.BigEndian.PutUint32(target, base|i)
			conn, err := net.Dial("udp", net.JoinHostPort(target.String(), "9"))
			if err != nil {
				continue
			}
			conn.Write([]byte{0}) // best effort; only the ARP request matters
			conn.Close()
		}
	}
}
