#!/usr/bin/env bash
# Runs an FSM image with its data on a share like Unraid's, where a file that is deleted while
# something has it open comes back as a hidden .fuse_hidden file. Then puts real Factorio servers
# through what deletes mod folders (smoke-share.mjs) and checks FSM never stops answering.
#
#   docker build -t fsm-check . && backend/scripts/smoke-share.sh fsm-check
#   backend/scripts/smoke-share.sh brennanwoodbury/factorio-stack-manager:2.6.1   # hangs: the bug this is for
#
# Needs Docker with /dev/fuse, and takes about two minutes. It uses its own names, ports and
# folder, and removes them at the end. Other FSMs and servers on this machine are left alone.
set -euo pipefail

IMAGE=${1:?which FSM image?}
HERE=$(cd "$(dirname "$0")" && pwd)
NAME=fsm-share-$$
BASE=$(mktemp -d "${TMPDIR:-/var/tmp}/$NAME-XXXX")
mkdir "$BASE/real" "$BASE/share"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  # Only containers that use this run's folder.
  for c in $(docker ps -aq --filter name=ftm-); do
    if docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$c" | grep -q "$BASE"; then docker rm -f "$c" >/dev/null; fi
  done
  docker exec "$NAME-fuse" umount -l "$BASE/share" >/dev/null 2>&1 || true
  docker rm -f "$NAME-fuse" >/dev/null 2>&1 || true
  docker network rm "$NAME" >/dev/null 2>&1 || true
  # The files belong to root and to Factorio's user.
  docker run --rm -v "$BASE:/b" node:26-bookworm-slim sh -c 'rm -rf /b/real /b/share' || true
  rmdir "$BASE" || true
}
trap cleanup EXIT

docker build -q -t fsm-share-fuse - >/dev/null 2>&1 <<'DOCKERFILE'
FROM node:26-bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq bindfs >/dev/null
DOCKERFILE
docker run -d --name "$NAME-fuse" --privileged -v "$BASE:$BASE:rshared" fsm-share-fuse \
  bindfs -f -o allow_other "$BASE/real" "$BASE/share" >/dev/null
for _ in $(seq 20); do mountpoint -q "$BASE/share" && break; sleep 0.5; done
mountpoint -q "$BASE/share" || { echo "the share did not mount"; exit 1; }

docker network create "$NAME" >/dev/null
docker run -d --name "$NAME" --network "$NAME" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$BASE/share:$BASE/share" \
  -e DATA_DIR="$BASE/share" -e ADMIN_PASSWORD=smoke-share -e FACTORIO_NETWORK="$NAME" -e PORT=8080 \
  -e GAME_PORT_RANGE=35197-35247 -e RCON_PORT_RANGE=28015-28065 -e TELEMETRY_ENABLED=false "$IMAGE" >/dev/null

docker exec -i -e FACTORIO_TAG="${FACTORIO_TAG:-stable}" -e ONLY="${ONLY:-}" "$NAME" node --input-type=module - < "$HERE/smoke-share.mjs"
