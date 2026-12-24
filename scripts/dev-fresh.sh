#!/usr/bin/env bash
# The local demo store: astro dev on the proof storefront profile, which seeds the demo catalog on the first signed-in
# request, running the npm plugins every store runs. It keeps what is in .artifacts/dev; only `pnpm dev:reset` deletes
# that. DINKUS_PAIRED_COMMERCE_DIR points it at a Commerce checkout you are building instead of the pinned release.
set -euo pipefail

if [ "${DINKUS_CATALOG_PROFILE:-}" = "native-development" ]; then
  echo "dev:fresh: DINKUS_CATALOG_PROFILE=native-development is retired; the store runs Commerce's Registry build. Unset it." >&2
  exit 2
fi

port="${DINKUS_DEV_PORT:-4321}"
if [ -e .artifacts/dev/content.db ]; then
  echo "dev:fresh: opening the store already in .artifacts/dev. For a new one, stop this and run \`pnpm dev:reset\` first."
fi

export DINKUS_STOREFRONT_PROFILE="${DINKUS_STOREFRONT_PROFILE:-proof}"
export EMDASH_SITE_URL="${EMDASH_SITE_URL:-http://127.0.0.1:$port}"
exec pnpm exec astro dev --host 127.0.0.1 --port "$port"
