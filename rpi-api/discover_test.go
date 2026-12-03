package main

import (
	"net"
	"testing"
)

func TestParseARP(t *testing.T) {
	mac, _ := net.ParseMAC("aa:0b:cc:dd:ee:ff")
	for name, table := range map[string]string{
		"linux": "IP address HW type Flags HW address Mask Device\n192.168.0.20 0x1 0x2 aa:0b:cc:dd:ee:ff * eth0\n",
		"macos": "? (192.168.0.1) at (incomplete) on en0\n? (192.168.0.20) at aa:b:cc:dd:ee:ff on en0 ifscope [ethernet]\n",
	} {
		if ip, ok := parseARP([]byte(table), mac); !ok || ip != "192.168.0.20" {
			t.Errorf("%s: got %q, %v", name, ip, ok)
		}
	}
	if _, ok := parseARP([]byte("? (192.168.0.1) at (incomplete) on en0\n"), mac); ok {
		t.Error("matched a MAC that is not there")
	}
}
