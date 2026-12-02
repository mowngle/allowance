#!/bin/sh
# One-command setup for a new household (Linux/macOS).
# Usage:
#   sh bootstrap.sh
#   curl -fsSL https://raw.githubusercontent.com/mowngle/allowance/main/deploy/bootstrap.sh | sh
# Optional: set ALLOWANCE_IP to skip auto-detection (e.g. ALLOWANCE_IP=192.168.1.50 sh bootstrap.sh).
# Optional: set ALLOWANCE_TZ to skip timezone detection (e.g. ALLOWANCE_TZ=America/Chicago sh bootstrap.sh).
# See SETUP-NEW-HOUSEHOLD.md for manual / Windows / advanced options.
set -eu

RAW="https://raw.githubusercontent.com/mowngle/allowance/main/deploy"
DIR="allowance"
PORT="3000"

# Best-guess LAN IPv4: Linux route source, then macOS default-iface, then hostname.
detect_ip() {
  _ip="$(ip -4 route get 1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
  if [ -z "$_ip" ]; then
    _if="$(route -n get default 2>/dev/null | awk '/interface:/{print $2; exit}')"
    [ -n "$_if" ] && _ip="$(ipconfig getifaddr "$_if" 2>/dev/null || true)"
  fi
  [ -z "$_ip" ] && _ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  printf '%s' "$_ip"
}

# This machine's IANA timezone (e.g. America/Chicago), or nothing if it can't be found.
# Day boundaries are server-local, so the container needs the household's real zone.
detect_tz() {
  _tz="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  if [ -z "$_tz" ] && [ -r /etc/timezone ]; then
    _tz="$(cat /etc/timezone 2>/dev/null || true)"
  fi
  if [ -z "$_tz" ]; then
    _tz="$(readlink /etc/localtime 2>/dev/null | sed 's|^.*/zoneinfo/||' || true)"
  fi
  case "$_tz" in
    ""|Local|UTC|/*) _tz="" ;;
  esac
  printf '%s' "$_tz"
}

# 1. Preflight
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker isn't installed. Install it first: https://www.docker.com/products/docker-desktop/" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Docker is installed but the daemon isn't running. Start Docker and re-run." >&2
  exit 1
fi

# 2. Install dir
mkdir -p "$DIR"
cd "$DIR"

# 3 + 4 + 5. First-time config (idempotent: keep an existing .env)
if [ -f .env ]; then
  echo "Found an existing .env in $(pwd) — keeping it and re-launching."
else
  echo "Downloading compose.yml and .env ..."
  curl -fsSL "$RAW/compose.yml" -o compose.yml
  curl -fsSL "$RAW/.env.example" -o .env

  ip="${ALLOWANCE_IP:-}"
  if [ -z "$ip" ]; then
    ip="$(detect_ip)"
    if [ -r /dev/tty ]; then
      printf 'Detected this machine on the LAN as: %s\n' "${ip:-<none found>}"
      printf 'Press Enter to use http://%s:%s, or type a different IP/hostname: ' "${ip:-CHANGE-ME}" "$PORT"
      if read -r answer </dev/tty && [ -n "$answer" ]; then
        ip="$answer"
      fi
    else
      echo "No terminal for input; using detected IP '${ip:-CHANGE-ME}'. Edit .env if that's wrong."
    fi
  fi
  [ -z "$ip" ] && ip="CHANGE-ME"

  origin="http://$ip:$PORT"
  tmp="$(mktemp)"
  sed "s|^ORIGIN=.*|ORIGIN=$origin|" .env > "$tmp" && mv "$tmp" .env
  echo "Set ORIGIN=$origin"

  tz="${ALLOWANCE_TZ:-}"
  if [ -z "$tz" ]; then
    tz="$(detect_tz)"
    if [ -r /dev/tty ]; then
      printf 'Detected timezone: %s\n' "${tz:-<none found>}"
      printf 'Press Enter to use %s, or type a different IANA timezone (e.g. America/New_York): ' "${tz:-<none>}"
      if read -r answer </dev/tty && [ -n "$answer" ]; then
        tz="$answer"
      fi
    fi
  fi
  if [ -z "$tz" ]; then
    echo "Couldn't determine your timezone and there's no terminal to ask." >&2
    echo "Set TZ= in $(pwd)/.env (e.g. TZ=America/Chicago), or re-run with ALLOWANCE_TZ=America/Chicago, then run: docker compose up -d" >&2
    exit 1
  fi
  tmp="$(mktemp)"
  sed "s|^TZ=.*|TZ=$tz|" .env > "$tmp" && mv "$tmp" .env
  echo "Set TZ=$tz"
fi

# The app needs TZ to be set (day boundaries are local); catch existing installs too.
if ! grep -q '^TZ=.' .env; then
  echo "$(pwd)/.env has no TZ set. Add a line such as TZ=America/Chicago (your own IANA timezone), then re-run." >&2
  exit 1
fi

# 6. Launch
echo "Starting the app (first run pulls the image, creates the DB, generates secrets) ..."
docker compose up -d

# 7. Next steps
origin_now="$(grep '^ORIGIN=' .env | cut -d= -f2-)"
cat <<EOF

Done. Open  ${origin_now}  in a browser.
  1. Onboard your family: create your family, add kids with birthdates, set a parent PIN.
  2. To join another household's leaderboard, open Rivals (see SETUP-NEW-HOUSEHOLD.md).

Update later:   cd $DIR && docker compose pull && docker compose up -d   (needs TZ in .env)
EOF
