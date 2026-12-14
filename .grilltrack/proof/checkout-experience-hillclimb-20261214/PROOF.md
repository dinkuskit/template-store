# Proof: Checkout UX Friction Cuts and SSR/Start Latency

- **Base Commit**: `25db910e8eb1d5b27e137c590ece068757121ea4` (`dinkuskit/template-store@origin/main`)
- **Branch**: `feat/checkout-friction-latency-hillclimb`
- **Scope**: Checkout SSR/start round-trip latency reduction and progressive form ergonomics in `template-store`; `dinkuskit/payments` (`7173e3c`) untouched.

---

## 1. Before / After Latency & Round-Trip Diff

Measured via deterministic virtual-clock harness (`tests/unit/checkout-ssr-bench.test.ts`, `15 ms` per template-to-commerce / plugin subrequest):

| Metric | Baseline (`3e1784a`) | Final | Delta |
| --- | --- | --- | --- |
| **Primary: `ssr_and_start_vc_ms`** | `75.00 ms` | **`30.00 ms`** | **`-60.0%` (`-45.00 ms`, theoretical floor)** |
| `ssr_vc_ms` (`GET /checkout`) | `45.00 ms` | **`15.00 ms`** | **`-66.7%`** |
| `start_vc_ms` (`POST /checkout` start) | `30.00 ms` | **`15.00 ms`** | **`-50.0%`** |
| `ssr_dependency_depth` | `3` | **`1`** (`<= 2` target) | **`-2` serial waves** |
| `total_subrequests` (`GET + POST`) | `5` | **`4`** | **`-1` subrequest** |
| `start_subrequests` (`POST` start) | `2` | **`1`** | **`-1` wasted post-start cart read** |

### Key Latency Changes
1. **`src/features/guest-cart/server-view.ts` + `src/pages/checkout/index.astro`**:
   - Overlapped `loadAdmission`, `readServerCart`, and `loadCouponBox` via `Promise.allSettled` in Wave 1 (skipping `loadCouponBox` when no `CART_COOKIE` exists).
   - Overlapped `readCommerceCatalogSnapshots` and `readContactRequirements` in Wave 2 via `Promise.allSettled`, passing `readinessChecked` whenever Wave 1 admission ran to avoid duplicate readiness fetches on `admitted=false`.
   - Shared `buildServerCartPage` helper between `loadServerCartPage` and `loadGuestCheckoutSsrData`.
2. **`src/features/guest-cart/server-cart.ts` (`startServerCheckout`)**:
   - Eliminated the redundant post-start `readServerCart(ctx)` subrequest on terminal success: zero-dollar `state === "paid"` resets `CART_COUNT_COOKIE` to `"0"` and returns `emptyCart()`, while open-payment `redirectUrl` returns immediately without firing an extra `POST checkout/guest/cart`.
   - Preserved exact `POST /checkout` ordering (`checkTax` before `checkCoupons(..., true)` hold, `blockCouponPay`, and direct `page.openPayment` resume).

---

## 2. Before / After Shopper UX Friction Diff

| UX Dimension | Baseline (`25db910`) | After | Verification |
| --- | --- | --- | --- |
| **Fresh US Delivery Country** | Blank `"Select a country"` (`2` extra clicks even though `US` is the only enabled country) | Pre-selects `"US"` on fresh load; posted/restored values always win | `tests/unit/checkout-ux-validation.test.ts` |
| **Same-as-Shipping Billing** | Visible in SSR HTML until client JS hides it (first-paint CLS flash) | Collapsed at byte 0 via CSS `:has([data-guest-cart-billing-same]:checked) + [data-guest-cart-billing]`; zero server `hidden` attr; JS-off uncheck reveals billing cleanly | `tests/unit/checkout-ux-validation.test.ts` + Playwright JS-off E2E |
| **Input Hygiene** | Missing `inputmode="email"` and US postal `inputmode="numeric"` | `inputmode="email"` on email; `inputmode="numeric"` on US-only delivery `postalCode` (`type="text"` preserved for leading-zero ZIPs `02138` and ZIP+4); international billing stays generic | `tests/unit/checkout-ux-validation.test.ts` |
| **Instant Client Validation** | Every typo/missing field triggers full server `POST /checkout` round-trip | Instant Pay/Start pre-submit validation (strict subset of server rules, 15-case positive rejection corpus); coupon Apply/Remove bypasses; duplicate-submit guard set only after validation passes and cleared on `pageshow` | `tests/unit/checkout-ux-validation.test.ts` |
| **Scope Kept Minimal** | N/A | Mobile summary chrome and speculative preconnect intentionally omitted; zero new merchant settings or dependencies | Reviewed diff |

---

## 3. Verification Commands & Results

- `BENCH_EMIT=1 pnpm exec vitest run tests/unit/checkout-ssr-bench.test.ts`: **PASS** (`ssr_and_start_vc_ms=30.00`, `ssr_dependency_depth=1`, `total_subrequests=4`, `start_subrequests=1`).
- `pnpm exec astro check`: **PASS** (`0 errors`).
- `pnpm exec vitest run --maxWorkers=4 --testTimeout=15000`: **PASS** (`99/99` test files, `813/813` unit tests green, including positive rejection corpus and 15-seed randomized-schedule equivalence).
- `node scripts/check-features.mjs` & `node scripts/check-worktree-text.mjs`: **PASS**.
