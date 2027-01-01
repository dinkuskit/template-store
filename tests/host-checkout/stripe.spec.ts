import { readFileSync } from "node:fs";

import { chromium, expect, test, type Browser } from "@playwright/test";

import { GUEST_CART_MAX_LINES } from "../../starter/src/features/guest-cart/intent.js";
import { COMMERCE, CONTACT, EMAIL, fillCheckout, fillContact, openStore, PAYMENTS, shown, SITE, type Store } from "./store.js";

// Checkout with the owner's own Stripe key, on the built store (scripts/verify-host-checkout.mjs). The tests share one
// store and run in order.
test.describe.configure({ mode: "serial" });
let store: Store, browser: Browser;
test.beforeAll(async () => {
  test.setTimeout(300_000);
  store = await openStore();
  await store.product("camp-mug", "Camp mug", "25");
  browser = await chromium.launch({ args: store.launchArgs });
});
test.afterAll(async () => {
  await browser?.close();
  await store?.close();
});

const health = (jar?: Map<string, string>) => store.ask("GET", "/_emdash/api/dinkus/health", jar ? { jar } : {});
const orderIds = () => store.orders().map(({ paidOrder }) => paidOrder.orderId);
const sessionCalls = () => store.stripe.count("POST", "/v1/checkout/sessions");
const lastSession = () => [...store.stripe.sessions.values()].at(-1)!;
/** Sends Stripe's signed notice about a payment page. */
async function notify(type: string, object: unknown, { secret = store.stripeKit.PASTED_SECRET, ip = "192.0.2.10" } = {}) {
  const body = JSON.stringify(store.stripeKit.stripeEvent(type, object));
  return store.ask("POST", "/webhooks/payments/stripe", { body, headers: { "content-type": "application/json", "stripe-signature": await store.stripeKit.stripeSignature(body, secret), "cf-connecting-ip": ip } });
}

test("the store runs the npm Commerce, Payments and Email from its own config, with nothing installed", async () => {
  const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
  const { items } = await store.admin("GET", "/_emdash/api/admin/plugins");
  const found = (items as Array<{ id: string; version: string; enabled: boolean }>).filter(({ id }) => [COMMERCE, PAYMENTS, EMAIL].includes(id));
  expect(Object.fromEntries(found.map(({ id, version, enabled }) => [id, [version, enabled]]))).toEqual({
    [COMMERCE]: [dependencies["@dinkuskit/commerce"], true], [PAYMENTS]: [dependencies["@dinkuskit/payments"], true], [EMAIL]: [dependencies["@dinkuskit/email"], true],
  });
  // Each answers through its own route.
  expect((await store.ask("GET", `/_emdash/api/plugins/${COMMERCE}/catalog/public`)).text).toContain("Camp mug");
  for (const [id, page, words] of [[PAYMENTS, "/status", "Payment setup"], [EMAIL, "/store-emails", "Store emails"]] as const) {
    expect(JSON.stringify(await store.plugin(id, "admin", { type: "page_load", page }))).toContain(words);
  }
});

test("checkout opens once the owner's key is saved, and only an Administrator sees what is wrong", async () => {
  expect((await health()).status).toBe(401);
  const before = await health(store.owner);
  expect(before.json).toMatchObject({ checkoutOpen: false, state: "missing", warnings: ["timer_stale"],
    banners: [{ level: "error", code: "PAYMENTS_NOT_CONNECTED" }, { level: "warning", code: "TIMER_STALE" }] });
  await store.connectStripe();
  await store.minute();
  const after = await health(store.owner);
  expect(after.headers.get("cache-control")).toBe("no-store");
  expect(after.json).toEqual({ state: "compatible", checkoutOpen: true, code: null, warnings: [], banners: [] });
});

test("a shopper pays on Stripe's page and comes back to the receipt", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  const before = sessionCalls();
  await fillCheckout(page, "camp-mug");
  // The cart page's Check out saves a quantity typed without Update (template-cart-checkout-saves-quantities-20261123).
  await page.goto("/cart");
  await page.locator("[data-guest-cart-qty]").fill("3");
  await page.locator("[data-guest-cart-proceed]").click();
  await expect(page).toHaveURL(`${SITE}/checkout`);
  await (await fillContact(page)).click();
  await expect(page.locator("[data-provider-page=stripe]")).toBeVisible();
  expect(page.url()).toBe(String(lastSession().url));
  expect(sessionCalls()).toBe(before + 1);
  // What Commerce locked: three mugs at $25. Stripe is told to send the shopper back to the store's own pages.
  expect(lastSession()).toMatchObject({ amount_total: 7500 });
  const { form } = store.stripe.requests.filter(({ method, path }) => method === "POST" && path === "/v1/checkout/sessions").at(-1)!;
  expect([form.get("success_url"), form.get("cancel_url")]).toEqual([`${SITE}/checkout/success`, `${SITE}/cart`]);

  store.stripe.pay();
  await page.locator("[data-back]").click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
  await expect(page.locator("[data-guest-checkout-order]")).toContainText("Camp mug");
  await expect(page.locator("[data-guest-checkout-email]")).toHaveText(CONTACT.email);
  expect(orderIds()).toHaveLength(1);
  // Reloading, and the notice arriving late, change nothing.
  await page.reload();
  await expect(page.locator("[data-guest-checkout-order]")).toBeVisible();
  expect((await notify("checkout.session.completed", lastSession())).status).toBe(200);
  expect(orderIds()).toHaveLength(1);
  await page.screenshot({ path: `runs/host-checkout/${info.project.name}-stripe-receipt.png`, fullPage: true });
  await context.close();
});

test("someone signed in to the store checks out like any other shopper", async () => {
  // Their requests carry EmDash's whole runtime, which has no Registry manifest for a Commerce the config mounts.
  const jar = new Map(store.owner);
  const id = (await store.ask("GET", "/products/camp-mug")).text.match(/name="id" value="([^"]+)"/)![1]!;
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const send = (path: string, body: Record<string, string>) => store.ask("POST", path, { jar, headers: form, body: String(new URLSearchParams(body)) });
  expect((await send("/cart/add", { id, quantity: "1" })).status).toBe(303);
  let page = "";
  for (const path of ["/cart", "/checkout"]) {
    page = (await store.ask("GET", path, { jar })).text;
    expect(page).not.toContain("Checkout is not available yet");
    expect(page).toContain(path === "/cart" ? "data-guest-cart-proceed" : "data-guest-cart-checkout");
  }
  const calls = sessionCalls(), known = orderIds().length;
  const started = await send("/checkout", { ...CONTACT, ...shown(page) });
  expect([started.status, started.headers.get("location"), sessionCalls()]).toEqual([303, String(lastSession().url), calls + 1]);
  store.stripe.pay();
  expect((await store.ask("GET", "/checkout/success", { jar })).text).toContain('data-guest-checkout-return-state="paid"');
  expect(orderIds()).toHaveLength(known + 1);
});

test("another tab never turns an open or finished payment into something else", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage(), stale = await context.newPage(), oldest = await context.newPage();
  await fillCheckout(stale, "camp-mug");
  await oldest.goto("/checkout");
  const pay = await fillContact(oldest);
  await page.goto("/checkout");
  await (await fillContact(page)).click();
  await expect(page.locator("[data-provider-page=stripe]")).toBeVisible();
  // The other tab's form is about an order that has started meanwhile: it is told so, and goes nowhere by itself.
  const calls = sessionCalls();
  await stale.locator("[data-guest-cart-checkout]").click();
  await expect(stale.locator("[data-checkout-validation-summary]")).toContainText("Your payment is already open");
  await expect(stale.locator("[data-guest-cart-continue-payment]")).toBeVisible();
  expect(sessionCalls()).toBe(calls);

  // Paid, and before the shopper is back the other tab adds something: that goes into a new cart, and the order stands.
  const known = orderIds().length;
  store.stripe.pay();
  await stale.goto("/products/camp-mug");
  await stale.locator("[data-add-to-cart]").click();
  await expect(stale.locator("[data-add-to-cart-status]")).toHaveText("Added to your cart.");
  expect(orderIds()).toHaveLength(known + 1);
  // A form still open for the paid cart never buys the new one.
  await pay.click();
  await expect(oldest.locator("[data-checkout-validation-summary]")).toContainText("Your cart changed in another tab.");
  expect(sessionCalls()).toBe(calls);
  await page.locator("[data-back]").click();
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "no-cart");
  await expect(page.locator("[data-guest-checkout-return-status]")).toContainText("If you just paid, your confirmation email has your order details.");
  await context.close();
});

// Ported from PR #405 by @saarius (9b1c969ec4053189b1402b6114bafe2c6271c65a), updated to D12 409 ATTEMPT_MISMATCH.
test("Continue in an old tab never opens a newer payment, even for the same cart", async ({}, info) => {
  const context = await store.shopper(browser, info, { javaScriptEnabled: false });
  const { catalogItemId: id } = await store.product("ridge-guide", "Ridge guide", "25");
  await store.send(context, "POST", "/cart/add", new URLSearchParams({ id, quantity: "1" }));
  expect((await store.checkout(context)).status).toBe(303);
  expect(lastSession().amount_total).toBe(2500);
  const tabs = [];
  for (const path of ["/cart", "/checkout", "/checkout/success"]) {
    const tab = await context.newPage();
    await tab.goto(path);
    await expect(tab.locator("[data-guest-cart-continue-payment]")).toBeVisible();
    tabs.push(tab);
  }
  store.stripe.expire();
  const change = await store.send(context, "POST", "/cart/change.js", new URLSearchParams({ id, quantity: "2" }));
  expect(change.json.cart.itemCount).toBe(2);
  expect((await store.checkout(context)).status).toBe(303);
  expect(lastSession().amount_total).toBe(5000);
  const calls = sessionCalls();
  for (const tab of tabs) {
    await tab.locator("[data-guest-cart-continue-payment]").click();
    expect(tab.url()).toBe(`${SITE}/checkout`);
    await expect(tab.locator("[data-checkout-validation-summary]")).toContainText("Your cart changed in another tab.");
  }
  // A tab opened before the upgrade has no payment tag. It must also fail closed with 409 ATTEMPT_MISMATCH.
  expect((await store.send(context, "POST", "/checkout", new URLSearchParams({ intent: "continue" }))).status).toBe(409);
  // The redrawn checkout and the other fresh forms all resume the second session.
  const current = tabs[0]!;
  for (const path of [null, "/cart", "/checkout/success"]) {
    if (path) await current.goto(path);
    await current.locator("[data-guest-cart-continue-payment]").click();
    await expect(current.locator("[data-provider-page=stripe]")).toBeVisible();
    expect(current.url()).toBe(String(lastSession().url));
  }
  expect(sessionCalls()).toBe(calls);
  store.stripe.expire();
  await context.close();
});

test("a checkout form left open buys nothing the shopper wasn't shown, not even for $0", async ({}, info) => {
  const mug = (await store.ask("GET", "/products/camp-mug")).text.match(/name="id" value="([^"]+)"/)![1]!;
  const free = async (slug: string, title: string) => ({ id: (await store.product(slug, title, "0")).catalogItemId, title });
  const items = { mug: { id: mug, title: "Camp mug" }, east: await free("east-map", "East trail map"), west: await free("west-map", "West trail map") };
  type Item = keyof typeof items;
  const titles = (some: Item[]) => some.map((item) => items[item].title).sort();
  const changes: Array<{ name: string; before: Item[]; remove: Item; add?: Item; after: Item[]; subtotal: string }> = [
    { name: "paid-item-removed", before: ["east", "mug"], remove: "mug", after: ["east"], subtotal: "$25.00" },
    { name: "free-item-swapped", before: ["east"], remove: "east", add: "west", after: ["west"], subtotal: "$0.00" },
  ];
  for (const { name, before, remove, add, after, subtotal } of changes) {
    // Script off: a plain form, which nothing draws again by itself.
    const context = await store.shopper(browser, info, { javaScriptEnabled: false }), page = await context.newPage(), other = await context.newPage();
    const put = (item: Item) => store.send(context, "POST", "/cart/add", new URLSearchParams({ id: items[item].id, quantity: "1" }));
    // Commerce keeps a cart's lines by item id, so their order says nothing.
    const sees = async (expected: Item[], total: string) => {
      await expect.poll(async () => (await page.locator("[data-guest-cart-line] h2").allTextContents()).sort()).toEqual(titles(expected));
      await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText(total);
    };
    for (const item of before) await put(item);
    await page.goto("/checkout");
    const pay = await fillContact(page);
    await sees(before, subtotal);

    if (add) await put(add);
    await other.goto("/cart");
    await other.locator(`[data-guest-cart-remove="${items[remove].id}"]`).click();
    await expect(other.locator("[data-guest-cart-line] h2")).toHaveText(titles(after));
    await sees(before, subtotal);

    const known = orderIds().length, pages = sessionCalls();
    // By key: with script off, Playwright's click waits half a minute more after a form that was refused.
    await pay.focus();
    const [answer] = await Promise.all([page.waitForResponse((response) => response.request().method() === "POST"), page.keyboard.press("Enter")]);
    expect(answer.status()).toBe(422);
    await expect(page.locator("[data-checkout-validation-summary]")).toHaveText("Your cart or a price changed since you opened this page. Check your items and total, then continue.");
    await sees(after, "$0.00");
    expect([orderIds().length, sessionCalls()]).toEqual([known, pages]);
    await page.screenshot({ path: `runs/host-checkout/${info.project.name}-changed-${name}.png`, fullPage: true });

    // What was typed is still there, so another look is all it takes.
    await expect(page.locator("[data-guest-cart-email]")).toHaveValue(CONTACT.email);
    await expect(page.locator("[data-guest-cart-billing-line1]")).toHaveValue(CONTACT["billing[line1]"]);
    await expect(page.locator("[data-guest-cart-billing-country]")).toHaveValue("US");
    await page.locator("[data-guest-cart-checkout]").click();
    await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "paid");
    await expect(page.locator("[data-guest-checkout-item]")).toHaveCount(after.length);
    await expect(page.locator("[data-guest-checkout-order]")).toContainText(titles(after)[0]!);
    expect([orderIds().length, sessionCalls()]).toEqual([known + 1, pages]);
    await context.close();
  }
});

test("a quantity draft cannot undo another tab's Add on a different line", async ({}, info) => {
  const first = (await store.product("forest-map", "Forest map", "19")).catalogItemId;
  const second = (await store.product("city-map", "City map", "26")).catalogItemId;
  for (const javaScriptEnabled of [false, true]) {
    const context = await store.shopper(browser, info, { javaScriptEnabled });
    try {
      const page = await context.newPage();
      const add = (id: string) => store.send(context, "POST", "/cart/add", new URLSearchParams({ id, quantity: "1" }));
      const qty = (id: string) => page.locator(`[data-guest-cart-qty="${id}"]`);
      await add(first);
      await add(second);
      await page.goto("/cart");
      await qty(second).fill("2");
      await add(first);

      // A stale save would also leave three items, but the wrong three. Check both ids and the saved subtotal.
      const button = javaScriptEnabled ? `[data-guest-cart-update="${second}"]` : "[data-guest-cart-proceed]";
      await page.locator(button).press("Enter");
      await expect(page.locator("[data-guest-cart-alert]")).toContainText("Your cart changed in another tab");
      await expect(qty(first)).toHaveValue("2");
      await expect(qty(second)).toHaveValue("1");
      await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$64.00");

      // The new form works, including after the script swapped it in.
      await qty(second).fill("2");
      await page.locator("[data-guest-cart-proceed]").press("Enter");
      await expect(page).toHaveURL(`${SITE}/checkout`);
      await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$90.00");
    } finally { await context.close(); }
  }
});

test("one Update can remove two items that sold out and keep the rest of the cart", async ({}, info) => {
  const keep = (await store.product("trail-guide", "Trail guide", "12")).catalogItemId;
  const maps = [(await store.product("hill-map", "Hill map", "5")).catalogItemId, (await store.product("lake-map", "Lake map", "5")).catalogItemId];
  const stock = async (stockStatus: string) => {
    for (const catalogItemId of maps) await store.plugin(COMMERCE, "catalog", { op: "prices", catalogItemId, regular: "5", sale: "", stockStatus });
  };
  const pages = sessionCalls();
  for (const javaScriptEnabled of [false, true]) {
    const context = await store.shopper(browser, info, { javaScriptEnabled }), page = await context.newPage();
    await stock("in-stock");
    for (const id of [keep, ...maps]) await store.send(context, "POST", "/cart/add", new URLSearchParams({ id, quantity: "1" }));
    await stock("out-of-stock");
    await page.goto("/cart");
    await expect(page.locator("[data-guest-cart-proceed]")).toBeDisabled();
    for (const id of maps) {
      const quantity = page.locator(`[data-guest-cart-qty="${id}"]`);
      await expect(quantity).toHaveAccessibleDescription(/quantity to 0.+Update/);
      await quantity.fill("0");
    }
    await page.locator(`[data-guest-cart-update="${maps[0]}"]`).press("Enter");
    await expect(page.locator("[data-guest-cart-line] h2")).toHaveText(["Trail guide"]);
    await page.reload();
    await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$12.00");
    await expect(page.locator("[data-guest-cart-proceed]")).toBeEnabled();
    await context.close();
  }
  expect(sessionCalls()).toBe(pages);
});

test("a cart that costs more by now is shown again before Stripe is asked", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage(), other = await context.newPage();
  const pay = await fillCheckout(page, "camp-mug"), pages = sessionCalls();
  await other.goto("/cart");
  await other.locator("[data-guest-cart-qty]").fill("3");
  await other.locator("[data-guest-cart-update]").click();
  await expect(other.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$75.00");
  await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$25.00");
  await pay.click();
  await expect(page.locator("[data-checkout-validation-summary]")).toContainText("Your cart or a price changed");
  await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$75.00");
  expect(sessionCalls()).toBe(pages);
  await page.locator("[data-guest-cart-checkout]").click();
  await expect(page.locator("[data-provider-page=stripe]")).toBeVisible();
  expect(lastSession()).toMatchObject({ amount_total: 7500 });
  await context.close();
});

test("a shopper who closes the tab is still paid for, by the timer alone", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page.locator("[data-provider-page=stripe]")).toBeVisible();
  const known = orderIds();
  store.stripe.pay();
  await context.close();
  // No notice and no return.
  expect(orderIds()).toEqual(known);
  await store.minute();
  expect(orderIds()).toHaveLength(known.length + 1);
  await store.minute();
  expect(orderIds()).toHaveLength(known.length + 1);
});

test("a shopper who comes back unpaid goes on to the same payment page, and a page that ran out frees the cart", async ({}, info) => {
  // With script off: every step is a plain form or link.
  const context = await store.shopper(browser, info, { javaScriptEnabled: false }), page = await context.newPage();
  const cart = (await store.ask("GET", "/products/camp-mug")).text.match(/name="id" value="([^"]+)"/)![1]!;
  await store.send(context, "POST", "/cart/add", new URLSearchParams({ id: cart, quantity: "2" }));
  const start = (extra = {}) => store.checkout(context, extra);
  const cartRecord = () => store.rows("checkout_carts").at(-1)! as { news?: boolean };
  expect((await start()).status).toBe(303);
  // The news box was left alone (commerce-abandoned-cart-email-20261122).
  expect(cartRecord().news).toBeUndefined();
  const opened = lastSession(), calls = store.stripe.sessions.size;

  await page.goto("/checkout/success");
  await expect(page.locator("[data-guest-checkout-return]")).toHaveAttribute("data-guest-checkout-return-state", "unpaid");
  await page.screenshot({ path: `runs/host-checkout/${info.project.name}-unpaid.png`, fullPage: true });
  await page.goto("/cart");
  await expect(page.locator("[data-guest-cart-qty]").first()).toBeDisabled();
  await page.screenshot({ path: `runs/host-checkout/${info.project.name}-cart-held.png`, fullPage: true });
  await page.locator("[data-guest-cart-continue-payment]").click();
  await expect(page.locator("[data-provider-page=stripe]")).toBeVisible();
  expect(page.url()).toBe(String(opened.url));
  expect(store.stripe.sessions.size).toBe(calls);

  // Held while the page is open, even for a script that asks.
  const change = async (quantity: string) => (await store.send(context, "POST", "/cart/change.js", new URLSearchParams({ id: cart, quantity }))).json;
  expect((await change("3")).error.code).toBe("CHECKOUT_FROZEN");
  store.stripe.expire();
  // The change itself finds out that the payment page ran out.
  expect(await change("3")).toMatchObject({ ok: true, cart: { itemCount: 3 }, checkout: { open: false, continueUrl: null } });

  expect((await start({ news: "on" })).headers.get("location")).toBe(String(lastSession().url));
  expect(cartRecord().news).toBe(true);
  store.stripe.expire();
  await page.goto("/checkout");
  await page.locator("[data-guest-cart-continue-payment]").click();
  await expect(page).toHaveURL(`${SITE}/checkout?cart_error=NOT_PAID`);
  await expect(page.locator("[data-checkout-validation-summary]")).toContainText("Your payment was not completed.");
  await expect(page.locator("[data-guest-cart-checkout]")).toBeEnabled();
  await context.close();
});

test("a notice is saved once whatever happens to it, and only when Stripe signed it", async ({}, info) => {
  const context = await store.shopper(browser, info), page = await context.newPage();
  await (await fillCheckout(page, "camp-mug")).click();
  await expect(page.locator("[data-provider-page=stripe]")).toBeVisible();
  store.stripe.pay();
  const session = lastSession(), known = orderIds();

  const forged = await notify("checkout.session.completed", session, { secret: `${store.stripeKit.PASTED_SECRET}x` });
  expect([forged.status, forged.headers.get("x-content-type-options"), forged.headers.get("cache-control")]).toEqual([400, "nosniff", "no-store"]);
  expect((await store.ask("POST", "/webhooks/payments/stripe", { body: "x".repeat(256 * 1024 + 1), headers: { "content-type": "application/json" } })).status).toBe(413);
  expect((await store.ask("GET", "/webhooks/payments/stripe")).status).toBe(405);
  expect((await store.ask("POST", "/webhooks/payments/%73tripe", { body: "{}" })).status).toBe(405);
  expect((await store.ask("POST", "/webhooks/payments/paypal", { body: "{}" })).status).toBe(405);
  expect(orderIds()).toEqual(known);

  // Commerce can't take it now: Payments has saved it, so Stripe hears 200 and the timer finishes the order.
  await store.admin("POST", `/_emdash/api/admin/plugins/${COMMERCE}/disable`, {});
  expect((await notify("checkout.session.completed", session)).status).toBe(200);
  await store.admin("POST", `/_emdash/api/admin/plugins/${COMMERCE}/enable`, {});
  expect(orderIds()).toEqual(known);
  await store.minute();
  expect(orderIds()).toHaveLength(known.length + 1);
  expect((await notify("checkout.session.completed", session)).status).toBe(200);
  expect(orderIds()).toHaveLength(known.length + 1);
  await context.close();
});

test("no plugin door that makes an order paid opens from outside, and neither does Commerce's public start", async () => {
  const event = { evidence: { orderId: "order:none" }, proof: { kid: "v1", signature: "0".repeat(64) } };
  const door = `/_emdash/api/plugins/${COMMERCE}/checkout/financial-event`;
  expect((await store.ask("POST", door, { body: event, headers: { origin: SITE, "x-emdash-request": "1" } })).status).toBe(401);
  const asOwner = await store.ask("POST", door, { body: event, jar: store.owner });
  expect(asOwner.status).toBeGreaterThanOrEqual(400);
  expect(asOwner.text).toContain("STORE_ONLY");
  for (const path of [`/_emdash/api/plugins/${COMMERCE}/checkout/guest/start`, `/_emdash/api/plugins/${COMMERCE}/checkout/guest/%73tart`]) {
    expect((await store.ask("POST", path, { body: { contact: {} }, headers: { origin: SITE } })).status).toBe(405);
  }
});

test("no request can ask for a demo: the store answers from its own D1, and Stripe sends the shopper back to its own address", async () => {
  const session = "01KD8Z0000ABCDEFGHJKMNPQRS", evil = "https://evil.example";
  const settings = { __playgroundDb: "1", isDemoStore: "true", demo: "1", DINKUS_CHECKOUT_ENABLED: "1", EMDASH_SITE_URL: evil };
  const asking = String(new URLSearchParams(settings));
  const claims = {
    "x-playground-db": "1", "x-demo-store": "true", "x-forwarded-host": "evil.example", forwarded: "host=evil.example", referer: `${evil}/`,
    "x-astro-locals": JSON.stringify({ __playgroundDb: {}, __playgroundEnv: settings, isDemoStore: true }),
  };
  const cookies = { emdash_playground: session, "__Host-emdash_playground": session, __playgroundDb: "1", isDemoStore: "true" };
  const cookie = Object.entries(cookies).map((pair) => pair.join("=")).join("; ");
  for (const path of ["/", "/products/camp-mug", "/cart", "/checkout", "/checkout/success", "/cart.js", "/playground-tour", "/connect-to-dinkuskit"]) {
    const plain = await store.ask("GET", path), asked = await store.ask("GET", `${path}?${asking}`, { headers: { ...claims, cookie } });
    expect([asked.status, asked.text], path).toEqual([plain.status, plain.text]);
    expect(asked.text, path).not.toMatch(/data-store-demo-banner|data-playground|data-sandbox-checkout|data-demo-placeholder|evil\.example/);
  }
  const product = await store.ask("GET", `/products/camp-mug?${asking}`, { headers: { ...claims, cookie } });
  expect([product.status, /<h1[^>]*>Camp mug<\/h1>/.test(product.text)]).toEqual([200, true]);

  const jar = new Map(Object.entries(cookies)), headers = { ...claims, "cf-connecting-ip": "192.0.2.88" };
  const post = (path: string, fields: Record<string, string>) =>
    store.ask("POST", `${path}?${asking}`, { jar, headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: String(new URLSearchParams(fields)) });
  expect((await post("/cart/add", { id: product.text.match(/name="id" value="([^"]+)"/)![1]!, quantity: "1" })).status).toBe(303);
  const form = await store.ask("GET", `/checkout?${asking}`, { jar, headers });
  const started = await post("/checkout", { ...CONTACT, ...shown(form.text), successUrl: evil, cancelUrl: "//evil.example", success_url: evil });
  expect([started.status, new URL(started.headers.get("location")!).hostname]).toEqual([303, "checkout.stripe.com"]);
  const sent = store.stripe.requests.filter(({ method, path }) => method === "POST" && path === "/v1/checkout/sessions").at(-1)!.form;
  expect(["success_url", "cancel_url"].map((name) => sent.get(name)!.split("?")[0])).toEqual([`${SITE}/checkout/success`, `${SITE}/cart`]);
  expect([...sent.values()].filter((value) => value.includes("evil.example"))).toEqual([]);
});

test("a full cart of long-named choices goes to Stripe, and an order with nothing to pay needs no payment page", async ({}, info) => {
  const catalog = (body: unknown) => store.plugin(COMMERCE, "catalog", body);
  const label = (prefix: string) => prefix.padEnd(160, "山"), key = (prefix: string) => prefix.padEnd(160, "x");
  const { item: { id: entryId } } = await store.admin("POST", "/_emdash/api/content/products", { slug: "trail-maps", data: { title: "Trail maps" } });
  const member = (i: number) => ({ commandId: `trail-map-${i}`, name: label(`Trail map ${i}`), sku: `TRAIL-${i}`, fulfillment: "digital" });
  const choice = (i: number) => ({ valueId: key(`edition-${i}-`), label: label(`Edition ${i} `) });
  const { catalogItemId: parent } = await catalog({ op: "create", entryId, ...member(0) });
  let { product } = await catalog({ op: "option", productId: parent, optionId: key("edition"), optionLabel: label("Edition "),
    values: Array.from({ length: 8 }, (_, i) => ({ ...choice(i), member: i ? member(i) : { catalogItemId: parent, fulfillment: "digital" } })) });
  for (let i = 8; i < GUEST_CART_MAX_LINES; i += 1) {
    ({ product } = await catalog({ op: "option", productId: parent, expectedRevision: product.revision, ...member(i), selections: [{ optionId: key("edition"), ...choice(i) }] }));
  }
  const ids: string[] = product.members.map(({ catalogItemId }: { catalogItemId: string }) => catalogItemId);
  expect(ids).toHaveLength(GUEST_CART_MAX_LINES);
  const price = (catalogItemId: string, regular: string) => catalog({ op: "prices", productId: parent, catalogItemId, regular, sale: "", stockStatus: "in-stock" });
  for (const [index, id] of ids.entries()) await price(id, index === 0 ? "12.50" : "0");
  await store.admin("POST", `/_emdash/api/content/products/${entryId}/publish`, {});

  for (const free of [false, true]) {
    if (free) await price(ids[0]!, "0");
    const context = await store.shopper(browser, info, { javaScriptEnabled: false });
    await store.send(context, "POST", "/cart/add", new URLSearchParams({ id: ids[0]!, quantity: "1" }));
    const { cart } = (await store.send(context, "GET", "/cart.js")).json;
    const saved = await store.send(context, "POST", "/cart/update.js", { version: cart.version, lines: ids.map((catalogItemId) => ({ catalogItemId, quantity: 1 })) });
    expect(saved.json.cart.lines).toHaveLength(ids.length);
    const before = sessionCalls(), known = orderIds().length;
    const checkout = await store.checkout(context);
    expect([checkout.status, sessionCalls() - before]).toEqual([303, free ? 0 : 1]);
    expect(checkout.headers.get("location")).toBe(free ? "/checkout/success" : String(lastSession().url));
    if (!free) store.stripe.pay();
    const page = await context.newPage();
    const receipt = await page.goto("/checkout/success");
    expect(receipt!.headers()["cache-control"]).toContain("no-store");
    await expect(page.locator("[data-guest-checkout-item]")).toHaveCount(ids.length);
    expect(orderIds()).toHaveLength(known + 1);
    await context.close();
  }
});

test("the agents' tools stay off until the owner turns them on, and read orders without the shopper", async () => {
  const mcp = (token: string, method: string, params: Record<string, unknown> = {}) => store.ask("POST", "/_emdash/api/mcp", {
    body: { jsonrpc: "2.0", id: 1, method, params },
    headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` },
  });
  const { token } = await store.admin("POST", "/_emdash/api/admin/api-tokens", { name: "agent", scopes: ["mcp:tools:dinkus-host-catalog", "mcp:tools:dinkus-host-orders"] });
  const names = async () => ((await mcp(token, "tools/list")).json.result.tools as Array<{ name: string }>).map(({ name }) => name).filter((name) => name.startsWith("dinkus-host-"));
  expect(await names()).toEqual([]);
  for (const id of ["dinkus-host-catalog", "dinkus-host-orders"]) await store.admin("PUT", `/_emdash/api/admin/plugins/${id}/mcp`, { enabled: true });
  expect((await names()).sort()).toEqual(["dinkus-host-catalog__dinkus_catalog_list", "dinkus-host-catalog__dinkus_catalog_show", "dinkus-host-orders__dinkus_orders_list", "dinkus-host-orders__dinkus_orders_show"]);
  const products = await mcp(token, "tools/call", { name: "dinkus-host-catalog__dinkus_catalog_list", arguments: {} });
  expect(products.text).toContain("Camp mug");
  const orders = await mcp(token, "tools/call", { name: "dinkus-host-orders__dinkus_orders_list", arguments: {} });
  expect(orders.json.result.isError ?? false).toBe(false);
  expect(orders.text).toContain(orderIds()[0]);
  for (const secret of ["private-shopper", "Private Shopper", "Hidden Way"]) expect(orders.text).not.toContain(secret);
});

test("Commerce's news of a paid order reaches Email, and no sender is missing", async () => {
  // Commerce gives its news out a minute after the order. Email keeps the order's number; its id goes once the email is sent.
  await expect(async () => {
    await store.minute();
    expect(JSON.stringify(store.rows("emails", EMAIL))).toContain(`Order #${store.orders()[0]!.number} confirmed`);
  }).toPass({ timeout: 120_000, intervals: [5_000] });
  expect((await health(store.owner)).json).toMatchObject({ checkoutOpen: true, warnings: [], banners: [] });
  expect(store.logs.filter((line) => line.includes("SENDER_MISSING"))).toEqual([]);
});

test("notices are counted apart from shoppers, and nothing reached DinkusKit or anyone else", async () => {
  const ip = "192.0.2.77", from = { "cf-connecting-ip": ip };
  const notice = async (provider = "stripe") => (await store.ask("POST", `/webhooks/payments/${provider}`, { body: "{}", headers: from })).status;
  // The limit is 120 a minute, and a new minute can start on the way there.
  const heard = new Set<number>();
  for (let sent = 0; sent < 400 && !heard.has(429); sent += 20) for (const status of await Promise.all(Array.from({ length: 20 }, () => notice()))) heard.add(status);
  expect([...heard].sort()).toEqual([400, 429]);
  expect((await store.ask("GET", "/robots.txt", { headers: from })).status).toBe(200);
  expect(await notice("authorize-net")).not.toBe(429);
  expect(store.elsewhere).toEqual([]);
});
