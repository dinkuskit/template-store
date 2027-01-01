# TemplateStore v1 setup and upgrades

Status: source-pilot preparation; the matching released pair is pending.

## For a shop owner

Use the approved TemplateStore release and its matching Commerce release together.
The final release instructions must identify both artifacts exactly. You should not
need to wire separate Inventory workers or repositories.

`pnpm run deploy` puts the store on your own Cloudflare account and shows you a
one-time link for the first admin account ([deployment](../starter/docs/DEPLOY.md)). Commerce,
Payments and Email are built in; paste your own Stripe or Authorize.net keys on
**Store > Payment settings**. They are pre-releases, pinned exactly in
`starter/package.json`. Until your keys are saved the shop works and checkout stays closed.

In EmDash setup, choose your site identity and administrator. Open Products, add
Name and SKU, then set Regular and publish the product page to list the
product. Do not leave the new page as a draft: drafts stay off the Shop, so
it appears only after it is published. A lower Sale displays a discount.
An unset Regular keeps the product in admin and hides it publicly; zero is a valid
free price. Reload Shop and open its product page. Commerce owns price and availability.
The current pin edits manual availability through an authenticated Commerce API;
a visual status control and disabled Manage stock / Coming soon must be proved
with the final Commerce artifact. These are current onboarding gaps.

Inventory is off for shipping v1. There is no quantity, stock ledger, Inventory
service, or provider setup to complete. Existing managed products stay managed
and fail closed without their provider; the template never converts their data.
Purchasing, orders, payment and shipping still wait for the release gates in
[v1-pairing.md](v1-pairing.md). A working catalog does not mean a working store.

Every store already runs without DinkusKit's own services: see
[self-hosting](../starter/docs/self-hosting.md).

## Current local developer pilot

Use this exact candidate source checkout, Node 24 and the checked-in pnpm lockfile:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by Astro and `/_emdash/admin`. `pnpm dev` mounts the npm
Commerce, Payments and Email that `package.json` pins, as a deployed store does
(template-one-build-registry-20261031), clones nothing, and keeps the store between
runs. The default storefront consumes Commerce's `catalog/public`; without a mounted
or installed Commerce, Shop fail-closes and invents no products.
The native copy's `DINKUS_CATALOG_PROFILE=native-development` is retired.
The default storefront does not bootstrap integration stock demonstrations.
Use the explicit integration profile only for development regression verification:

```sh
DINKUS_STOREFRONT_PROFILE=proof pnpm dev
```

This enables the demonstration presentation; proof mutations additionally require
the dedicated verifier's proof mode. `DINKUS_PROOF_MODE` alone does not select
the presentation profile.
`pnpm verify` must cover both default-profile and managed-development journeys.
Never expose proof mutation or dev authentication on a hosted demo.

## Existing installations

Back up the database and uploads before changing the pair. Keep the current data
paths and CMS content. Do not reapply seed with update, reset the database, convert
managed records, or copy demonstration products into persisted Commerce storage.
Ryan decided that the #34 schema change is an intentional breaking upgrade:
no template-store site accepts real orders, so there is no live-store migration
path to preserve. An initialized database that still has `merchandise` fails
closed under the new template: `products` and `categories` are absent, so no
canonical product pages are published and no old record is guessed or converted.
This is an explicit unavailable/empty catalog state, not a blank fallback or a
startup crash.

For a local site, export any copy worth keeping, back up the database and
uploads, then reseed or re-bootstrap from the current `starter/seed/seed.json`. Review
Products, Collections, and Pages after setup and re-enter retained editorial
copy in the new schema. Do not run an automatic `merchandise` → `products`
migration, use seed `update`, or claim this procedure preserves an initialized
site automatically. Existing sites accepting real orders do not exist.
Source-pilot proof covers EmDash 0.41.0 only; EmDash 1.0 and the final artifact
need a fresh clean-install and upgrade proof before release instructions exist.

Later additive schema changes apply themselves (GrillTrack
template-store-self-upgrade-20261028). On the first request after a deploy, a
store runs each storefront upgrade in
`starter/src/features/store-shell/storefront-upgrades.ts` that its database, D1 or
SQLite, has not recorded, after EmDash's own migrations, and records it in the
`dinkus:storefront-upgrades` option. It waits until EmDash has seeded the store
or the owner has set it up, so a brand-new store gets the seed's schema
untouched. Upgrade `011_product_media` adds an optional Media Library image.
It removes the old artwork field only if it still has a starter label and no
product, draft or revision has a saved value. Otherwise the string field stays
optional. Commerce pictures take precedence. Run upgrades
before any manual re-seed: EmDash validates even skipped content against the
installed fields. A failed upgrade never fails the request and is retried a
minute later.
`EMDASH_MIGRATIONS_MODE=manual` or `check` turns it off with EmDash's own
migrations. A template change to the schema in `starter/seed/seed.json` adds its step to
that list in the same change.

EmDash treats a template as a copied Astro project; its seed initializes a new
site and is not a deployed-site migration system. [Official theme contract](https://docs.emdashcms.com/themes/overview/).
