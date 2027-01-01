# AGENTS.md — DinkusKit Template Store

Neutral EmDash `1.8.0` storefront starter (`pnpm@11.9.0`, Node `24.22.0` per `.nvmrc`). Org rules, vision, and security live in [dinkuskit/.github](https://github.com/dinkuskit/.github) ([CONTRIBUTING](https://github.com/dinkuskit/.github/blob/main/CONTRIBUTING.md), [VISION](https://github.com/dinkuskit/.github/blob/main/VISION.md), [SECURITY](https://github.com/dinkuskit/.github/blob/main/SECURITY.md)); feature ownership lives in [FEATURE_MAP.md](FEATURE_MAP.md).

## Layout

- `starter/` is the merchant's store and all they ever get: a standalone project (own `package.json`, `pnpm-lock.yaml`, README, tests), outside this pnpm workspace. No playground, no repository tool, no `workspace:`, `github:` or `file:` dependency goes in it; keep its versions equal to the root's (`check-features.mjs` compares them) and run `pnpm starter:lock` after changing one.
- `apps/playground/` and `apps/proof/` are laid over `starter/` by `apps/overlay.mjs`: they add routes, public files and one middleware, and may replace only the files `STARTER_SLOTS` names.
- `@dinkuskit/host` is installed as a published npm package from [`dinkuskit/host`](https://github.com/dinkuskit/host). `scripts/`, `tests/` and `bin/` are repository tools.

## Boundary

- **Owns:** starter storefront (`starter/src/features/`), store wiring to **`@dinkuskit/host`** (published from [`dinkuskit/host`](https://github.com/dinkuskit/host): inter-plugin private-route transport, 4 read-only MCP tools on `/_emdash/api/mcp` — `dinkus-host-catalog`, `dinkus-host-orders`, off by default, zero PII — and `createStoreServices`, what each request runs on), and **`pnpm run deploy`** (`starter/scripts/deploy.mjs`: non-destructive `EMDASH_ENCRYPTION_KEY`, `DINKUS_BOOTSTRAP_TOKEN` first-admin gate, Registry-row guard, strips `.dev.vars` from `dist/`).
- **Registry plugins vs. host adapters:** DinkusKit product plugins (Commerce, Payments, Ship, Reviews) **must** run as sandboxed Registry builds (`sandboxed: [...]`, never native copies). Commerce, Payments, and Email are mounted by default on Node and Cloudflare from the exact npm versions pinned in `starter/package.json` (`starter/scripts/lib/store-plugins.mjs`, zero GitHub cloning for starter dev/build/deploy; `DINKUS_PAIRED_COMMERCE_DIR` overrides or `""` opts out). `@dinkuskit/host` and its two MCP adapters are Worker host code holding no store data (listed under `plugins` in `starter/astro.config.mjs` solely because EmDash `1.8.0` exposes plugin MCP tools only via `/_emdash/api/mcp`).
- **Zero `dinkuskit.com` in checkout:** shoppers pay directly with merchant Stripe/Authorize.net keys; `@dinkuskit/host` derives `host_proof_key` (HKDF from `EMDASH_ENCRYPTION_KEY`); only Commerce marks an order paid.
- **Playground pins:** `dinkuskit.playgroundPlugins` keeps independent stable release pins separate from the store's npm pins (`dinkuskit.sourcePins` is only for test stand-ins and playground source builds).
- **Non-goals:** does **not** own Commerce/Payments/Inventory domain rules; browser cart state is untrusted cache; never import SmokyClub data or secrets.

## Verify before pushing

- `bin/verify-web quick` (`pnpm run verify:quick`) — runs `astro check`, `store` Vitest project, all `tests/workflows/*.test.mjs`, `check-features.mjs`, `check-import-boundaries.mjs` (merchant code never imports an app, `scripts/` or `tests/`, the storefront in `starter/src/` has no JSX and never imports React, React DOM or `@cloudflare/kumo`, and an app replaces only the store files it may), `check-worktree-text.mjs`, `verify-media-mapping.mjs`, `git diff --check`.
- `bin/verify-web runtime` — runs the deploy workerd tests. `pnpm test` runs both Vitest projects (`store` and `runtime`).
- `bin/verify-web checks` — adds the Node build and preview crawl to quick. `bin/verify-web browser` runs only Playwright. Set `VERIFY_E2E_LANES=2` for two isolated local lanes in browser or full mode. An explicit CI shard takes precedence.
- `pnpm exec playwright test <spec> --project=chromium-desktop` — targeted browser check (add `--project=chromium-mobile` for UI/layout edits).
- `pnpm verify:host-checkout` — real workerd + D1 proof with Commerce, Payments, and Ship (required for checkout/host/Worker/public-boundary edits).
- `bin/verify-web full` (`pnpm verify`) — checks, runtime, and desktop + mobile Playwright (available on demand; sharded CI `Store verification` on the exact PR head SHA is the authoritative full browser matrix, so local `full` is no longer required before closeout on every slice).
- `pnpm run build:registry`, `pnpm run verify:access-routes`, `pnpm run verify:playground-config` — Registry/Access/Playground checks. `pnpm verify:playground-http` — the built playground Worker's checkout and tour (for playground edits).
- `pnpm scaffold:proof` — packs `starter/` as a merchant gets it, checks its contents and size budget (`scripts/lib/starter-budget.mjs`), then installs, builds, tests and shops in it outside this repository. Required in CI. `pnpm starter:export --check` checks only the archive.

## Hard traps

- **Deploy & CSP:** run `pnpm run deploy` (not `pnpm deploy`); commit resource IDs in `starter/wrangler.jsonc`, never secrets; keep `/checkout/pay` CSP tight and uncached — legacy `Accept Hosted` stays full-page with `frame-src 'none'` and single-origin `form-action`, while `AcceptUI.js` SAQ-A lightbox allows `script-src`/`connect-src`/`frame-src` only to the matching Authorize.net origin (`jstest.authorize.net` or `js.authorize.net`) with `form-action 'self'`; keep `/webhooks/payments/[provider]` rate-limited apart from shoppers; start/settle checkout only via `@dinkuskit/host`.
- **Merchant by default:** pages and features ask `storeServices.resolve(locals)` (`starter/src/features/store-host/services.ts`), never `locals.__playgroundDb`; only `apps/playground/src/playground-middleware.ts` may make a request a demo store, and what a demo adds goes through `apps/playground/src/features/playground/store-services.ts`.
- **Schedule & fail-closed catalog:** every-minute cron runs late payments, Ship, and Courier beside EmDash's schedule (one failure must not stop the next); without Commerce mounted (`DINKUS_PAIRED_COMMERCE_DIR=""`), catalog fail-closes.
- **Worktree hygiene & Node 24:** `scripts/check-worktree-text.mjs` fails on trailing whitespace or trailing blank lines; run `pnpm rebuild` if switching from Node 22; never commit `.env*`, secrets, or `runs/` media.

## Gates & links

- **Human gates:** never publish, run live `pnpm run deploy`, mutate production, change secrets/permissions, or merge without owner approval; exact-head **CI + Spark-2 OpenClaw + native ClawSweeper** proof required before merge.
- **Refs:** [Narrow WHAT / Unconstrained HOW](https://github.com/dinkuskit/.github/blob/main/CONTRIBUTING.md#narrow-what--unconstrained-how), [FEATURE_MAP.md](FEATURE_MAP.md), [starter/docs/DEPLOY.md](starter/docs/DEPLOY.md), [docs/implementation/host-checkout.md](docs/implementation/host-checkout.md), [dinkuskit/.github](https://github.com/dinkuskit/.github).
