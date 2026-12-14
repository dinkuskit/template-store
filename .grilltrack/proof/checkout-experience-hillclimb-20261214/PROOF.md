# Proof: Checkout Experience Friction Cuts (`D9`–`D12`) & SSR/Start Hillclimb (`D8`)

- **Base Commit**: `25db910e8eb1d5b27e137c590ece068757121ea4` (`dinkuskit/template-store@origin/main`)
- **Branch**: `feat/checkout-friction-latency-hillclimb`
- **Spec Provenance**:
  - Clean-room Shopify Checkout One (`c1`) UX/latency teardown: `saari-co/rea-lab#85` (`targets/shopify/teardown/07-checkout-one-ux-and-latency-architecture.md`)
  - 3-provider convergence run: `saari-co/api-oracle#93` (`runId: 20261214-013022-a082`, `candidateHash: a7efce7ab395baf1eb56e9a0c7de2e16c43f61f7ae5af7e531295f56d5cdcbd6`, with OpenAI/Gemini R3 blockers adjudicated: `D13`/`D14` deferred, positive rejection corpus frozen for `D12`, `D9`–`D12` landed before `D8` hillclimb)
  - `dinkuskit/payments` (`7173e3c`): pinned read-only (`D3`), untouched.

---

## 1. Before / After Latency & Round-Trip Diff (`pi-autoresearch` `v2.0.0`, 6/6 Kept)

Measured via deterministic virtual-clock harness (`tests/unit/checkout-ssr-bench.test.ts`, `15 ms` per template-to-commerce / plugin subrequest):

| Metric | Baseline (`3e1784a`) | Final (`D8` Kept + Simplified) | Delta |
| --- | --- | --- | --- |
| **Primary: `ssr_and_start_vc_ms`** | `75.00 ms` | **`30.00 ms`** | **`-60.0%` (`-45.00 ms`, theoretical floor)** |
| `ssr_vc_ms` (`GET /checkout`) | `45.00 ms` | **`15.00 ms`** | **`-66.7%`** |
| `start_vc_ms` (`POST /checkout` start) | `30.00 ms` | **`15.00 ms`** | **`-50.0%`** |
| `ssr_dependency_depth` | `3` | **`1`** (`<= 2` target) | **`-2` serial waves** |
| `total_subrequests` (`GET + POST`) | `5` | **`4`** | **`-1` subrequest** |
| `start_subrequests` (`POST` start) | `2` | **`1`** | **`-1` wasted post-start cart read** |

### Key `D8` Changes
1. **`src/features/guest-cart/server-view.ts` + `src/pages/checkout/index.astro`**:
   - Overlapped `loadAdmission`, `readServerCart`, and `loadCouponBox` via `Promise.allSettled` in Wave 1 (skipping `loadCouponBox` when no `CART_COOKIE` exists).
   - Overlapped `readCommerceCatalogSnapshots` and `readContactRequirements` in Wave 2 via `Promise.allSettled`, passing `readinessChecked` whenever Wave 1 admission ran to avoid duplicate readiness fetches on `admitted=false`.
   - Shared `buildServerCartPage` helper between `loadServerCartPage` and `loadGuestCheckoutSsrData`.
2. **`src/features/guest-cart/server-cart.ts` (`startServerCheckout`)**:
   - Eliminated the redundant post-start `readServerCart(ctx)` subrequest on terminal success: zero-dollar `state === "paid"` resets `CART_COUNT_COOKIE` to `"0"` and returns `emptyCart()`, while open-payment `redirectUrl` returns immediately without firing an extra `POST checkout/guest/cart`.
   - Preserved exact `POST /checkout` ordering (`checkTax` before `checkCoupons(..., true)` hold, `blockCouponPay`, and direct `page.openPayment` resume).

---

## 2. Before / After Shopper UX Friction Diff (`D9`–`D12`)

| UX Dimension | Baseline (`25db910`) | After (`D9`–`D12`) | Verification |
| --- | --- | --- | --- |
| **Fresh US Delivery Country (`D9`)** | Blank `"Select a country"` (`2` extra clicks even though `US` is the only enabled country) | Pre-selects `"US"` on fresh load; posted/restored values always win | `tests/unit/checkout-ux-validation.test.ts` |
| **Same-as-Shipping Billing (`D10`)** | Visible in SSR HTML until client JS hides it (first-paint CLS flash) | Collapsed at byte 0 via CSS `:has([data-guest-cart-billing-same]:checked) + [data-guest-cart-billing]`; zero server `hidden` attr; JS-off uncheck reveals billing cleanly | `tests/unit/checkout-ux-validation.test.ts` + Playwright JS-off E2E |
| **Input Hygiene (`D11`)** | Missing `inputmode="email"` and US postal `inputmode="numeric"` | `inputmode="email"` on email; `inputmode="numeric"` on US-only delivery `postalCode` (`type="text"` preserved for leading-zero ZIPs `02138` and ZIP+4); international billing stays generic | `tests/unit/checkout-ux-validation.test.ts` |
| **Instant Client Validation (`D12`)** | Every typo/missing field triggers full server `POST /checkout` round-trip | Instant Pay/Start pre-submit validation (strict subset of server rules, 15-case positive rejection corpus); coupon Apply/Remove bypasses; duplicate-submit guard set only after validation passes and cleared on `pageshow` | `tests/unit/checkout-ux-validation.test.ts` |
| **Bloat Deferred (`D13`–`D14`)** | N/A | Deferred mobile summary chrome and speculative preconnect per roundtable R3 blocker; zero new merchant settings or dependencies | Reviewed diff |

---

## 3. Verification Commands & Results

- `BENCH_EMIT=1 pnpm exec vitest run tests/unit/checkout-ssr-bench.test.ts`: **PASS** (`ssr_and_start_vc_ms=30.00`, `ssr_dependency_depth=1`, `total_subrequests=4`, `start_subrequests=1`).
- `pnpm exec astro check --minimumSeverity error`: **PASS** (`0 errors` across `385` files).
- `pnpm test`: **PASS** (`99/99` test files, `813/813` unit tests green, including `D9`–`D12` positive rejection corpus and `D8` 15-seed randomized-schedule equivalence).
- `pnpm exec playwright test tests/e2e/guest-cart.spec.ts --project=chromium-desktop --project=chromium-mobile`: **PASS** (`28/28` passed across desktop and mobile Chromium, including JS-off real-form checkout, keyboard navigation, accessibility live regions, and WebMCP).
- `pnpm exec playwright test tests/e2e/checkout-confirm-polling.spec.ts --project=chromium-desktop`: **PASS** (`3/3` passed).
- `pnpm exec playwright test tests/e2e/checkout-coupon-unavailable.spec.ts --project=chromium-desktop`: **PASS** (`1/1` passed).
