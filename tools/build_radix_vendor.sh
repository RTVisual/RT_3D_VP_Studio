#!/usr/bin/env bash
# Rebuilds vendor_modules/radix-86e8b40/ (Gaussian splats on the WebGPU renderer) from the pinned Radix commit.
# npm's @sparkjsdev/radix 0.0.1 can't be used: it passes a dispatch size to renderer.compute() for nodes made with
# compute(count), which three r187 rejects. Needs Node 22+ and network access. Install scripts are not run.
set -euo pipefail
COMMIT=86e8b401aa1347c0f713ace993b1a5197f31d84e
DST="$(cd "$(dirname "$0")/.." && pwd)/vendor_modules/radix-86e8b40"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -sL "https://codeload.github.com/sparkjsdev/radix/tar.gz/$COMMIT" | tar xz -C "$TMP"
cd "$TMP/radix-$COMMIT"
npm ci --ignore-scripts --no-audit --no-fund
node scripts/build-lib.mjs --lib-only
cp dist/radix.module.js dist/THIRD_PARTY_NOTICES.txt LICENSE "$DST/"
cd "$DST" && sha256sum radix.module.js LICENSE THIRD_PARTY_NOTICES.txt
echo "Compare the hashes with $DST/MANIFEST.json (esbuild output can differ between esbuild versions)."
