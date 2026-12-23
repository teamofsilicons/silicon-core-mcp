#!/bin/bash
# Run on the dedicated AL2023 ARM64 host from a verified release directory.
set -euo pipefail
base=/opt/silicon-core-mcp
[[ $PWD == "$base"/releases/* && $(uname -m) == aarch64 ]]
exec 9>"$base/install.lock"
flock -n 9
chmod 755 .
curl -fsSL --retry 3 -o node.tar.xz https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.xz
curl -fsSL --retry 3 -o caddy.tar.gz https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_arm64.tar.gz
sha256sum -c <<'HASHES'
1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31  node.tar.xz
5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165  caddy.tar.gz
HASHES
mkdir runtime
tar -xJf node.tar.xz -C runtime --strip-components=1 --no-same-owner
tar -xzf caddy.tar.gz --no-same-owner caddy
rm node.tar.xz caddy.tar.gz
export PATH="$PWD/runtime/bin:$PATH"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
(cd plugin && python3 -m zipfile -c ../silicon-plugin.zip plugin.json mcp.json)
./caddy validate --config deploy/Caddyfile
if [[ ! -e /etc/silicon-core-mcp.env ]]; then
  key=$(openssl rand -hex 32)
  (umask 077; set -C; printf 'MCP_STORAGE_KEY=%s\n' "$key" > /etc/silicon-core-mcp.env)
  unset key
fi

activate() {
  ln -sfn "$1" "$base/next" &&
  mv -Tf "$base/next" "$base/current" &&
  install -m 0644 "$1"/deploy/*.service /etc/systemd/system/ &&
  systemctl daemon-reload &&
  systemctl enable silicon-core-mcp silicon-core-caddy &&
  systemctl restart silicon-core-mcp &&
  curl -fsS --retry 5 --retry-delay 1 --retry-connrefused http://127.0.0.1:8787/healthz &&
  systemctl restart silicon-core-caddy &&
  sleep 2 && systemctl is-active --quiet silicon-core-caddy
}
previous=$(readlink "$base/current" || true)
if ! activate "$PWD"; then
  if [[ -n "$previous" ]]; then
    echo 'Activation failed, restoring previous release' >&2
    activate "$previous"
  fi
  exit 1
fi
echo " Active release $PWD"
