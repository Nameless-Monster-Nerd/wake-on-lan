#!/usr/bin/env bash
# Install or uninstall the `power` CLI from GitHub releases.
#
#   curl -fsSL https://raw.githubusercontent.com/Nameless-Monster-Nerd/wake-on-lan/main/cli/install.sh | bash
#   curl -fsSL .../install.sh | bash -s uninstall
#
#   ./install.sh              install the latest release
#   ./install.sh uninstall    remove the program, its saved key and config
#
# INSTALL_DIR   where to put the program (default ~/.local/bin)
# POWER_VERSION install a specific version, e.g. 1.0.0 (default latest)
set -euo pipefail

REPO="Nameless-Monster-Nerd/wake-on-lan"
INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/bin}"
BIN="$INSTALL_DIR/power"
CONFIG_DIR="$HOME/.config/power"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

asset_name() {
  local os arch
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux)  os=linux ;;
    *) die "unsupported OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64)  arch=x64 ;;
    *) die "unsupported CPU: $(uname -m)" ;;
  esac
  echo "power-$os-$arch"
}

latest_tag() {
  curl -fsSL "https://api.github.com/repos/$REPO/releases?per_page=30" \
    | grep -o '"tag_name": *"cli-v[^"]*"' \
    | sed -E 's/.*"cli-v([^"]*)"/\1/' \
    | sort -t. -k1,1n -k2,2n -k3,3n | tail -1
}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

install() {
  command -v curl >/dev/null || die "curl is required"
  local name version url tmp expected
  name="$(asset_name)"
  version="${POWER_VERSION:-$(latest_tag)}"
  [[ -n "$version" ]] || die "no release found on github.com/$REPO"
  url="https://github.com/$REPO/releases/download/cli-v$version"

  tmp="$(mktemp -d)"
  trap "rm -rf '$tmp'" EXIT # expand now; tmp is local

  say "Downloading power $version ($name)"
  curl -fL --progress-bar -o "$tmp/$name" "$url/$name"
  curl -fsSL -o "$tmp/SHA256SUMS" "$url/SHA256SUMS"

  expected="$(awk -v f="$name" '$2 == f || $2 == "*"f {print $1}' "$tmp/SHA256SUMS")"
  [[ -n "$expected" && "$expected" == "$(sha256 "$tmp/$name")" ]] || die "checksum mismatch"
  say "Checksum verified"

  mkdir -p "$INSTALL_DIR"
  chmod 755 "$tmp/$name"
  mv -f "$tmp/$name" "$BIN"
  say "Installed to $BIN"

  case ":$PATH:" in
    *":$INSTALL_DIR:"*) ;;
    *) say "Add this to your shell profile so 'power' is found:"
       echo "    export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
  esac

  say "Done. Run 'power on' or 'power off'. You'll be asked for the API key once."
}

uninstall() {
  if [[ -x "$BIN" ]]; then
    say "Removing the saved API key from the keychain"
    "$BIN" remove-key || true
    say "Removing $BIN"
    rm -f "$BIN"
  else
    say "No program at $BIN"
  fi

  if [[ -d "$CONFIG_DIR" ]]; then
    say "Removing $CONFIG_DIR"
    rm -rf "$CONFIG_DIR"
  fi
  say "Uninstalled."
}

case "${1:-install}" in
  install)   install ;;
  uninstall) uninstall ;;
  *) die "usage: install.sh [install|uninstall]" ;;
esac
