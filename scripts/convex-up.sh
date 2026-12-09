#!/usr/bin/env bash
# Start (or reuse) a self-hosted Convex backend for the runtime probes
# (example/scripts/backend-probes.ts) and print its two env lines:
#
#   CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3310
#   CONVEX_SELF_HOSTED_ADMIN_KEY=<key>
#
# It joins the docker network CO_NETWORK (default co-net, created if
# missing), where it is co-convex: run `CO_NETWORK=co-net scripts/s3-up.sh`
# so co-minio and co-maxio join it too. CONVEX_CLOUD_ORIGIN is
# http://co-convex:3210, so the upload and serving URLs the backend hands
# out work from inside it (a copy into Convex storage POSTs to one), as do
# the example app's HTTP routes at http://co-convex:3211.
#
# The admin key is a secret of this throwaway backend: keep it out of logs.
# The container keeps running; remove it with `docker rm -f co-convex`.
set -euo pipefail

# Pinned by digest (resolved 2026-12-09 with `docker buildx imagetools
# inspect ghcr.io/convex/convex-backend:latest`; built 2026-11-30 from
# convex/convex-backend 4133a70). The image moved from
# ghcr.io/get-convex/convex-backend, which now refuses pulls; that
# repository's last :latest (June 2026) rejected Workpool pushes.
CONVEX_IMAGE="ghcr.io/convex/convex-backend@sha256:2b4141b902e6557e4f238f0dd40d2cd5ab77f5094995d4d0339570a186549bf4"
NETWORK="${CO_NETWORK:-co-net}"
PORT="${CO_CONVEX_PORT:-3310}"
SITE_PORT="$((PORT + 1))"

docker network inspect "$NETWORK" >/dev/null 2>&1 ||
  docker network create "$NETWORK" >/dev/null

# A running co-convex is reused only if it runs CONVEX_IMAGE; one on any
# other image is replaced (its data goes with it).
running_image="$(docker inspect -f '{{.Config.Image}}' co-convex 2>/dev/null || true)"
if [ -n "$(docker ps -q --filter "name=^co-convex$")" ] &&
  [ "$running_image" = "$CONVEX_IMAGE" ]; then
  echo "reusing co-convex" >&2
else
  docker rm -f co-convex >/dev/null 2>&1 || true
  docker run -d --name co-convex --network "$NETWORK" \
    -p "127.0.0.1:${PORT}:3210" -p "127.0.0.1:${SITE_PORT}:3211" \
    -e CONVEX_CLOUD_ORIGIN=http://co-convex:3210 \
    -e CONVEX_SITE_ORIGIN=http://co-convex:3211 \
    "$CONVEX_IMAGE" >/dev/null
  echo "started co-convex on 127.0.0.1:${PORT}" >&2
fi

for _ in $(seq 1 120); do
  if curl -sf "http://127.0.0.1:${PORT}/version" >/dev/null; then
    echo "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:${PORT}"
    echo "CONVEX_SELF_HOSTED_ADMIN_KEY=$(docker exec co-convex ./generate_admin_key.sh 2>/dev/null | tail -n 1)"
    exit 0
  fi
  sleep 0.5
done
echo "co-convex is not answering on 127.0.0.1:${PORT}" >&2
docker logs --tail 50 co-convex >&2
exit 1
