import { chromium, expect, test, type Browser } from "@playwright/test";

import { fillCheckout, openStore, SITE, type Store } from "./store.js";

// Checkout with the owner's own Authorize.net keys, on the built store (scripts/verify-host-checkout.mjs). The shopper
// leaves from the store's own pay page with a full-page form post. The tests share one store and run in order.
test.describe.configure({ mode: "serial" });
const PAYMENT_PAGE = "https://test.authorize.net/payment/payment";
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
const asked = () => store.anet.count("getHostedPaymentPageRequest");

test("the pay page posts the form token to Authorize.net alone, and the shopper returns to the receipt", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  const visits: Array<{ html: string; policy: string }> = [];
  page.on("response", async (response) => {
    if (response.url() === `${SITE}/checkout/pay`) visits.push({ policy: response.headers()["content-security-policy"] ?? "", html: await response.text().catch(() => "") });
  });
  const refused: string[] = [];
  page.on("console", (message) => { if (/Content.Security.Policy/i.test(message.text())) refused.push(message.text()); });
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  expect(page.url()).toBe(PAYMENT_PAGE);
  expect(refused).toEqual([]);

  // The whole page went, by one form post that carried the token and nothing else.
  const { token } = store.anet.tokens.at(-1)!;
  expect(store.posted.map(({ url, body }) => ({ url, fields: [...body] }))).toEqual([{ url: PAYMENT_PAGE, fields: [["token", token]] }]);
  expect(asked()).toBe(1);

  // Paid, and no notice or return has come yet: another tab at the pay page must not offer the form again.
  store.anet.pay();
  const other = await context.newPage();
  await other.goto("/checkout/pay");
  await expect(other).toHaveURL(`${SITE}/checkout/success`);
  await expect(other.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  expect(store.posted).toHaveLength(1);
  await page.locator("[data-back]").click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  expect(orderIds()).toHaveLength(1);
  await context.close();
});

test("EmDash's toolbar, there for a signed-in owner, does not keep the pay page from posting", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  await context.addCookies([...store.owner].map(([name, value]) => ({ name, value, url: SITE, secure: true, httpOnly: true })));
  const posts = store.posted.length;
  const answer = page.waitForResponse(`${SITE}/checkout/pay`);
  await page.goto("/checkout/pay", { waitUntil: "commit" });
  expect((await answer).headers()["cache-control"]).toContain("no-store");
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  expect(store.posted.slice(posts).map(({ url, body }) => [url, ...body.keys()])).toEqual([[PAYMENT_PAGE, "token"]]);
  await context.close();
});

test("with script off the shopper presses the button; every visit asks again and gets the same form", async ({}, info) => {
  const context = await store.shopper(browser, info), scripted = await context.newPage();
  await (await fillCheckout(scripted, "camp-mug")).click();
  await expect(scripted.locator("[data-provider-page=authorize-net]")).toBeVisible();
  const { token } = store.anet.tokens.at(-1)!, made = store.anet.tokens.length, posts = store.posted.length;

  const plain = await store.shopper(browser, info, { javaScriptEnabled: false });
  await plain.addCookies(await context.cookies(SITE));
  await context.close();
  const page = await plain.newPage();
  const answer = (await page.goto("/checkout/pay"))!, policy = answer.headers()["content-security-policy"]!;
  expect(answer.headers()).toMatchObject({ "cache-control": "no-store", "x-frame-options": "DENY", "x-content-type-options": "nosniff" });
  const directives = Object.fromEntries(policy.split("; ").map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1).join(" ")]));
  expect(directives).toMatchObject({ "form-action": "https://test.authorize.net", "frame-src": "'none'", "frame-ancestors": "'none'", "base-uri": "'none'" });
  expect(directives["script-src"]).toMatch(/^'nonce-[A-Za-z0-9+/=]{24}'$/);
  expect(policy).not.toContain("*");
  const form = page.locator("form");
  await expect(form).toHaveCount(1);
  expect(await form.evaluate((node: HTMLFormElement) => [node.getAttribute("method"), node.getAttribute("action"), node.getAttribute("target")])).toEqual(["post", PAYMENT_PAGE, null]);
  await expect(page.locator("form input")).toHaveCount(1);
  await expect(page.locator("form input[type=hidden][name=token]")).toHaveValue(token);
  await expect(page.locator("iframe, frame, object, embed")).toHaveCount(0);
  const button = page.getByRole("button", { name: "Continue to secure payment" });
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: `runs/host-checkout/${info.project.name}-pay.png`, fullPage: true });
  await page.reload();
  await expect(page.locator("form input[name=token]")).toHaveValue(token);
  expect(store.anet.tokens).toHaveLength(made);
  await button.click();
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  expect(store.posted).toHaveLength(posts + 1);

  // No other page may post a form anywhere else, and none is opened to it by the pay page's rule.
  for (const path of ["/", "/cart", "/checkout", "/checkout/success"]) {
    const other = await store.send(plain, "GET", path);
    expect(other.headers.get("content-security-policy") ?? "", path).not.toContain("authorize.net");
    expect(other.text, path).not.toContain(token);
  }
  // Closed without coming back: the timer finds the payment. Authorize.net has only lists, read round in two minutes.
  await plain.close();
  const known = orderIds().length;
  store.anet.pay();
  await store.minute();
  await store.minute();
  expect(orderIds()).toHaveLength(known + 1);
});

test("Authorize.net's signed notice pays the order; a forged one is refused", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  const known = orderIds().length, body = JSON.stringify(store.anetKit.anetNotice("authcapture.created", store.anet.pay()));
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
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  store.anet.decline();
  await page.locator("[data-back]").click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "unpaid");

  await store.plugin("r_3brsc2on3bu673rn", "admin", { type: "form_submit", page: "/status", action_id: "disconnect_authorize_net_anyway", values: {} });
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
  await expect(page.locator("[data-provider-page=authorize-net]")).toBeVisible();
  await context.close();
  expect(store.elsewhere).toEqual([]);
});
