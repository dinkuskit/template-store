# DinkusKit Store Starter

| Folder | What it is |
| --- | --- |
| [`starter/`](starter/README.md) | The merchant's store: a whole Astro project of its own, with its own `package.json` and lockfile, that installs without this repository. Only this folder reaches a merchant |
| `apps/playground/` | The public demo, laid over `starter/` when it is built |
| `apps/proof/` | Development demonstrations with Inventory, laid over `starter/` the same way |
| `scripts/`, `tests/`, `bin/` | This repository's own tools and checks |

The neutral EmDash storefront starter paired with DinkusKit Commerce. Shipping
v1 uses authoritative Commerce prices and manual availability with Inventory off.
The current source pilot is not a released, installable v1 pair. See
[setup and exact pairing](docs/v1-setup.md) and [demo plan](docs/v1-demo-plan.md).

## Put a store live

```bash
pnpm run deploy
```

It puts the store on your own Cloudflare account (Workers Paid), saves what it
creates in `starter/wrangler.jsonc`, and shows you, only in your terminal, a one-time
link that makes the first admin account. See [deployment](starter/docs/DEPLOY.md).

Shoppers pay with your own Stripe or Authorize.net account: paste its keys on
**Store > Payment settings**. Checkout, payments and refunds never go through a
`dinkuskit.com` address. The store's own code carries the messages between
Commerce, Payments and Ship ([`@dinkuskit/host`](https://github.com/dinkuskit/host),
[how checkout works](docs/implementation/host-checkout.md)). Commerce, Payments
and Email come with the store, as the exact npm releases `starter/package.json` pins.
Checkout stays closed until your keys are saved; `/_emdash/api/dinkus/health`
says why.

Once your store is live, Cloudflare keeps the pages that are the same for every
shopper for up to two minutes and shows them without running the store. A new
price or a published page clears them. Carts, checkout and anyone signed in
always get a page of their own ([page caching](docs/implementation/page-caching.md)).

Org direction: [Vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
and [Roadmap](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md).

## Merchant catalog

EmDash **Products** now drives the real Shop on `/`: add a name, Save draft
first so SKU and Regular price appear in the Dinkus Commerce panel, then save
Regular and publish the product page to list it — a new page starts as a
draft and stays off the Shop until published — optionally save Sale, or
clear prices to hide it publicly while retaining it in admin. Published
products without a Regular price stay off the Shop. Canonical product details require a published
EmDash Product at `/products/<slug>`; Commerce-only items have no detail URL.
See [operator steps and upgrade boundaries](docs/implementation/commerce-catalog.md).
The default storefront has Inventory off. Existing seeded merchandise and
Inventory proof run only in the explicit development integration profile,
not as merchant products. Production readiness remains a release gate.

## Separate integration demonstrations

Run `DINKUS_STOREFRONT_PROFILE=proof pnpm exec astro dev --config apps/proof/astro.config.mjs` from the repository root to load the proof overlay and view the demonstrations (including `/proof`).
The default profile keeps them off the home and excludes connected fixture
products from collection and product routes. This remains a native source pilot.

The explicit development integration profile adds EmDash-managed merchandise entries and
collection navigation for tees, hoodies, and hats, with collection and individual product pages. The hero and product grid are
neutral; preview cards say they are not purchasable. Two connected styles carry
real availability in compact summaries below the grid; card availability links jump to those
summaries, while detail links open product pages, and technical facts remain available in expandable details. Other
styles are editorial previews. The underlying
availability vertical remains deliberately smaller than checkout:

```text
EmDash composition -> native EmDash Blocks
                    -> Commerce catalog + managed SKU
                    -> Inventory registration + stock truth
                    -> storefront availability
                    -> Commerce unmanaged catalog + manual availability
                    -> storefront sellability without quantity
```

The browser verifier observes an opening managed quantity of eight, applies a
real Inventory adjustment to five, then restores eight. It also observes the
unmanaged product default to In stock, then Out of stock, Available on
backorder, and back to In stock, with no quantity. Edit the hero in EmDash Pages → home, and edit names, collection names,
descriptions, and editorial images in Products. Connected status is reserved
for the exact seeded Everyday Tee and Canvas Cap entry IDs; all other entries
are non-purchasable previews.
The two connected Commerce identities, Regular/Sale prices, and availability are
owned by Commerce/Inventory, not by page content. Connected catalog cards and
product pages show Commerce prices only when Regular exists. The unpriced Commerce
draft stays off the public home; editorial preview entries remain explicitly
non-purchasable and have no invented prices. For these separate demo identities, merchant admin editing is not connected.
The persisted Manage Stock toggle is not claimed yet.

The seed also includes one EmDash section, Home opener (`home-opener`). It is a
copied composition of the existing page hero and fact rail. The public home page
stays the ordinary Pages `home` content and does not call `getSection()`. A shop
owner inserts the section with `/section`, then owns that copy.

## Upgrade an initialized local starter

The #34 URL contract deliberately breaks databases initialized with the old
`merchandise` collection. No template-store sites accept real orders, so there
is no live-store migration path to preserve. An old database fails closed: the
new `products` and `categories` routes have no records to publish, rather than
silently treating old records as canonical products or crashing.

For a local site, back up the database and use the easiest manual upgrade:
reseed or re-bootstrap the site from the current `starter/seed/seed.json`, then review
the new Products and Collections in EmDash. Preserve any copy you need by
exporting it first and re-entering it into the new schema; do not run an
automatic `merchandise` → `products` migration and do not use `update` to
replace edited content.

```bash
sqlite3 starter/.artifacts/dev/content.db ".backup starter/.artifacts/dev/pre-canonical-products-backup.db"
pnpm exec emdash seed --database=starter/.artifacts/dev/content.db --on-conflict=skip starter/seed/seed.json
```

If the old database cannot be reseeded cleanly, re-bootstrap a disposable
local site instead. Use the actual SQLite path if `DINKUS_TEMPLATE_DB_URL`
differs from the local default. This is an intentional source-pilot breaking
upgrade, not a production deploy or a data migration for live stores.

The same limit applies to the Home opener section. A database initialized before
that section was added does not gain it when the seed file changes, and a fresh
install verifier does not answer the upgrade. It is not a new collection. Stop
the server, back up the database, and run the schema upgrade **before** applying the seed. EmDash validates even skipped content against the installed product fields. Use `skip` so existing
page edits stay and the missing section is created:

```bash
sqlite3 starter/.artifacts/dev/content.db ".backup starter/.artifacts/dev/pre-home-opener-backup.db"
pnpm search:upgrade --database=.artifacts/dev/content.db
pnpm exec emdash seed --database=starter/.artifacts/dev/content.db --uploads-dir=starter/.artifacts/dev/uploads --on-conflict=skip starter/seed/seed.json
```

Restart and confirm Sections shows Home opener. `pnpm search:upgrade` enables FTS5 search on legacy `pages`, `products`, and `categories` collections without seeding synthetic demo products or overwriting merchant content and field search exclusions (`searchable = 0`). Do not use `update`.

A running store does the `pnpm search:upgrade` part itself: on the first request after a deploy it runs the storefront upgrades its database (D1 on Cloudflare, SQLite locally) has not recorded, the way EmDash runs its own migrations. A brand-new store waits until EmDash has seeded it, so it keeps the seed's schema as is. `pnpm search:upgrade` reruns every step on a local database, which also repairs one. See [Existing installations](docs/v1-setup.md#existing-installations).

Full storefront search leaves off-shop products out of the results. If they fill the first search page, the store checks one more page and offers **Next results** while more matches may remain. Shoppers can press Enter in the instant search to open these full results.

## Editorial query cards

A shop owner can add a versioned Query Card to Pages `layout` to list at most
24 published records from one collection. New published records appear on
reload; drafts stay off the page. It renders only title, text, image, and a safe
link. It adds no filters, pagination, price, stock, or cart controls. Existing
Dinkus Portable Text Query Cards continue rendering on unmigrated content. See
[the admin steps and proof](docs/implementation/upstream-blocks-transition.md).

## Theming

Storefront design tokens live inside `@layer base` in `starter/src/styles/tokens.css`
using CSS `light-dark()` with three built-in palette presets (`aizome`,
`forest`, and `cobalt`). Override tokens for your brand in the unlayered
`starter/src/styles/theme.css` stylesheet, which is imported after `tokens.css` so
merchant overrides win without `!important`. Browser tabs, the storefront
header, and the footer use your store name from EmDash Site Settings. If no name
is set, they use “DinkusKit Store Starter”.

## Development

Requires Node `24.22.0` or another compatible Node 24 release (`>=24.15.0`) and pnpm 11.

To move an existing Node 22 checkout, stop the dev server, switch to Node
24.22.0 (`nvm use` reads `.nvmrc`), run `corepack enable`, then reinstall so
native modules rebuild: `pnpm rebuild`, or `rm -rf node_modules && pnpm install
--frozen-lockfile`. A plain `pnpm install --frozen-lockfile` over the old
`node_modules` reports "Already up to date" and leaves better-sqlite3 built for
Node 22 (`NODE_MODULE_VERSION 127 ... requires 137`). The local database
(`starter/.artifacts/dev/content.db`, which also holds store settings) and uploads
(`starter/.artifacts/dev/uploads/`) are gitignored and open unchanged under Node 24,
with no migration or reseed.

```bash
pnpm install
pnpm verify
pnpm dev
```

Commerce runs one build here, the Registry (sandboxed) one (GrillTrack
`template-one-build-registry-20261031`). `pnpm dev`, `pnpm run deploy` and the
tests mount Commerce, Payments and Email from their npm packages through
EmDash's `sandboxed: [...]`; `astro dev` hands them to Miniflare. Nothing is
cloned or built for them. To update one, change its version in `package.json`
and `starter/package.json`, run `pnpm install` and `pnpm starter:lock`, and deploy again, never the Registry button in
the admin.

`pnpm dev` runs in `starter/`, and keeps the store in `starter/.artifacts/dev` between runs. Only
`pnpm dev:reset` deletes it. To relocate an existing checkout from the old root layout, back up both `.artifacts/dev` (database and uploads) and `.env` (including the existing `EMDASH_ENCRYPTION_KEY`, `EMDASH_SITE_URL`, and `DINKUS_EMAIL_FROM`) before starting the store, then move or copy them to `starter/.artifacts/dev` and `starter/.env` without generating a replacement `EMDASH_ENCRYPTION_KEY` (encrypted plugin settings in the moved database require the original key).

`starter/.env` may hold `DINKUS_STOREFRONT_PROFILE`, `EMDASH_SITE_URL` and
`DINKUS_EMAIL_FROM` beside `EMDASH_ENCRYPTION_KEY`. A value already set in the
shell wins, and `pnpm run deploy` takes these from `starter/wrangler.jsonc` instead.
`pnpm preview` serves the built store and reads `starter/.env` when it is there.
Set `EMDASH_SITE_URL` for a non-local address; a local preview uses
`http://localhost` when that setting is empty.

To work on Commerce itself, build it in its own checkout (`npm run build`) and
point the store at it:

```bash
DINKUS_PAIRED_COMMERCE_DIR=../../commerce pnpm dev
```

The path is read from `starter/`.

`DINKUS_PAIRED_PAYMENTS_DIR` does the same with a folder holding the plugin CLI's
build of Payments. `DINKUS_PAIRED_SHIP_DIR` adds such a build of Ship, which a
store otherwise installs from the Registry.
`pnpm verify:host-checkout` proves the whole checkout on the built Worker with
stand-ins for Stripe and Authorize.net.

For a local demo store, run:

```bash
pnpm dev:reset   # only for a new one: deletes starter/.artifacts/dev
pnpm dev:fresh
```

`dev:fresh` starts `astro dev --host localhost` on the proof storefront profile, which seeds the
demo catalog through Commerce's own routes on the first signed-in request: open
`/_emdash/admin` once and the shop fills. Use `http://localhost` (not `127.0.0.1`) so the
admin passkey can be created. It deletes nothing itself.
`DINKUS_CATALOG_PROFILE=native-development`, the retired native copy, is
refused.

### Disposable playground

The public playground is a separate Worker application with its own
`apps/playground/wrangler.playground.jsonc` (a store's own is `starter/wrangler.jsonc`):

```bash
pnpm prepare:sources
pnpm exec astro build --config apps/playground/astro.playground.config.mjs
pnpm exec wrangler dev --config dist/server/wrangler.json --upstream-protocol https
```

Visit `/playground`. EmDash creates an anonymous admin session backed by a
private Durable Object SQLite database, applies this repository's
`starter/seed/seed.json`, and expires the database after about one hour. Every
response is noindex.

Each visitor's store installs Commerce, Payments and Ship in-store under their
Registry ids, each at the release `package.json` `dinkuskit.playgroundPlugins`
pins. They are the last releases that pay through the hosted Payments service,
so the playground's checkout is not the store's. The first page view
seeds the demo catalog through Commerce's own routes and connects Commerce to
the playground's pretend DinkusKit.com, which needs the store on https; locally,
`--upstream-protocol https` gives the Worker the playground's https address.
Checkout stays unavailable unless it is configured as below.

The opt-in Stripe TEST sandbox checkout (`apps/playground/src/features/playground-checkout/`)
stays off unless `DINKUS_CHECKOUT_ENABLED="1"` and all of its env is
provisioned by infra outside the committed Wrangler config: `PAYMENTS_URL`,
`PAYMENTS_STORE_KEY` (secret), `PAYMENTS_STRIPE_ACCOUNT_ID`, the
`PLAYGROUND_CHECKOUT_LIMITER` binding, and `EMDASH_SITE_URL`. The last is the
canonical https origin of that deployment (for example
`https://playground.dinkuskit.com`, or `https://pr-N.playground.dinkuskit.com`
for a preview), not a secret. The server cart sends only this origin to
Commerce, so without a valid value the cart shows checkout as unavailable.
The `main` deploy passes `--keep-vars`, so these values, once set on the
`dinkuskit-template-playground` Worker, survive every deploy. `PAYMENTS_URL`
must be `https://payments.dinkuskit.com`, the Payments host Commerce may call.

A real-HTTP proof runs the built playground Worker under `wrangler dev`:
`pnpm verify:playground-http` (a paid TEST order against a local Payments
stand-in, visitor binding, restart, expiry, missing origin). It builds the
playground first; pass `--no-build` to the script to reuse a build. `pnpm verify:playground-cutover` builds the playground
from before Commerce's Registry build in a worktree, makes a visitor store on
it, and shows that store starting over on a fresh store under this build.

Before a public preview is enabled, infra-keeper must add a Cloudflare Rate
Limit bindings named `PLAYGROUND_CREATION_LIMITER` and
`PLAYGROUND_GLOBAL_LIMITER` to `apps/playground/wrangler.playground.jsonc` (per-IP and global
caps for `/_playground/init`). The project-owned hook in
`apps/playground/src/playground-middleware.ts` consumes both and returns a friendly 429.

GitHub Actions builds with `apps/playground/astro.playground.config.mjs`. On a PR it publishes
a Worker Preview named `pr-N`; Cloudflare serves it at the custom-domain URL
`https://pr-N.playground.dinkuskit.com`. The `Deploy playground` workflow
deploys `main` to the same separate Worker at `playground.dinkuskit.com`. It
runs every four hours, so several merges ship as one deploy, and skips a commit
that is already live; press its "Run workflow" on `main` to deploy straight
away. It only ships a commit whose `Store verification` passed on `main`, and
production deploys never overlap. Each deployment message records the
template-store SHA, the commit that last changed `starter/`, the store the playground is built on, and the playground's
Commerce commit. Preview responses send
`X-Robots-Tag: noindex, nofollow` as well as the HTML robots meta tag.

The only CI secret is `CLOUDFLARE_PLAYGROUND_API_TOKEN`. Ryan should create a
Cloudflare API token with exactly `Account > Workers Scripts > Edit`, limited
to account `cddb32366789cab1bdf4c25584dc1920`; it needs no Zone DNS, account
read, payment, coupon, or secret permissions. Cloudflare-side approval is
still required for the `playground.dinkuskit.com` custom domain, its
`pr-*.playground.dinkuskit.com` preview hostnames/wildcard DNS, and the two
rate-limit namespaces. Cloudflare manages the preview wildcard DNS and
certificate for the custom domain. This change intentionally performs no
deploy or resource creation.

CI always builds the playground in the secret-free `Playground build` job.
The preview publish and preview check run in CI's separate `Playground
deployment` job, and the `main` deploy runs in the `Deploy playground` workflow,
only when the repository variable `PLAYGROUND_DEPLOY_ENABLED` is `true`. Those
jobs use the GitHub environment `playground`, which must be the only place
`CLOUDFLARE_PLAYGROUND_API_TOKEN` is stored (never a repository secret). By the owner's decision the environment has no required reviewer, so
scheduled `main` deploys run and same-repository pull requests publish `pr-N`
previews without a click; closed same-repository pull requests delete their
preview; fork pull requests never run these jobs. Anyone who can
push a branch to this repository can therefore run code with the token, which
the owner accepted. Create the environment, move the token into it, and set the
variable after the one-time Cloudflare setup above
is approved. Wrangler deploys the build's generated
`dist/server/wrangler.json` (from `apps/playground/wrangler.playground.jsonc`, whose `main`
stays `apps/playground/src/playground-worker.ts` so the Astro build can resolve it).

Commerce, Payments, Email and Courier are exact npm versions, resolved through
their packages. Inventory, off in every store and no part of `starter/`, is still an exact Git pin resolved
through its source entry because it has no installable release yet. See
[`docs/implementation/managed-product-availability.md`](docs/implementation/managed-product-availability.md)
and
[`docs/implementation/unmanaged-product-sellability.md`](docs/implementation/unmanaged-product-sellability.md).

## The store a merchant gets

`pnpm starter:export` packs the files of `starter/` that a merchant gets, and no others, into
`runs/starter-artifact/starter.tar.gz` with a `manifest.json` beside it. The same commit gives the same bytes on the same
version of Node.
`pnpm starter:export --check` packs it twice and compares.

`pnpm scaffold:proof` unpacks that archive outside this repository with Git disabled and no GitHub token. It runs
`pnpm install --frozen-lockfile`, visits the shop, product and cart, runs the [store's own `pnpm verify`](starter/README.md#verify)
and checks deployment in dry-run mode. Root `pnpm verify` still runs the full maintainer suite.
The proof fails when the archive holds something that isn't the merchant's, is
missing a lockfile entry, or outgrows its budget (`scripts/lib/starter-budget.mjs`). CI requires it (`--release-gate`
runs the same npm-only frozen-lockfile proof).

EmDash distributes templates as Astro projects. The released starter command
will name an actual approved immutable TemplateStore artifact and its exact
Commerce pair; no floating repository scaffold is a release instruction. The
current source checkout is development-only. See [the pairing audit](docs/v1-pairing.md).

Part of [DinkusKit](https://github.com/dinkuskit). Under construction,
dogfooding in the open. MIT.
