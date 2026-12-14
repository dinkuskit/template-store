# Bulk and repeat-order storefront pieces

Feature `dinkus.bulk-wedge` (`src/features/bulk-wedge/`) adds four pieces for a
store that sells by weight or volume and to repeat buyers. Each one is drawn on
the server, styled only with the tokens in `src/styles/tokens.css`, and shows
nothing until its data exists, so a store that uses none of them looks as it did.

## What turns each piece on

| Piece | Where | Turned on by |
| --- | --- | --- |
| Volume pricing ladder | Product page, under the option buttons | The product's variants in Commerce: one option whose values are pack sizes in one unit family |
| Certificate of analysis | Product page, under Add to cart | A Specification table in the product's details, headed "Certificate of analysis" |
| Free-shipping progress | Cart, under the subtotal | `DINKUS_FREE_SHIPPING_OVER_MINOR` |
| Order it again | `/track-order`, under a found order | Nothing; it shows for every found order |

## Volume pricing ladder

Give the product one option (for example "Weight") whose values are sizes:
`5g`, `25g`, `100g`, `500g`, `1kg`. The ladder reads each variant's own Commerce
price and shows:

- the size and its price, as Commerce formats it;
- what one unit costs in that size (`$8.00/g`), to a hundredth of a cent;
- "Save N%" against the smallest size, rounded down;
- "Best value" on the buyable size that saves the most, and "Sold out" where
  Commerce says a size cannot be bought;
- the selected size, highlighted.

Sizes can be written as `mg`, `g`, `kg`; `oz`, `lb`; `ml`, `l`; or a count
(`10 pack`, `25 ct`). Sizes in one ladder must share a family: grams beside
ounces show no ladder. A product with a second option (a strain beside the
weight), fewer than two sizes, more than twelve, two variants of the same size,
or a size without a price shows no ladder.

Each size is a link to `?variant=<id>`, so the ladder works without script. With
script, a click picks the matching option button and the page's own variant
script updates the price, availability and Add to cart.

`DINKUS_WHOLESALE_QUOTE_URL` adds "Need more than 1kg? Request a wholesale
quote" under the ladder. It takes a same-store path (`/wholesale`), an `https`
address or a `mailto:` address; anything else is ignored.

## Certificate of analysis

In the product's **Product details**, add a **Specification table** with the
heading `Certificate of analysis` (also read: `COA`, `Lab report`,
`Lab results`; text after the heading such as `COA: 25g` is fine) and these rows:

| Row label | Shown as | Notes |
| --- | --- | --- |
| `Lot` or `Batch` | "Lot ABC-123" | Required. A table without it is not a certificate. |
| `Tested` or `Test date` | The date | `2026-11-02` is shown as "November 2, 2026"; other text is shown as written. |
| `Purity`, `Potency` or `Assay` | The headline result | Shown beside the lot. |
| `Lab` | The lab's name | In the drawer. |
| `Report` | "View COA (PDF)" | An `https` address or a same-store path. Other addresses are dropped. |
| `SKU` | Which variant the lot belongs to | Optional. |

A table with a `SKU` row shows only for the variant with that SKU, so the
shopper sees the lot of the size they picked and never another size's lot. A
table without a `SKU` row is the product's general lot: it shows for a product
without variants and for each variant that has no lot of its own. Two cases
show no lot, on purpose:

- a variant with no table of its own on a product that has no general table;
- a variant whose SKU Commerce does not send, once the product has a table
  written for a SKU, because the store cannot tell which lot is its.

The table also still shows below the product like every other Specification
table.

The store shows what the merchant published. It does not open, check or host
the report.

## Free-shipping progress

Set `DINKUS_FREE_SHIPPING_OVER_MINOR` to the subtotal from which the store ships
free, in USD minor units: `7500` is $75.00. The cart then shows
"$12.50 away from Free Shipping" with a progress bar, and "Free Shipping
unlocked" once the subtotal reaches the amount.

The bar is display only. Checkout prices shipping from the store's shipping
rule, which the storefront cannot read today, so set this to the same amount
that rule uses. A coupon applied at checkout can bring an order back under the
amount; the bar's small print says checkout confirms shipping.

Nothing shows when the setting is missing or not a whole number of cents, when
the cart holds only digital items, when a line in the cart cannot be bought, or
when the cart could not confirm its subtotal. Both states use the same box and the bar is scaled, not resized, so
the cart does not move when the state changes.

## Order it again

After `/track-order` finds an order, a card lists its lines beside today's
catalog: "Now $24.00, up $4.00 each", "Low stock", "Available on backorder",
"Out of stock", "No longer sold". One button adds every line that can still be
bought to the cart and opens `/cart`.

The button posts the same order number and email back to
`/track-order?reorder=1`. The server finds the order again through Commerce and
writes its lines itself, in one cart write. Each ordered item ends at no less
than its ordered quantity and everything else in the cart stays, so pressing
the button twice or sending the form again changes nothing the second time.
The browser never names an item, a quantity or a price, and Commerce's cart and
checkout still decide what is sold and for how much. The button stays off when
today's catalog cannot be read, and the card does not show on a store whose
product pages offer no cart.

## Limits

- The ladder reads pack-size variants only. Quantity-break pricing ("buy 10,
  pay less each") is not shown.
- Prices read as the store writes every price, which groups no thousands
  ($1500.00).

## Verification

`tests/e2e/bulk-wedge.spec.ts` runs all four pieces in the proof store at
desktop and phone size, against the installed Commerce: a five-size product
with two certificate tables, and an order placed again into a cart. The proof
store sets a $75.00 free-shipping amount and a quote address for it
(`scripts/lib/offline-e2e-environment.mjs`); the shipping store sets neither.
