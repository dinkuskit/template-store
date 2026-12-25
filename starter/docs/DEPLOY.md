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

**Before you deploy this version over a store that takes payments today**, let its open checkouts finish; a payment page
lasts half an hour. A payment made afterwards on a page an older version opened may make no order. This version runs
pre-releases of Commerce and Payments.

### Other ways to build

[Registry builds from Git](registry-git-build.md) builds a Worker whose resources you made yourself
(`pnpm run build:registry`). Its generated config (`runs/registry/wrangler.jsonc`) keeps `workers_dev` and `preview_urls`
off and binds `LOADER` (`worker_loaders`), which runs the installed plugins in EmDash's sandbox and needs the Workers Paid
plan.

Nothing here changes a store's live Cloudflare Access applications.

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
