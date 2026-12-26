#!/usr/bin/env bash
# Upgrade existing /etc/caddy/routes/<slug>.caddy files on the node host to use
# Flock's signed-ticket forward_auth (/api/nodes/verify) so browsers never show
# the raw HTTP Basic Auth modal for Selkies.
#
#   FLOCK_API_BASE=https://www.sellonflock.com bash ops/nodes/upgrade-caddy-routes.sh
set -euo pipefail

routes=${FLOCK_NODES_ROUTES:-/etc/caddy/routes}
api_base=${FLOCK_API_BASE:-https://www.sellonflock.com}

shopt -s nullglob
updated=0
for f in "$routes"/*.caddy; do
  base=$(basename "$f" .caddy)
  [[ "$base" == "00-placeholder" ]] && continue
  [[ "$base" =~ ^[a-z0-9]{4,32}$ ]] || { echo "skipping non-node route: $f" >&2; continue; }

  port=$(grep -Eo '127\.0\.0\.1:[0-9]{4,5}' "$f" | head -n1 | cut -d: -f2 || true)
  [[ "$port" =~ ^[0-9]{4,5}$ ]] || { echo "could not find port in $f, skipping" >&2; continue; }

  cat > "$f" <<EOF
redir /n/$base /n/$base/ permanent
handle /n/$base/* {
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
  chmod 644 "$f"
  echo "upgraded $f -> forward_auth ($api_base) -> 127.0.0.1:$port"
  updated=$((updated + 1))
done

if [ "$updated" -eq 0 ]; then
  echo "no node routes found in $routes"
  exit 0
fi

if command -v caddy >/dev/null && [ -f /etc/caddy/Caddyfile ]; then
  caddy validate --config /etc/caddy/Caddyfile
fi
systemctl reload caddy
echo "reloaded caddy ($updated route(s) upgraded)"
