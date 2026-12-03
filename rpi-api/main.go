package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"
)

func main() {
	cfg, err := loadConfig(".env")
	if err != nil {
		log.Fatalf("loading config: %v", err)
	}
	mac, err := net.ParseMAC(cfg.ServerMAC)
	if err != nil || len(mac) != 6 {
		log.Fatalf("SERVER_MAC must be a valid MAC address, got %q", cfg.ServerMAC)
	}
	if cfg.APIKey == "" {
		log.Fatal("API_KEY must be set; requests must send it as {\"key\": \"...\"}")
	}

	server := &http.Server{
		Addr:         cfg.ListenAddr,
		Handler:      requireKey(cfg.APIKey, newHandler(cfg, mac)),
		ReadTimeout:  5 * time.Second,
		WriteTimeout: 20 * time.Second, // must outlast the SSH timeout
	}

	log.Printf("listening on %s", cfg.ListenAddr)
	log.Fatal(server.ListenAndServe())
}

// requireKey only lets a request through when its JSON body is {"key": "<API_KEY>"}.
func requireKey(apiKey string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Key string `json:"key"`
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1024)
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil ||
			subtle.ConstantTimeCompare([]byte(body.Key), []byte(apiKey)) != 1 {
			log.Printf("rejected %s %s from %s: missing or wrong key", r.Method, r.URL.Path, r.RemoteAddr)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func newHandler(cfg Config, mac net.HardwareAddr) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("POST /power/{state}", func(w http.ResponseWriter, r *http.Request) {
		switch state := r.PathValue("state"); state {
		case "on":
			if err := wake(mac, cfg.BroadcastAddr); err != nil {
				log.Printf("wake failed: %v", err)
				http.Error(w, "failed to send wake packet", http.StatusInternalServerError)
				return
			}
			log.Printf("wake packet sent to %s", mac)
			fmt.Fprintln(w, "power on signal sent")
		case "off":
			if err := suspend(r.Context(), cfg, mac); err != nil {
				log.Printf("suspend failed: %v", err)
				http.Error(w, "failed to suspend machine", http.StatusBadGateway)
				return
			}
			log.Printf("suspend command sent to %s", mac)
			fmt.Fprintln(w, "power off signal sent")
		default:
			http.Error(w, `state must be "on" or "off"`, http.StatusBadRequest)
		}
	})

	return mux
}

// wake sends a Wake-on-LAN magic packet: 6 bytes of 0xFF followed by the MAC 16 times.
func wake(mac net.HardwareAddr, broadcast string) error {
	if len(mac) != 6 {
		return errors.New("MAC must be 6 bytes")
	}
	packet := append(bytes.Repeat([]byte{0xFF}, 6), bytes.Repeat(mac, 16)...)

	conn, err := net.Dial("udp", broadcast)
	if err != nil {
		return err
	}
	defer conn.Close()

	_, err = conn.Write(packet)
	return err
}

// suspend logs in to the server over SSH and suspends it.
// It uses sshpass when a password is configured, otherwise an SSH key.
func suspend(ctx context.Context, cfg Config, mac net.HardwareAddr) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	host := cfg.ServerHost
	if host == "" {
		var err error
		if host, err = findIP(ctx, mac); err != nil {
			return err
		}
	}

	name := "ssh"
	// The host key is stored under the MAC, so it still matches if the IP changes.
	args := []string{
		"-o", "ConnectTimeout=5",
		"-o", "HostKeyAlias=" + strings.ReplaceAll(mac.String(), ":", "-"),
		"-o", "StrictHostKeyChecking=accept-new", // trust on first use
	}
	if cfg.SSHPassword == "" {
		args = append(args, "-o", "BatchMode=yes") // fail instead of prompting
	}
	// Non-root users need sudo. With a password, sudo reads it from stdin.
	remote := "systemctl suspend"
	if cfg.SSHUser != "root" {
		if cfg.SSHPassword != "" {
			remote = "sudo -S -p '' " + remote
		} else {
			remote = "sudo -n " + remote
		}
	}
	args = append(args, cfg.SSHUser+"@"+host, remote)
	if cfg.SSHPassword != "" {
		args = append([]string{"-e", name}, args...)
		name = "sshpass"
	}

	cmd := exec.CommandContext(ctx, name, args...)
	if cfg.SSHPassword != "" {
		// Passed through the environment so it does not show in the process list.
		cmd.Env = append(os.Environ(), "SSHPASS="+cfg.SSHPassword)
		cmd.Stdin = strings.NewReader(cfg.SSHPassword + "\n")
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("ssh: %w: %s", err, bytes.TrimSpace(out))
	}
	return nil
}
