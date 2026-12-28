# Merchant-Hosted Board, Scoped EmDash MCP, and Multi-Editor Reconnect

Answers two open questions from [`dinkuskit/.github/ROADMAP.md`](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md#decisions-still-to-make) on the real `starter/` Cloudflare Worker (`emdash@1.8.0`, `@emdash-cms/cloudflare@1.8.0`, `@dinkuskit/host@0.1.0`, Node `24.22.0`) alongside packed `0.1.0` `@dinkuskit/workspace`, `@dinkuskit/canvas`, and `@dinkuskit/pi` contracts.

## Tested versions

- `dinkuskit/template-store`: base `198e58317a565b88cc6fff20acc45fa01304f236`
- `@dinkuskit/host`: `0.1.0` (installed from npm in `starter/package.json`)
- `@dinkuskit/workspace`: `0.1.0` (`17d6f494153e9f008a10f9962e60d01fb60aa85c`, packed locally via `npm pack`)
- `@dinkuskit/canvas`: `0.1.0` (`73c36d0fdf41d285fe740647e7096a82e98d4ff1`, packed locally via `npm pack`)
- `@dinkuskit/pi`: `0.1.0` (`0bf12eca8bc8369c683aaeca321ddcb177c6bae3`, packed locally via `npm pack`, host contract only; no live model call)

`starter/package.json` and `starter/pnpm-lock.yaml` are intentionally unchanged while `@dinkuskit/workspace`, `@dinkuskit/canvas`, and `@dinkuskit/pi` `0.1.0` remain unpublished on npm.

## Q1: Can a Registry plugin open a merchant-hosted board through scoped EmDash OAuth and MCP?

**Yes, with `@dinkuskit/host` acting as the trusted host boundary.**

- In EmDash `1.8.0`, `/_emdash/api/mcp` serves only EmDash tools and plugins returned by `getEnabledPluginMcpTools()`, enforces bearer tokens tied to the store database, and grants access per plugin ID (`mcp:tools:<plugin-id>`) plus Editor+ role (`content:edit_any`, role `>= 40`).
- A sandboxed Registry plugin cannot call another plugin's private routes directly. `@dinkuskit/host` mounts two native host plugins (`dinkus-host-catalog` and `dinkus-host-orders`) via `dinkusMcp()` in `starter/astro.config.mjs`; both start **off** by default.
- Verified in `tests/unit/merchant-board-mcp.test.ts` and `scripts/verify-merchant-board.mjs` (real `workerd` + D1):
  - `starter/src/features/security/public-boundary.ts` blocks `/_emdash/api/mcp` when `DINKUS_EMDASH_ADMIN_ENABLED` is unset, admits literal paths only when enabled, and blocks percent-encoded aliases (`/%5femdash/api/mcp`) and path traversal.
  - Unauthenticated `POST /_emdash/api/mcp` returns `401`.
  - With both plugins off, `tools/list` returns zero `dinkus-host-*` tools.
  - Enabling only `dinkus-host-catalog` exposes catalog read tools while `dinkus-host-orders__dinkus_orders_list` fails closed.
  - Even after enabling `dinkus-host-orders`, a token scoped only to `mcp:tools:dinkus-host-catalog` fails closed on orders calls.
  - Order tool handlers reject unauthenticated (`401`) and viewer-role (`403`) callers and strip customer email, name, and shipping address fields.

## Q2: Can two people reconnect without overwriting each other's changes?

**Yes, with versioned placements, atomic draft commits, and per-request role checks.**

Verified in `scripts/verify-merchant-board.mjs` against real `workerd` + D1 and two Chromium contexts (desktop `1360x860` and mobile `390x844`, `hasTouch: true`):

- **Durable placements & cold restart:** `projectBoard` stores comparison snapshots and card coordinates in EmDash `_plugin_storage` inside D1. Disposing and reopening both `workerd` and the board owner/DB handle on the same persisted D1 file preserves the live storefront and card placements.
- **Conflict protection:** Desktop moves a card (`version: null` to a new revision). After cold restart of both Worker and board owner, mobile submits a stale move with `version: null`; `boardHost` / `projectBoard` reports `conflict: true`, which the host wrapper maps to HTTP `409`, preserving Desktop's coordinates (`x: 120, y: 80`).
- **Role revocation:** Demoting the mobile collaborator to role `10` in D1 causes the next mobile sync to return HTTP `403`, leaving the surviving desktop editor (`200`) and card state intact.
- **Unpublished draft separation:** Saving a previewed headline option via `canvas.save` runs an atomic D1 batch into `revisions`, `ec_pages`, and `_plugin_storage` (checking actor role and `disabled = 0`). `GET /` on the live Worker continues serving `"Live Starter Store"` while `canvas.open(savedDesign)` reads `"Handmade Goods Ready Now"`.
- **Workspace unlink safety:** Calling `workspace.remove(projectId, resource)` drops only the project reference; the underlying EmDash revision remains intact.
- **Native EmDash editing without Canvas or Pi:** Updating and publishing the `home` `store_hero` block through EmDash's authenticated `PUT /_emdash/api/content/pages/:id?locale=en` and `POST .../publish?locale=en` routes (same contract as `tests/e2e/native-edit.spec.ts`) renders immediately on `GET /` without Canvas or Pi mounted or a restart.
- **Egress record:** One run-wide `elsewhere` list spans every Worker generation and is asserted empty (`[]`) before `PASS`.
- **Mobile layout:** No horizontal overflow on `390x844`.

## Reproducing locally

```sh
DINKUS_WORKSPACE_DIR=/path/to/workspace \
DINKUS_CANVAS_DIR=/path/to/canvas \
DINKUS_PI_DIR=/path/to/pi \
node --no-warnings scripts/verify-merchant-board.mjs --out /tmp/merchant-board-proof
```

Each package also accepts `DINKUS_WORKSPACE_TARBALL`, `DINKUS_CANVAS_TARBALL`, or `DINKUS_PI_TARBALL`. Add `--no-build` to reuse an existing `starter/dist/server/wrangler.json`.

## Scope and limits

- This proof runs locally on `workerd` + D1 with zero live Cloudflare deployments, zero live OAuth consent UI walkthroughs, and zero outbound requests (`elsewhere: []`).
- The Pi comparison option is a labeled fixture wired through `@dinkuskit/pi/host` with no live model call or billing.
- The `verify-merchant-board.mjs` host wrapper uses a local SQLite adapter implementing Kysely's `executeAtomicBatch` contract against the persisted `workerd` D1 database file so `worker.dispose()` exercises a real cold compute restart.
- `boardHost` / `projectBoard` returns HTTP `200` with `{ conflict: true }` on stale card writes; the host HTTP wrapper translates `conflict: true` to HTTP `409`.
