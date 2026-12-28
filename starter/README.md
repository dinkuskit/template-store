# DinkusKit store

[EmDash](https://docs.emdashcms.com/) on Astro with DinkusKit Commerce, Payments and Email.

## Start

Use Node 24 (`.nvmrc`) and pnpm 11 (`packageManager`).

```bash
pnpm install --frozen-lockfile
pnpm exec emdash secrets generate --write .env   # new store only, if .env is absent
pnpm dev
```

Back up `EMDASH_ENCRYPTION_KEY` privately. It unlocks saved payment keys and logins. Never replace it or commit `.env`.

Open Astro's `localhost` URL and visit `/_emdash/admin`. Passkeys need `localhost`.
For sample products, use `pnpm dev:fresh` on a new store and open admin once.
**`pnpm dev:reset` deletes your local store in `.artifacts/dev`.**

## Verify

`pnpm verify` runs `pnpm typecheck`, `pnpm test` and `pnpm build`, stopping at the first failure.
Tests check product listings, separate carts and checkout in a temporary shop. No payments or deployment.

For GitHub pull request checks, optionally save `.github/workflows/verify.yml`. No store secrets required.

```yaml
name: Verify store
on: pull_request
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version-file: .nvmrc
      - uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1
      - run: pnpm install --frozen-lockfile
      - run: pnpm verify
```

## Sell a product

In **Products**, name the item and **Save draft** to reveal SKU and **Regular** price in Dinkus Commerce.
Set a Regular price and publish to list it at `/products/<slug>`. A lower **Sale** price shows a discount.
Drafts and unpriced items stay off the Shop.

Site Settings names the header, footer and tab. Edit pages in `src/pages` and shared
parts in `src/features`. Override fonts and colours in `src/styles/theme.css`, loaded after `src/styles/tokens.css`
and its aizome, forest and cobalt palettes.

## Go live

Preview with `pnpm run deploy --dry-run`, then use `pnpm run deploy` on Cloudflare Workers Paid. Keep the `run`.
Commit `wrangler.jsonc` with resource IDs. Use the private one-time terminal link for the first admin.
See [deployment](docs/DEPLOY.md).

Add Stripe or Authorize.net keys under **Store > Payment settings** to open checkout.
Check `/_emdash/api/dinkus/health` for blockers. Your store [handles payments directly](docs/self-hosting.md).
Cloudflare caches shared pages for up to two minutes. Price and publication changes clear them.
Carts, checkout and signed-in pages stay private.

## Maintenance

- `pnpm preview` serves the build with `.env`. Set `EMDASH_SITE_URL` outside localhost.
- `pnpm search:upgrade --database=<file>` reruns automatic upgrades.
- `pnpm run build:registry` targets [existing Worker resources](docs/registry-git-build.md).
- Shell values override `.env`. Deployment reads `DINKUS_STOREFRONT_PROFILE`, `EMDASH_SITE_URL` and
  `DINKUS_EMAIL_FROM` from `wrangler.jsonc`.
- Update built-in plugins in `package.json` instead of Registry. Run `pnpm install`, verify and redeploy.
  Try local builds via `DINKUS_PAIRED_COMMERCE_DIR=../commerce pnpm dev`, `DINKUS_PAIRED_PAYMENTS_DIR`
  or `DINKUS_PAIRED_SHIP_DIR`.

MIT.
