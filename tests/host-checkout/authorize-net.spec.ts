import { chromium, expect, test, type Browser } from "@playwright/test";

import { fillCheckout, openStore, SITE, type Store } from "./store.js";

// Checkout with the owner's own Authorize.net keys, on the built store (scripts/verify-host-checkout.mjs). The shopper
// pays via Authorize.net's AcceptUI.js SAQ-A lightbox on the store's own pay page and submits the opaqueData nonce
// back to the store. The tests share one store and run in order.
test.describe.configure({ mode: "serial" });
const ACCEPT_UI_SCRIPT = "https://jstest.authorize.net/v3/AcceptUI.js";
let store: Store, browser: Browser;
test.beforeAll(async () => {
  test.setTimeout(300_000);
  store = await openStore();
  await store.product("camp-mug", "Camp mug", "25");
  await store.connectAuthorizeNet();
  await store.minute();
  browser = await chromium.launch({ args: store.launchArgs });
});
test.afterAll(async () => {
  await browser?.close();
  await store?.close();
});
const orderIds = () => store.orders().map(({ paidOrder }) => paidOrder.orderId);
const charges = () => store.anet.count("createTransactionRequest");

test("the pay page loads AcceptUI.js under a strict CSP and pays through opaqueData to the receipt", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  const visits: Array<{ policy: string; headers: Record<string, string> }> = [];
  page.on("response", async (response) => {
    if (response.url() === `${SITE}/checkout/pay` && response.request().method() === "GET") {
      visits.push({ policy: response.headers()["content-security-policy"] ?? "", headers: response.headers() });
    }
  });
  const refused: string[] = [];
  page.on("console", (message) => { if (/Content.Security.Policy/i.test(message.text())) refused.push(message.text()); });
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page).toHaveURL(`${SITE}/checkout/pay`);
  await expect(page.locator("[data-checkout-pay]")).toHaveAttribute("data-checkout-pay-mode", "accept_ui");
  expect(refused).toEqual([]);
  expect(visits.length).toBeGreaterThanOrEqual(1);
  const { policy, headers } = visits.at(-1)!;
  expect(headers).toMatchObject({ "cache-control": "no-store", "x-frame-options": "DENY", "x-content-type-options": "nosniff" });
  const directives = Object.fromEntries(policy.split("; ").map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1).join(" ")]));
  expect(directives).toMatchObject({
    "form-action": "'self'",
    "frame-src": "https://jstest.authorize.net",
    "connect-src": "'self' https://apitest.authorize.net https://jstest.authorize.net",
    "frame-ancestors": "'none'",
    "object-src": "'none'",
    "base-uri": "'none'",
  });
  expect(directives["script-src"]).toMatch(/^'nonce-[A-Za-z0-9+/=]{24}' https:\/\/jstest\.authorize\.net$/);
  expect(policy).not.toContain("*");
  await expect(page.locator(`script[src="${ACCEPT_UI_SCRIPT}"]`)).toHaveCount(1);

  const button = page.locator("[data-accept-ui-trigger]");
  await expect(button).toBeVisible();
  expect(await button.getAttribute("data-apiLoginID")).toBe(store.anetKit.LOGIN);
  expect(await button.getAttribute("data-clientKey")).toBe(store.anet.publicClientKey);
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: `runs/host-checkout/${info.project.name}-pay.png`, fullPage: true });

  // No other page opens its CSP to Authorize.net or leaks the client key.
  for (const path of ["/", "/cart", "/checkout", "/checkout/success"]) {
    const other = await store.send(context, "GET", path);
    expect(other.headers.get("content-security-policy") ?? "", path).not.toContain("authorize.net");
    expect(other.text, path).not.toContain(store.anet.publicClientKey!);
  }

  const beforeCharges = charges();
  await button.click();
  await expect(page).toHaveURL(`${SITE}/checkout/success`);
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  expect(charges()).toBe(beforeCharges + 1);
  expect(orderIds()).toHaveLength(1);

  // Paid: another tab visiting /checkout/pay must land on the receipt, never offer the pay form again.
  const other = await context.newPage();
  await other.goto("/checkout/pay");
  await expect(other).toHaveURL(`${SITE}/checkout/success`);
  await expect(other.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  expect(charges()).toBe(beforeCharges + 1);
  await context.close();
});

test("EmDash's toolbar, there for a signed-in owner, does not keep the pay page from paying", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page).toHaveURL(`${SITE}/checkout/pay`);
  await context.addCookies([...store.owner].map(([name, value]) => ({ name, value, url: SITE, secure: true, httpOnly: true })));
  const answer = page.waitForResponse(`${SITE}/checkout/pay`);
  await page.goto("/checkout/pay");
  expect((await answer).headers()["cache-control"]).toContain("no-store");
  await expect(page.locator("[data-checkout-pay]")).toHaveAttribute("data-checkout-pay-mode", "accept_ui");
  const known = orderIds().length;
  await page.locator("[data-accept-ui-trigger]").click();
  await expect(page).toHaveURL(`${SITE}/checkout/success`);
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  expect(orderIds()).toHaveLength(known + 1);
  await context.close();
});

test("cancelling an open payment returns the shopper to an editable cart without charging", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page).toHaveURL(`${SITE}/checkout/pay`);
  const beforeCharges = charges();
  await page.locator("[data-guest-cart-cancel] button[type=submit]").click();
  await expect(page).toHaveURL(`${SITE}/cart`);
  await expect(page.locator("[data-guest-cart-qty]")).toBeVisible();
  expect(charges()).toBe(beforeCharges);
  await context.close();
});

test("Authorize.net's signed notice settles a held order; a forged one is refused", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page).toHaveURL(`${SITE}/checkout/pay`);
  const known = orderIds().length;
  store.anet.nextChargeOutcome = "held";
  try {
    await page.locator("[data-accept-ui-trigger]").click();
    await expect(page.locator("[data-accept-ui-error=PAYMENT_HELD]")).toBeVisible();
    await expect(page.locator("[data-accept-ui-trigger]")).toHaveCount(0);
    await page.getByRole("link", { name: "Check payment status" }).click();
    await expect(page).toHaveURL(`${SITE}/checkout/success`);
    await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "confirming");
    expect(orderIds()).toHaveLength(known);
  } finally {
    store.anet.nextChargeOutcome = "approved";
  }
  const heldTx = store.anet.transactions.at(-1)!;
  heldTx.status = "capturedPendingSettlement";
  heldTx.code = 1;
  const body = JSON.stringify(store.anetKit.anetNotice("authcapture.created", heldTx));
  const signature = await store.anetKit.anetSignature(body);
  const send = async (value: string) => (await store.ask("POST", "/webhooks/payments/authorize-net", { body, headers: { "content-type": "application/json", "x-anet-signature": value } })).status;
  expect(await send(signature.replace(/.$/, (last) => (last === "0" ? "1" : "0")))).toBe(400);
  expect(orderIds()).toHaveLength(known);
  expect([await send(signature), await send(signature)]).toEqual([200, 200]);
  expect(orderIds()).toHaveLength(known + 1);
  await context.close();
});

test("a declined card says so, and a replaced account offers a new cart", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page).toHaveURL(`${SITE}/checkout/pay`);
  store.anet.nextChargeOutcome = "declined";
  try {
    await page.locator("[data-accept-ui-trigger]").click();
    await expect(page.locator("[data-accept-ui-error=CARD_DECLINED]")).toBeVisible();
  } finally {
    store.anet.nextChargeOutcome = "approved";
  }
  await page.goto("/checkout/success");
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "unpaid");

  const disconnected = await store.plugin("r_3brsc2on3bu673rn", "admin", { type: "form_submit", page: "/status", action_id: "disconnect_authorize_net_anyway", values: {} });
  const removeDraining = JSON.stringify(disconnected).match(/remove_draining:[0-9a-f]{16}/i)?.[0];
  if (removeDraining) {
    await store.plugin("r_3brsc2on3bu673rn", "admin", { type: "block_action", page: "/status", action_id: removeDraining, values: {} });
  }
  await store.connectAuthorizeNet("demo-other", store.anetKit.OTHER_SIGNATURE_KEY);
  await store.minute();
  await page.locator("[data-guest-cart-continue-payment]").click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "account-changed");
  await page.screenshot({ path: `runs/host-checkout/${info.project.name}-account-changed.png`, fullPage: true });
  await page.getByRole("button", { name: "Start a new cart" }).click();
  await expect(page).toHaveURL(`${SITE}/cart`);
  await expect(page.locator("[data-guest-cart-empty]")).toBeVisible();
  // The new account takes the next checkout.
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page).toHaveURL(`${SITE}/checkout/pay`);
  await expect(page.locator("[data-accept-ui-trigger]")).toHaveAttribute("data-apiLoginID", "demo-other");
  await context.close();
  expect(store.elsewhere).toEqual([]);
});

test("inventory admin workbench and API enforce administrator auth and CSRF on the built store", async ({}, info) => {
  const anonPage = await store.ask("GET", "/_emdash/admin/inventory");
  expect([302, 303, 401]).toContain(anonPage.status);
  expect(anonPage.text).not.toContain("InventoryWorkbench");

  const anonApi = await store.ask("GET", "/_emdash/api/dinkus/inventory/status");
  expect(anonApi.status).toBe(401);
  expect(anonApi.headers.get("cache-control")).toContain("no-store");

  const ownerPage = await store.ask("GET", "/_emdash/admin/inventory", { jar: store.owner });
  expect(ownerPage.status).toBe(200);
  expect(ownerPage.headers.get("cache-control")).toContain("no-store");
  expect(ownerPage.text).toContain('component-export="InventoryWorkbench"');
  expect(ownerPage.text).toContain("kumo-standalone");
  const initialCsrf = store.owner.get("dinkus_inv_csrf");
  expect(initialCsrf).toMatch(/^[0-9a-f]{64}$/i);

  // Opening a second admin workbench tab reuses the existing valid CSRF cookie instead of rotating it.
  const secondTab = await store.ask("GET", "/_emdash/admin/inventory", { jar: store.owner });
  expect(secondTab.status).toBe(200);
  expect(secondTab.headers.getSetCookie().some((cookie) => cookie.startsWith("dinkus_inv_csrf="))).toBe(false);
  expect(store.owner.get("dinkus_inv_csrf")).toBe(initialCsrf);

  const ownerStatus = await store.ask("GET", "/_emdash/api/dinkus/inventory/status", { jar: store.owner });
  expect(ownerStatus.status).toBe(200);
  expect(ownerStatus.json).toMatchObject({ ok: true, bound: true, active: false, workbench: "/_emdash/admin/inventory" });

  const missingCsrf = await store.ask("POST", "/_emdash/api/dinkus/inventory/handoff", {
    jar: store.owner,
    headers: { "sec-fetch-site": "same-origin" },
    body: { parts: [] },
  });
  expect(missingCsrf.status).toBe(403);

  // Hydrate the React 19 + Kumo workbench island in Chromium as the signed-in owner.
  const context = await store.shopper(browser, info), page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await context.addCookies([...store.owner].map(([name, value]) => ({ name, value, url: SITE, secure: true, httpOnly: true })));
  await page.goto("/_emdash/admin/inventory");
  await expect(page.getByRole("heading", { name: "Store Worker Inventory", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Activate Store Worker Inventory", exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
  await context.close();
  expect(store.elsewhere).toEqual([]);
});
