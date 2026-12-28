# Checkout through `@dinkuskit/host`

The store takes payments with the owner's own Stripe or Authorize.net keys. Commerce, Payments and Ship never call each
other: the store's own Worker carries every message between them ([`@dinkuskit/host`](https://github.com/dinkuskit/host)). No
step of checkout, settlement or the agents' tools calls a `dinkuskit.com` address.

## What the store adds to the host

| Where | What it does |
| --- | --- |
| `starter/src/worker.ts` | Answers payment notices, and runs the one-minute timer: EmDash's own work beside, then late payments, Ship and the courier |
| `starter/src/features/store-host/index.ts` | The host as pages use it, and whether checkout is open (looked up at most once a minute per server) |
| `starter/src/features/store-host/services.ts` | Whose store each request is: this one, with its own checkout and settings. Only the playground's middleware makes a request a demo's instead |
| `starter/src/features/guest-cart/host-checkout.ts` | Turns each answer of the host into the shopper's next page |
| `starter/src/pages/checkout/index.astro` | Starts checkout from the form. `Continue to payment` goes on with the one under way |
| `starter/src/pages/checkout/pay.astro` | Authorize.net only: serves the `AcceptUI.js` SAQ-A lightbox (bound `POST /checkout/pay`), or posts a draining legacy `Accept Hosted` form token from a full page |
| `starter/src/pages/checkout/success.astro` | Asks what happened before it shows anything |
| `starter/src/pages/webhooks/payments/[provider].ts` | The same notices on a Node server and in `astro dev` |
| `starter/src/features/store-host/health.ts` | Whether checkout is open and what to fix |

## What the shopper sees

| Host says | Page |
| --- | --- |
| `redirect` | Stripe's page. Only `https://checkout.stripe.com` is ever opened |
| `accept_ui` | `/checkout/pay`, which opens Authorize.net's `AcceptUI.js` SAQ-A lightbox from `https://jstest.authorize.net` or `https://js.authorize.net` and posts `opaqueData` back to `/checkout/pay` |
| `form` | `/checkout/pay`, which posts a draining legacy `Accept Hosted` token to `https://test.authorize.net/payment/payment` or `https://accept.authorize.net/payment/payment` |
| `paid` | The receipt, drawn from the order Commerce made |
| `unpaid` | "Your payment isn't finished", with **Continue to payment** |
| `pending` | "Confirming your payment", which checks again by itself |
| `pending`, `NO_FORM` | "The payment form can't be used again": the cart frees itself within about half an hour |
| `pending`, `ACCOUNT_MISMATCH` | "This payment can't be finished here", with **Start a new cart** |
| `ended` | The checkout form again. Nothing was charged |
| `closed` | "Checkout is not available yet." |

A cart is held while its payment is open. A change to a held cart first asks whether that payment is over.

## The cart the shopper was shown

Commerce answers every cart read with a `reviewToken`: a fingerprint of the cart's version, items, unit prices and
shipping rate. The checkout form carries the token of the cart it was drawn from. When the form comes back and the cart
has another token by now, because another tab changed it or the store changed a price, nothing is started: the page is
drawn again with the current items and total, says so, and keeps what was typed. An order with nothing to pay has no
payment page to notice a change on, so this is its only review. A form without a token is refused the same way.

The posted token goes on to Commerce, which compares it once more as it locks the cart and answers
`REVIEWED_CART_MISMATCH`, so a change that lands after the store's own look starts nothing either.

## Safety

- **The pay page** is never cached, and no other page gets its rule. In `AcceptUI.js` SAQ-A lightbox mode, `script-src`,
  `connect-src`, and `frame-src` are scoped strictly to the matching Authorize.net origin (`jstest.authorize.net` /
  `apitest.authorize.net` or `js.authorize.net` / `api.authorize.net`), with `form-action 'self'`. In legacy
  `Accept Hosted` mode, the page stays full-page with `frame-src 'none'`, posts its form to one Authorize.net origin and
  nowhere else (`form-action`), runs one nonce'd script, and falls back to a button without script.
- **Notices** pass the public boundary only as `POST` at `/webhooks/payments/stripe` and
  `/webhooks/payments/authorize-net`. They have a rate limit apart from shoppers', 256 KiB at most, and Payments checks
  the signature.
- **Commerce's public `checkout/guest/start`** is refused. It can't tell whether the store can take payments.
- **A demo or proof storefront** says that nobody pays real money, so a live account keeps its checkout closed.

## For the owner

Signed in as an Administrator, open `/_emdash/api/dinkus/health`. `banners` says in plain words what keeps checkout closed or late,
for example that no payment account is connected or that the one-minute timer isn't running. It names no key, account or
shopper.

**Before you update a store that took payments through DinkusKit's hosted checkout**, let its open checkouts finish; a
payment page lasts half an hour. A payment made on an old page afterwards makes no order in the new Commerce.

On a Node server nothing runs the one-minute timer. A payment whose notice got lost and whose shopper never came back is
found only on Cloudflare.

## Proof

`node scripts/verify-host-checkout.mjs` builds the store for Cloudflare as `pnpm run deploy` does, with the npm Commerce,
Payments and Email, adds the Ship commit `package.json` pins (`dinkuskit.sourcePins`), runs it in workerd on a D1 database and drives it with a browser, on desktop
and phone (`tests/host-checkout`). Stripe and Authorize.net are Payments' own test doubles, and any other address fails
the run. Checkout is proved for a shopper and for someone signed in to the store, and Commerce's order news has to reach
Email. CI runs it as `Host checkout`.

It does not prove a deployed Worker, production D1, or real Stripe and Authorize.net accounts.

## The playground

The playground keeps its own released Commerce, Payments and Ship (`dinkuskit.playgroundPlugins`) and pays through the
hosted service with Stripe test cards. The host's pages, notices and health check don't answer there.
