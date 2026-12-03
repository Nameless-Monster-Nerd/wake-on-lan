# wake-on-lan

Suspend and wake a home server from anywhere on the LAN, through a Raspberry Pi.

```
laptop ── power on/off ──▶ Pi (rpi-api, :8080) ──▶ server
                                  ├─ on:  Wake-on-LAN magic packet
                                  └─ off: ssh + sudo systemctl suspend
```

| Folder | What it is |
|---|---|
| [`rpi-api/`](rpi-api) | Go HTTP API (standard library only), runs on the Pi in Docker |
| [`cli/`](cli) | `power` command (Bun + TypeScript) that calls the API |

## Quick start

```bash
# 1. On the Pi: configure and start the API
cd ~/rpi-api
cp .env.example .env && nano .env      # set SERVER_MAC, SERVER_USER, SERVER_PASS, API_KEY
sudo docker compose up -d --build

# 2. On your laptop: install the CLI
curl -fsSL https://raw.githubusercontent.com/Nameless-Monster-Nerd/wake-on-lan/main/cli/install.sh | bash

# 3. Use it (asks for the Pi's URL and API key once, then remembers them)
power off
power on
```

## CLI

```bash
power on                 # wake the server
power off                # suspend the server
power set-url            # change the saved Pi API URL
power set-key            # change the saved API key
power remove-key         # delete the saved API key
power reset              # clear the saved URL and key, then ask for both again
power update             # update to the latest release now
power version            # print the installed version
power help               # show usage
```

Point it at a different Pi or override the key for one command:

```bash
POWER_API_URL=http://192.168.1.50:8080 power on
POWER_API_KEY=abc123 power off
```

On first use `power` asks for the URL (Enter keeps `http://rpi:8080`), checks the
Pi answers, and saves it to `~/.config/power/.env`. The key goes to the Keychain.

`rpi` is the Pi's hostname (e.g. via Tailscale MagicDNS). On a plain home network use `rpi.local:8080` or its IP.

```text
$ power on
No Pi API URL saved yet.
Pi API URL [http://rpi:8080]: 192.168.1.50:8080
✓ API URL saved: http://192.168.1.50:8080
No API key saved yet. Enter the API_KEY from the Pi's .env.
API key (input hidden):
✓ key saved to the keychain
✓ wake signal sent
```

Use it in scripts (exit code 0 on success, 1 on any error):

```bash
power off && echo "server is asleep"
power on || notify "could not wake the server"
```

### Install and uninstall

Prebuilt for macOS and Linux (arm64 and x64). Downloads are checked against `SHA256SUMS`.

```bash
URL=https://raw.githubusercontent.com/Nameless-Monster-Nerd/wake-on-lan/main/cli/install.sh

curl -fsSL $URL | bash                                   # latest, to ~/.local/bin/power
curl -fsSL $URL | INSTALL_DIR=~/bin bash                # somewhere else
curl -fsSL $URL | POWER_VERSION=1.0.0 bash               # a specific version
curl -fsSL $URL | bash -s uninstall                      # remove program, saved key and config
```

### Updates

After `power on` or `power off`, the CLI checks GitHub at most once a day. If a newer
release exists it downloads it, verifies the checksum and replaces itself.

```bash
power update                  # check and update now
POWER_NO_UPDATE=1 power on    # skip the check for one run
```

### Releasing a new version

Bump `version` in `cli/package.json`, commit, then push a matching tag. GitHub Actions
builds all platforms and publishes the release; installed CLIs pick it up within a day.

```bash
git tag cli-v1.0.1
git push origin main cli-v1.0.1
```

### Development

```bash
cd cli
bun install
bun src/index.ts on       # run from source (never auto-updates)
bun run typecheck
bun run build             # compile to dist/power
```

## API

Every request is a `POST` with the key in a JSON body.

```bash
KEY=your-api-key

curl -X POST http://rpi:8080/power/on  -d "{\"key\":\"$KEY\"}"
curl -X POST http://rpi:8080/power/off -d "{\"key\":\"$KEY\"}"
```

| Response | Meaning |
|---|---|
| `200 power on signal sent` | Wake packet sent |
| `200 power off signal sent` | Server is suspending |
| `400` | State is not `on` or `off` (key was correct) |
| `401 unauthorized` | Missing or wrong key |
| `502` | SSH to the server failed (wrong password, server off, not found) |

Check a key without touching the server (`400` = valid, `401` = invalid):

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://rpi:8080/power/check -d "{\"key\":\"$KEY\"}"
```

## Configuration (`rpi-api/.env`)

Environment variables override `.env`, which overrides the defaults.

| Key | Default | Purpose |
|---|---|---|
| `API_KEY` | — (required) | Key every request must send |
| `SERVER_MAC` | — (required) | Server's wired network card |
| `SERVER_USER` | `root` | SSH user; non-root users run `sudo` |
| `SERVER_PASS` | empty | SSH and sudo password; empty means SSH key |
| `SERVER_HOST` | empty | Server IP; empty means find it from the MAC |
| `BROADCAST_ADDR` | `255.255.255.255:9` | Where the wake packet is sent |
| `LISTEN_ADDR` | `:8080` | API address |

Example:

```ini
API_KEY=0f3c...a91e           # openssl rand -hex 32
SERVER_MAC=aa:bb:cc:dd:ee:ff
SERVER_USER=youruser
SERVER_PASS=change-me
```

## Running the API

With Docker Compose (on the Pi):

```bash
sudo docker compose up -d --build     # build and start
sudo docker compose logs -f           # follow logs
sudo docker compose restart           # after editing .env
sudo docker compose down              # stop
```

Without Docker (for development):

```bash
cd rpi-api
go run .
go test ./...
```

## Troubleshooting

```bash
# Is the API up? (401 means it's running; no number means it isn't)
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://rpi:8080/power/check

# Can the Pi see the server? (run on the Pi)
grep -i aa:bb:cc:dd:ee:ff /proc/net/arp

# Is Wake-on-LAN enabled on the server? (run on the server; want "Wake-on: g")
sudo ethtool eth0 | grep Wake-on

# Turn it back on if it was reset
sudo ethtool -s eth0 wol g
```

- **`power` says the key was rejected:** run `power set-key` with the `API_KEY` from the Pi's `.env`.
- **Server doesn't wake:** check Wake-on-LAN in the BIOS and with `ethtool`, and that the server is on a wired connection.
- **`no IP found`:** the server is off or on another network. Set `SERVER_HOST` in `.env` to skip the lookup.

## Security

- The API uses plain HTTP. Keep it on your home network and don't forward port 8080 to the internet.
- `rpi-api/.env` holds a password that can run `sudo` on the server. Keep it `chmod 600` and out of git.
- The CLI keeps its key in the macOS Keychain (or libsecret on Linux), not in a file.
