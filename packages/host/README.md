# @dinkuskit/host

The store Worker's own code between the DinkusKit plugins on an EmDash store. Commerce, Payments and Ship never call
each other; this package carries every message between them, over private plugin routes that refuse anyone signed in.

**Status:** ready to publish, not published yet. The
[DinkusKit store starter](https://github.com/dinkuskit/template-store) uses it from source
([how](https://github.com/dinkuskit/template-store/blob/main/docs/implementation/host-checkout.md)). Tested against real
EmDash 1.8.0 with the npm Commerce and Payments and the pinned Ship, on SQLite and, as the built store, on D1 in local
workerd. Stripe, Authorize.net and hosted Ship are stand-ins. Not run on a deployed Worker or production D1.

## What it works with

| | Accepted | Tested |
| --- | --- | --- |
| [EmDash](https://www.npmjs.com/package/emdash) | `>=1.7.1 <2` | 1.8.0 |
| Astro | `>=7.0.0 <8` | 7.1.3 |
| Node | `>=24.15.0 <25` | 24.22.0 |
| `@dinkuskit/commerce` | Host contract 1, with every route in `src/contract.ts` | 0.10.0-beta.2 |
| `@dinkuskit/payments` | Every route in `src/contract.ts` | 0.7.0-beta.2 |

EmDash and Astro are peer dependencies: the store brings both. When either plugin lacks a route, or Commerce speaks
another version of the contract, new checkouts close and `host.health()` says why. What changed is in
[CHANGELOG.md](CHANGELOG.md).

## Use it

```ts
import astro from "@astrojs/cloudflare/entrypoints/server";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { createStoreHost } from "@dinkuskit/host";
import { createScheduledHandler, PluginBridge } from "@emdash-cms/cloudflare/worker";
export { PluginBridge };
const host = createStoreHost({ emdashScheduled: createScheduledHandler() });
export default {
  fetch: (request: Request, env: unknown, ctx: ExecutionContext) => host.webhook(request, env, ctx) ?? astro.fetch(request, env as never, ctx as never),
  scheduled: host.scheduled,
};
```

The Worker needs a cron trigger every minute and `EMDASH_ENCRYPTION_KEY`. There is nothing else to set.

| Call | Where |
| --- | --- |
| `host.startCheckout({ cartKey, checkout, successUrl, cancelUrl })` | When the shopper submits the checkout form. `checkout` is what Commerce's add-ons door takes. Leave it out to take up the checkout under way |
| `host.startCheckout({ cartKey, successUrl, cancelUrl })` | On **every** visit to `PAY_PAGE_PATH` (`/checkout/pay`). Post `formToken` as the field `token` to `hostedUrl` from a full page, never a frame |
| `host.settleCheckout({ cartKey })` | On the page the shopper comes back to, and when Commerce says a cart is frozen (`CHECKOUT_FROZEN`): it is paid, ended or `unpaid` |
| `host.health()` | In the admin: `checkoutOpen`, `state`, `warnings` and `banners` with what the owner should fix |

What a checkout call answers:

| `status` | Do this |
| --- | --- |
| `redirect` | Send the shopper to `url` |
| `form` | Send the shopper to `payPage`, or render the form there |
| `paid` | Show the receipt |
| `ended` | The cart is free again: show the checkout form |
| `unpaid` | From `settleCheckout`: the payment page is still open. Offer "Continue to payment", which calls `startCheckout` without `checkout` |
| `pending` | Show "we're confirming your payment". The schedule goes on with it, and calling again is safe |
| `refused` | Show `message` |
| `closed` | New checkouts are closed; `readiness.code` says why |

Three `pending` codes last longer. `NO_FORM`: Authorize.net's form ran out after a declined card, and the checkout ends by
itself within about half an hour. `ACCOUNT_MISMATCH`: the cart was locked to a payment account the store has replaced.
Payments can't promise that no page was opened there, so the cart stays locked; give the shopper a new cart. Do the same
for `NO_LOCK`: a checkout opened before the store used this host. Its page may still take money, but Commerce makes no
order of that, so the host sends nobody there. Let open checkouts finish before you update such a store.

After such a change the new account's key never takes up or settles the old account's checkouts, and its payments never
pay their orders. What the old account took before the change, and Payments had recorded, still reaches
Commerce. A payment made on an old page afterwards is found only once the old account's key is saved again, so let open
checkouts finish before you disconnect.

Start checkouts only through the host. Commerce's own public start route doesn't know whether the store can take payments.

## Rules it keeps

- **Only listed routes.** `src/contract.ts` has every plugin id and route. A request can't name one, and nothing is sent
  for a route that isn't listed.
- **One proof key.** It is derived from `EMDASH_ENCRYPTION_KEY` and written, encrypted, into Commerce and Payments. It is
  written again only when it differs, and is never answered or logged.
- **Only Commerce says an order is paid.** An event it refuses is never acknowledged, so Payments hands it out again.
- **No second page.** Payments is asked to open a page once per call. After an unclear answer nothing is told to
  Commerce, and the next call finds the same page.
- **A new checkout needs everything; settling doesn't.** When the versions, the proof key or the account don't fit, new
  checkouts close. Payments already taken are still recorded.
- **Payment review is logged** as `[dinkus-host] payment review: <order> <codes>`. For a payment that never became an
  order, that line is the only place that says so.

## What each request runs on

`createStoreServices` keeps what a storefront runs on: its database, its settings, and whatever else its pages ask for. A
merchant's store gets its own every time. Only a demo, where every visitor has a store to themselves, is given others, by
its own middleware and for one request at a time. Pages ask, and never look for a demo themselves.

```ts
import { createStoreServices, type StoreServices } from "@dinkuskit/host";

interface ShopServices extends StoreServices {
  banner: string | null;
}
// Once for the storefront: the merchant's own services.
export const shop = createStoreServices<ShopServices>({ database: env.DB, env, banner: null });

// In a page:
const { database, isDemoStore, banner } = shop.resolve(Astro.locals);

// In a demo's middleware, and nowhere else:
shop.provide(context.locals, { isDemoStore: true, database: visitorDatabase, banner: "Nothing here is for sale." });
```

- **A request can't ask for a demo.** What was provided is kept beside the request's own `locals` object, not on it.
  Headers, the address, cookies, a JSON body and properties of `locals` are never read, so a store that calls `provide`
  nowhere is always the merchant's.
- **A demo brings its own database.** `provide` throws `DEMO_STORE_DATABASE` for a demo store without one, or with the
  very value the merchant's store has. When that value is a function that opens a database, it is up to you what the
  demo's function opens.
- **What isn't named stays the merchant's**, also when `provide` is called again for the same request: the second call
  replaces the first. What `resolve` answers is frozen.

Two more things a request can't decide:

| Call | Answers |
| --- | --- |
| `readTrustedReturnOrigin(env)` | The store's own origin from `EMDASH_SITE_URL`, or null when that is no bare `https://` origin. Null means closed: never fall back to the request's Host or Origin |
| `visitorIp(request)` | The visitor's IP from `CF-Connecting-IP`, or null. Only Cloudflare sets that header; on another server a visitor can send one |

## Webhooks and the schedule

Webhooks live at `/webhooks/payments/stripe` and `/webhooks/payments/authorize-net`.

| Answer | When |
| --- | --- |
| 200 | Payments saved it, or it is about something else. Commerce may still have to hear of a payment; the schedule sees to that |
| 400 | The signature or the body is wrong |
| 413 | More than 256 KiB |
| 503 | Not known to be saved, Payments has more to read, or Commerce hasn't heard yet that a page ran out. The provider sends it again |

Each minute runs EmDash's own work beside, then payments (15 seconds at most), Ship (25 seconds at most) and the
courier. A failure or a slow answer in one never stops the next.

## Tools for agents

```js
// astro.config.mjs
import { dinkusMcp } from "@dinkuskit/host/mcp";
emdash({ plugins: [...dinkusMcp()] });
```

Four read-only tools on EmDash's own MCP endpoint, `/_emdash/api/mcp`. They stay off until an Administrator turns on each
plugin's tools under Plugins.

| Tool | Grant the token needs | Reads |
| --- | --- | --- |
| `dinkus-host-catalog__dinkus_catalog_list` | `mcp:tools:dinkus-host-catalog` | Commerce `catalog/public` |
| `dinkus-host-catalog__dinkus_catalog_show` | `mcp:tools:dinkus-host-catalog` | Commerce `catalog/public/item` |
| `dinkus-host-orders__dinkus_orders_list` | `mcp:tools:dinkus-host-orders` | Commerce `orders`, `list` |
| `dinkus-host-orders__dinkus_orders_show` | `mcp:tools:dinkus-host-orders` | Commerce `orders`, `show` |

These are host code, not Registry plugins:

| | DinkusKit Registry plugins | The host's agent tools |
| --- | --- | --- |
| Which | Commerce, Payments, Ship, Email, Reviews, Tax, Coupons | `dinkus-host-catalog`, `dinkus-host-orders` |
| Come from | The Registry, each with its own releases | This package, built into the store's Worker |
| Run in | EmDash's sandbox. Each has its own storage and settings, and EmDash gives it no way to call another plugin | The Worker, beside `startCheckout` and the schedule |
| Hold | The store's data and rules | Nothing. They read Commerce's existing routes through the host |

They are listed under `plugins` because EmDash 1.8.0 has no other way to add a tool to `/_emdash/api/mcp`: the endpoint
serves EmDash's own tools and `getEnabledPluginMcpTools()`, which reads only plugins. A sandboxed
Registry plugin may declare tools too, but EmDash gives it no way to call another plugin, and Commerce's `orders` route
is private. The owner decided in [#357](https://github.com/dinkuskit/template-store/pull/357) that the four tools live
here, on EmDash's endpoint, with nothing added to Commerce.

- EmDash's grant is per plugin, so the catalog and the orders are two plugins. The person behind the token also has to be
  an Editor or Administrator. EmDash checks both before Commerce is asked.
- EmDash's broad `mcp:tools` grant opens both. A token with one grant still sees the other tools' names and descriptions.
- Answers hold only the fields named in `src/mcp.ts`. Names, emails, phone numbers, addresses, carrier and tracking
  notes, and payment details never leave.
- Only products on the shop are listed, not drafts.

## Work on it

`pnpm --filter @dinkuskit/host test` runs the unit and real-store tests. The first run fetches and builds the pinned
plugins under `.artifacts/host-plugins` (`tests/integration/plugins.mjs`). `pnpm --filter @dinkuskit/host build` writes `dist`, which is
what a published package would hold; inside this repository the source is used as it is. Pack and publish it with pnpm:
only pnpm swaps in the entry points under `publishConfig`, so `npm pack` and `npm publish` stop with an error.
