# Registry builds from Git

Most stores need none of this: `pnpm run deploy` makes the resources, builds and
deploys from the committed `wrangler.jsonc` ([deployment](../DEPLOY.md)). Use
this page for a Worker that Cloudflare builds from Git, with resources you made
yourself.

Use a dedicated Worker for this branch. `pnpm run build:registry` writes its own
ignored config and never reads `wrangler.jsonc`; a Cloudflare build of
`astro.config.mjs` refuses to start unless `DINKUS_WRANGLER_CONFIG` names one.
The playground is a separate Worker built from `astro.playground.config.mjs`.
Keep automatic builds disabled until the target resources, build inputs and
commands are configured.

## Cloudflare Workers Builds settings

- Root directory: repository root.
- Production branch: the explicitly selected test-store branch, on its own Worker.
- Build command: `pnpm install --frozen-lockfile && pnpm run build:registry`.
- Deploy command: `pnpm exec wrangler deploy --config dist/server/wrangler.json`.
- Disable builds for other branches. Do not enable preview URLs or use a
  production store's Worker for this test branch.
- Use Node 24.22.0 and pnpm 11.9.0, matching `.nvmrc` and `packageManager`.

Do not assume a Git setup form selects the intended branch. In Workers Builds,
`WORKERS_CI_BRANCH` must match `DINKUS_EXPECTED_BRANCH`, and
`CLOUDFLARE_ACCOUNT_ID` must exactly match `DINKUS_EXPECTED_ACCOUNT_ID`.
The project-root Git checkout is source authority: actual `HEAD` must match the
reviewed full `DINKUS_EXPECTED_COMMIT`, resolve to a committed tree, and have no
tracked staged or working changes. Missing Git, an incorrect repository root,
unverifiable identity or dirty tracked source refuses before configuration or
application build. Detached checkouts are supported; generated untracked or
ignored output does not change the tracked-source requirement.

`WORKERS_CI_COMMIT_SHA` is observational metadata, not source admission. A real
provider build supplied a short stamp that differed from its correct Git HEAD.
The command never rewrites or unsets this value: the safe source receipt reports
only its length and whether it matches the verified checkout. A missing or
mismatched stamp produces a bounded warning, while the actual Git source, branch
and account checks remain mandatory. Raw stamps and Git error details are not
printed. A subsequent source change deliberately fails until the expected full
SHA is updated after review. Local builds outside Workers CI retain their
existing behavior and do not acquire a new Git requirement.

`build:registry` fetches no plugin source: it validates the inputs
below, writes ignored `runs/registry/wrangler.jsonc`, and builds with that exact
config. It forces the shipping profile, Inventory/proof mode off, LOADER on,
and a shared build/runtime site origin. Missing inputs fail before a build;
there is no fallback config. The command does not provision,
deploy, install plugins, or contact a credential manager.

Cloudflare build variables are distinct from runtime variables. These
non-secret inputs are serialized into the generated deployment config:

| Build variable | Required value |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Exact target account's 32-character hexadecimal ID |
| `DINKUS_WORKER_NAME` | Dedicated Worker name, matching the connected Worker |
| `DINKUS_D1_DATABASE_NAME` | Dedicated precreated D1 database name |
| `DINKUS_D1_DATABASE_ID` | That D1 database's UUID |
| `DINKUS_R2_BUCKET_NAME` | Dedicated precreated R2 bucket name |
| `DINKUS_SESSION_KV_ID` | Dedicated precreated KV namespace's 32-character hexadecimal ID |
| `DINKUS_RATE_LIMIT_NAMESPACE_ID` | Dedicated numeric rate-limit namespace ID |
| `EMDASH_SITE_URL` | Exact HTTPS origin, without path, query, fragment or credentials |
| `DINKUS_EMDASH_ADMIN_ENABLED` | Optional: defaults to `0`; only set `1` after the outer admin/setup guard is verified |
| `DINKUS_EMAIL_FROM` | Optional: the store's sender address, default `orders@<EMDASH_SITE_URL host>`; its domain must be onboarded for Cloudflare Email Sending |
| `DINKUS_EXPECTED_BRANCH` | Required on Workers Builds: exact intended branch |
| `DINKUS_EXPECTED_COMMIT` | Required on Workers Builds: reviewed full 40-character source SHA |
| `DINKUS_EXPECTED_ACCOUNT_ID` | Required on Workers Builds: exact intended account ID, matching `CLOUDFLARE_ACCOUNT_ID` |

Keep real account/resource identifiers in private build settings. Do not add
secret values to these inputs. In particular, `EMDASH_ENCRYPTION_KEY` belongs in
the Worker's runtime secret settings through the approved secret process; it
is required for Commerce/Payments secret settings and for saving an SMTP login
in Settings > Email, but is never emitted by this generator. Generate it once
per store with `npx emdash secrets generate`, keep a backup, and never replace
it on a store that has saved settings.

## Store email

A Registry store sends its own email (GrillTrack `store-email-sender-20261122`).
The generated config binds `send_email` as `EMAIL`, and the build adds EmDash's
Cloudflare Email Sending provider, `cloudflare-email`, sending from
`DINKUS_EMAIL_FROM`. EmDash picks it on its own as the only automatic sender, so
order emails, shipping emails, review emails and sign-in links work from the
first deploy once the sender's domain is onboarded in the Cloudflare dashboard
(Email Sending > Onboard, which adds the DNS records). Sending to customers
needs the Workers Paid plan.

Cloudflare allows transactional email only. While `cloudflare-email` is the
picked sender, the template refuses the abandoned cart email, which is
marketing: any email whose text or HTML carries the cart link's stop link
(`/cart/c/…stop=1`) fails with an error starting `MARKETING_BLOCKED: `, which
the sending plugin records. The owner switches to EmDash's built-in SMTP sender
in Settings > Email, on EmDash's own unchanged screen; the SMTP login is
encrypted with `EMDASH_ENCRYPTION_KEY`, and with SMTP picked cart emails go
out. The guard moves to EmDash's own transactional or marketing label once
EmDash has one.

A store that already picked SMTP before this sender arrived keeps it: EmDash
only picks `cloudflare-email` on its own when no sender is saved. The saved
host, user and encrypted password carry over, and cart emails keep going out
through SMTP (`tests/workflows/store-email-upgrade.test.mjs`).

## Resource and activation order

1. Verify the exact account, paid Worker Loader entitlement and collisions.
2. Create dedicated D1, R2 and KV resources; record their identities for cleanup.
   Supply actual IDs so deployment cannot silently provision or reuse storage.
3. Configure the build settings above with admin disabled and no hostname route.
4. Inspect the selected build and run its dry-run before activating it. The
   generated Worker includes DB, MEDIA, SESSION, LOADER, RATE_LIMITER, EMAIL, ASSETS,
   the adapter's IMAGES binding, PluginBridge and the minutely scheduler.
5. Protect admin/setup on the intended hostname before routing traffic and
   enabling admin. Workers.dev and preview URLs remain disabled.
6. On a new store with EmDash's own passkey sign-in, the Worker refuses the admin
   and setup until it has a `DINKUS_BOOTSTRAP_TOKEN` runtime secret of at least 32
   characters (use 64 random hexadecimal ones). Set it through the approved secret
   process, then paste `https://<store>/_emdash/admin?setup=<token>` into a browser's
   address bar and make the admin account within the hour. Once the store has a user
   the token does nothing and can be deleted. Stores that already have a user, and
   stores with Cloudflare Access authentication, need no token.
7. Use normal EmDash authentication, then install the actual signed Registry
   plugins. Check installed identities and manifests before adding exact public
   endpoint exceptions. Never use a broad plugin/API bypass.

GitHub App installation is repository access, not proof that the Cloudflare
build deployment identity has the required D1/R2/KV/Workers permissions. Any
new token, permission or account prompt retains the owner's gate.

## Command contract

`node scripts/build-registry.mjs --dry-run --json` validates without writing or
building. `--config-only --json` writes only the ignored configuration. With no
mode flag it writes and builds. `--help` always succeeds. Unknown or conflicting
flags and invalid inputs exit 2; build failures retain the build's nonzero exit.
JSON mode emits only the receipt on stdout and routes build diagnostics to
stderr. No interactive prompts or remote mutations are implemented.

After building, use `pnpm exec wrangler deploy --dry-run --config
dist/server/wrangler.json` for a credential-free bundle check. A build or dry-run
does not establish deployment, Registry installation, or a successful payment.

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


## Opt-in Cloudflare Access authentication

Only the generated Registry configuration supports this opt-in. Set build
variables `DINKUS_REGISTRY_ACCESS_ENABLED=1` and
`DINKUS_REGISTRY_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com`. The generated
config carries that selection into the build and runtime; Node builds keep
their existing authentication. Leave the flag unset
or `0` to retain passkeys.

Provision `CF_ACCESS_AUDIENCE` as a runtime secret using the approved process.
Its value is never needed by this generator or serialized into the config.
Retain the existing `EMDASH_ENCRYPTION_KEY`, storage bindings and test hostname
on redeploy; do not recreate resources or keys. Keep the existing hostname
mapping and verified Access app/policy when deploying the updated bundle.

The version-matched `access()` adapter verifies JWT signature, issuer and
application audience, then fetches the Access email identity. EmDash 1.2.0 does
not map service-token `common_name` identities to users. A service token that
passes the outer guard is not proof of an authenticated EmDash user.

Keep the outer Access application restricted to the intended bootstrap email
until its first login is proved. EmDash promotes the **first stored user** to
Admin regardless of the adapter default. Subsequent users receive Subscriber
(role 10); role and name synchronization are disabled. Existing users retain
their roles and disabled-user checks. This is not an email-to-Admin mapping.
After login, verify the exact email and role through the authenticated admin
user interface before any privileged action.

A half-finished passkey wizard does not prove a user exists. In external mode,
complete the supported site setup if still requested; that marks setup complete,
then the first authenticated admin request provisions the user. Do not insert
user/options rows or inject sessions to skip this flow.

EmDash checks public Registry route metadata before demanding external auth.
Outer Access still covers those paths unless a separately reviewed exact-path
exception exists. Verify the installed plugin ID and declared public routes
before changing that policy; never add a wildcard bypass. Test anonymous admin
denial, authorized email/role, and intended public catalog behavior separately.
The full list, for Commerce, Payments, Ship, Email, media and search, is in
[Deployment and Cloudflare Access](../DEPLOY.md#rule).

Sources: [EmDash authentication](https://docs.emdashcms.com/guides/authentication/)
and the resolved 1.2.0 `@emdash-cms/cloudflare/src/auth/cloudflare-access.ts`,
`emdash/src/astro/middleware/auth.ts`, `setup.ts`, and setup API routes.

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
public-only EmDash dispatcher from request locals (`src/features/guest-cart/server-cart.ts`).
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

## Commerce runtime profile

`DINKUS_COMMERCE_PROFILE` is a trusted **build** input: omitted or `stable`
selects `dinkus-commerce` (`r_gshdrqaldna3r7sn`); `beta` selects
`dinkus-commerce-beta` (`r_fjzjvld3ssb4j63o`). Other values fail the build.
`build:registry` records the validated profile in the generated config and passes
it to Astro, which bakes one selection into both server and browser bundles.
Changing a runtime variable alone cannot switch the bundled catalog or checkout.
Keep the selected package installed in the same site's original namespace; a
missing or mismatched installation fails closed. There is no runtime-ID, URL,
query, or browser-storage selector and no cross-profile fallback.

`@dinkuskit/host` knows the stable package only, so a `beta` store can't take
payments: its checkout stays closed.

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
