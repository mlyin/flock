#!/usr/bin/env bash
# One browser node: a Chromium container with a persistent profile, loopback-only
# CDP for the Gemini Computer Use pixel-clicking worker (zero DOM scripts), and a
# web screen (Selkies) behind a password. Called by provisioner.py; runnable by hand.
#
#   new-node.sh SLUG [TZ] [PROXY|-] [TOKEN|-] [API_BASE]
#
# The pairing token may also arrive as $FLOCK_NODE_TOKEN (the provisioner
# passes it that way, so it never shows in `ps`); the positional wins if both
# are set. Prints, as its LAST line, one JSON object:
#   {"url","host","port","password"}
# Everything else goes to stderr.
set -euo pipefail
# Everything this script creates holds a live session or a pairing token.
umask 077

slug=${1:?usage: new-node.sh SLUG [TZ] [PROXY|-] [TOKEN|-] [API_BASE]}
tz=${2:-America/Los_Angeles}
proxy=${3:--}
token=${4:--}
[ "$token" = "-" ] && token=${FLOCK_NODE_TOKEN:--}
api_base=${5:-https://www.sellonflock.com}

base=${FLOCK_NODES_BASE:-/srv/flock-nodes}
host=${FLOCK_NODES_HOST:-nodes.sellonflock.com}
image=${FLOCK_NODES_IMAGE:-lscr.io/linuxserver/chromium:latest}
routes=${FLOCK_NODES_ROUTES:-/etc/caddy/routes}

[[ "$slug" =~ ^[a-z0-9]{4,32}$ ]] || { echo "bad slug: $slug" >&2; exit 2; }
[[ "$token" = "-" || "$token" =~ ^[A-Z0-9-]{10,64}$ ]] || { echo "bad token" >&2; exit 2; }

# One provision at a time. Port allocation below is read-then-bind, and two
# concurrent provisions would otherwise pick the same port and the loser
# would leave a half-made node behind.
mkdir -p "$base" "$routes"
exec 9>"$base/.provision.lock"
flock 9

[ -e "$base/$slug" ] && { echo "node $slug already exists" >&2; exit 3; }

mkdir -p "$base/$slug/config"

# Next port pair: Selkies web screen on 31000+, loopback-only CDP on port+1000
# for the Gemini Computer Use pixel-clicking worker (no DOM extension loaded).
port=$(( 31000 + $( [ -f "$base/nodes.txt" ] && wc -l < "$base/nodes.txt" || echo 0 ) ))
if command -v ss >/dev/null; then
  while ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; do port=$((port + 1)); done
fi
cdp_port=$((port + 1000))
if command -v ss >/dev/null; then
  while ss -ltn "sport = :$cdp_port" 2>/dev/null | grep -q LISTEN; do cdp_port=$((cdp_port + 1)); done
fi

password=$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-20)

flags="--remote-debugging-port=9222 --remote-debugging-address=0.0.0.0 --window-size=1440,900 --profile-directory=Default --no-first-run --no-default-browser-check about:blank"
if [ "$proxy" != "-" ]; then
  # A residential exit for this seller. Flock and Supabase traffic bypasses
  # it so the metered address only carries marketplace traffic. Chromium
  # takes no credentials in --proxy-server: whitelist the host's IP at the
  # provider instead.
  flags="$flags --proxy-server=http://$proxy --proxy-bypass-list=*.sellonflock.com;*.supabase.co;127.0.0.1"
fi

# Per-node env for flock-pixel-worker@<slug>.service (root-only).
if [ "$token" != "-" ]; then
  printf 'FLOCK_API_BASE=%s\nFLOCK_NODE_TOKEN=%s\nCDP_URL=http://127.0.0.1:%s\n' \
    "$api_base" "$token" "$cdp_port" > "$base/$slug/worker.env"
  chmod 600 "$base/$slug/worker.env"
fi

# The container runs as uid 1000 (PUID) and must read the profile; worker.env
# stays root:root 600 for flock-pixel-worker@<slug>.service.
chown -R 1000:1000 "$base/$slug/config"
chmod 700 "$base/$slug"

# The image should already be present (host-setup.sh pulls it), so this is a
# no-op most days. It is here so a first node on a host that skipped setup
# does not fail at `docker run`, and it runs before any side effect below.
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >&2

# Chromium may not keep what the seller types. The promise in docs/NODES.md
# is "sessions, never passwords"; a profile on this disk that quietly saved
# one would break it. Non-branded Chromium on Linux reads mandatory policies
# from /etc/chromium/policies/managed/*.json (components/policy/core/common/
# policy_paths.cc and config_dir_policy_loader.cc, read 16 Sep 2026). umask
# is 077 above, and Chromium runs as PUID inside, so the file is made
# world-readable on purpose: it holds no secret, and an unreadable policy is
# silently no policy at all.
mkdir -p "$base/$slug/policies"
printf '{\n  "PasswordManagerEnabled": false\n}\n' > "$base/$slug/policies/flock.json"
chmod 755 "$base/$slug/policies"
chmod 644 "$base/$slug/policies/flock.json"

# Docker's default seccomp profile stays on. The image's wrapped-chromium
# passes --no-sandbox unconditionally (linuxserver/docker-chromium master,
# root/usr/bin/wrapped-chromium, read 16 Sep 2026), so the syscalls that
# `seccomp=unconfined` would unblock are never asked for, and the profile is
# the layer that keeps a root shell inside the container from reaching the
# kernel surface most container escapes need.
#
# And there is a root shell to keep from it: the Selkies web UI ships a
# terminal with passwordless sudo, so whoever holds the node URL and
# password could otherwise become root on a host running other sellers'
# marketplace sessions. HARDEN_DESKTOP removes sudo, the terminals and the
# files/apps sidebar; HARDEN_OPENBOX keeps Chromium from being closed and
# restarts it if it is (a closed Chromium is a node whose extension is gone);
# SELKIES_ENABLE_SHARING stops the seller minting share links to their own
# screen. All three verified against docker-baseimage-selkies/README.md
# on 16 Sep 2026. The container listens on loopback only.
docker run -d --name "node-$slug" --restart unless-stopped \
  --shm-size=1g --memory 2560m --cpus 1 \
  -e PUID=1000 -e PGID=1000 -e TZ="$tz" \
  -e HARDEN_DESKTOP=true -e HARDEN_OPENBOX=true -e SELKIES_ENABLE_SHARING=false \
  -e SUBFOLDER="/n/$slug/" -e CUSTOM_USER="$slug" -e PASSWORD="$password" \
  -e CHROME_CLI="$flags" \
  -v "$base/$slug/config:/config" \
  -v "$base/$slug/policies:/etc/chromium/policies/managed:ro" \
  -v "$base/cdp-service:/custom-services.d:ro" \
  -p "127.0.0.1:$port:3000" \
  -p "127.0.0.1:$cdp_port:9223" \
  "$image" >/dev/null

if [ "$token" != "-" ] && systemctl list-unit-files flock-pixel-worker@.service >/dev/null 2>&1; then
  systemctl enable --now "flock-pixel-worker@$slug" >&2 || echo "pixel worker start failed; check journalctl" >&2
fi

# Route via Caddy forward_auth against Flock's signed ticket verifier so sellers
# never see a raw browser HTTP Basic Auth modal; Selkies remains password-gated
# on loopback and receives the Basic header strictly from Caddy after verification.
cat > "$routes/$slug.caddy" <<EOF
redir /n/$slug /n/$slug/ permanent
handle /n/$slug/* {
	route {
		request_header -X-Flock-Node-Auth
		forward_auth $api_base {
			uri /api/nodes/verify
			header_up Host {upstream_hostport}
			header_up -Upgrade
			header_up -Connection
			copy_headers X-Flock-Node-Auth
		}
		reverse_proxy 127.0.0.1:$port {
			header_up Authorization {http.request.header.X-Flock-Node-Auth}
			header_up -X-Flock-Node-Auth
			header_down Content-Security-Policy "frame-ancestors 'self' https://www.sellonflock.com https://sellonflock.com"
			header_down -X-Frame-Options
		}
	}
}
EOF
chmod 644 "$routes/$slug.caddy"
systemctl reload caddy >&2 || echo "caddy reload failed; run it by hand" >&2

echo "$slug $port $(date -Is)" >> "$base/nodes.txt"
printf '{"url":"https://%s/n/%s/","host":"%s","port":%s,"password":"%s"}\n' \
  "$host" "$slug" "$host" "$port" "$password"
