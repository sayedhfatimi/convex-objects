#!/usr/bin/env bash
# Start (or reuse) local MinIO and MaxIO for the S3 integration tests, create a
# test bucket on each and print one `S3_TEST_TARGETS=<json>` line for both (raw,
# so CI can append it to $GITHUB_ENV as is):
#
#   export S3_TEST_TARGETS="$(scripts/s3-up.sh | sed -n 's/^S3_TEST_TARGETS=//p')"
#   bun run test:integration
#
# With CO_NETWORK set, both containers also join that docker network (created
# if missing), where a self-hosted Convex backend reaches them as
# http://co-minio:9000 and http://co-maxio:9000 (scripts/convex-up.sh).
#
# The credentials are throwaway test values for these local containers only.
# The containers keep running; remove them with `docker rm -f co-minio co-maxio`.
set -euo pipefail

cd "$(dirname "$0")/.."

ACCESS_KEY="co-test-admin"
SECRET_KEY="co-test-secret-0123456789"
BUCKET="co-test"
# Pinned by digest (resolved 2026-12-09 from the pulled images with
# `docker inspect --format '{{index .RepoDigests 0}}'`). MinIO: the Chainguard
# build of 2026-12-07 (Docker Hub's minio/minio is gone). MaxIO: the build of
# 2026-05-27, the one the signing spike measured.
MINIO_IMAGE="cgr.dev/chainguard/minio@sha256:b76ffa2ab2e8ce1e2616995370c6c512c8acca40643f3c4240be6b1a67ae504c"
MAXIO_IMAGE="ghcr.io/coollabsio/maxio@sha256:2e7fc2a32d66fb31c44ce366e8a289218d3c38fcbe25bd6fa575b4df7c0e0272"
MINIO_PORT="${CO_MINIO_PORT:-19100}"
MAXIO_PORT="${CO_MAXIO_PORT:-19200}"

start() { # name image port [args...]
  local name="$1" image="$2" port="$3"
  shift 3
  if [ -n "$(docker ps -q --filter "name=^${name}$")" ]; then
    echo "reusing ${name}" >&2
    return
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -p "127.0.0.1:${port}:9000" \
    -e MINIO_ROOT_USER="$ACCESS_KEY" -e MINIO_ROOT_PASSWORD="$SECRET_KEY" \
    "$image" "$@" >/dev/null
  echo "started ${name} on 127.0.0.1:${port}" >&2
}

wait_up() { # port
  for _ in $(seq 1 60); do
    # Any HTTP reply (even 403) means the server is accepting requests.
    if [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/")" != "000" ]; then
      return
    fi
    sleep 0.5
  done
  echo "nothing answering on 127.0.0.1:$1" >&2
  exit 1
}

start co-minio "$MINIO_IMAGE" "$MINIO_PORT" server /data
start co-maxio "$MAXIO_IMAGE" "$MAXIO_PORT"
if [ -n "${CO_NETWORK:-}" ]; then
  docker network inspect "$CO_NETWORK" >/dev/null 2>&1 ||
    docker network create "$CO_NETWORK" >/dev/null
  for name in co-minio co-maxio; do
    # Already joined is fine.
    docker network connect "$CO_NETWORK" "$name" 2>/dev/null || true
  done
fi
wait_up "$MINIO_PORT"
wait_up "$MAXIO_PORT"

# Create the bucket on each with a signed PUT (200 created, 409 already there).
for port in "$MINIO_PORT" "$MAXIO_PORT"; do
  S3_ENDPOINT="http://127.0.0.1:${port}" S3_BUCKET="$BUCKET" \
    S3_ACCESS_KEY="$ACCESS_KEY" S3_SECRET_KEY="$SECRET_KEY" bun --eval '
      import { AwsClient } from "aws4fetch";
      const e = process.env;
      const aws = new AwsClient({ accessKeyId: e.S3_ACCESS_KEY, secretAccessKey: e.S3_SECRET_KEY, service: "s3", region: "us-east-1", retries: 0 });
      const res = await aws.fetch(`${e.S3_ENDPOINT}/${e.S3_BUCKET}`, { method: "PUT" });
      if (res.status !== 200 && res.status !== 409) {
        console.error(`bucket on ${e.S3_ENDPOINT}: HTTP ${res.status} ${await res.text()}`);
        process.exit(1);
      }
    '
done

target() { # name preset port
  printf '{"name":"%s","preset":"%s","endpoint":"http://127.0.0.1:%s","accessKeyId":"%s","secretAccessKey":"%s","bucket":"%s"}' \
    "$1" "$2" "$3" "$ACCESS_KEY" "$SECRET_KEY" "$BUCKET"
}

echo "S3_TEST_TARGETS=[$(target minio minio "$MINIO_PORT"),$(target maxio maxio "$MAXIO_PORT")]"
