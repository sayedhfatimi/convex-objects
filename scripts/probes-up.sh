#!/usr/bin/env bash
# Start (or reuse) the local MinIO and MaxIO containers for the example app
# (scripts/s3-up.sh: co-minio on 127.0.0.1:19100, co-maxio on 127.0.0.1:19200,
# bucket co-test on each) and print the example app's env lines on stdout:
# the `local` and `maxio` stores, and EXAMPLE_AUTH_KEY for the example page's
# anonymous sign-in (a fresh key unless EXAMPLE_AUTH_KEY is already set, so
# export it to keep the page's identities across runs). Set them on the
# deployment with:
#
#   scripts/probes-up.sh | while IFS='=' read -r name value; do
#     bunx convex env set "$name" "$value"
#   done
#
# With CO_NETWORK set (a self-hosted backend on that docker network, as
# scripts/convex-up.sh starts it), the endpoints are the containers' names
# on it: http://co-minio:9000 and http://co-maxio:9000.
#
# The credentials are s3-up.sh's throwaway values for these local containers.
# Remove the containers with `docker rm -f co-minio co-maxio`.
set -euo pipefail

cd "$(dirname "$0")/.."

TARGETS="$(scripts/s3-up.sh | sed -n 's/^S3_TEST_TARGETS=//p')" \
  EXAMPLE_AUTH_KEY="${EXAMPLE_AUTH_KEY:-}" CO_NETWORK="${CO_NETWORK:-}" bun --eval '
    const targets = JSON.parse(process.env.TARGETS);
    const inNetwork = process.env.CO_NETWORK !== "";
    const lines = [];
    for (const [prefix, name] of [["LOCAL_S3", "minio"], ["MAXIO", "maxio"]]) {
      const t = targets.find((x) => x.name === name);
      if (!t) throw new Error(`s3-up.sh printed no ${name} target`);
      lines.push(
        `${prefix}_ENDPOINT=${inNetwork ? `http://co-${name}:9000` : t.endpoint}`,
        `${prefix}_BUCKET=${t.bucket}`,
        `${prefix}_ACCESS_KEY=${t.accessKeyId}`,
        `${prefix}_SECRET_KEY=${t.secretAccessKey}`,
      );
    }
    let key = process.env.EXAMPLE_AUTH_KEY;
    if (!key) {
      const pair = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
      key = JSON.stringify({ kty, crv, x, y, d });
    }
    lines.push(`EXAMPLE_AUTH_KEY=${key}`);
    console.log(lines.join("\n"));
  '
