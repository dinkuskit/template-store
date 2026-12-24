# The Access bypass checklist, generated and checked

What a store's owner enters in Cloudflare is in [Deployment and Cloudflare Access](../../starter/docs/DEPLOY.md#rule).
This page is about the repository's tools that make that list and prove a live store keeps to it.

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
public. A workflow test keeps the tables under [Rule](../../starter/docs/DEPLOY.md#rule) the same as the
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
actual deployment-policy inputs: `starter/docs/DEPLOY.md`,
`starter/wrangler.jsonc` and `apps/playground/wrangler.playground.jsonc`. It rejects concrete named-plugin wildcard paths (for
example, a named plugin followed by `/*`); tests, proof, and source fixtures
are outside this audit scope.

After the installed-manifest policy has been reviewed, a separately
authorized operator may apply exact Access rules and run the production `bin/verify-site`
checks. No Access or deployment mutation is performed by this repository
change.
