package main

import (
	"bufio"
	"errors"
	"io/fs"
	"os"
	"strings"
)

// Config holds the settings. Precedence: environment variable, then .env, then default.
type Config struct {
	ListenAddr    string
	BroadcastAddr string

	ServerMAC   string // required
	ServerHost  string // optional; empty means look it up from ServerMAC
	SSHUser     string
	SSHPassword string // empty means SSH key login

	APIKey string // required; every request must send it as {"key": "..."}
}

func loadConfig(path string) (Config, error) {
	file, err := readEnvFile(path)
	if err != nil {
		return Config{}, err
	}

	get := func(key, fallback string) string {
		if v := os.Getenv(key); v != "" {
			return v
		}
		if v := file[key]; v != "" {
			return v
		}
		return fallback
	}

	return Config{
		ListenAddr:    get("LISTEN_ADDR", ":8080"),
		BroadcastAddr: get("BROADCAST_ADDR", "255.255.255.255:9"),
		ServerMAC:     get("SERVER_MAC", ""),
		ServerHost:    get("SERVER_HOST", ""),
		SSHUser:       get("SERVER_USER", "root"),
		SSHPassword:   get("SERVER_PASS", ""),
		APIKey:        get("API_KEY", ""),
	}, nil
}

// readEnvFile parses KEY=VALUE lines. A missing file is not an error.
func readEnvFile(path string) (map[string]string, error) {
	values := map[string]string{}

	f, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return values, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		// Strip one pair of surrounding quotes.
		if n := len(value); n >= 2 && (value[0] == '"' || value[0] == '\'') && value[n-1] == value[0] {
			value = value[1 : n-1]
		}
		values[strings.TrimSpace(key)] = value
	}
	return values, scanner.Err()
}
