#!/usr/bin/env bash
# Build the web app for a device (handheld ground unit, offline desktop) and
# assemble it into one folder to copy over: frontend/.next-edge/standalone.
#
# On the device, inside that folder (Node 20.9 or newer):
#   HOSTNAME=127.0.0.1 PORT=3000 node server.js
#
# The page finds the backend at http://localhost:8001 on its own (see
# src/lib/server-url.ts), so the build carries no address.
set -euo pipefail
cd "$(dirname "$0")/.."

# Map keys for the 3D view. Browser keys, baked into the bundle like the
# cloud build's. Only these two names are read from EDGE_ENV_FILE (for
# example the cloud frontend's .env.local); nothing else in that file is
# copied, and no value is printed.
if [ -n "${EDGE_ENV_FILE:-}" ]; then
  for name in NEXT_PUBLIC_CESIUM_ION_TOKEN NEXT_PUBLIC_GOOGLE_MAPS_API_KEY; do
    line=$(grep -E "^${name}=" "$EDGE_ENV_FILE" | tail -1 || true)
    if [ -n "$line" ]; then
      value=${line#*=}; value=${value%\"}; value=${value#\"}; value=${value%\'}; value=${value#\'}
      export "${name}=${value}"; echo "map key: ${name} set"
    fi
  done
fi

node scripts/copy-cesium.mjs            # 3D map files into public/cesium
rm -rf .next-edge
HYRAK_BUILD=edge npx next build

out=.next-edge/standalone
cp -r .next-edge/static "$out/.next-edge/static"
cp -r public "$out/public"
echo "Ready: $(du -sh "$out" | cut -f1) in frontend/$out"
