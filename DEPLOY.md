# Deployment and Cloudflare Access

> **The demo Worker is retired.** `dinkuskit-template-demo` (demo.dinkuskit.com) was retired on 18 Oct 2026 ([dinkuskit/dinkuskit#51](https://github.com/dinkuskit/dinkuskit/pull/51); GrillTrack `hosted-demo-retired-20261031`). The public store is the playground (`astro.playground.config.mjs`, `wrangler.playground.jsonc`) and the live test store is beta.sm0ky.dev, built by `pnpm build:registry`. The demo Worker's `wrangler.jsonc`, `scripts/build-demo.mjs` and `pnpm build` are removed; the repository has no default Wrangler config, and a Cloudflare build of `astro.config.mjs` refuses to run unless `DINKUS_WRANGLER_CONFIG` names one (`pnpm build:registry` writes it).

This repository does not change a store's live Cloudflare Access applications.

A Registry store's generated config (`runs/registry/wrangler.jsonc`, [Registry builds from Git](docs/implementation/registry-git-build.md)) keeps Workers.dev and preview URLs disabled (`workers_dev: false`, `preview_urls: false`) and binds `LOADER` (`worker_loaders`), which runs the installed Commerce in EmDash's sandbox and which the Workers paid plan provides.

## Rule

1. With `PAYMENTS_UNAVAILABLE=1` (the shipping default), keep all of
   `/_emdash*` behind Access. There are no exceptions, and nothing needs to be
   generated. The generator proves this mode: `--checkout=off` always emits
   `bypasses: []`.
2. When checkout is enabled, add only the exact routes marked `public` by the
   **installed** Commerce and Payments artifacts (the Commerce shopper cart,
   checkout and order-status routes, plus the Payments provider
   notification route). Never create a plugin-wide exception: no trailing
   wildcard under the plugins prefix, and no trailing wildcard under a single
   named plugin either. One bypass per exact path, nothing else.

## Generating the exact bypass checklist

```sh
# Checkout off: zero bypasses.
node scripts/verify-access-routes.mjs --checkout=off
# Checkout on, from installed-artifact route manifests (deterministic, sorted):
node scripts/verify-access-routes.mjs --checkout=on \
  --commerce-manifest=path/to/commerce-route-manifest.json \
  --payments-manifest=path/to/payments-route-manifest.json
pnpm access:bypasses   # human checklist for both modes
```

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

With `--check-access`, `verify-site` probes `/_emdash/api/plugins/__probe__`,
pinned Commerce and Payments admin routes, and every installed or policy plugin
route that is not an allowlisted exact public path, including when checkout is
off and the bypass list is empty. A bypass of a plugin-wide prefix therefore
fails even if the sentinel path stays protected. Protected probes must be
Access-protected (`302` to `https://*.cloudflareaccess.com` or a Cloudflare
Access `403` proven by Access headers or a Cloudflare Access HTML block page; a
bare or Worker JSON `403` fails closed), and allowlisted public routes must
reach the Worker without `5xx` edge/server errors. Policies with
`deploymentReady: false` are refused before any request. Without
`--check-access` the check is `SKIP`, so loopback preview runs stay valid.

Policy paths must be canonical root-relative paths on the verifier origin.
`https://` paths, protocol-relative paths, `..` segments, queries, and
fragments are rejected before any request. `DELETE`, `PUT`, and `PATCH` are
refused. A route declared as `POST` is probed with `GET`, so the verifier
stays read-only.

## Source preview (not deployment authority)

```sh
pnpm verify:access-routes
node scripts/verify-access-routes.mjs --format=markdown
```

The checker reads Commerce's pinned source checkout
(`.artifacts/source-deps/commerce`, prepared from `package.json`
`dinkuskit.sourcePins.commerce`), not the Commerce artifact a store has
installed. Its output is a review preview: it reports
`authority.kind: "source-pin"`, the exact source commit, and
`authority.deploymentReady: false`. A source pin can differ from what a store
runs, so this output must not be applied as live Access rules. Checkout-on
Access exceptions wait for the installed Commerce route manifest with an
immutable artifact identity and digest (dinkuskit/commerce#79), matched to the
store's installed release.

Preview from the current pin (review only):

   - `/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public` (`GET`)
   - `/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public/item` (`GET`)
   - `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/prepare` (`POST`)
   - `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/start` (`POST`)
   - `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/status` (`POST`)

   Commerce with the server cart (commerce#272) adds
   `/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/cart` (`POST`); the
   store calls it in-process and no longer uses `checkout/guest/status`.

   These are generated from `src/plugin.ts` and its route-id exports; the list
   above is only a review snapshot. The script fails if the source exposes a
   route without an explicit public/admin declaration.
Payments issue #27 currently publishes no public Registry plugin routes.
   Its provider webhooks are hosted routes, not `/_emdash` routes. The paired
   Payments artifact must supply its exported manifest to the checker:

   ```sh
   node scripts/verify-access-routes.mjs \
     --payments-manifest=path/to/payments-route-manifest.json \
     --format=markdown
   ```

   Never copy a site-id placeholder into Access. The Payments manifest must
   emit the concrete server-owned webhook path for the store (for example the
   Authorize.net hosted route includes the site id) and its
   `auth: "provider-signature"` authentication requirement. Each manifest route is
   `{ "path", "public", "method" | "methods", "surface": "registry" | "hosted", "auth" }`.
   The checker treats the manifest as untrusted: a public route becomes a
   bypass only when its path is one exact literal path (no `*`, `{...}`,
   `<...>`, query or trailing slash), it names explicit HTTP methods, a
   `registry` route sits under one named plugin, and a public Payments route
   belongs to `dinkus-payments`. Hosted Payments routes are limited to the
   documented provider paths `/webhooks/stripe` and the concrete
   `/webhooks/authorize-net/<site-id>` form; unrelated hosted paths are
   refused. Every public Payments route must declare exactly
   `auth: "provider-signature"`. Anything else is listed as refused and fails
   `--check`.

Commerce route ids and declarations are read with the pinned TypeScript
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

`verify:access-routes` is intentionally fail-closed against the current
Commerce pin until upstream issue #79 adds the missing admin declaration and
published route manifest. This is a release prerequisite, not permission to
interpret an undeclared route as public. The policy checker audits only the
actual deployment-policy inputs at the repository root: `DEPLOY.md` and
`wrangler.playground.jsonc`, the one committed Worker config. It rejects concrete named-plugin wildcard paths (for
example, a named plugin followed by `/*`); tests, proof, and source fixtures
are outside this audit scope.

After the installed-manifest policy has been reviewed, a separately
authorized operator may apply exact Access rules and run the production `bin/verify-site`
checks. No Access or deployment mutation is performed by this repository
change.
