# Deployment and Cloudflare Access

## `pnpm run deploy`

Puts your store live on your own Cloudflare account. Write `pnpm run deploy`: plain `pnpm deploy` is another pnpm command.

1. It needs the Workers Paid plan and a Cloudflare sign-in (`pnpm exec wrangler login`).
2. It creates the store's D1 database, R2 bucket and KV namespace once and writes them into the committed `wrangler.jsonc`.
   **Commit that file:** it is how the next deploy finds your store's data. It holds nothing secret.
3. It uploads `EMDASH_ENCRYPTION_KEY` from `.env` only when the Worker has none, and never replaces it. **Back that key
   up:** it opens your saved payment keys and logins.
4. On a store without an account it prints a one-time link, only in your terminal. Paste it into your browser's address
   bar to make the first admin account. Until then the Worker answers 403 for the admin, setup and sign-in addresses
   (`DINKUS_BOOTSTRAP_TOKEN`).
5. It builds Commerce, Payments and Email into the Worker from the npm versions `package.json` pins. A plugin built in
   must not also be installed from the Registry: the deploy stops and says which one to uninstall, keeping its data. The
   built-in one then uses that data, because it has the same id.

### Take payments

1. Commerce and Payments are already there. If you use Ship, install it in the admin.
2. On **Store > Payment settings**, paste your own Stripe key or Authorize.net keys. Payments sets up the provider's
   notices at `/webhooks/payments/stripe` or `/webhooks/payments/authorize-net` on your store.
3. Signed in, open `/_emdash/api/dinkus/health`. `checkoutOpen` should be `true`. If not, `banners` says what to fix.

Checkout, payments and refunds go straight to Stripe or Authorize.net. No `dinkuskit.com` address is involved. The Worker's
one-minute cron trigger finds a payment whose notice got lost and whose shopper never came back, so keep it.

**Before you deploy this version over a store that takes payments today**, let its open checkouts finish
([why](implementation/host-checkout.md#for-the-owner)). It runs pre-releases of Commerce and Payments.

### Other ways to build

[Registry builds from Git](implementation/registry-git-build.md) builds a Worker whose resources you made yourself
(`pnpm run build:registry`). Its generated config (`runs/registry/wrangler.jsonc`) keeps `workers_dev` and `preview_urls`
off and binds `LOADER` (`worker_loaders`), which runs the installed plugins in EmDash's sandbox and needs the Workers Paid
plan. The playground is a separate Worker (`astro.playground.config.mjs`, `wrangler.playground.jsonc`).

This repository does not change a store's live Cloudflare Access applications.

## Rule

**You need these rules only if you put Cloudflare Access in front of `/_emdash*`.** EmDash's own sign-in already lets
visitors reach the public addresses below, and keeps everything else for signed-in people. Access works before EmDash
does: it sends every visitor it doesn't know to its own login page (a `302`), including DinkusKit.com, a customer's mail
app and a shopper's browser. So each public address your store uses needs an Access application of its own, with a
**Bypass** policy.

If Access covers the whole hostname, the two payment notice addresses above need an exact `POST` bypass each as well, or
Stripe and Authorize.net can't reach the store.

### For checkout

Add these when checkout is on. With `PAYMENTS_UNAVAILABLE=1` (the shipping default) add none of them; `--checkout=off`
always gives `bypasses: []`.

| Plugin | Method | Exact path |
| --- | --- | --- |
| Commerce | `GET` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public` |
| Commerce | `GET` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public/item` |
| Commerce | `POST` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/cart` |
| Commerce | `POST` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/prepare` |
| Commerce | `GET` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/readiness` |
| Commerce | `POST` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/orders/lookup` |

The store's own pages ask Commerce inside the Worker, so shoppers can browse, pay and look up an order without these.
They let in callers from outside, such as a shopping agent following the store's `/agents.md`.

Commerce also declares `checkout/guest/start` public. The store's Worker refuses it, so it needs no bypass: checkout
starts only on `/checkout`.

### For a feature you use

Add one of these only if the last column is true for your store, whether checkout is on or off.

| For | Method | Path | Add it if |
| --- | --- | --- | --- |
| DinkusKit Ship | `GET` | `/_emdash/api/plugins/r_ehdlg5cxkb3ffqvr/store-proof` | You installed Ship. DinkusKit.com reads it when you press **Connect**, so Connect fails without it. |
| DinkusKit Email | `GET` | `/_emdash/api/plugins/r_u4r5iuhb2q7onxac/logo` | Your store emails show a logo. The customer's mail app loads it. |
| Uploaded pictures | `GET` | `/_emdash/api/media/file/*` | Your store shows pictures from the Media library. Product pages and feeds link to them here; the smaller sizes from `/_image` are outside `/_emdash`. |
| Instant search | `GET` | `/_emdash/api/search` | You want results to drop down while a shopper types. The `/search` page works without it. |

### DinkusKit Payments, and older releases

The Payments this store runs has no public plugin route, so it needs no bypass here. Its provider notices arrive at the
store's own `/webhooks/payments/` addresses. A store that runs an older release needs that release's extra route:

| Release | Method | Exact path | Why |
| --- | --- | --- | --- |
| Payments 0.6 | `GET` | `/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof` | DinkusKit.com reads it when you press **Connect**. |
| Commerce 0.9 | `GET` | `/_emdash/api/plugins/r_gshdrqaldna3r7sn/store-proof` | DinkusKit.com reads it when you press **Connect**. |

### Entering them in Cloudflare

- Make one Access application per path. Zero Trust's **Path** box puts in the first `/` itself, so paste the path without it.
- Access matches a path, not a method. The method above is what the address answers.
- A more specific path wins over a broader one, and a path with no rule of its own takes the rule of the path above it
  ([Cloudflare: application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)).
  So the `/_emdash/api/search` bypass also opens search's admin addresses under it at the edge. EmDash still asks for
  sign-in there. To keep them behind Access too, add an application for `/_emdash/api/search/*` with your usual policy.
- Never bypass a whole plugin: no trailing wildcard under the plugins prefix, and none under a single named plugin. That
  would open its admin routes at the edge.
- Keep everything else behind Access: `/_emdash/admin`, sign-in and setup, content, schema, settings, and
  `/_emdash/api/dinkus/health`, which only an Administrator may read.

## Generating the exact bypass checklist

```sh
pnpm access:bypasses   # the whole list above, from the plugins themselves
# Checkout off: zero checkout bypasses.
node scripts/verify-access-routes.mjs --checkout=off
# Checkout on, from installed-artifact route manifests (deterministic, sorted):
node scripts/verify-access-routes.mjs --checkout=on \
  --commerce-manifest=path/to/commerce-route-manifest.json \
  --payments-manifest=path/to/payments-route-manifest.json
```

`pnpm access:bypasses` reads Commerce, Payments and Email from the installed npm packages. A store doesn't come with
Ship, so its routes are read from the Registry release `package.json` pins, which the command packs first. In the JSON,
`bypasses` holds the checkout routes and `conditional` the ones for a feature you use. If Ship's release has not been
packed, the output says so and `--check` fails.

Each manifest route is `{ "path", "public", "method" | "methods", "surface",
"auth" }`. The shared policy in `scripts/lib/access-policy.mjs` treats
manifest input as untrusted: only `public: true` routes with one exact
literal path and explicit methods become bypasses. Wildcards, placeholders,
plugin-wide paths and routes with an `admin` path segment are refused and
fail `--check`; routes without a public/admin declaration are never emitted.

`--commerce-manifest` is deployment authority only when the file is the
installed artifact's `dinkus-commerce/route-manifest@1` document and it
matches that artifact byte for byte: `plugin` is `dinkus-commerce`,
`artifact.package` is `@dinkuskit/commerce`, `artifact.version` is the
store's pinned release, and `artifact.sha256` / `artifact.bytes` match the
installed `backend.js`. A hand-written, empty (`{"routes":[]}`), stale, or
unbound file stays `authority.deploymentReady: false` and fails `--check`.
The manifest's paths use the package slug; a bound manifest is emitted under
the installed Registry runtime id.

## Proving a deployed store with `verify-site`

After a separately authorized operator applies the exact Access rules, prove
the live store holds the line (read-only; this changes nothing in
Cloudflare):

```sh
node scripts/verify-access-routes.mjs --checkout=on \
  --commerce-manifest=path/to/commerce-route-manifest.json \
  --payments-manifest=path/to/payments-route-manifest.json > /tmp/access-policy.json
bin/verify-site https://example.com --check-access --access-bypasses=/tmp/access-policy.json
# Checkout off (zero bypasses): bin/verify-site https://example.com --check-access
```

The sitemap check compares each listed URL with the response at that exact
URL. Linked product views such as older review pages are still checked for
Product structured data, but cannot replace the sitemap-listed response.

Run it after EmDash's **Settings > General > Go live**. A new store starts in
staging, where every page asks search engines to stay away, so `verify-site`
reports the products and categories its sitemap lists as noindex failures.

With `--check-access`, `verify-site` probes `/_emdash/api/plugins/__probe__`,
pinned Commerce and Payments admin routes, and every installed or policy plugin
route that is not an allowlisted exact public path (Ship's and Email's private routes included), including when checkout is
off and the bypass list is empty. A bypass of a plugin-wide prefix therefore
fails even if the sentinel path stays protected. Protected probes must be
Access-protected (`302` to `https://*.cloudflareaccess.com` or a Cloudflare
Access `403` proven by Access headers or a Cloudflare Access HTML block page; a
bare or Worker JSON `403` fails closed), and allowlisted public routes must
reach the Worker without `5xx` edge/server errors. The routes in `conditional`
are not checked either way, since a store may rightly leave each out. Policies with
`deploymentReady: false` are refused before any request. Without
`--check-access` the check is `SKIP`, so loopback preview runs stay valid.

Policy paths must be canonical root-relative paths on the verifier origin.
`https://` paths, protocol-relative paths, `..` segments, queries, and
fragments are rejected before any request. `DELETE`, `PUT`, and `PATCH` are
refused. A route declared as `POST` is probed with `GET`, so the verifier
stays read-only.

## The built-in Commerce

```sh
pnpm verify:access-routes
node scripts/verify-access-routes.mjs --format=markdown
```

Without `--commerce-manifest` the checker reads the route manifest of the
installed `@dinkuskit/commerce` package, which is the Commerce a deployed store
runs, and binds it to that package's version, bytes and digest. It reports
`authority.kind: "installed-manifest"`. A store that installs another Commerce
from the Registry needs that one's manifest instead.

The script fails if the package declares a route without saying whether it is
public. A workflow test keeps the tables under [Rule](#rule) the same as the
script's list.

Payments publishes no public plugin route. Its provider notices arrive at the
store's own `/webhooks/payments/stripe` and `/webhooks/payments/authorize-net`,
outside `/_emdash`. A route manifest for them can go through the same checker:

```sh
node scripts/verify-access-routes.mjs \
  --payments-manifest=path/to/payments-route-manifest.json \
  --format=markdown
```

Each manifest route is
`{ "path", "public", "method" | "methods", "surface": "registry" | "hosted", "auth" }`.
The checker treats the manifest as untrusted: a public route becomes a bypass
only when its path is one exact literal path (no `*`, `{...}`, `<...>`, query or
trailing slash), it names explicit HTTP methods, a `registry` route sits under
one named plugin, and a public Payments route belongs to Payments.
Hosted Payments routes are limited to those two addresses and to the hosted
service's `/webhooks/stripe` and `/webhooks/authorize-net/<site-id>`. Every
public Payments route must declare exactly `auth: "provider-signature"`, except
the read-only `GET` `store-proof` of Payments 0.6.
Anything else is listed as refused and fails `--check`.

### Previewing a Commerce checkout (not deployment authority)

`ACCESS_ROUTES_COMMERCE_ROOT` names a Commerce source checkout to preview
instead. The output says `authority.kind: "source-pin"` and
`authority.deploymentReady: false`, and must not be applied as live Access rules.

Its route ids and declarations are read with the pinned TypeScript
parser, not regular expressions or source evaluation. The supported subset is
the top-level `plugin` object default-exported from `src/plugin.ts`, with
identifier or quoted route keys, computed keys from named imported string
constants, explicit named `.js` to `.ts` re-exports, direct `pluginRoute({ ... })`
metadata imported through `pluginRoute` from `emdash/plugin`, and the bounded
`guestRoute(handler)` wrapper that directly returns literal `public` and
`methods` metadata (currently `true` and `["POST"]` in the pinned source). A plain static route
object without `public` remains undeclared (as with Commerce `admin`).

Spreads, dynamic or ambiguous keys, non-literal `public`/`methods`, unsupported
wrappers, alternate binding forms, and route shapes outside that subset are
reported as unsupported declarations and fail `--check`; they are never
emitted as Access bypasses. The parser ignores comments and nested handler
content, and never executes source or implements general JavaScript semantics.
Ambiguous or unsupported bindings fail closed rather than letting an unrelated
module determine the emitted path.

`verify:access-routes` fails closed when the package has no route manifest, or
one that does not match its bytes. The policy checker audits only the
actual deployment-policy inputs: `docs/DEPLOY.md`,
`wrangler.jsonc` and `wrangler.playground.jsonc`. It rejects concrete named-plugin wildcard paths (for
example, a named plugin followed by `/*`); tests, proof, and source fixtures
are outside this audit scope.

After the installed-manifest policy has been reviewed, a separately
authorized operator may apply exact Access rules and run the production `bin/verify-site`
checks. No Access or deployment mutation is performed by this repository
change.
