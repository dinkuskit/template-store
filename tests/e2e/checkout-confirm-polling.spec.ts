import { expect, test, type Page } from "@playwright/test";

function confirmingSectionHtml(refreshUrl: string, refreshSeconds: number): string {
  return `<section
  class="guest-checkout-return"
  data-guest-checkout-return
  data-guest-checkout-return-state="confirming"
  data-guest-checkout-refresh-url="${refreshUrl}"
  data-guest-checkout-refresh-seconds="${refreshSeconds}"
  aria-labelledby="guest-checkout-return-title"
>
  <h1 id="guest-checkout-return-title">Confirming your payment</h1>
  <p data-guest-checkout-return-status role="status">We are checking with the payment provider whether your payment is complete. Select Check now to refresh your order status.</p>
  <div class="guest-checkout-confirm-controls" data-guest-checkout-confirm-controls>
    <a class="guest-checkout-check-now" data-guest-checkout-status-retry href="${refreshUrl}">Check now</a>
    <button type="button" class="guest-checkout-poll-toggle" data-guest-checkout-poll-toggle aria-pressed="false" hidden>Pause auto-check</button>
  </div>
  <p class="guest-checkout-poll-live" data-guest-checkout-poll-live role="status" aria-live="polite" aria-atomic="true"></p>
  <div class="guest-checkout-actions" data-guest-checkout-actions>
    <a class="guest-checkout-continue" href="/">Continue shopping</a>
    <a class="guest-checkout-account" data-guest-checkout-account href="/track-order">Track your order</a>
  </div>
</section>`;
}

function paidSectionHtml(orderNumber: string): string {
  return `<section
  class="guest-checkout-return"
  data-guest-checkout-return
  data-guest-checkout-return-state="paid"
  aria-labelledby="guest-checkout-return-title"
>
  <h1 id="guest-checkout-return-title">Order confirmation</h1>
  <p data-guest-checkout-return-status role="status">Order confirmed.</p>
  <div class="ephemera-receipt-card" data-guest-checkout-order data-ephemera-receipt>
    <div class="guest-checkout-order-heading">
      <h2 data-guest-checkout-order-number>Order #${orderNumber}</h2>
    </div>
    <h3>Items</h3>
    <ul data-guest-checkout-order-items>
      <li class="guest-checkout-item" data-guest-checkout-item="item_hat">
        <span class="guest-checkout-item-details" data-guest-checkout-item-details>1 × Everyday Tee</span>
        <span class="guest-checkout-item-amount" data-guest-checkout-item-amount>$30.00</span>
      </li>
    </ul>
    <dl data-guest-checkout-order-totals>
      <div class="total"><dt>Total</dt><dd>$30.00</dd></div>
    </dl>
  </div>
  <p class="guest-checkout-poll-live" data-guest-checkout-poll-live role="status" aria-live="polite" aria-atomic="true"></p>
  <div class="guest-checkout-actions" data-guest-checkout-actions>
    <a class="guest-checkout-continue" href="/">Continue shopping</a>
    <a class="guest-checkout-account" data-guest-checkout-account href="/track-order">Track your order</a>
  </div>
</section>`;
}

function swapReturnSection(serverHtml: string, nextSection: string): string {
  const updated = serverHtml.replace(
    /<section\b[^>]*data-guest-checkout-return\b[^>]*>[\s\S]*?<\/section>/u,
    nextSection,
  );
  if (updated === serverHtml) throw new Error("Expected /checkout/success to render [data-guest-checkout-return]");
  return updated;
}

async function fetchRealSuccessShell(page: Page): Promise<string> {
  const response = await page.request.get("/checkout/success");
  expect(response.status()).toBe(200);
  const html = await response.text();
  expect(html).not.toMatch(/http-equiv\s*=\s*["']refresh["']/iu);
  return html;
}

test("checkout confirmation polls smoothly with pause/resume, preserved focus, and in-place paid transition", async ({ page }) => {
  const shell = await fetchRealSuccessShell(page);
  const pollPaths: string[] = [];
  const releaseCheck1 = Promise.withResolvers<void>();
  let stage: "confirming" | "manual-check" | "paid" = "confirming";

  await page.route("**/checkout/success*", async (route) => {
    const url = new URL(route.request().url());
    const check = url.searchParams.get("check");
    if (!check) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=1", 1)),
      });
    }
    pollPaths.push(`${url.pathname}${url.search}`);
    if (check === "1") {
      await releaseCheck1.promise;
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=2", 1)),
      });
    }
    if (stage === "confirming") {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=2", 1)),
      });
    }
    if (stage === "manual-check") {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=3", 1)),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: swapReturnSection(shell, paidSectionHtml("1042")),
    });
  });

  const toggle = page.locator("[data-guest-checkout-poll-toggle]");
  const checkNow = page.locator("[data-guest-checkout-status-retry]");
  const live = page.locator("[data-guest-checkout-poll-live]");

  try {
    await page.goto("/checkout/success");
    await expect(page.locator('meta[http-equiv="refresh" i]')).toHaveCount(0);

    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveText("Pause auto-check");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(checkNow).toHaveAttribute("href", "/checkout/success?check=1");

    // Controls satisfy 44px touch targets and fit mobile/desktop viewports cleanly.
    for (const control of [toggle, checkNow]) {
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Track document identity and live-region DOM node identity across polling + terminal swap.
    await page.evaluate(() => {
      const markerHost = window as Window & { __confirmPollNavMarker?: string; __confirmLiveNode?: Element | null };
      markerHost.__confirmPollNavMarker = "same-document";
      markerHost.__confirmLiveNode = document.querySelector("[data-guest-checkout-poll-live]");
    });

    await toggle.focus();
    await expect(toggle).toBeFocused();
  } finally {
    // Release the first automatic poll once initial state assertions finish (or on early failure).
    releaseCheck1.resolve();
  }

  // Wait for first automatic poll (/checkout/success?check=1) while still confirming.
  await expect.poll(() => pollPaths.length).toBeGreaterThanOrEqual(1);
  expect(pollPaths[0]).toBe("/checkout/success?check=1");
  await expect(checkNow).toHaveAttribute("href", "/checkout/success?check=2");
  // Keyboard focus and live region stay undisturbed while still confirming.
  await expect(toggle).toBeFocused();
  await expect(live).toHaveText("");
  expect(await page.evaluate(() => (window as Window & { __confirmPollNavMarker?: string }).__confirmPollNavMarker)).toBe("same-document");

  // Pause auto-check and verify polling stops completely.
  await toggle.click();
  await expect(toggle).toHaveText("Resume auto-check");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(live).toContainText("Automatic payment checks paused");
  const countWhenPaused = pollPaths.length;
  await page.waitForTimeout(1400);
  expect(pollPaths.length).toBe(countWhenPaused);

  // Manual Check now still works while paused and keeps auto-polling paused.
  stage = "manual-check";
  await checkNow.click();
  await expect.poll(() => pollPaths.length).toBe(countWhenPaused + 1);
  expect(pollPaths.at(-1)).toBe("/checkout/success?check=2");
  await expect(live).toHaveText("Still confirming your payment.");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(checkNow).toHaveAttribute("href", "/checkout/success?check=3");
  await page.waitForTimeout(1400);
  expect(pollPaths.length).toBe(countWhenPaused + 1);

  // Resume auto-check and transition smoothly to the paid receipt in place.
  stage = "paid";
  await toggle.focus();
  await toggle.click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  expect(pollPaths.at(-1)).toBe("/checkout/success?check=3");
  await expect(page.locator("[data-guest-checkout-order-number]")).toHaveText("Order #1042");
  await expect(live).toHaveText("Order confirmed.");
  // Same document (no reload) and same always-mounted live region node preserved.
  const preserved = await page.evaluate(() => {
    const markerHost = window as Window & { __confirmPollNavMarker?: string; __confirmLiveNode?: Element | null };
    return {
      sameDoc: markerHost.__confirmPollNavMarker === "same-document",
      sameLiveNode: markerHost.__confirmLiveNode === document.querySelector("[data-guest-checkout-poll-live]"),
      focusedId: document.activeElement?.id ?? "",
    };
  });
  expect(preserved.sameDoc).toBe(true);
  expect(preserved.sameLiveNode).toBe(true);
  expect(preserved.focusedId).toBe("guest-checkout-return-title");
  await expect(toggle).toHaveCount(0);
});

test("checkout confirmation suspends on persisted pagehide and restores cleanly on persisted pageshow", async ({ page }) => {
  const shell = await fetchRealSuccessShell(page);
  const pollPaths: string[] = [];
  let allowPaid = false;

  await page.route("**/checkout/success*", async (route) => {
    const url = new URL(route.request().url());
    const check = url.searchParams.get("check");
    if (!check) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=1", 1)),
      });
    }
    pollPaths.push(`${url.pathname}${url.search}`);
    if (!allowPaid) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=2", 1)),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: swapReturnSection(shell, paidSectionHtml("2084")),
    });
  });

  await page.goto("/checkout/success");
  const toggle = page.locator("[data-guest-checkout-poll-toggle]");
  await expect(toggle).toBeVisible();

  // Simulate bfcache navigation away (pagehide persisted=true): polling suspends without tearing down.
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  const countWhileSuspended = pollPaths.length;
  await page.waitForTimeout(1400);
  expect(pollPaths.length).toBe(countWhileSuspended);

  // Simulate bfcache restoration (pageshow persisted=true): polling resumes and Pause still works.
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await expect.poll(() => pollPaths.length).toBeGreaterThan(countWhileSuspended);

  // Pause, cycle persisted pagehide/pageshow again, confirm paused choice is preserved, then Resume to finish.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const countAfterPause = pollPaths.length;
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await page.waitForTimeout(1400);
  expect(pollPaths.length).toBe(countAfterPause);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  allowPaid = true;
  await toggle.click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  await expect(page.locator("[data-guest-checkout-order-number]")).toHaveText("Order #2084");
});

test("checkout confirmation handles failure recovery, redirect, and no-JavaScript Check now fallback", async ({ page, browser, baseURL }) => {
  const shell = await fetchRealSuccessShell(page);

  // 1. Failure recovery: HTTP 500 pauses automatic checks and Check now recovers cleanly.
  let failedOnce = false;
  await page.route("**/checkout/success*", async (route) => {
    const url = new URL(route.request().url());
    const check = url.searchParams.get("check");
    if (!check) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=1", 1)),
      });
    }
    if (!failedOnce) {
      failedOnce = true;
      return route.fulfill({ status: 500, contentType: "text/plain", body: "temporary error" });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: swapReturnSection(shell, paidSectionHtml("3099")),
    });
  });

  await page.goto("/checkout/success");
  const toggle = page.locator("[data-guest-checkout-poll-toggle]");
  const checkNow = page.locator("[data-guest-checkout-status-retry]");
  const live = page.locator("[data-guest-checkout-poll-live]");

  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toHaveText("Resume auto-check");
  await expect(live).toContainText("Could not check payment status");

  await checkNow.click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  await expect(page.locator("[data-guest-checkout-order-number]")).toHaveText("Order #3099");

  // 2. Same-origin redirect (not-paid -> /cart?cart_error=NOT_PAID) navigates cleanly.
  await page.unroute("**/checkout/success*");
  await page.route("**/checkout/success*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("check")) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=1", 1)),
      });
    }
    return route.fulfill({
      status: 303,
      headers: { location: "/cart?cart_error=NOT_PAID" },
    });
  });
  await page.goto("/checkout/success");
  await expect(page).toHaveURL(/\/cart\?cart_error=NOT_PAID$/u);

  // 3. No-JavaScript fallback: plain Check now link works without meta refresh or dead Pause button.
  const noJsContext = await browser.newContext({
    baseURL,
    viewport: page.viewportSize()!,
    javaScriptEnabled: false,
  });
  try {
    const noJsPage = await noJsContext.newPage();
    await noJsPage.route("**/checkout/success*", async (route) => {
      const url = new URL(route.request().url());
      if (!url.searchParams.get("check")) {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: swapReturnSection(shell, confirmingSectionHtml("/checkout/success?check=1", 3)),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: swapReturnSection(shell, paidSectionHtml("4100")),
      });
    });
    await noJsPage.goto("/checkout/success");
    await expect(noJsPage.locator('meta[http-equiv="refresh" i]')).toHaveCount(0);
    await expect(noJsPage.locator("[data-guest-checkout-poll-toggle]")).toBeHidden();
    const fallbackLink = noJsPage.locator("[data-guest-checkout-status-retry]");
    await expect(fallbackLink).toBeVisible();
    await expect(fallbackLink).toHaveAttribute("href", "/checkout/success?check=1");
    await fallbackLink.click();
    await expect(noJsPage).toHaveURL(/\/checkout\/success\?check=1$/u);
    await expect(noJsPage.locator("[data-guest-checkout-order-number]")).toHaveText("Order #4100");
  } finally {
    await noJsContext.close();
  }
});
