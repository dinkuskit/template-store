# Edge page caching

On Cloudflare, a page that is the same for every shopper is kept at the edge and shown to the next one without running
the store: no page is drawn, no database is read and Commerce is not asked. It is Astro's route cache with Cloudflare's
provider (`cacheCloudflare()` in `starter/astro.config.mjs`), which EmDash already clears when content is published. Shared HTML
pages send `Cache-Control: public, max-age=0, must-revalidate` to the browser and keep
`public, max-age=60, stale-while-revalidate=60, stale-if-error=0` strictly on `Cloudflare-CDN-Cache-Control` (edge-only,
stripped by Cloudflare before reaching the browser), so browsers never serve stale HTML after a purge or after a shopper
adds to cart and hits Back. On a Node server there is no edge, so browsers revalidate every time rather than caching
HTML that nothing can purge.

## What is shared

| Page | Only while |
| --- | --- |
| `/`, `/products/<page>` | Commerce answered and checkout is open |
| `/categories/<category>` | Commerce answered |
| `/shipping`, `/returns`, `/<page>` | the page is published |

The visitor has to have no cookie, no sign-in and no question mark in the address, and the store has to be live and
reached at its own address (`EMDASH_SITE_URL`). Everyone else gets a page of their own with
`Cache-Control: private, no-store`. So does every page that never calls `offerSharedPage`: a new page is private until
someone decides otherwise. Images are not kept at the edge.

## How old a page can be

Two minutes: it is fresh for one, and may be shown for one more while a new copy is drawn. `labels.ts` holds both numbers.

| Change | Shoppers see it |
| --- | --- |
| A product, category or page is published, unpublished or deleted; a menu, the footer's widgets or a setting is saved | at once: EmDash clears the pages |
| A price, stock, a variant or anything else the public catalog shows, changed in the admin or by an agent | at once: the store clears the pages |
| A review, scheduled publishing, a menu the owner made, a page being drawn at the moment of the change, or anything while Cloudflare refuses purges (an account has five a minute) | within two minutes |

A page can be behind, but a sale can't: the cart and the order take Commerce's price of that moment.

Commerce announces no catalog changes, and its admin screens read with `POST` as well. So after an admin request the
store reads the public catalog and compares it with the one it last cleared the pages for (`dinkus:catalog-shown`).

## Why it can't show one shopper another's page

1. The page offers itself only after everything on it was read, so a copy that says the catalog is unavailable is never kept.
2. The middleware shares it only if nothing in the request or the answer belongs to one visitor.
3. The Worker has the last word. Astro labels an answer for the edge after all middleware has run, from hints the
   page's header and footer may still be adding. Of those labels, only a shared page's stays.

`Vary` also sends a visitor with a cookie past the kept copy, but nothing depends on it: the only copy that is ever kept
was drawn for a stranger.

## Turn it off

Add `"cache": { "enabled": false }` to `starter/wrangler.jsonc` and deploy.

## Check it on a live store

```sh
page() { curl -s -o /dev/null -D - -w 'seconds: %{time_starttransfer}\n' "$@" | grep -iE '^(cf-cache-status|cache-control|seconds)'; }
page https://shop.example/                      # MISS, then HIT when repeated (cache-control to browser is public, max-age=0, must-revalidate)
page -H 'Cookie: a=1' https://shop.example/     # never HIT; private, no-store
page https://shop.example/cart                  # never HIT; no-store
```

Then change a price and open the product in a private window. The Worker's log says
`[page-caching] the catalog changed; clearing the shared pages`.

Compare the cart's seconds with those of a build that has the cache off: Cloudflare now looks in its cache before each
page it may not keep, too. Compare the Worker's request count as well: with the cache on, Cloudflare also bills
[calls inside a Worker](https://developers.cloudflare.com/workers/cache/#pricing), which is how plugins reach the store.

## Proof

`pnpm exec vitest run tests/unit/page-caching.test.ts` covers who may share a page, who may not, and when the pages are cleared.
`node scripts/verify-host-checkout.mjs page-caching` reads what the built Worker tells the edge, on D1 with the real
Commerce, for a stranger, two shoppers with carts, the owner and an agent. CI runs it as part of `Host checkout`.

It does not prove Cloudflare's own cache, which
[does not run locally](https://developers.cloudflare.com/workers/cache/limitations/#local-tests): a hit, a purge and the
time saved can only be seen on a deployed store.
