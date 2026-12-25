# Registry builds from Git: what the repository checks

The owner's page is [Registry builds from Git](../../starter/docs/registry-git-build.md). This one holds what only this
repository runs or needs.

## Credential-free CI compilation

The `Registry build` CI job runs the actual `pnpm run build:registry` command
with synthetic non-secret resource identities, then inspects the adapter's
emitted `dist/server/wrangler.json` for `LOADER`, the `EMAIL` binding and sender
address, the bundled guarded sender, the shipping catalog and proof
mode off. The aggregate `Store verification` check requires this job as well as
the desktop and phone checks. This covers the Cloudflare compilation path that
the Node-adapter browser jobs do not exercise.

The job has no deployment credentials and never provisions, deploys or installs
plugins. It is not a real Workers Builds run, a resource-permission check or
installed-store proof. The live Workers Builds acceptance in #203 and its
separate deployment gate remain unchanged.

Configuration follows the installed EmDash 1.2.0 / Cloudflare adapter and
Wrangler 4.145.0 schemas. Cloudflare's [Workers Builds settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)
describe build/deploy commands and the separation of build and runtime variables.

## Registry sandbox request budget

The Registry Cloudflare profile uses the stock EmDash Cloudflare runner with a
32-subrequest limit for every installed sandbox plugin. A catalog admin write
followed by its list render needs 19 bridge calls; the observed choice-edit flow
needs 31. The default limit of 10 can allow a write to persist before its response
render fails. This cap supports those measured flows, not arbitrary catalog size.

The wrapper changes only `limits.subrequests`. The stock 50ms CPU and 30-second
wall-time defaults, capability checks, blocked direct outbound access, storage
and callbacks remain intact. Node and other Cloudflare profiles keep their
existing runners. A reported failure after a write is not proof of rollback;
inspect and reuse the persisted record before retrying creation.

## Server cart public dispatch

The cart pages and forms (`/cart`, `/cart/add`, `/cart/change`, `/cart.js`,
`/cart/update.js`) call Commerce's `checkout/guest/prepare` and `cart` routes
in-process through the
public-only EmDash dispatcher from request locals (`starter/src/features/guest-cart/server-cart.ts`).
They preserve the installed guest-route admission gate and send only the
configured store origin, the cart key from the HttpOnly `dk_cart` cookie, and
fixed content type and accept headers; no browser cookie or authorization
header is forwarded. Form posts must come from the store's own origin. There is
no HTTP self-fetch, private handler, or native Commerce fallback; missing
locals or dispatcher admission shows the cart as unavailable. The browser-facing
`/api/checkout/status` route is gone.

Checkout itself (`POST /checkout`, `/checkout/pay`, `/checkout/success` and the
provider notices at `/webhooks/payments/`) goes through `@dinkuskit/host`, which
calls the plugins' private routes with nobody signed in
([checkout through the host](host-checkout.md)). The Worker needs its one-minute
cron trigger and `EMDASH_ENCRYPTION_KEY`; the generated config has the first, and
the second is a runtime secret as above. Commerce's public `checkout/guest/start`
is refused.

## Commerce profile fixtures

Catalog and item reads, readiness admission and the cart all use that selection.
Only its exact guest prepare and cart POST paths pass the storefront boundary;
private adjacent routes retain their
existing admin protection. The source Access preview uses the same profile:
`DINKUS_COMMERCE_PROFILE=beta node scripts/verify-access-routes.mjs --check`.
Its AST extraction remains strict about public metadata and methods. Preview
output is source evidence, **not an installed artifact or authority to apply
Access changes**. The Access owner must match the installed package's exact
route manifest and bytes before applying any exception.

The beta manifest fixture is the qualified `0.3.0-beta.0` candidate manifest,
SHA256 `86cbba303b8780f7a1dfc74dfa7af3404215975f89a98aa4403596992de16e5e`.
It establishes the consumer route contract, not publication, a fresh hosted
installation, successful service authentication, or a completed checkout.
