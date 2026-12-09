#!/usr/bin/env bash
# Pack the built package as npm would publish it, install the tarball in a
# throwaway project with its peers (convex, react), and import every runtime
# export under plain Node ESM: an extensionless relative import, or a file
# missing from `files`, fails here as it would for an app.
#
#   bun run build && scripts/pack-check.sh
#
# `./test` is not imported: it exports the TypeScript source for a
# convex-test suite (run by Vitest), not a file Node loads. The
# `./_generated/component.js` export is types only.
set -euo pipefail

cd "$(dirname "$0")/.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

bun pm pack --destination "$tmp" --quiet >/dev/null
tarball="$(ls "$tmp"/*.tgz)"

convex_version="$(node -p 'require("./package.json").devDependencies.convex')"
react_version="$(node -p 'require("./package.json").devDependencies.react')"

mkdir "$tmp/app"
cd "$tmp/app"
echo '{ "name": "pack-check", "private": true, "type": "module" }' >package.json
bun add --silent "$tarball" "convex@$convex_version" "react@$react_version"

# @convex-dev/batch-worker 0.3.7 (under @convex-dev/workpool) imports
# "./logging" with no extension: the Convex CLI's bundler resolves it, Node
# doesn't. This hook resolves that one package's imports as the bundler
# would, so only this package's own files are held to Node's rules.
cat >hooks.mjs <<'HOOKS'
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      const upstream = context.parentURL?.includes(
        "/node_modules/@convex-dev/batch-worker/",
      );
      if (e.code !== "ERR_MODULE_NOT_FOUND" || !upstream) throw e;
      return next(`${specifier}.js`, context);
    }
  },
});
HOOKS

name="@sayedhfatimi/convex-objects"
for entry in "" /react; do
  node --import ./hooks.mjs --input-type=module -e "
    const m = await import('$name$entry');
    if (Object.keys(m).length === 0) throw new Error('$name$entry exports nothing');
    console.log('ok $name$entry:', Object.keys(m).join(', '));
  "
done

# A component definition only evaluates inside the Convex CLI's bundle
# (defineComponent throws elsewhere). Node resolves and links a module's
# whole import graph before it runs any of it, so reaching that throw means
# every import resolved.
for entry in /convex.config /convex.config.js; do
  node --import ./hooks.mjs --input-type=module -e "
    try {
      await import('$name$entry');
    } catch (e) {
      if (!String(e?.message).includes('only works in Convex runtime')) throw e;
    }
    console.log('ok $name$entry: resolved and linked');
  "
done
