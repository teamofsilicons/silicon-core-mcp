#!/usr/bin/env bash
# All tests of a finished image, in a closed network with stand-ins and Postgres 18. It ends with 0 only when every step passed.
# What it checks: README.md in this folder.
#
#   deploy/pods/test.sh IMAGE
set -euo pipefail
cd "$(dirname "$0")"
image=${1:-}
[ -n "$image" ] || { echo "usage: $0 IMAGE"; exit 2; }
docker image inspect "$image" >/dev/null || exit 2

name=core-mcp-test-$$
work=$(mktemp -d)
clean() {
  code=$?
  if [ "$code" != 0 ]; then
    echo "FAILED. The last lines of the service:"
    docker logs --tail 30 "$name-core" 2>&1 || true
    docker logs --tail 10 "$name-stand-ins" 2>&1 || true
  fi
  docker rm -fv "$name-core" "$name-stand-ins" "$name-db" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  # Files in it can belong to the user of the containers.
  docker run --rm -v "$work:/work" postgres:18-alpine sh -c 'rm -rf /work/*' >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$code"
}
trap clean EXIT
trap 'exit 130' INT TERM

mkdir "$work/certs" "$work/state" "$work/other"
chmod 755 "$work"
chmod 777 "$work/state"
names=DNS:backend.accounts.teamofsilicons.com,DNS:backend.ting.teamofsilicons.com,DNS:hooks.example.com,DNS:db
for ca in certs other; do
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Test $ca" -keyout "$work/$ca/ca.key" -out "$work/$ca/ca.pem" 2>/dev/null
done
openssl req -newkey rsa:2048 -nodes -subj /CN=stand-ins -keyout "$work/certs/key.pem" -out "$work/certs/request.pem" 2>/dev/null
openssl x509 -req -days 2 -in "$work/certs/request.pem" -CA "$work/certs/ca.pem" -CAkey "$work/certs/ca.key" -CAcreateserial \
  -extfile <(echo "subjectAltName=$names") -out "$work/certs/cert.pem" 2>/dev/null
chmod 644 "$work"/*/*

# --internal: nothing gets out. The network looks public, because the service refuses to send webhooks to private addresses.
docker network create --internal --subnet 11.77.13.0/24 "$name" >/dev/null
docker run -d --name "$name-db" --network "$name" --network-alias db -v "$work/certs:/certs:ro" -e POSTGRES_PASSWORD=test postgres:18-alpine \
  sh -c 'install -o postgres -m 600 /certs/key.pem /tmp/key.pem && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/certs/cert.pem -c ssl_key_file=/tmp/key.pem' >/dev/null
docker run -d --name "$name-stand-ins" --network "$name" --network-alias stand-ins --network-alias hooks.example.com \
  --network-alias backend.accounts.teamofsilicons.com --network-alias backend.ting.teamofsilicons.com \
  --user 0 -v "$PWD/test:/test:ro" -v "$work/certs:/certs:ro" --entrypoint /nodejs/bin/node "$image" /test/stand-ins.mjs >/dev/null

# As in the cluster: not root, a read-only disk, no rights, 256 MB, and a database whose certificate is checked.
database='postgres://postgres:test@db:5432/postgres?sslmode=verify-full&sslrootcert=/certificates/rds.pem'
key=$(openssl rand -hex 32)
pod=(--network "$name" --user 65532:65532 --read-only --tmpfs /tmp:size=16m --cap-drop ALL --security-opt no-new-privileges --memory 256m --memory-swap 256m
  -v "$work/certs/ca.pem:/certificates/rds.pem:ro" -e NODE_EXTRA_CA_CERTS=/certificates/rds.pem -e "DATABASE_URL=$database" -e "MCP_STORAGE_KEY=$key")
run() { docker run --rm "${pod[@]}" "$@"; }
start() { docker run -d --name "$name-core" --network-alias core "${pod[@]}" "$image" serve >/dev/null; step ready; }
step() {
  docker run --rm --network "$name" -v "$PWD/test:/test:ro" -v "$work/state:/state" -v "$work/certs/ca.pem:/certificates/rds.pem:ro" \
    -e "DATABASE_URL=$database" -e "COMMIT=${COMMIT:-}" --entrypoint /nodejs/bin/node "$image" --disable-warning=ExperimentalWarning /test/check.mjs "$1"
}
stop() {
  local begin=$SECONDS
  docker stop -t 30 "$name-core" >/dev/null
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$name-core")" = 0 ] || { echo "it did not stop by itself"; return 1; }
  echo "ok   stopped by itself after $((SECONDS - begin)) seconds"
  docker rm "$name-core" >/dev/null
}

for _ in $(seq 60); do
  docker exec "$name-db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break
  sleep 1
done
if run -v "$work/other/ca.pem:/certificates/other.pem:ro" -e "DATABASE_URL=${database/rds.pem/other.pem}" "$image" migrate; then
  echo "a database with an unknown certificate was accepted"; exit 1
fi
run "$image" migrate
run "$image" migrate
echo "ok   migrate, twice, and only with the right certificate"

start
step outside
step subscribe
step crowd
echo "     memory: $(docker stats --no-stream --format '{{.MemUsage}}' "$name-core"), highest $(cat "/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' "$name-core").scope/memory.peak" 2>/dev/null || echo unknown) bytes"
stop

step old-file
move() { run -v "$work/state/old:/old:ro" "$@" "$image" move-data --from /old; }
if move -e "MCP_STORAGE_KEY=$(openssl rand -hex 32)"; then echo "move-data accepted a wrong key"; exit 1; fi
move
move
echo "ok   move-data, twice, and only with the right key"

start
step restored
docker kill "$name-core" >/dev/null
docker rm "$name-core" >/dev/null
echo "ok   killed"
start
step again

step running &
for _ in $(seq 100); do [ -e "$work/state/running" ] && break; sleep 0.1; done
stop
wait $!
start
step again

docker stop "$name-db" >/dev/null
step no-database
docker start "$name-db" >/dev/null
step ready
step again
stop
echo "all backend tests passed"
