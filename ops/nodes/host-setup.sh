#!/usr/bin/env bash
# Turn a fresh Ubuntu 24.04 box into a Flock node host. Run once, as root,
# after the first-boot hardening in docs/VPS.md §2 (user, SSH keys, ufw,
# unattended-upgrades, docker). Idempotent enough to re-run.
#
#   FLOCK_NODES_HOST=nodes.sellonflock.com bash ops/nodes/host-setup.sh
#
# What it leaves behind:
#   /srv/flock-nodes/            new-node.sh, provisioner.py, one dir per node, nodes.txt
#   /etc/caddy/Caddyfile         the site; /etc/caddy/routes/*.caddy one per node
#   /etc/flock-nodes.env         NODE_PROVISION_SECRET (printed once at the end)
#   flock-provisioner.service    python3 provisioner.py on 127.0.0.1:9000
#   /etc/cron.d/flock-nodes      04:00 restart every node; 04:20 back up each profile
set -euo pipefail

base=${FLOCK_NODES_BASE:-/srv/flock-nodes}
host=${FLOCK_NODES_HOST:-nodes.sellonflock.com}
here=$(cd "$(dirname "$0")" && pwd)

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
command -v docker >/dev/null || { echo "install docker first: curl -fsSL https://get.docker.com | sh" >&2; exit 1; }

# Caddy from its own repository; the distro package lags.
apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl python3
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  > /etc/apt/sources.list.d/caddy-stable.list
apt-get update && apt-get install -y caddy

mkdir -p "$base" /etc/caddy/routes /srv/backups
# import with an empty glob is fine on current Caddy; the placeholder makes it
# fine on any Caddy.
[ -f /etc/caddy/routes/00-placeholder.caddy ] \
  || printf '# one file per node lands here; new-node.sh writes them\n' > /etc/caddy/routes/00-placeholder.caddy
sed "s/nodes\.sellonflock\.com/$host/" "$here/Caddyfile" > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy

install -m 0755 "$here/new-node.sh" "$base/new-node.sh"
install -m 0755 "$here/refresh-extension.sh" "$base/refresh-extension.sh"
install -m 0755 "$here/provisioner.py" "$base/provisioner.py"
mkdir -p "$base/cdp-service"
install -m 0755 "$here/cdp-proxy" "$base/cdp-service/cdp-proxy"
chmod 755 "$base/cdp-service"
chmod 750 "$base"

# Install Node 22 + the Gemini Computer Use pixel-clicking worker.
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
rm -rf "$base/pixel-worker"
cp -r "$here/pixel-worker" "$base/pixel-worker"
(cd "$base/pixel-worker" && npm install --omit=dev)

cat > /etc/systemd/system/flock-pixel-worker@.service <<'PUNIT'
[Unit]
Description=Flock Gemini pixel-clicking worker (%i)
After=network-online.target docker.service
Wants=network-online.target

[Service]
EnvironmentFile=/etc/flock-nodes.env
EnvironmentFile=/srv/flock-nodes/%i/worker.env
WorkingDirectory=/srv/flock-nodes/pixel-worker
ExecStart=/usr/bin/node /srv/flock-nodes/pixel-worker/worker.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
PUNIT

# Pull the image now, outside any provision: a first `docker run` that has to
# fetch a few hundred megabytes is what turns a two-minute provision timeout
# in the app into an orphaned container.
docker pull "${FLOCK_NODES_IMAGE:-lscr.io/linuxserver/chromium:latest}"

if [ ! -f /etc/flock-nodes.env ]; then
  printf 'NODE_PROVISION_SECRET=%s\nFLOCK_NODES_HOST=%s\nFLOCK_NODES_BASE=%s\n' \
    "$(openssl rand -base64 32 | tr -d '/+=')" "$host" "$base" > /etc/flock-nodes.env
  chmod 600 /etc/flock-nodes.env
fi

cat > /etc/systemd/system/flock-provisioner.service <<UNIT
[Unit]
Description=Flock node provisioner
After=network-online.target docker.service caddy.service
Wants=network-online.target

[Service]
EnvironmentFile=/etc/flock-nodes.env
ExecStart=/usr/bin/python3 $base/provisioner.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now flock-provisioner
systemctl restart flock-provisioner

# Nightly, host time. 04:00 restarts every node cleanly; 04:20 backs up each
# node's persistent browser profile (including `house`). Keep three copies and
# copy one off-host.
cat > /etc/cron.d/flock-nodes <<CRON
0 4 * * * root docker ps --filter name=node- --format '{{.Names}}' | xargs -r -n1 docker restart >/dev/null 2>&1
20 4 * * * root for d in $base/*/; do [ -d "\$d/config" ] || continue; s=\$(basename "\$d"); tar czf "/srv/backups/\$s-\$(date +\\%F).tgz" -C "\$d" config 2>/dev/null; ls -1t /srv/backups/\$s-*.tgz 2>/dev/null | tail -n +4 | xargs -r rm; done
CRON

cat <<DONE

Node host ready at https://$host

1. Add GEMINI_API_KEY to /etc/flock-nodes.env so pixel workers can run Gemini Computer Use:
   echo 'GEMINI_API_KEY=YOUR_KEY' >> /etc/flock-nodes.env

2. Put these in Vercel (Settings → Environment Variables) and in .env.local:
   NODE_PROVISION_URL=https://$host
   NODE_PROVISION_SECRET=$(grep NODE_PROVISION_SECRET /etc/flock-nodes.env | cut -d= -f2)

3. First node, by hand, to prove the host:
   $base/new-node.sh test1 America/New_York - - https://www.sellonflock.com
DONE
