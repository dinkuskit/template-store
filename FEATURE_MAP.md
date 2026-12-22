# Feature ownership map

This map is the repository contract for bounded template work. Features own
their implementation, tests, and public entry. Cross-feature access goes
through its declared public entry. `index.ts` is the default. The guest cart
keeps a pure browser entry there and exposes its server-rendered Astro
components through the explicit public `ui.ts` entry.

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.store-shell` | Neutral Astro/EmDash shell, upstream EmDash `@layer base` `tokens.css` (`light-dark()` + `aizome`/`forest`/`cobalt` Stitch presets) and unlayered adopter `theme.css`, first-class page layout renderers (`blocks`) with Portable Text fallback, reusable `policy-support-note` section (`sections`) on `/shipping` and `/returns`, whose EmDash `PortableText` text is always the store's policy (no Commerce facts box; the published returns page names itself as the store-wide return policy by `merchantReturnLink` only, GrillTrack policy-pages-content-20261031), `/search` page with `<LiveSearch>` and the storefront upgrades an older store runs on its own first request (`src/features/store-shell/storefront-upgrades.ts`, D1 or SQLite; `005_commerce_box_off` removes the old Commerce product box whatever it still says, since the store never reads it, template-drop-older-store-box-20261101; `006_store_folder` puts Products and Product categories in the Store sidebar folder beside Commerce, Payments and Ship's pages unless the owner already gave them a folder, admin-one-store-folder-128 in dinkuskit/dinkuskit) with the non-demo `pnpm search:upgrade` (`scripts/upgrade-storefront-search.ts`) manual entrypoint, shared `StoreHeader` (`primary` menu) and `StoreFooter` (`getSiteSettingsWithCacheHint()`, `footer_shop` / `footer_policies` menus exposing `/shipping` and `/returns` under **Policies & Care**, and `<WidgetArea name="footer" />` exercising `content`, `menu` (`footer_account`: Account, Shopping bag), and `core:search` `component` widgets), product page variant pickers (one per Commerce option, one Add to cart, `src/features/store-shell/variant-picker.ts`; changing a selection clears the previous Add confirmation but preserves error alerts; variant stock is a retained atomic status region without moving native radio focus, and picker labels have 44px minimum hit areas), canonical slashless products/categories, and Commerce-linked product resolver (Commerce's page link, else the seed's demonstration slug; never an older store's box) | `src/styles/tokens.css`; `src/styles/theme.css`; `src/features/store-shell/`; `scripts/upgrade-storefront-search.ts`; `src/pages/index.astro`; `src/pages/proof.astro`; `src/pages/search.astro`; `src/pages/shipping.astro`; `src/pages/returns.astro`; `src/pages/categories/`; `src/pages/products/`; `src/live.config.ts`; `seed/`; `tests/unit/store-menu.test.ts`; `tests/unit/emdash-theme-composition.test.ts`; `tests/unit/storefront-upgrades.test.ts`; `tests/unit/variant-picker.test.ts`; `tests/unit/product-stock-status.test.ts`; `tests/unit/product-action-contrast.test.ts`; `tests/e2e/product-stock-status.spec.ts`; `tests/e2e/store-header-nav.spec.ts`; `tests/e2e/store-footer-contrast.spec.ts`; `tests/e2e/store-shell-controls.spec.ts` | `src/features/store-shell/index.ts`; `pnpm search:upgrade` | EmDash (`ui`, `ui/search`, `menus`, `sections`, `widgets`, `settings`, `search`); installed Commerce public item lookup; managed-product and unmanaged-product public entries | `bin/verify-web quick` | `bin/verify-web full` | canonical URL + Stitch design & EmDash composition candidate |
| `dinkus.product-on-sale` | The store's publish check, Commerce half (GrillTrack template-product-states-20261023): Commerce holds which product a page sells (template-no-commerce-box-20261029), so the check asks Commerce's private `catalog` route (`get` by `entryId`, as the person) for the page's product and sends set-on-sale the page alone; a publish of a page Commerce links to no product is refused (422 `PUBLISH_REJECTED`, naming the Dinkus Commerce panel); the store never reads an older store's Commerce product box (template-drop-older-store-box-20261101); the seed's demonstration pages are known by their slugs; middleware around a signed-in person's publish, unpublish or trash of a Content > Products page calls Commerce's private `catalog-items/set-on-sale` route as that person, only when Commerce declares the route and the person, read again before every write, holds its permission (`content:publish_any`); a Commerce without the route (0.5.0) leaves pages alone; unpublish and trash take the product off sale first and are refused (503, or 403 without the permission) when Commerce cannot, so a product is never buyable behind an unpublished page; publish puts it on sale afterwards, and a failure leaves it a Draft and is logged; every on-sale write carries the published page title as the product's `name` (GrillTrack template-page-title-is-name-20261026; from EmDash's publish answer, else the live title, never an unsaved draft; cut to Commerce's 1-160 character rules; the read after each on-sale write catches up with a newer title an overlapping publish gave the page by title-only writes (`name` with no `onSale`, Commerce from dinkuskit/commerce#188), which rename only the page's own product and never change whether it is for sale, at most three a request, as the person read again; work left unfinished is logged and publishing again finishes it; a Commerce that refuses title-only writes (0.6.0) is left alone), so the page title is the one name shoppers, cart and orders see once Commerce saves it (a Commerce that ignores `name` keeps its own); soft trash retains the page link, so restoring the same page reopens the original product and its prices while leaving it off sale until explicit publish; only a successful permanent deletion (`DELETE /_emdash/api/content/products/:id/permanent`, authorized by EmDash) drops the link afterwards using EmDash's confirmed entry ID (also for a slug URL), best-effort through Commerce as the person read again with its route permission, without trying to read the gone CMS page; failed or denied permanent deletion keeps the link; if the page change fails or throws after Commerce took the product off sale, it goes back on sale only when the page, read again, is still published and names that product; every on-sale write is followed by a fresh page read that takes the product off sale again if the page is no longer published with it, and a successful unpublish takes it off sale again afterwards, so overlapping requests settle on the page's final state; a page that cannot be read is not unpublished or trashed (503); a page whose product another page sells (`PRODUCT_PAGE_CONFLICT`) or a store without the plugin or route (`NOT_FOUND`, `ROUTE_NOT_FOUND`) changes freely; a page EmDash publishes on a schedule (nobody signed in) is Commerce's own: its content hooks sell it only on a schedule an Editor or Admin set (dinkuskit/commerce `scheduled-sale-in-commerce-20261122`), so the store keeps no schedule records and runs no sweep | `src/features/product-on-sale/`; `src/middleware.ts`; `tests/unit/product-on-sale.test.ts`; `tests/unit/product-trash-restore.test.ts`; `tests/paired/`; `scripts/verify-paired-product-on-sale.mjs` | `src/features/product-on-sale/index.ts` | EmDash `handleContentGet` and `handlePluginApiRoute`; Commerce `catalog-items/set-on-sale` (dinkuskit/commerce#180) | `pnpm test -- tests/unit/product-on-sale.test.ts` | `pnpm verify:paired-product-on-sale` (this store in front of a real Commerce Registry build, now the Commerce 0.9.0-beta.5 beta on EmDash 1.7.1 (0.7.0-beta.3 was the first beta carrying commerce#208; from 0.8.0 every product is made for its page)) | candidate; the playground's native Commerce pin is the Commerce that holds page links |
| `dinkus.site-verifier` | Read-only public-origin crawler for URL status, redirects, sitemap, robots, canonical, and structured-data/feed contract | `bin/verify-site` | `bin/verify-site <origin>` | Public EmDash routes | `bin/verify-site <local-origin>` | `bin/verify-web full` | #34 URL checks and #35 Product JSON-LD/feed checks run from fetched bytes; an origin with no product URL does not fail only for that absence |
| `dinkus.access-route-policy` | Fail-closed Cloudflare Access policy generation from installed Commerce/Payments route declarations; no plugin-wide bypasses | `scripts/verify-access-routes.mjs`; `scripts/lib/access-policy.mjs`; `bin/verify-site` (--check-access); `DEPLOY.md`; `tests/workflows/access-route-policy.test.mjs`; `tests/workflows/verify-site-crawl.test.mjs` | `pnpm verify:access-routes`; `node scripts/verify-access-routes.mjs --format=markdown`; `pnpm access:bypasses` | Pinned Commerce source; paired Payments route manifest; separately authorized Access operator | `node --test tests/workflows/access-route-policy.test.mjs` | `pnpm verify:access-routes` plus production `bin/verify-site --check-access` | deployment authority only when the supplied route manifest matches the installed Commerce artifact identity and backend digest; source-pin preview stays deploymentReady false; no live Access mutation |
| `dinkus.managed-product-availability` | Commerce catalog identity, official Configure Inventory orchestration, Inventory registration/opening/read/adjust composition, proof adapter, proof-only HTTP action, and storefront availability panel | `src/features/managed-product-availability/`; `src/pages/api/proof/stock.ts` | `src/features/managed-product-availability/index.ts` | `@dinkuskit/commerce` package root; `@dinkuskit/inventory` package root | `bin/verify-web quick` | `bin/verify-web full` | verified pilot |
| `dinkus.unmanaged-product-sellability` | Unmanaged Commerce catalog identity, isolated manual availability, unified storefront resolver, proof-only HTTP action, and storefront sellability panel that never contacts Inventory or shows quantity | `src/features/unmanaged-product-sellability/`; `src/pages/api/proof/unmanaged-availability.ts` | `src/features/unmanaged-product-sellability/index.ts`; pure identities through `src/features/unmanaged-product-sellability/identity/index.ts` | `@dinkuskit/commerce` package root | `bin/verify-web quick` | `bin/verify-web full` | verified pilot |
| `dinkus.template-playground` | Public disposable playground with per-visitor DO/SQLite, template-owned seed, anonymous playground admin, one-hour expiry, noindex responses, and closed checkout | `astro.playground.config.mjs`; `wrangler.playground.jsonc`; `src/playground-worker.ts`; `src/playground-middleware.ts`; `src/features/playground/`; `tests/unit/playground.test.ts` | `src/playground-worker.ts` | EmDash playground database adapter; infra-keeper `PLAYGROUND_CREATION_LIMITER` binding | `pnpm test -- tests/unit/playground.test.ts` | `pnpm verify` plus Worker Preview browser proof | candidate; preview-only |
| `dinkus.playground-plugins` | Playground prospect demo (GrillTrack playground-prospect-demo-20261022, playground-pretend-connected-20261022): Commerce, Payments and Ship installed as Registry bundles running in process under their Registry ids (Commerce is the store's pinned Registry build, `r_gshdrqaldna3r7sn`, template-one-build-registry-20261031 and playground-commerce-in-store-20261031; Payments and Ship are their exact release tags packed with the official Registry packager), a playground-only exception (GrillTrack playground-plugins-in-store-20261023) because EmDash's sandbox saves plugin data only through `env.DB` and each playground visitor's store is its own Durable Object; shipping stores keep sandbox execution through `LOADER`; a pretend DinkusKit (`dinkuskit-stand-in.ts`) answers Connect, store passes, Commerce's checkout settings, Payments status and Ship labels for keys it issued, while any other key goes to the real service; each visitor store is seeded through Commerce's own routes and connected to the pretend DinkusKit; a visitor store made before the switch (Commerce data under the native `dinkus-commerce` id) starts over on a fresh store, a page load back to `/playground` and every other request told to reload (`src/features/playground/store-generation.ts`, `pnpm verify:playground-cutover`); a playground mail provider (`mail-plugin.ts`) delivers shopper email; Connect links open the CMS page `connect-to-dinkuskit`; two sample orders and a practice label made once per visitor store; playground-only guided tour (GrillTrack playground-guided-tour-20261023): an admin dashboard card and Playground tour admin page in Block Kit that show one next step with Take me there and Check my progress, tick off an edited product, the pretend Payments Connect, the visitor's own test order and practice label, and end at Start your real store; the shop's guide card points at the button to press for the test order; the steps' words are the playground-only CMS page `playground-tour`, also shown at `/playground-tour`; EmDash toolbar's Deploy your own button retargeted to Start your real store (`retargetPlaygroundDeployLink`); EmDash 1.7.1 playground user `createdAt` fix so plugin routes run; pins stay on each plugin's latest stable release by exact tag, moved by the Update playground plugins button as a PR | `scripts/prepare-playground-plugins.mjs`; `scripts/update-playground-plugins.mjs`; `.github/workflows/update-playground-plugins.yml`; `src/features/playground-plugins/`; `src/features/playground/demo-orders.ts`; `src/features/playground-tour/`; `src/pages/connect-to-dinkuskit.astro`; `src/pages/playground-tour.astro`; `astro.playground.config.mjs`; `wrangler.playground.jsonc`; `src/playground-worker.ts`; `src/playground-middleware.ts`; `tests/unit/playground-plugins.test.ts` | `src/features/playground-plugins/registry-plugins.mjs` | the paired Commerce build (`package.json` `dinkuskit.sourcePins.commerce`); `dinkuskit/payments` and `dinkuskit/ship` release tags in `package.json` `dinkuskit.playgroundPlugins`; EmDash in-process `ctx.http` through the Worker's wrapped `globalThis.fetch` | `pnpm test -- tests/unit/playground-plugins.test.ts` | `pnpm verify` plus Worker Preview browser proof | candidate; preview-only |
| `dinkus.order-lookup` | `/track-order` order lookup page, like WooCommerce's Track your order (GrillTrack commerce-order-lookup-20261122): a plain server form (order number + checkout email, no script) that posts to itself, asks Commerce's `orders/lookup` route inside the server and shows that one order (status, placed date, lines with option text, totals, shipping address, carrier and tracking once completed) or Commerce's one not-found answer; Commerce limits wrong guesses (5 per email and per order number, then an hour). `StoreHeader` "Track order" link; `/account` redirects here (302) until the Accounts plugin brings sign-in | `src/features/order-lookup/`; `src/pages/track-order.astro`; `src/pages/account.astro`; `tests/unit/order-lookup.test.ts` | `src/features/order-lookup/index.ts`; `src/features/order-lookup/ui.ts` | Commerce `orders/lookup` (in-process) | `bin/verify-web quick` | `bin/verify-web full` | verified pilot |
| `dinkus.store-email` | The store's email sender (GrillTrack store-email-sender-20261122): a Cloudflare store sends from its own address (`DINKUS_EMAIL_FROM`, default `orders@<store host>`) through EmDash's Cloudflare Email Sending provider and the `send_email` binding `EMAIL`, under that provider's id `cloudflare-email`, which EmDash picks on its own; EmDash's built-in SMTP sender waits in Settings > Email (its login is kept under `EMDASH_ENCRYPTION_KEY`), and a Node store starts on SMTP. While `cloudflare-email` is the picked sender it refuses the abandoned cart email, which Cloudflare's terms forbid as marketing, by the cart link's stop link (`/cart/c/…stop=1`) in its text or HTML, whichever plugin sends it, with an error starting `MARKETING_BLOCKED: ` that the sending plugin sees | `src/features/store-email/`; `astro.config.mjs`; `scripts/build-registry.mjs`; `tests/unit/store-email-sender.test.ts`; `tests/workflows/store-email-pipeline.test.mjs`; `tests/workflows/store-email-upgrade.test.mjs` | `src/features/store-email/index.ts` | `@emdash-cms/cloudflare` `createCloudflareEmailDeliver`; EmDash email pipeline | `bin/verify-web quick` | `bin/verify-web full` | verified pilot |
| `dinkus.review-form` | `/review`, the buyer's review page (dinkuskit/reviews GrillTrack reviews-review-page-on-store-20261122; here template-review-page-20261122): reached only from a link in the review request email DinkusKit Reviews sends after an order ships; a plain server form (stars 1 to 5, optional words, the name to show; no script) that posts to its own address, where the page's server asks Reviews' `write` route what the link opens and hands the sent form to its `send` route, both inside the server; what the buyer typed stays in the form when the review is not kept; a link that opens nothing answers 404, and so does every link on a store without Reviews installed (the shipping template does not install Reviews yet); the page is `no-store`, `noindex` and `no-referrer` because its address holds the link's secret, and `applySecurityHeaders` keeps a page's own `no-referrer`; the browser cannot reach Reviews' routes through the public boundary The same page stops review emails (GrillTrack template-review-stop-page-20261122, dinkuskit review-email-stop-link-20261122): the link at the end of every request and reminder carries `stop=1` and opens one "Stop review emails" button; opening it only asks Reviews and stops nothing, and the button's plain form post is what stops them, after which the page says "Done". | `src/features/review-form/`; `src/pages/review.astro`; `src/features/security/public-boundary.ts`; `tests/unit/review-form.test.ts`; `tests/e2e/review-form.spec.ts`; `tests/e2e/helpers/reviews.ts` | `src/features/review-form/index.ts`; `src/features/review-form/ui.ts` | DinkusKit Reviews `write` and `send` (in-process, Registry id `r_t7rmn7qidmbmuyge`) | `bin/verify-web quick` | `bin/verify-web full` | candidate; proven against the pinned Reviews build in the proof store; Reviews is not published or installed yet, so only the not-installed path runs in a store today |
| `dinkus.product-reviews` | Stars and reviews on a product page (GrillTrack template-product-rating-20261122; the list below the product is template-product-reviews-list-20261122): under the title, stars with Shopify Dawn's rounding (a decimal part from 0.3 to 0.7 draws a half star), "4.5 / 5" and the count "(12)", which jumps to the reviews as WooCommerce's does; below the product, "N reviews for Product" and each published review newest first with its stars, the name the buyer chose, "(verified buyer)", the date, the words and the store's reply, 20 a page with a plain "More reviews" link (`?reviews=<cursor>#reviews`) and a link back to the latest on later pages, including a saved page emptied by moderation; the same rating and the 5 newest reviews are written into the product's schema.org data (`aggregateRating` and `review`, as WooCommerce's structured data does; GrillTrack template-product-rating-jsonld-20261122) for every option a shopper can pick, and a later page of reviews carries the rating only; all drawn on the server with no script, from DinkusKit Reviews' public `list` route asked inside the server under the page product's Commerce id; a product with no published review, a product Commerce no longer sells, a store without Reviews installed and any answer Reviews does not promise show nothing, and the page never fails because reviews could not be read; the browser tests' proof store runs the Reviews commit pinned in `package.json` `dinkuskit.sourcePins.reviews` (`pnpm prepare:reviews`), the shipping store runs none | `src/features/product-reviews/`; `src/pages/products/[id].astro`; `scripts/lib/paired-reviews.mjs`; `scripts/prepare-paired-reviews.mjs`; `tests/unit/product-reviews.test.ts`; `tests/workflows/paired-reviews.test.mjs`; `tests/e2e/product-reviews.spec.ts`; `tests/e2e/helpers/reviews.ts` | `src/features/product-reviews/index.ts`; `src/features/product-reviews/ui.ts` | DinkusKit Reviews `list` (in-process, Registry id `r_t7rmn7qidmbmuyge`); the page product's Commerce id | `bin/verify-web quick` | `bin/verify-web full` | candidate; Reviews is not published or installed yet, so a store shows nothing today |

## Merchant catalog

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.commerce-catalog` | Installed Commerce public-only SSR catalog consumption with complete opaque pagination and explicit zero-option default-member fulfillment (older or ambiguous projections stay physical); the proof store, running the pinned Commerce's Registry build (template-one-build-registry-20261031), proves Regular/Sale composition, family-card availability from all listable members (best sellable in-stock, low-stock, then backorder; otherwise sold out, or unavailable when every member is unavailable), unchanged simple/selected-member facts, and warm-neutral card presentation; `tests/paired/catalog-card-availability.spec.ts` covers simple sold out, mixed sizes, all in stock, and all sold out | `src/features/commerce-catalog/`; `tests/e2e/commerce-catalog.spec.ts`; `tests/e2e/shipping-storefront-profile.spec.ts`; `tests/paired/simple-digital-cart.spec.ts`; `tests/paired/catalog-card-availability.spec.ts` | `src/features/commerce-catalog/index.ts` | Commerce catalog/public installed boundary; EmDash public-only SSR dispatch | `bin/verify-web quick` | `bin/verify-web full` | installed read candidate; checkout closed; bounded 2026-10-09 visual refinement |

| Journey | How to reach | Proof action | Observable success |
| --- | --- | --- | --- |
| Merchant admin to real catalog | EmDash Products at `/_emdash/admin/plugins/dinkus-commerce/products`; public `/` Shop cards | Add name/SKU, save Regular, save lower Sale, reject malformed Regular, reload admin, clear prices. Separate anonymous page and authenticated public Edit context; desktop/mobile. | No Regular means no public card, but admin retains product. Regular lists it; Sale strikes Regular. Invalid edit leaves public price unchanged. Commerce availability has no invented quantity. A product with no projected image shows "No image" and no `<img>`; a projected media id renders that alt text and srcset. Add to cart still keys off the Commerce id. Public Edit hydrates without changing catalog authority. |
| Guest cart presentation | Header Cart on storefront pages; `/cart`; add-to-cart on persisted Shop products only | Create a priced in-stock Commerce product, add it, change quantity, reload, remove to empty, inject malformed storage, change the product to out-of-stock then unpriced, open `/cart?success=1`. Desktop and mobile. | Only sellable priced Shop products can be added. Preview merchandise has no add-to-cart. Browser storage holds version, IDs, and quantities only. `/cart` shows current Commerce name/price/sellability. Missing, unpriced, or unsellable lines keep a readable reason and cannot checkout. Snapshot failure keeps intent and offers retry. Checkout stays disabled with `Checkout unavailable`. A forged success query never confirms a purchase. |

Shipping v1 has Inventory off and uses persisted unmanaged Commerce Products.
The existing seeded merchandise and stock panels are explicit development
integration demonstrations, not persisted merchant products or shipping stock.
Preserve managed regression proof and existing fail-closed data. The stock
management Coming soon control belongs to the exact paired Commerce artifact.
Final pairing is pending the Commerce owner's immutable artifact handoff. No seed import is needed to add
Commerce Products to an initialized starter; preserve its edited CMS content.
See [operator and compatibility boundaries](docs/implementation/commerce-catalog.md).

## Standard product category

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.product-category` | Each product's one standard category from Shopify's Standard Product Taxonomy pinned at 2026-11 (`template-product-category-list-20261124`): the products field `product_category` holds the bare Shopify id, empty means Uncategorized, variants share it (`template-product-category-field-20261124`); an older store gains the empty field through upgrade step `008_product_category`. The template's table names each category and gives the Google product category id from Shopify's own mapping, or none where Shopify maps none, for the feeds (`template-product-category-feeds-20261124`). The owner picks it in the Commerce panel's box (`template-product-category-pick-20261124`). The store's own Categories stay and go to the feeds as `product_type` | `src/features/product-category/`; `scripts/build-product-taxonomy.mjs`; `tests/unit/product-category.test.ts`; `tests/unit/product-schema-upgrade.test.ts` | `src/features/product-category/index.ts` | Shopify product-taxonomy v2026-11 `dist/en/categories.txt` and `dist/en/integrations/all_mappings.json` (MIT) | `pnpm vitest run tests/unit/product-category.test.ts` | local store: step 008 on an older seed | field and table built; the Commerce box and the feeds sending it follow with a Commerce release |

## Canonical product URLs and public site verification

Published products are routed only at `/products/{slug}` and categories only
at `/categories/{slug}`. Product identity is the linked Commerce `itemId`, and
Commerce holds which page sells it: product pages have no Commerce product box
(GrillTrack template-no-commerce-box-20261029);
slugs are editorial URL input, never identity. Duplicate or invalid published
links fail closed. `/shop/{id}`, legacy category digests, `/home`, and slash
variants are redirect inputs only, and redirect responses are `302`/`no-store`
until verified for a later `301`. EmDash's Go live (Settings > General) is the
store's one search-engine switch (GrillTrack template-site-visibility-20261122,
`src/features/site-visibility`): while the store is in staging every storefront
response carries `X-Robots-Tag: noindex, nofollow`; once Live, none does. A new
store and a store upgraded to EmDash 1.5 start in staging (storefront upgrade
`007_start_in_staging`); the proof storefront and the playground are always
noindex. `DINKUS_LAUNCH_INDEXABLE` is retired. Noindex controls search
visibility, not access.

Category pages honor the CMS's ordered **Products in this category** references,
read through the SDK's published/edit-preview reference query and all of its
pages. Ordering applies only to the already-eligible merchandise: it cannot add
draft, missing, or Commerce-removed products or change Commerce facts. Missing
reference fields or failed reads retain the previous product order; unmatched
eligible products remain stably last. See
`src/features/store-shell/category-product-order.ts` and
`tests/unit/category-product-order.test.ts`.

Run the site verifier in order against the local server, a preview origin,
then production: `bin/verify-site <origin>`. It performs read-only GET/HEAD
checks and crawls the homepage, sitemap-linked internal URLs, and nested
internal links discovered on child pages until the queue is empty. A deployment
is complete only after the production run passes. Product JSON-LD and the
public feed checks run from fetched bytes. A resolved Commerce product page
must contain exactly one Product block with the page's canonical URL. Simple
products retain their own SKU and Offer. A selected variant uses only its own
public member SKU and its own price and availability for the Offer, never the
parent/default member's identity. With Commerce 0.8.0's no-member-SKU payload,
or a missing/malformed member SKU, the selection emits page facts only, with
no SKU or Offer. A paired release carrying Commerce #260's member-SKU projection
restores the selected member's own SKU and Offer; this PR keeps the exact
0.8.0 pin and does not claim a new signed release. A valid editorial page also
contains exactly one page-facts-only Product block with no Offer; 404, removed,
and 503 routes emit none. When those linked pages are present, the slashless feed URLs
must answer 200. With only editorial pages or an empty catalog, valid empty
200 feeds pass; unavailable Commerce still fails closed with 503. Malformed
empty documents, wrong content types, and other errors fail verification.
An origin with no product URL does not fail only because the product pages
or feed routes are absent. A trailing slash on a feed URL must not
be a second document. Feeds consume only the installed public `feedChannels`
projection and do not open storage. Feed facts also supply optional host-owned
`content.variantUrls` using the product page's `?variant=<id>` selection for each
projected member, retaining the family canonical and excluding unpublished
pages. The current Commerce pin ignores that additive field; concrete-row
consumption proposed in Commerce #282 needs separate release qualification.
`tests/unit/commerce-feeds.test.ts` covers these joins without changing price,
stock or eligibility authority.

## Authorized guest cart

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.guest-cart` | Server-side cart kept by Commerce (`checkout/guest/cart`, GrillTrack `template-cart-real-form-20261113`); the browser holds only the cart key in the HttpOnly `dk_cart` cookie and the item count in the readable `dk_cart_count` cookie; every control is a plain form that works with script off (`/cart/add`, `/cart/change`, the cart page's one form `/cart/update` whose Update and Check out save every typed quantity, Check out then opening `/checkout` as Shopify's does (GrillTrack `template-cart-checkout-saves-quantities-20261123`), `POST /checkout`), and the page script sends the same forms with fetch and swaps in what the server drew; Shopify-style `/cart.js`, `/cart/add.js`, `/cart/change.js` and `/cart/update.js` (versioned, `409 CONTENTION` on a stale version) and `/variants/<id>` (a Commerce product or variant id sent to the published page that sells it); `window.Dinkus.actions` and progressive `document.modelContext`/`navigator.modelContext` WebMCP tools named after Shopify's (`get_cart`, `create_cart`, `update_cart`, `cancel_cart`, `show_variant`, `proceed_to_checkout`; `untrustedContentHint: true`, `consequentialHint: true`, 2-step `buyer_review_required` gate) on the same cart; `/cart` line/subtotal review; `/checkout` Contact & Delivery vault with a billing address on every order (Commerce `commerce-billing-address-001`: "Billing address same as delivery address" is ticked by default and sends a full copy; unticked or on a digital-only basket the billing fields, any country, are required), an unticked "Email me with news and offers" box sent to Commerce as `news: true` (Commerce `commerce-abandoned-cart-email-20261122`), order manifest, and live shipping/tax/total breakdown; the abandoned cart email's link `/cart/c/<id>?key=<secret>` (a fresh cart key from Commerce becomes the `dk_cart` cookie, then `/cart`) and its stop link (`&stop=1`: `/cart` asks the shopper to confirm, and the plain form `POST /cart/stop` tells Commerce); a server-drawn thank-you page that shows only the order behind the cart cookie, with Commerce's current order status (Processing, or Completed with carrier and tracking number; never delivered; `template-thank-you-order-status-20261115`), refreshes while the payment is confirming, and sends an unpaid cart back to `/cart` | `src/features/guest-cart/`; `src/pages/cart.astro`; `src/pages/cart/`; `src/pages/cart.js.ts`; `src/pages/variants/`; `src/pages/checkout/`; `src/pages/api/guest-cart/snapshot.ts`; `docs/implementation/agentic-ucp-and-webmcp.md`; `tests/unit/server-cart.test.ts`; `tests/unit/cart-nav-label.test.ts`; `tests/unit/guest-cart.test.ts`; `tests/unit/guest-cart-webmcp.test.ts`; `tests/unit/variant-route.test.ts`; `tests/unit/checkout-dependency-handoff.test.ts`; `tests/unit/registry-merchant-checkout-readiness.test.ts`; `tests/unit/registry-checkout-middleware.test.ts`; `tests/workflows/registry-merchant-checkout.test.mjs`; `tests/e2e/guest-cart.spec.ts`; `tests/paired/variant-cart.spec.ts`; `tests/paired/simple-digital-cart.spec.ts`; `tests/paired/abandoned-cart-email.spec.ts`; `tests/paired/abandoned-cart-email-checkout.spec.ts`; `tests/paired/cart-checkout-saves-quantities.spec.ts` (with `tests/paired/helpers/dinkuskit-stand-in.mjs`) | `src/features/guest-cart/index.ts`; UI through `src/features/guest-cart/ui.ts` | Commerce catalog public entry; store-shell public entry; the original installed Commerce public dispatcher and its `checkout/guest/prepare`, `cart` and `start` routes | `bin/verify-web quick` | `bin/verify-web full` | local candidate; on Commerce 0.9.0-beta.3 (server cart and order status); hosted purchase pending |
| `dinkus.playground-checkout` | `DINKUS_CHECKOUT_ENABLED` gate for playground/demo cart and Stripe test-mode checkout via Payments; admission also requires the Payments env and a valid https `EMDASH_SITE_URL` trusted return origin (provisioned with that env, not a secret; checkout shows unavailable without it); public test-card and 3-per-10-minute notices; pre-DO body validation and `PLAYGROUND_CHECKOUT_LIMITER`; success return drawn on the server from the visitor's cart (no status route); flat-rate playground shipping; the visitor's in-store Commerce Registry build takes its checkout settings and pass from the pretend DinkusKit, and every Payments call it makes passes the playground's checkout guard (session and lookup only, visitor IP, attempt bound to the visitor session); without the full configuration the playground's checkout routes never reach Commerce | `src/features/playground-checkout/`; `astro.playground.config.mjs`; `src/middleware.ts`; `src/pages/cart.astro`; `src/pages/checkout/index.astro`; `src/pages/checkout/success.astro`; `scripts/verify-playground-checkout-http.mjs`; `scripts/lib/playground-worker-proof.mjs`; `tests/unit/playground-checkout.test.ts`; `tests/unit/playground-checkout-gates.test.ts`; `tests/unit/playground-payments-port.test.ts`; `tests/unit/playground-store-generation.test.ts`; `tests/unit/playground-existing-state.test.ts` | `src/features/playground-checkout/index.ts` | Payments checkout session/lookup (playground site); the server cart | `bin/verify-web quick` | `bin/verify-web full`; `pnpm verify:playground-http` | candidate; off by default |

Issue #20 supersedes the earlier catalog-only no-cart exclusion for this bounded
shopper feature. Cart persistence is untrusted identity/quantity intent, never
price, stock, checkout or order authority. Current catalog prices/sellability
are read through the existing Commerce consumer. Guest capability, frozen
attempts, hosted handoff and durable paid-order return states depend on Commerce
issue #32 and exact artifact/mount proof. No browser URL establishes payment.
No synthetic provider, registry release or Stripe proof is claimed here.
See [.grilltrack/proof/checkout-integration-20260930/PROOF.md](.grilltrack/proof/checkout-integration-20260930/PROOF.md), [.grilltrack/proof/checkout-integration-20260930/DEPENDENCY-HANDOFF.md](.grilltrack/proof/checkout-integration-20260930/DEPENDENCY-HANDOFF.md), and [.grilltrack/proof/registry-merchant-checkout-20261012/PROOF.md](.grilltrack/proof/registry-merchant-checkout-20261012/PROOF.md) for qualification and installed readiness verification.

## TEST checkout host adapter and scheduler slice

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.test-checkout-host` | Byte-bounded Payments wake HTTP transport and trusted scheduler assembly for canonical Commerce reconciliation | `src/features/test-checkout-host/`; `src/worker.ts`; `scripts/verify-checkout-package.mjs`; `tests/unit/checkout-host-wake-client.test.ts`; `tests/unit/checkout-host-scheduler.test.ts`; `tests/unit/checkout-host-payment-cap.test.ts` | `src/features/test-checkout-host/index.ts` | Exact reviewed Commerce49 source/owner artifact; Payments12 transport | `pnpm test` | `pnpm verify`; `pnpm verify:checkout-package <owner-commerce.tgz>` | matched source consumer; installed runtime activation pending |

## Plugin courier

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.courier` | Carries news between this store's plugins once a minute (GrillTrack `template-courier-on-timer-20261122`; the rule is dinkuskit/dinkuskit `plugin-communication-rule-20261122`): the Worker's `scheduled()` handler, which the Registry build's `* * * * *` Cron Trigger calls, runs EmDash's own scheduled publishing and then `courierScheduled()` from `@dinkuskit/courier/store` (pinned to an exact commit), which reaches EmDash through `withEmDashRuntime` with nobody signed in and calls only plugins' private `courier/outbox` and `courier/inbox` doors; it keeps nothing, a run already going is shared, and a failed run is logged and never stops the timer; a Cron expression the store did not set runs neither | `src/worker.ts`; `tests/unit/worker-courier.test.ts` | `src/worker.ts` | `@dinkuskit/courier` 0.1.0 (dinkuskit/courier 3326182); EmDash `withEmDashRuntime` | `pnpm test -- tests/unit/worker-courier.test.ts` | a Registry build under `wrangler dev --test-scheduled` logs no `[courier] the run failed` | candidate; no store plugin has doors yet (Commerce's `order.shipped` outbox and Reviews' inbox come next) |

## Checkout coupon box

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.coupon-box` | The discount box on `/checkout` (GrillTrack `template-checkout-coupon-box-20261124`): a plain form with no script; it takes codes only when the Coupons plugin (`dinkus-coupons`) is installed, Commerce has its add-ons door, and the cart has items and no payment held, and shows the old disabled box otherwise. Apply and Remove redraw the page and start nothing; the store's own server code (EmDash plugins cannot call each other) asks Coupons' private `checkout/answer` route about the codes and the cart's lines in Commerce's line order, with each line's product, sale flag (Commerce's public `onSale`, `commerce-sale-flag-20261124`) and product-page categories, and shows each code's result, a Discount row and Free shipping. Pay asks again with `hold: true`; a refused code stops checkout with the reason; otherwise Coupons' answer goes to Commerce's private `checkout/addons/start` door (Commerce `commerce-addons-door-20261124`), which checks the items and prices again and does the totals. Pay with no code gives back the cart's held uses. Coupons' answer is refused unless it comes `from: "dinkus-coupons"` and names every line with the price sent. The order confirmation page shows the Discount row too | `src/features/coupons/`; `scripts/lib/paired-coupons.mjs`; `tests/unit/coupon-box.test.ts`; `tests/unit/coupon-box-cart.test.ts`; `tests/unit/order-view-discount.test.ts`; `tests/unit/coupon-box-commerce-door.test.ts`; `tests/workflows/addons-config-mounted-runtime.test.mjs`; `tests/workflows/addons-registry-deactivated-runtime.test.mjs`; `docs/implementation/coupon-box.md` | `src/features/coupons/index.ts`; `src/features/coupons/checkout.ts` | Coupons plugin private `checkout/answer` and `checkout/release`; Commerce private `checkout/addons/start`; `emdash/middleware` `withEmDashRuntime`; `@dinkuskit/courier` `installedPluginIds` | `pnpm vitest run tests/unit/coupon-box.test.ts` | local store with `DINKUS_PAIRED_COUPONS_DIR` and `DINKUS_PAIRED_COMMERCE_DIR` | local candidate; needs a Commerce release with the add-ons door and a Coupons Registry release |

## Commerce49 Registry services / Payments12 checkout consumer

| Stable feature ID | Responsibility | Owned paths | Public entry | Dependencies | Quick proof | Full proof | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.paired-checkout-consumer` | Preserved opt-in checkout contract plus exact Commerce49 default Registry service assembly proof; shipping defaults remain disabled | `src/features/paired-checkout/`; `scripts/verify-registry-checkout.mjs`; `scripts/lib/immutable-payments-fixture.mjs`; `tests/unit/paired-checkout-consumer.test.ts` | `src/features/paired-checkout/index.ts` | Reviewed Commerce49 source `45ced324bfb2c39c0a1fe200e5d8ceda7c5581ef`; reviewed Payments12 source `37842220fddb10dc5294af084110cd33804715be` | `pnpm test -- tests/unit/paired-checkout-consumer.test.ts` | `pnpm verify`; `pnpm verify:registry-checkout` | actual compiled default workerd + immutable Payments HTTP/JWT/SQLite proof; official Registry installation and real Stripe TEST pending |

Commerce49 derives canonical TEST payment lookup and wake list/ACK from original owner settings/context. The local default-backend verifier exercises the original EmDash workerd bridge, encrypted synthetic credentials and SDK storage; immutable Payments12 supplies HTTP/JWT/SQLite. Official Registry installation, grants, identity renewal, callbacks and one registered site scheduler remain pending; the default Worker still runs only EmDash maintenance. No raw SQL or invented routes substitute for admission. Source aliases and fresh extracted owner-package fixtures are separate proof levels, neither a Registry install nor a real Stripe TEST purchase. See [the matched compiled pair proof](.grilltrack/proof/paired-checkout-20261006/PROOF.md), [the historical response-cap successor proof](.grilltrack/proof/test-checkout-host-response-cap-20261005/PROOF.md), [historical Commerce42 proof](.grilltrack/proof/test-checkout-host-20261001/PROOF.md) and [the next runtime prerequisite](.grilltrack/proof/test-checkout-host-20261001/RUNTIME-ACTIVATION-GATE.md).

## Default inventory-off profile

The default source-pilot profile is `shipping`; explicit
`DINKUS_STOREFRONT_PROFILE=proof` selects development demonstrations.
`tests/e2e/shipping-storefront-profile.spec.ts` covers the installed public
catalog path with no Commerce mounted: fail-closed Shop, no invented
products, absent quantities/demonstrations, preview isolation, and closed
checkout on desktop/mobile. Product create, Regular/Sale, stock status and
guest-cart add-to-cart are proved on the proof store, which runs the pinned
Commerce's Registry build (template-one-build-registry-20261031) and speaks
only its routes. `pnpm verify` keeps both this profile and all earlier managed
regressions.

## Storefront drivers

| Journey | How to reach | Proof action | Observable success |
| --- | --- | --- | --- |
| Classic merchandise catalog | Open `/` after EmDash setup. Edit hero in Pages `home`; edit merchandise entries in EmDash Merchandise. | Inspect `data-collection-nav` and `data-merch-catalog` on desktop and mobile; follow collection and product detail links and back links; follow each connected card's View availability link and open its native details by keyboard. | Tees, Hoodies, and Hats group CMS entries. Connected Everyday Tee and Canvas Cap cards lead to compact, focused summaries with live status; technical authority, IDs, and provenance remain in details. Preview cards and product pages state `Preview only · not purchasable`, have no purchase link, and show no price. Missing or draft product/collection routes return 404. |
| First-class page composition | After EmDash setup, open Pages `home`. The optional `layout` field offers Home opener, Rich text, and Query card. Existing `content` stays Portable Text and remains the fallback. `/section` continues to apply only to Portable Text. | On desktop and mobile, edit the first-class layout through admin, publish a Query card over a throwaway collection, inspect signed-out public and authenticated Edit-mode views, then remove layout and restore it through revision history. A separate built-server proof registers an allowed missing local renderer through schema APIs and captures the production fallback. | Home opener and published Query Card render from ordered block data; drafts stay absent; an independently copied Home opener is page-owned; original Portable Text survives edits and renders when layout is absent; history retains both shapes. Production `dist/server` renders registered unknown native and nested Portable Text fallbacks. |
| Any kind of product, rich product page | Publish a Products entry whose Dinkus Commerce panel added its product (Commerce holds the link; an older store's Commerce product box comes off on its own, `005_commerce_box_off`); `visual_label` is optional placeholder art. Optional `summary` (rich text beside the price) and `details` (Collapsible section, Spec table, Rich text) fields. Older stores take these fields on their own on the first request after a deploy (`src/features/store-shell/storefront-upgrades.ts`, D1 or SQLite); `pnpm search:upgrade` reruns them on a local database. | `tests/e2e/product-page-content.spec.ts` on desktop and mobile: a seed packet with three Commerce pictures, a summary with bold and a link, two sections and a spec table; a priced product with no art and no picture. | The summary shows in the buy box while the short description stays the meta description and JSON-LD; sections keep the owner's order and open state; all product pictures are server-rendered with alt text and dimensions. The first is eager/high-priority with the existing pigment effect; extras are lazy responsive images in a desktop grid and one phone scroll-snap strip with a next-picture peek. No gallery script, thumbnail controls or raw-file fallback; a single picture has no strip and a product with no picture says `No image`. JS-on/off browser checks preserve price, metadata and empty shopper storage. GrillTrack template-sells-anything-20261027, template-rich-product-page-20261027, template-store-self-upgrade-20261028, template-no-commerce-box-20261029, template-drop-older-store-box-20261101. |
| CMS pages and old WooCommerce addresses | Publish a Pages entry; it shows at `/<slug>`. Starter redirects `/product/[slug]` and `/product-category/[slug]` live in EmDash Redirects (group `Moving from WooCommerce`). | `tests/e2e/cms-pages-and-redirects.spec.ts`; Worker trailing-slash 301s in `tests/unit/public-boundary.test.ts`. | A draft page 404s, the published page shows with the store header and footer, an unknown address says `Page not found` (404, noindex), old product and category addresses land on `/products/...` and `/categories/...`, in one redirect when they end in a slash (the Worker returns the site's own redirect; it only drops the slash when there is none, and never opens a cart or checkout address to look). GrillTrack template-cms-pages-and-redirects-20261027. |

### Availability proof drivers

| Journey | How to reach | Proof action | Observable success |
| --- | --- | --- | --- |
| Managed Inventory `8 → 5 → 8` | Open `/` after EmDash setup. Public panel `#managed-product` / `[data-managed-product]`. Admin composition remains the Pages `home` entry at `/_emdash/admin/content/pages/home`. | POST `/api/proof/stock` with `{ commandId, delta: "-3", reason: "proof-change" }`, reload, then POST `{ commandId, delta: "3", reason: "proof-restore" }` and reload. Proof mode only (`DINKUS_PROOF_MODE=1`). | `[data-commerce-sku]` is `DINKUS-DEMO-001`. `[data-inventory-sku]` is `dinkus-inventory-sku-demo`. `[data-stock-value]` reads `8`, then `5`, then `8`. `[data-stock-version]` increases monotonically. Hero action contrast stays readable and neither the page nor the fact rail overflows. |
| Unmanaged manual availability | Open `/` after EmDash setup. Public panel `#unmanaged-product` / `[data-unmanaged-product]`. A human reaches the same product from admin by editing the page-hero secondary CTA on Pages `home` without a code change. Manual status itself is Commerce-owned (`catalog-items/set-manual-availability`); the playground POST is the local stand-in until Commerce ships visual admin UI. | POST `/api/proof/unmanaged-availability` with `{ catalogItemId: "dinkus-template-unmanaged-product", status }` cycling `out-of-stock` → `available-on-backorder` → `in-stock`. Proof mode only. | `[data-unmanaged-sku]` is `DINKUS-DEMO-UNMANAGED`. Default `[data-availability-status]=in-stock` and `[data-sellable]=true` with `[data-quantity-shown]=never` and no `[data-stock-value]` inside the panel. Status then becomes `out-of-stock` / not sellable, `available-on-backorder` / sellable, then `in-stock` / sellable. Quantity remains absent. Admin before/after screenshots of Pages `home` stay operable. |
| Public Regular / Sale and unpriced hide | Open `/` after EmDash setup. Public panels `[data-managed-product]` and `[data-unmanaged-product]`. Admin Pages `home` remains operable. | Observe public prices. No POST. Proof mode not required. | Managed `[data-regular-price]` is `$12.00` with no sale. Unmanaged `[data-regular-price]` is `$12.00` struck through and `[data-sale-price]` is `$10.00`. `DINKUS-DEMO-UNPRICED` is absent on `/`. Admin Pages `home` still opens. |

### Query card editorial list

| Journey | How to reach | Proof action | Observable success |
| --- | --- | --- | --- |
| Legacy Portable Text editorial records | Create a collection with title, text, image URL, and link fields in EmDash admin; retain existing `/query` content as a readable Portable Text compatibility path. The first-class `layout` Query card uses the same record contract without `/query`. | `tests/e2e/upstream-blocks.spec.ts` owns first-class admin/public proof and retained Portable Text fallback. | Both renderer paths query only published records and render the bounded title/text/image/safe-link projection. Drafts stay absent; commerce/cart concepts do not enter either path. |

See [first-class block transition and upgrade boundaries](docs/implementation/upstream-blocks-transition.md) and the [Portable Text Query Card compatibility notes](docs/implementation/query-card.md).
No seed collection, new route, price, stock, cart, filters, or pagination is added.

## Boundary rules

- No template file imports a Dinkus package feature internal. Pre-release
  aliases terminate at package-root `src/index.ts` only.
- Product titles, collection links, descriptions, visual labels, and slugs come
  from EmDash `products` entries. Each published entry requires a
  `commerceItemId`; Commerce remains authoritative for identity, price and
  availability.
  CMS fields cannot assert Commerce or Inventory authority.
- CMS content and transactional facts remain separate authorities even when one
  storefront page presents both.
- The proof adapter stays inside `managed-product-availability` and is never
  presented as a production adapter.
- The unmanaged proof adapter stays inside `unmanaged-product-sellability`. It
  never contacts Inventory, never copies a quantity onto the storefront, and is
  never presented as a production adapter.
- The product bootstrap enters Inventory through Commerce's store configuration
  and `configureCatalogItemInventory`; the browser-facing command supplies only
  the Commerce catalog item identity.
- Unmanaged storefront reads go through `resolveStorefrontAvailability`. Manual
  availability writes go through `setCatalogItemManualAvailability`.
- Public home renders a product panel only when Commerce `listable` is true.
  Unpriced drafts remain in the catalog and in EmDash admin; they do not appear
  on `/`. Regular and optional Sale display uses Commerce Money. Native Products admin
  Regular/Sale boxes operate the separate persisted merchant catalog above.
- Named order reservations, packed holds, and stock transfers exist on the
  Inventory pin. This playground does not consume them.
- Authoritative cart checkout, payments, shipping and package publication remain upstream
  delivery gates outside this preparation slice; catalog proof alone cannot
  establish v1 readiness. Inventory is not a shipping v1 gate. Deployment is
  planned separately and requires explicit approval.

## Test-enforced invariants

Tests and scripts enforce these rules. Keep them through redesigns and
refactors; changing an enforcing check needs owner approval in the same pull
request.

- No `src/**/*.{astro,mjs,ts}` file may contain the whole lowercase word `any`
  (`/\bany\b/u` in `scripts/check-features.mjs:141`, run by `bin/verify-web`).
  The ban covers types, comments, and UI copy: use `unknown` or a precise type,
  and reword prose.
- In light mode the home opener's primary action keeps
  `color: rgb(255, 254, 251)` and `background-color: rgb(23, 32, 51)`
  (`tests/e2e/managed-product-availability.spec.ts:30-31`). These are the light
  values of `--dinkus-action-color: #fffefb` and
  `--dinkus-action-background: #172033` in `src/styles/tokens.css:70-71`.
- Page-wide link locators must each find one link:
  `getByRole("link", { name: "Catalog" })` in
  `tests/e2e/merch-catalog.spec.ts:53`, `:58`, and `:64`. Playwright matches a
  string name as a case-insensitive substring. The header cart link is named
  `Cart` (`src/features/guest-cart/GuestCartNav.astro:3`), so the footer
  `/cart` link in the `footer_account` menu is `Shopping bag` (`seed/seed.json:218`,
  `src/features/store-shell/store-menu.ts:40`). Keep `Cart`, and `catalog` in
  any case, out of every other link name; the header and footer render on
  every page.
- Pages never scroll sideways: `document.documentElement.scrollWidth` must not
  exceed `clientWidth`. The phone project checks this at 320×640 with the menu
  open (`tests/e2e/store-header-nav.spec.ts:287-293`), and other specs check it
  at each project viewport. Wide header items collapse: below 48rem the store
  label and search pill are hidden
  (`src/features/store-shell/global.css:232-245`).
- The seeded `/shipping` page's `<main>` text must not match
  `/\$\d|\b[A-Z]{2}\b|\d+ days/u` (`expectPolicyPages` in
  `tests/e2e/structured-data-policy-feed.spec.ts`). That rules out text such as
  `$5`, `US`, `GO`, or `5 days` in the seeded policy copy, the fallback prose,
  the seeded `policy-support-note` section, and other main content. The check
  reads `textContent`, so hidden text counts.
- A seeded `custom` menu item's `url` lands in `_emdash_menu_items.custom_url`;
  the table has no `url` column, so queries select `custom_url`.
  `tests/unit/emdash-theme-composition.test.ts:139-150` does, and pins
  `footer_policies` to `/shipping` and `/returns`, in that order. Account and
  Shopping bag live in the `footer_account` menu, which the footer menu widget
  shows (`tests/unit/emdash-theme-composition.test.ts:170`).
- `tests/unit/emdash-theme-composition.test.ts:43-87` reads source as text:
  `src/styles/tokens.css` stays in `@layer base` with the `aizome`, `forest`,
  and `cobalt` presets, `src/styles/theme.css` keeps an empty unlayered
  `:root {}`, and each public page it lists contains
  `<StoreFooter profile={profile} />`.

`tests/e2e/store-shell-controls.spec.ts` exercises 44px search, appearance and
chevron controls, visible input focus and small-label contrast across all three
presets in Light/Dark (plus Aizome System/dark OS). It changes appearance and
checks cookie reload, then submits both native GET searches to a populated SSR
result with scripts on/off, refusing domain writes. This is rendered Chromium
proof, not physical-device certification.

Keep these store-shell `data-*` hooks, with their values:

| Surface | Hooks | Defined in | Read by |
| --- | --- | --- | --- |
| Header | `data-store-header`, `data-store-main-nav`, `data-order-lookup-nav` | `src/features/store-shell/StoreHeader.astro:44`, `:52`, `:89` | `tests/e2e/store-header-nav.spec.ts:15`, `:76`; `tests/e2e/order-lookup.spec.ts` |
| Header menu | `data-store-menu-toggle`, `data-store-menu-parent`, `data-store-menu-expand` | `src/features/store-shell/StoreHeader.astro:42`, `:50`, `:52` | `src/features/store-shell/store-menu-client.ts:11-22`, which `tests/e2e/store-header-nav.spec.ts` exercises |
| Cart link | `data-guest-cart-nav`, `data-guest-cart-count` | `src/features/guest-cart/GuestCartNav.astro:3`, `:5` | `tests/e2e/store-header-nav.spec.ts:78`; `tests/e2e/guest-cart.spec.ts:109` |
| Footer | `data-store-footer`, `data-footer-shop-nav`, `data-footer-policies-nav`, `data-nav-source`, `data-theme-switcher`, `data-theme-choice`, `data-preset-switcher` | `src/features/store-shell/StoreFooter.astro:77`, `:93-94`, `:115-116`, `:170-201` | `tests/e2e/store-header-nav.spec.ts:78`, `:85`, `:92-93`; `tests/unit/emdash-theme-composition.test.ts:95-99` |
| Footer widgets | `data-widget-area="footer"` and `data-widget-type`, rendered by EmDash `<WidgetArea name="footer" />` | `src/features/store-shell/StoreFooter.astro:139` | `tests/e2e/store-header-nav.spec.ts:86-90`; `tests/unit/emdash-theme-composition.test.ts:94`, `:109` |
| Policy pages | `data-policy-support-section="policy-support-note"`, `data-section-source` | `src/pages/shipping.astro:45-46`; `src/pages/returns.astro:59-60` | `tests/e2e/store-header-nav.spec.ts:102-107` |
| Search | `data-search-result={hit.slug ?? hit.id}` | `src/pages/search.astro:162` | `tests/e2e/store-header-nav.spec.ts:113` |
| Product page content | `data-product-summary`, `data-product-details`, `data-product-section`, `data-product-specs`, `data-product-gallery`, `data-gallery-extras`, `data-gallery-picture`, `data-product-stage-visual`, `data-product-image-placeholder` | `src/pages/products/[id].astro`, `src/features/store-shell/blocks/CollapsibleSection.astro`, `src/features/store-shell/blocks/SpecTable.astro`, `src/features/commerce-catalog/ProductGallery.astro` | `tests/e2e/product-page-content.spec.ts` |
| CMS pages | `data-cms-page`, `data-cms-page-body`, `data-page-not-found` | `src/pages/[slug].astro` | `tests/e2e/cms-pages-and-redirects.spec.ts` |

Feature specs and source-reading unit tests such as
`tests/unit/emdash-theme-composition.test.ts` pin many more hooks. Search `tests/`
for a `data-*` name before renaming or removing it.

## Installed catalog consumer (2026-10-07)

Default catalog reads use the installed Registry Commerce runtime `r_gshdrqaldna3r7sn` and its public `catalog/public` route through EmDash public-only SSR dispatch. The identity derives from publisher `did:plc:ekk4pjmkh3k3ql2kfoex3qt4` and slug `dinkus-commerce`. An absent/private route or malformed projection fails closed without falling back to a native plugin. Every cursor is followed, including empty filtered pages. Commerce projects the customer price; Template does not reconstruct a sale comparison. Commerce's `onSale: true` (dinkuskit/commerce `commerce-sale-flag-20261124`) only says that price is a Sale price; the store carries it to Coupons and shows no struck-through price from it. There is no native catalog path: local development, the playground, CI and the browser fixtures all run Commerce's Registry build (template-one-build-registry-20261031). Shipping installation needs the matching installed Commerce artifact.

For a separate Cloudflare Registry target, `DINKUS_WRANGLER_CONFIG` selects the adapter configuration and `pnpm run build:registry` passes the generated config's vars (shipping catalog profile included) into `astro build`. The repository has no default Wrangler config: the retired demo Worker's `wrangler.jsonc`, `scripts/build-demo.mjs` and `pnpm build` are removed (hosted-demo-retired-20261031), and a Cloudflare build without `DINKUS_WRANGLER_CONFIG` refuses to start. A shipping configuration must contain a `LOADER` Worker Loader binding; the host selects the published Cloudflare sandbox module. Verify with `pnpm verify`, a fresh local Worker database, and an actual signed Registry install before claiming hosted readiness. A build or absent-plugin fail-closed check does not establish installation or deployment. Deployment-specific configuration stays under ignored `runs/` and requires protected admin/setup before routing a hostname.

Git builds use `pnpm run build:registry` with preprovisioned resource identities from private build variables. [Registry Git build settings](docs/implementation/registry-git-build.md) define the build/deploy commands and inputs. `tests/workflows/registry-build.test.mjs` checks missing-input refusal, pinned resource IDs, shipping selection, and closed bootstrap defaults.

The local source pin is the released Commerce tag and commit in `package.json`
`dinkuskit.sourcePins.commerce` (`v0.5.0` at
`6ff63efb58fbbc501d07bada6ee84a088b9ada32` when written), with EmDash `1.2.0`;
the Update playground plugins button moves it to the latest stable release. Existing
Commerce49/Payments12 package verifiers are historical exact-artifact fixtures
and intentionally refuse this new pairing. They are not proof of this source
candidate. The optional cart coupon passes only intent to canonical checkout;
it stays subject to Commerce support. Checkout admission now consumes the
exact owner-supplied TEST readiness response through the original installed
public dispatcher; absent plugins and missing/invalid configuration remain
closed. Catalog or prepare success does
not imply Registry readiness. See [Registry merchant checkout](docs/implementation/registry-merchant-checkout.md).
