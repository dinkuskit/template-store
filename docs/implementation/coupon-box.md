# Checkout coupon box

GrillTrack `template-checkout-coupon-box-20261124`. The owner approved the plain-form box on 24 Nov 2026.

## What the shopper sees

The discount box sits in the checkout page's order summary. It takes codes only when the store has the Coupons plugin (`dinkus-coupons`) installed, its Commerce has the add-ons door, the cart has items, and no payment is waiting. Otherwise the old disabled box stays. The playground never takes codes.

- **Apply** sends the whole checkout form with `intent=apply`. The page redraws with what was typed kept, each code's result, a Discount row, and "Free" shipping when a code gives free shipping. Nothing starts.
- **Remove** next to an applied code sends `couponRemove=<code>` and redraws the same way. A different code typed in the input stays there without being checked.
- **Pay** checks the codes again. A refused code stops checkout and shows why. If the form carries applied codes, the store compares the discount and, for a delivery, free shipping with what the shopper saw. A change (or an older form without that comparison) gives this Pay's holds back and shows the new figures before checkout can start. A first code typed straight into Pay still works without Apply. The hidden `savings` field never sets a price.

Pay goes ahead only when Coupons answered every code, every code applies, and the answer for Commerce came with them; anything less keeps checkout waiting. If the catalog or a product page can't be read, the codes aren't checked at all and the box says "Discount codes can't be checked right now".

If Pay stops before Coupons is asked (the cart changed since the page was drawn, a contact field is refused, or checkout is closed), the codes are kept and what they take off is drawn again, holding nothing. If Coupons does not answer, each kept code is listed as "not checked yet" with its own Remove button, so the shopper can check out without it.

No script is needed. Applied codes ride along as hidden `coupon` fields, at most 6, each at most 64 characters, with repeats dropped whatever their case.

## How the store asks

EmDash plugins cannot call each other, so the store's own server code does the asking. Both calls are private plugin routes, made through `withEmDashRuntime` from `emdash/middleware` with nobody signed in (the courier does the same).

The store finds Coupons by its own id (`dinkus-coupons`), by its Registry id (`r_7cua2iofljiwi4na`) when the store's config mounts it, or as the active Registry install whose slug is `dinkus-coupons`. It reads EmDash's `_plugin_state` rows on each ask: a config mount whose own row is not `config` and `active`, or a Registry install the owner turned off, is sent no answer, hold or release call, even on a server that still has it loaded.

1. `POST checkout/answer` on Coupons with the cart key's public half, the visitor's connection, the email when one was typed, the codes, and the cart's lines. The lines come in Commerce's line order (cart lines sorted by catalog item id). Each line has its unit price in cents, the product it belongs to, whether it is on sale (Commerce's public catalog flags a Sale price with `onSale: true`, Commerce `commerce-sale-flag-20261124`; the store never works it out from prices), and its product page's categories.
2. On Pay the same call carries `hold: true`, so each code that applies holds a use. In place of the cart it gives a name of this Pay's own: the cart key's public half and a random id.
3. Coupons' `answer` goes to Commerce's private `checkout/addons/start` door (Commerce `commerce-addons-door-20261124`). Commerce checks the items, prices and quantities once more against the saved cart and does the totals.

Only a cart key that Commerce has just accepted names a cart to Coupons. A refused or revoked key never asks, holds or releases anything.

Coupons counts a use when the store's courier brings Commerce's `order.paid` news, about once a minute. The courier asks for Commerce as `dinkus-commerce`, and finds it under its Registry id through EmDash's `registry_slug`, so the store pins `@dinkuskit/courier` at a commit with that lookup (dinkuskit/courier#4).

The store refuses Coupons' answer unless it comes `from: "dinkus-coupons"`, names every line in the order sent with the price and quantity sent, and every amount is whole cents. A refused or missing answer shows "Discount codes can't be checked right now" and keeps checkout waiting.

## When a hold goes back

A hold lapses on its own after an hour. The store calls Coupons' `checkout/release` earlier, as soon as it learns that no payment can come of it:

- **Checkout never started.** Commerce refused it (it doesn't ship to that country, or the cart changed), the store can't take payments now, or Coupons' own answer got lost.
- **Checkout ended unpaid.** Payments is certain that no payment page was made, or the page ran out. The store learns this on Pay, on the return page, on Continue to payment, when the shopper changes the cart, or from the next checkout form they send.

When Coupons' answer got lost, nothing was started, and that Pay's hold goes back at once. In every other case the store first asks Commerce whether the cart is free. The hold stays while a payment is open, while nobody can say what became of one, and when the order is paid, because Coupons has still to count the use. A payment that comes in late still makes its order with the discount.

Coupons can release only everything held for one `cart` value, and two tabs can pay for the same cart at once. That is why each Pay holds under its own name, even the same form sent twice: whatever starts between Commerce's answer and the release has another name and keeps its hold. The name of the last Pay that went on to a payment stays in the HttpOnly `dk_coupon_hold` cookie for the hour, so a later page can give that hold back.

Four things follow from this:

- **The shopper never comes back.** The one-minute timer frees the cart in Commerce, but nothing tells it which hold that was, so the hold lapses after its hour.
- **Two Pays for one cart overlap.** Each holds a use of its own. With one use left, the second is told the code is used up. Its next try finds the first one's payment open, or the code free again if that one came to nothing. With more uses left, and the first one's payment open, a spare hold stays until its hour is over. The page's own script stops a double click from sending the form twice.
- **Wrong codes sent with Pay** no longer add up per cart in Coupons, as they do with Apply. Its limit per connection counts them all.
- **Holds from before template-store#282** were made for the cart itself. They keep their code for the rest of their hour, also from the shopper who made them.

## A line's categories

Each line's categories are its product page's published collections. EmDash pages a product's category references (50 links by default, at most 100 when asked), and a page is cut from the links before unpublished collections drop out, so a page can come back empty and a published collection can sit past the first page behind drafts. The store therefore walks every page by cursor with `getEmDashReferences` at 100 links a page, keeps only valid published slugs, and drops repeats, preserving the order the pages returned. The walk is bounded: a cursor that repeats, or one still going after 20 pages (2,000 links), is not trusted, so no lines are made and the box says codes can't be checked — the store never sends a partial set from a walk it does not trust.

Coupons takes at most 50 category slugs on a line and refuses the whole `checkout/answer` ask — codes for all products included — when a line carries more. The ask has no field for the slugs that did not fit. A product in 50 or fewer published collections sends them all, sorted, however many drafts or pages they were spread over. A product in more sends the first 50 in page order, so a collection found on an earlier page is not dropped to make room for a later one. The line is flagged `truncatedCategories` inside the store (the flag itself is never sent to Coupons), and the server logs the affected items. A code Coupons accepts still applies, including a collection code whose collection is among those 50. A code Coupons answers with `no_items` (it did not match the slugs it was sent) is shown as unavailable (`incomplete_collection_membership`): a collection left off the line might have been the one that matched. Checkout waits, and the shopper is not told the code does not apply to the cart.

## Running it locally

```sh
DINKUS_PAIRED_COMMERCE_DIR=../../commerce DINKUS_PAIRED_COUPONS_DIR=../../coupons pnpm dev:fresh
```

`DINKUS_PAIRED_COUPONS_DIR` mounts the Coupons build from a local checkout as a sandboxed plugin, the same way the paired Commerce mount works.
