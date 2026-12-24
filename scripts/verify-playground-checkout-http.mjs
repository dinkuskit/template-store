/**
 * Real-HTTP paid-order proof for the playground's Stripe TEST checkout, on the built playground Worker with
 * Commerce's Registry build installed in-store (template-one-build-registry-20261031). A local stand-in for the
 * Payments service answers the passes, sessions and lookups the playground's checkout guard forwards.
 *
 * It proves the store's own server cart (template-cart-real-form-20261113), with no page script:
 * - a configured playground visitor adds to the cart with the plain form, posts the checkout form, is sent to
 *   Stripe, and the thank-you page draws the paid order from the cart cookie alone;
 * - a foreign or reset visitor holding the same cart key sees no order, and Commerce's own cart route refuses
 *   them before any Payments call or order disclosure;
 * - the paid order still shows after the Worker restarts (the binding is read back from SQLite);
 * - an expired binding is refused;
 * - without the trusted store origin, the cart shows checkout unavailable and nothing reaches Commerce or Payments.
 *
 * Pass --no-build to reuse the current playground build.
 */
import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildPlaygroundWorker,
  PLAYGROUND_PROOF_SITE,
  startPlaygroundVisitor,
  startPlaygroundWorker,
} from "./lib/playground-worker-proof.mjs";
import { playgroundCommerceRuntimeId } from "./lib/playground-commerce.mjs";

const root = resolve(import.meta.dirname, "..");
const artifact = resolve(root, ".artifacts/playground-http-proof");
rmSync(artifact, { recursive: true, force: true });
mkdirSync(artifact, { recursive: true });
const persistTo = join(artifact, "state");
// The id the playground build installs the pinned Commerce under (a beta pin is the beta listing).
const COMMERCE = `/_emdash/api/plugins/${playgroundCommerceRuntimeId()}`;
const trace = [];
const calls = [];

// Each attempt keeps one session, opened when Payments is first asked for it.
const sessions = new Map();
function sessionFor(attemptId) {
  if (!sessions.has(attemptId)) {
    const createdAt = Math.floor(Date.now() / 1000);
    sessions.set(attemptId, { sessionId: `cs_${attemptId}`, redirectUrl: "https://checkout.stripe.com/c/pay/cs_proof", createdAt, expiresAt: createdAt + 1860 });
  }
  return sessions.get(attemptId);
}
// A pass shaped like DinkusKit.com's: Commerce admits it by its claims before any Payments call.
const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const pass = () => {
  const now = Math.floor(Date.now() / 1000);
  return `${part({ alg: "ES256", typ: "JWT" })}.${part({ iss: "https://dinkuskit.com/account", aud: "dinkus-payments",
    sub: "store:playground", site_id: "playground", scope: "payments:checkout", iat: now, exp: now + 600 })}.c2ln`;
};
// Stripe says "open" until the shopper finishes paying; the proof flips this after it checks the unpaid page.
let stripePaid = false;
const payments = createServer(async (request, response) => {
  const body = await new Promise((resolveBody) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => resolveBody(text));
  });
  const parsed = body ? JSON.parse(body) : null;
  calls.push({ path: request.url, attemptId: parsed?.attemptId ?? null, clientIp: request.headers["x-dinkus-client-ip"] ?? null });
  if (request.url === "/api/store-passes") return json(response, { access_token: pass(), token_type: "Bearer", expires_in: 600 });
  if (request.url === "/v1/checkout/session") {
    return json(response, { outcome: "open", attemptId: parsed.attemptId, total: parsed.total, session: sessionFor(parsed.attemptId) });
  }
  if (request.url === "/v1/checkout/lookup") {
    if (!stripePaid) return json(response, { outcome: "open", attemptId: parsed.attemptId, total: parsed.total, session: sessionFor(parsed.attemptId) });
    return json(response, { outcome: "paid", attemptId: parsed.attemptId, total: parsed.total,
      paymentId: `pay_${parsed.attemptId}`, session: sessionFor(parsed.attemptId) });
  }
  response.writeHead(404); response.end();
});
function json(response, value) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}
await new Promise((resolveReady) => payments.listen(0, "127.0.0.1", resolveReady));
const paymentsUrl = `http://127.0.0.1:${payments.address().port}`;

const port = 4397;
const READY = {
  DINKUS_CHECKOUT_ENABLED: "1",
  DINKUS_LOCAL_PROOF: "1",
  PAYMENTS_URL: "https://payments.dinkuskit.com",
  PAYMENTS_LOCAL_HTTP_URL: paymentsUrl,
  PAYMENTS_STORE_PASSES_URL: `${paymentsUrl}/api/store-passes`,
  PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
  // The trusted return origin admission requires; the last phase proves checkout stays unavailable without it.
  EMDASH_SITE_URL: PLAYGROUND_PROOF_SITE,
};

buildPlaygroundWorker();
let server = await startPlaygroundWorker({ name: "checkout-proof", port, vars: READY, persistTo });
const base = server.base;
const PROOF_EMAIL = "proof@example.test";
const PROOF_TRACKING = "9400111899223100001234";

async function request(path, cookie, body, capability = "capability-proof", origin = PLAYGROUND_PROOF_SITE) {
  const before = calls.length;
  const response = await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body), headers: {
    "content-type": "application/json", origin, cookie, "cf-connecting-ip": "203.0.113.7",
    "x-commerce-guest-capability": capability,
  } });
  const jsonBody = await response.json().catch(() => null);
  const entry = { path, cookie: cookie.replace(/=[^;]*/g, "=redacted"), status: response.status, body: jsonBody, paymentsCalls: calls.length - before };
  trace.push(entry);
  return entry;
}
/** A plain form post, as a browser with script off sends it; redirects are read, not followed. */
async function form(path, cookie, fields, origin = PLAYGROUND_PROOF_SITE) {
  const before = calls.length;
  const response = await fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams(fields), redirect: "manual", headers: {
    origin, "sec-fetch-site": origin === PLAYGROUND_PROOF_SITE ? "same-origin" : "cross-site", cookie, "cf-connecting-ip": "203.0.113.7",
  } });
  const setCookies = response.headers.getSetCookie();
  const entry = { path, status: response.status, location: response.headers.get("location"), setCookies: setCookies.map((c) => c.replace(/=[^;]*/, "=redacted")),
    paymentsCalls: calls.length - before, html: response.status === 200 || response.status === 422 ? await response.text() : "" };
  trace.push({ ...entry, html: undefined });
  return { ...entry, setCookies };
}
async function page(path, cookie) {
  const before = calls.length;
  const response = await fetch(`${base}${path}`, { headers: { cookie, "cf-connecting-ip": "203.0.113.7" }, redirect: "manual" });
  const html = await response.text();
  const entry = { path, status: response.status, location: response.headers.get("location"),
    state: html.match(/data-guest-checkout-return-state="([a-z-]+)"/)?.[1] ?? null,
    order: html.match(/data-guest-checkout-order-number>Order ([^<]+)</)?.[1] ?? null, paymentsCalls: calls.length - before,
    // The paid order's own email and addresses (commerce-thank-you-contact-20261113); no other page shows them.
    email: html.match(/data-guest-checkout-email>([^<]+)</)?.[1] ?? null,
    shipTo: html.match(/data-guest-checkout-address>([^<]+)</)?.[1] ?? null,
    billTo: html.match(/data-guest-checkout-billing>([^<]+)</)?.[1] ?? null,
    contactShown: html.includes(PROOF_EMAIL) || html.includes("1 Test Way"),
    // Where Orders has the order now, with the owner's tracking once Completed (commerce-guest-order-status-20261115).
    fulfillment: html.match(/data-guest-checkout-fulfillment="([a-z]+)"/)?.[1] ?? null,
    tracking: html.match(/data-guest-checkout-tracking>Tracking number: ([^<]+)</)?.[1] ?? null };
  trace.push(entry);
  return entry;
}
/** What the checkout page's form says of the cart it shows, which checkout starts from (template-store#287). */
async function shown(cookie) {
  const response = await fetch(`${base}/checkout`, { headers: { cookie, "cf-connecting-ip": "203.0.113.7" } });
  return { reviewToken: (await response.text()).match(/name="reviewToken" value="([^"]+)"/)?.[1] ?? "" };
}
async function cartAdmission(cookie) {
  const response = await fetch(`${base}/cart`, { headers: { cookie, "cf-connecting-ip": "203.0.113.7" } });
  const html = await response.text();
  if (!response.ok) throw new Error(`cart page status ${response.status}: ${html.slice(0, 300)}`);
  return html.match(/data-checkout-available="(true|false)"/)?.[1] ?? null;
}
async function warmSession(cookie) {
  const response = await fetch(`${base}/playground`, { headers: { origin: PLAYGROUND_PROOF_SITE, cookie, "cf-connecting-ip": "203.0.113.7" }, redirect: "manual" });
  if (response.status >= 400) throw new Error(`playground session warmup failed (${response.status})`);
}
/** A one-variant catalog item the visitor's Commerce sells, from its own public catalog. */
async function sellableItem(cookie) {
  const response = await fetch(`${base}${COMMERCE}/catalog/public`, { headers: { cookie } });
  const body = await response.json().catch(() => null);
  const products = body?.data?.products ?? [];
  const members = products.map((candidate) => candidate.variants?.members ?? []).find((list) =>
    list.length === 1 && typeof list[0].catalogItemId === "string" && list[0].availability?.sellable !== false);
  if (!members) throw new Error(`the visitor's Commerce sells nothing: ${JSON.stringify(body).slice(0, 600)}`);
  return members[0].catalogItemId;
}
const cookieValue = (setCookies, name) => setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
const cookieToken = (pair) => pair.slice(pair.indexOf("=") + 1);

const { cookie: session, home } = await startPlaygroundVisitor(base, "203.0.113.7", server.output);
const { cookie: foreignSession } = await startPlaygroundVisitor(base, "203.0.113.8", server.output);
const { cookie: resetSession } = await startPlaygroundVisitor(base, "203.0.113.9", server.output);
// EmDash 1.8 HTTPS sets __Host-emdash_playground; also test both cookie names carrying competing sessions.
const competingAuthorizedSession = `${session}; emdash_playground=${cookieToken(foreignSession)}`;
const competingForeignSession = `${foreignSession}; emdash_playground=${cookieToken(session)}`;
// Only the playground's build puts the tour's card, and its styles, under the shop's header (apps/playground/astro.playground.config.mjs).
const sheets = await Promise.all([...home.matchAll(/<link[^>]+href="(\/_astro\/[^"]+\.css)"/gu)].map(async ([, href]) => (await fetch(`${base}${href}`)).text()));
const guide = { shown: home.includes("data-playground-guide-card"), styled: /\.playground-guide__card\b[^{}]*\{/u.test([home, ...sheets].join("\n")) };
const provisionedCart = await cartAdmission(session);
const catalogItemId = await sellableItem(session);

const added = await form("/cart/add", session, { id: catalogItemId, quantity: "1" });
const capability = cookieValue(added.setCookies, "dk_cart");
if (added.status !== 303 || added.location !== "/cart?added=1" || typeof capability !== "string") {
  throw new Error(`the add form did not make a cart: ${added.status} ${added.location} ${added.setCookies.join(" | ")}\n${server.output.join("").slice(-3000)}`);
}
const keyCookie = added.setCookies.find((c) => c.startsWith("dk_cart="));
const cookie = `${session}; dk_cart=${capability}`;

// With Payments configured, nobody but the cart's own browser changes it or starts its purchase: a forged
// key or a foreign origin is refused before any cart write or Payments call, and the cart stays as it was.
const forgedKey = `${capability.slice(0, -4)}AAAA`;
const FOREIGN = "https://foreign.example.test";
const cartNow = async () => (await request(`${COMMERCE}/checkout/guest/cart`, session, {}, capability)).body?.data?.cart ?? null;
const before = await cartNow();
const writeAttempts = {
  forgedCartWrite: await request(`${COMMERCE}/checkout/guest/cart`, session, { version: before?.version ?? null, lines: [{ catalogItemId, quantity: 9 }] }, forgedKey),
  foreignCartWrite: await request(`${COMMERCE}/checkout/guest/cart`, session, { version: before?.version ?? null, lines: [{ catalogItemId, quantity: 9 }] }, capability, FOREIGN),
  forgedStart: await request(`${COMMERCE}/checkout/guest/start`, session, { contact: { email: "proof@example.test" } }, forgedKey),
  foreignStart: await request(`${COMMERCE}/checkout/guest/start`, session, { contact: { email: "proof@example.test" } }, capability, FOREIGN),
};
// The same through the store's own cookie-reading forms and JSON endpoints: a foreign site posting with the
// shopper's cookie, or a forged cart cookie, changes nothing and opens no payment.
const forgedCookie = `${session}; dk_cart=${forgedKey}`;
const storefrontAttempts = {
  foreignAdd: await form("/cart/add", cookie, { id: catalogItemId, quantity: "5" }, FOREIGN),
  foreignChange: await form("/cart/change", cookie, { id: catalogItemId, quantity: "0" }, FOREIGN),
  foreignUpdate: await (async () => {
    const callsBefore = calls.length;
    const response = await fetch(`${base}/cart/update.js`, { method: "POST", redirect: "manual",
      body: JSON.stringify({ version: before?.version ?? null, lines: [] }),
      headers: { origin: FOREIGN, "sec-fetch-site": "cross-site", "content-type": "application/json", accept: "application/json", cookie, "cf-connecting-ip": "203.0.113.7" } });
    return { status: response.status, location: null, paymentsCalls: calls.length - callsBefore };
  })(),
  foreignCheckout: await form("/checkout", cookie, { email: "proof@example.test", ...await shown(cookie), ...{ "delivery[name]": "X", "delivery[line1]": "1 Way",
    "delivery[city]": "Town", "delivery[region]": "NC", "delivery[postalCode]": "27601", "delivery[country]": "US", billingSame: "on" } }, FOREIGN),
  forgedCookieChange: await form("/cart/change", forgedCookie, { id: catalogItemId, quantity: "0" }),
  forgedCookieCheckout: await form("/checkout", forgedCookie, { email: "proof@example.test", "delivery[name]": "X", "delivery[line1]": "1 Way",
    "delivery[city]": "Town", "delivery[region]": "NC", "delivery[postalCode]": "27601", "delivery[country]": "US", billingSame: "on" }),
};
const storefrontRefusals = Object.fromEntries(Object.entries(storefrontAttempts).map(([name, entry]) => [name, {
  status: entry.status, location: entry.location, paymentsCalls: entry.paymentsCalls,
  refused: entry.paymentsCalls === 0 && !(entry.location ?? "").startsWith("https://checkout.stripe.com/"),
}]));
const after = await cartNow();
const writeRefusals = Object.fromEntries(Object.entries(writeAttempts).map(([name, entry]) => [name, {
  status: entry.status, code: entry.body?.data?.error?.code ?? entry.body?.error?.code ?? null, paymentsCalls: entry.paymentsCalls,
  refused: !(entry.status === 200 && entry.body?.data?.ok === true) && entry.paymentsCalls === 0,
}]));
const cartUnchanged = JSON.stringify(before?.lines) === JSON.stringify(after?.lines) && before?.version === after?.version && before?.lines?.length === 1;
// A size picked by its options is worked out by Commerce before the shopper's cart is written: one that would pass
// 99 of an item is refused and the saved cart is not touched; one that fits merges into its line.
const sized = await (async () => {
  const response = await fetch(`${base}${COMMERCE}/catalog/public`, { headers: { cookie: session } });
  const products = (await response.json().catch(() => null))?.data?.products ?? [];
  for (const product of products) {
    const member = (product.variants?.members ?? []).find((candidate) => candidate.availability?.sellable !== false &&
      Array.isArray(candidate.selections) && candidate.selections.length > 0);
    if (typeof product.id === "string" && member) {
      return { productId: product.id, catalogItemId: member.catalogItemId,
        options: Object.fromEntries(member.selections.map((selection) => [`options[${selection.optionLabel}]`, selection.valueLabel])) };
    }
  }
  throw new Error("the visitor's Commerce sells no product with sizes");
})();
const sizedAdd = await form("/cart/add", session, { id: sized.catalogItemId, quantity: "98" });
const sizedKey = cookieValue(sizedAdd.setCookies, "dk_cart");
const sizedCookie = `${session}; dk_cart=${sizedKey}`;
const sizedCart = async () => (await request(`${COMMERCE}/checkout/guest/cart`, session, {}, sizedKey)).body?.data?.cart ?? null;
const sizedBefore = await sizedCart();
const overfill = await form("/cart/add", sizedCookie, { productId: sized.productId, ...sized.options, quantity: "2" });
const sizedAfterRefusal = await sizedCart();
const fits = await form("/cart/add", sizedCookie, { productId: sized.productId, ...sized.options, quantity: "1" });
const sizedAfterFit = await sizedCart();
const sizePicker = {
  refused: overfill.status === 303 && overfill.location === "/cart?cart_error=CART_FULL",
  cartUntouched: sizedBefore?.version === sizedAfterRefusal?.version && JSON.stringify(sizedBefore?.lines) === JSON.stringify(sizedAfterRefusal?.lines),
  merged: fits.status === 303 && fits.location === "/cart?added=1" &&
    sizedAfterFit?.lines?.length === 1 && sizedAfterFit.lines[0].catalogItemId === sized.catalogItemId && sizedAfterFit.lines[0].quantity === 99,
  paymentsCalls: overfill.paymentsCalls + fits.paymentsCalls,
};
const delivery = { "delivery[name]": "Proof Visitor", "delivery[line1]": "1 Test Way", "delivery[city]": "Testville",
  "delivery[region]": "NC", "delivery[postalCode]": "27601", "delivery[country]": "US", billingSame: "on" };
// A missing email is redrawn beside its field, tied to it for screen readers and focused, before any Payments call.
const noEmail = await form("/checkout", cookie, { email: "", ...delivery, ...await shown(cookie) });
const fieldCorrection = {
  status: noEmail.status,
  paymentsCalls: noEmail.paymentsCalls,
  describedBy: /<input[^>]*id="guest-cart-email"[^>]*aria-describedby="guest-cart-email-error"/u.test(noEmail.html),
  autofocus: /<input[^>]*id="guest-cart-email"[^>]*autofocus/u.test(noEmail.html),
  errorBeside: /id="guest-cart-email-error"[^>]*role="alert"/u.test(noEmail.html),
};
const started = await form("/checkout", cookie, { email: PROOF_EMAIL, ...delivery, ...await shown(cookie) });
if (started.status !== 303 || !started.location?.startsWith("https://checkout.stripe.com/")) {
  throw new Error(`the checkout form did not open Stripe: ${started.status} ${started.location} ${started.html.match(/role="alert">([^<]+)/)?.[1] ?? ""}\n${server.output.join("").slice(-3000)}`);
}

const checkoutOf = (entry) => entry.body?.data?.checkout ?? entry.body?.checkout ?? null;
const paidRead = (entry) => entry.status === 200 && checkoutOf(entry)?.state === "paid" && checkoutOf(entry)?.order != null;
// Another visitor's store has no such cart: Commerce answers 403, or 200 with CAPABILITY_DENIED. Either way no order and no Payments call.
const denied = (entry) => entry.status === 403 || (entry.status === 200 && entry.body?.data?.ok === false && ["CAPABILITY_DENIED", "ORIGIN_DENIED"].includes(entry.body.data.error?.code));
const refused = (entry) => denied(entry) && entry.paymentsCalls === 0 && !JSON.stringify(entry.body ?? {}).includes("orderId") &&
  !JSON.stringify(entry.body ?? {}).includes(PROOF_EMAIL) && !JSON.stringify(entry.body ?? {}).includes(PROOF_TRACKING);
const paidPage = (entry) => entry.status === 200 && entry.state === "paid" && typeof entry.order === "string" &&
  entry.email === PROOF_EMAIL && entry.shipTo?.startsWith("1 Test Way") === true && entry.billTo?.includes("1 Test Way") === true;
const hiddenPage = (entry) => entry.status === 200 && entry.state !== "paid" && entry.order === null && entry.paymentsCalls === 0 && !entry.contactShown &&
  entry.fulfillment === null && entry.tracking === null;
const cases = {};
async function returnMatrix(label) {
  cases[`${label}:page:authorized`] = await page("/checkout/success?session_id=cs_ignored", cookie);
  cases[`${label}:page:competing-authorized`] = await page("/checkout/success", `${competingAuthorizedSession}; dk_cart=${capability}`);
  cases[`${label}:page:foreign`] = await page("/checkout/success", `${foreignSession}; dk_cart=${capability}`);
  cases[`${label}:page:competing-foreign`] = await page("/checkout/success", `${competingForeignSession}; dk_cart=${capability}`);
  cases[`${label}:page:reset`] = await page("/checkout/success", `${resetSession}; dk_cart=${capability}`);
  cases[`${label}:registry:authorized`] = await request(`${COMMERCE}/checkout/guest/cart`, session, {}, capability);
  cases[`${label}:registry:competing-authorized`] = await request(`${COMMERCE}/checkout/guest/cart`, competingAuthorizedSession, {}, capability);
  cases[`${label}:registry:foreign`] = await request(`${COMMERCE}/checkout/guest/cart`, foreignSession, {}, capability);
  cases[`${label}:registry:competing-foreign`] = await request(`${COMMERCE}/checkout/guest/cart`, competingForeignSession, {}, capability);
  cases[`${label}:registry:reset`] = await request(`${COMMERCE}/checkout/guest/cart`, resetSession, {}, capability);
  // The paid cart read with a forged key, or from another site with the real key: no order, no contact.
  cases[`${label}:registry:forged-key`] = await request(`${COMMERCE}/checkout/guest/cart`, session, {}, forgedKey);
  cases[`${label}:registry:foreign-origin`] = await request(`${COMMERCE}/checkout/guest/cart`, session, {}, capability, FOREIGN);
}
// Back from Stripe before the payment is done: the page says it is still checking, never that it went through.
const unpaidResponse = await fetch(`${base}/checkout/success`, { headers: { cookie, "cf-connecting-ip": "203.0.113.7" }, redirect: "manual" });
const unpaidHtml = await unpaidResponse.text();
const unpaid = {
  status: unpaidResponse.status,
  state: unpaidHtml.match(/data-guest-checkout-return-state="([a-z-]+)"/)?.[1] ?? null,
  claimsPaid: /went through\.|Order confirmed/u.test(unpaidHtml),
  order: /data-guest-checkout-order-number/u.test(unpaidHtml),
};
stripePaid = true;
await returnMatrix("live");
const emptied = await page("/cart", cookie);
// What the paying shopper sees: the order with its email and addresses, on a desktop and a phone.
await screenshots("thank-you-paid");
// The owner marks the order Completed with USPS tracking; the next read of the paying shopper's page shows it, and
// still nobody else's (commerce-guest-order-status-20261115).
const paidOrderId = checkoutOf(cases["live:registry:authorized"])?.order?.orderId;
const completeResponse = await fetch(`${base}${COMMERCE}/orders`, { method: "POST", headers: {
  "content-type": "application/json", origin: PLAYGROUND_PROOF_SITE, cookie: session, "cf-connecting-ip": "203.0.113.7", "x-emdash-request": "1",
}, body: JSON.stringify({ action: "complete", orderId: paidOrderId, version: 1, carrier: "USPS", tracking: PROOF_TRACKING }) });
const completion = { status: completeResponse.status, body: await completeResponse.json().catch(() => null) };
trace.push({ path: `${COMMERCE}/orders`, status: completion.status, body: completion.body });
await returnMatrix("shipped");
// Another shopper in the same store, with a valid cart key of their own, reads their own cart: no order of the
// first shopper's, no tracking, no contact; nor on the thank-you page.
const otherAdded = await form("/cart/add", session, { id: catalogItemId, quantity: "1" });
const otherCapability = cookieValue(otherAdded.setCookies, "dk_cart");
const otherShopper = {
  key: typeof otherCapability === "string" && otherCapability !== capability,
  read: await request(`${COMMERCE}/checkout/guest/cart`, session, {}, otherCapability ?? "missing"),
  page: await page("/checkout/success", `${session}; dk_cart=${otherCapability}`),
};
const otherBody = JSON.stringify(otherShopper.read.body ?? {});
otherShopper.ok = otherShopper.key && otherShopper.read.status === 200 && otherShopper.read.body?.data?.ok === true &&
  checkoutOf(otherShopper.read)?.order === null && !otherBody.includes(PROOF_TRACKING) && !otherBody.includes(PROOF_EMAIL) &&
  !otherBody.includes(paidOrderId) && otherShopper.page.order === null && otherShopper.page.tracking === null && !otherShopper.page.contactShown;
await screenshots("thank-you-shipped");
async function screenshots(prefix) {
  const { chromium, devices } = await import("@playwright/test");
  // PLAYWRIGHT_CHROMIUM_PATH points at a preinstalled Chromium when the pinned browser is not downloaded.
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {});
  for (const [name, options] of [["desktop", { viewport: { width: 1280, height: 900 } }], ["phone", devices["Pixel 7"]]]) {
    // EmDash 1.8 issues __Host-emdash_playground on HTTPS; Chromium rejects __Host- via addCookies on http://127.0.0.1,
    // so forward the exact Cookie header on the local wrangler proxy hop.
    const context = await browser.newContext({ ...options, extraHTTPHeaders: { "cf-connecting-ip": "203.0.113.7", cookie } });
    const tab = await context.newPage();
    await tab.goto(`${base}/checkout/success`);
    await tab.screenshot({ path: join(artifact, `${prefix}-${name}.png`), fullPage: true, animations: "disabled" });
    await context.close();
  }
  await browser.close();
}

await server.stop();
server = await startPlaygroundWorker({ name: "checkout-proof", port, vars: READY, persistTo });
await warmSession(session);
await returnMatrix("restarted");
// Live POST /_playground/reset clears both __Host-emdash_playground and legacy emdash_playground; without a valid
// session cookie, protected reads redirect/fail before any order output or Payments I/O.
const resetCallsBefore = calls.length;
const resetPost = await fetch(`${base}/_playground/reset`, {
  method: "POST",
  headers: { origin: PLAYGROUND_PROOF_SITE, cookie: competingAuthorizedSession, "cf-connecting-ip": "203.0.113.7", "x-emdash-request": "1" },
  redirect: "manual",
});
const resetSetCookies = resetPost.headers.getSetCookie();
const postResetPage = await page("/checkout/success", `dk_cart=${capability}`);
const postResetRegistryRes = await fetch(`${base}${COMMERCE}/checkout/guest/cart`, {
  method: "POST",
  body: "{}",
  redirect: "manual",
  headers: {
    "content-type": "application/json",
    origin: PLAYGROUND_PROOF_SITE,
    "cf-connecting-ip": "203.0.113.7",
    "x-commerce-guest-capability": capability,
  },
});
const postResetRegistryText = await postResetRegistryRes.text();
const resetInvalidation = {
  status: resetPost.status,
  clearsHostCookie: resetSetCookies.some((c) => c.startsWith("__Host-emdash_playground=") && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c)),
  clearsLegacyCookie: resetSetCookies.some((c) => c.startsWith("emdash_playground=") && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c)),
  postResetPageStatus: postResetPage.status,
  postResetPageLocation: postResetPage.location,
  postResetPageOrder: postResetPage.order,
  postResetRegistryStatus: postResetRegistryRes.status,
  postResetRegistryLocation: postResetRegistryRes.headers.get("location"),
  postResetRegistryLeaksOrder: postResetRegistryText.includes("orderId") || postResetRegistryText.includes(PROOF_EMAIL),
  paymentsCalls: calls.length - resetCallsBefore,
};
await server.stop();

server = await startPlaygroundWorker({ name: "checkout-proof-expired", port, persistTo,
  vars: { ...READY, DINKUS_LOCAL_PROOF_NOW: String(Date.now() + 3_700_000) } });
await warmSession(session);
cases["expired:page:authorized"] = await page("/checkout/success", cookie);
cases["expired:registry:authorized"] = await request(`${COMMERCE}/checkout/guest/cart`, session, {}, capability);
await server.stop();

writeFileSync(join(artifact, "trace.jsonl"), trace.map((item) => JSON.stringify(item)).join("\n") + "\n");
writeFileSync(join(artifact, "payments-calls.json"), JSON.stringify(calls, null, 2) + "\n");
const summary = Object.fromEntries(Object.entries(cases).map(([key, entry]) => [key,
  { status: entry.status, state: entry.state ?? checkoutOf(entry)?.state ?? null, paymentsCalls: entry.paymentsCalls }]));
writeFileSync(join(artifact, "status-matrix.json"), JSON.stringify(summary, null, 2) + "\n");

// Missing trusted return origin: the flag and every Payments value are set, but EMDASH_SITE_URL is not.
// Admission must fail closed: the cart shows checkout unavailable, and no entry reaches Commerce or Payments.
server = await startPlaygroundWorker({ name: "checkout-proof-missing-origin", port, persistTo: join(artifact, "state-missing-origin"),
  vars: { ...READY, EMDASH_SITE_URL: null } });
const missingCallsBefore = calls.length;
const { cookie: missingSession } = await startPlaygroundVisitor(base, "203.0.113.20", server.output);
const missingCart = await cartAdmission(missingSession);
const missingPrepare = await request(`${COMMERCE}/checkout/guest/prepare`, missingSession, {});
const missingStart = await form("/checkout", `${missingSession}; dk_cart=${capability}`, { email: "proof@example.test" });
const missingOriginPaymentsCalls = calls.length - missingCallsBefore;
await server.stop();
payments.close();

const failures = [];
if (provisionedCart !== "true") failures.push(`provisioned origin: cart data-checkout-available=${provisionedCart}, expected true`);
if (!/HttpOnly/iu.test(keyCookie ?? "") || !/SameSite=Lax/iu.test(keyCookie ?? "")) failures.push(`cart key cookie is not HttpOnly SameSite=Lax: ${keyCookie}`);
if (missingCart !== "false") failures.push(`missing origin: cart data-checkout-available=${missingCart}, expected false`);
if (missingPrepare.status < 400 || missingPrepare.body?.data?.capability) {
  failures.push(`missing origin: prepare was admitted -> ${missingPrepare.status} ${JSON.stringify(missingPrepare.body)?.slice(0, 200)}`);
}
if (missingStart.status === 303) failures.push(`missing origin: the checkout form was sent on to ${missingStart.location}`);
for (const [name, result] of Object.entries(writeRefusals)) if (!result.refused) failures.push(`${name} was not refused: ${JSON.stringify(result)}`);
if (noEmail.status === 303 || noEmail.paymentsCalls !== 0 || !fieldCorrection.describedBy || !fieldCorrection.autofocus || !fieldCorrection.errorBeside) {
  failures.push(`the missing-email correction is not tied to its field: ${JSON.stringify(fieldCorrection)}`);
}
if (unpaid.status !== 200 || unpaid.state !== "confirming" || unpaid.claimsPaid || unpaid.order) failures.push(`the unpaid return page: ${JSON.stringify(unpaid)}`);
for (const [name, result] of Object.entries(storefrontRefusals)) if (!result.refused) failures.push(`${name} was not refused: ${JSON.stringify(result)}`);
if (!cartUnchanged) failures.push(`the cart changed under refused writes: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
if (missingOriginPaymentsCalls !== 0) failures.push(`missing origin: ${missingOriginPaymentsCalls} Payments calls, expected 0`);
if (emptied.status !== 200) failures.push(`the cart after payment answered ${emptied.status}`);
for (const [key, entry] of Object.entries(cases)) {
  // The paying visitor sees the paid order live and after a restart (including when a stale legacy cookie carries a
  // competing foreign session); every foreign, competing-foreign, reset and expired case is refused, or shows no order,
  // before any Payments call.
  const authorized = /^(live|shipped|restarted):.*:(authorized|competing-authorized)$/.test(key);
  const ok = key.includes(":page:") ? (authorized ? paidPage(entry) : hiddenPage(entry)) : (authorized ? paidRead(entry) : refused(entry));
  if (!ok) failures.push(`${key} -> ${entry.status} ${JSON.stringify(entry.body ?? { state: entry.state, order: entry.order })?.slice(0, 200)}`);
}
if (!session.startsWith("__Host-emdash_playground=")) {
  failures.push(`expected HTTPS playground to issue __Host-emdash_playground, got ${session.split("=")[0]}`);
}
if (resetInvalidation.status !== 200 || !resetInvalidation.clearsHostCookie || !resetInvalidation.clearsLegacyCookie ||
    resetInvalidation.postResetPageStatus !== 302 || resetInvalidation.postResetPageOrder !== null ||
    resetInvalidation.postResetRegistryStatus !== 302 || resetInvalidation.postResetRegistryLeaksOrder ||
    resetInvalidation.paymentsCalls !== 0) {
  failures.push(`reset invalidation failed: ${JSON.stringify(resetInvalidation)}`);
}
// Processing before the owner acts; Completed with the tracking after, on the page and in Commerce's cart read.
const orderOf = (entry) => checkoutOf(entry)?.order ?? null;
const fulfillment = {
  before: { page: cases["live:page:authorized"].fulfillment, read: orderOf(cases["live:registry:authorized"])?.status ?? null },
  completed: { status: completion.status, result: completion.body?.data?.result ?? completion.body?.result ?? null },
  after: { page: cases["shipped:page:authorized"].fulfillment, tracking: cases["shipped:page:authorized"].tracking,
    read: orderOf(cases["shipped:registry:authorized"])?.status ?? null, readTracking: orderOf(cases["shipped:registry:authorized"])?.completed?.tracking ?? null },
  restarted: { page: cases["restarted:page:authorized"].fulfillment, tracking: cases["restarted:page:authorized"].tracking },
};
if (fulfillment.before.page !== "processing" || fulfillment.before.read !== "processing" || fulfillment.completed.result !== "saved" ||
    fulfillment.after.page !== "completed" || fulfillment.after.tracking !== PROOF_TRACKING || fulfillment.after.read !== "completed" ||
    fulfillment.after.readTracking !== PROOF_TRACKING || fulfillment.restarted.page !== "completed" || fulfillment.restarted.tracking !== PROOF_TRACKING) {
  failures.push(`the order status on the thank-you page: ${JSON.stringify(fulfillment)}`);
}
if (!otherShopper.ok) failures.push(`another shopper's cart showed the order: ${JSON.stringify({ key: otherShopper.key, status: otherShopper.read.status, body: otherBody.slice(0, 300), page: otherShopper.page.state })}`);
const sessionCalls = calls.filter((call) => call.path === "/v1/checkout/session");
if (!sizePicker.refused || !sizePicker.cartUntouched || !sizePicker.merged || sizePicker.paymentsCalls !== 0) failures.push(`the size picker wrote a cart that did not fit: ${JSON.stringify(sizePicker)}`);
if (sessionCalls.length === 0) failures.push("no Payments session was created");
if (!guide.shown || !guide.styled) failures.push(`the shop's tour card: ${JSON.stringify(guide)}`);
if (sessionCalls.some((call) => call.clientIp !== "203.0.113.7")) failures.push("a Payments session call lacked the visitor's IP");
console.log(`trace: ${trace.length} cases`);
console.log(`paymentsCalls: ${calls.map((call) => call.path).join(", ")}`);
console.log(`thankYouPage: ${paidPage(cases["live:page:authorized"])} order=${cases["live:page:authorized"].order} email=${cases["live:page:authorized"].email} shipTo="${cases["live:page:authorized"].shipTo}" billTo="${cases["live:page:authorized"].billTo}"`);
console.log(`contactHiddenFromOthers: ${["foreign", "reset"].every((who) => hiddenPage(cases[`live:page:${who}`]) && refused(cases[`live:registry:${who}`])) &&
  ["forged-key", "foreign-origin"].every((who) => refused(cases[`live:registry:${who}`]))} ${JSON.stringify(Object.fromEntries(["foreign", "reset", "forged-key", "foreign-origin"].map((who) => {
    const entry = cases[`live:registry:${who}`];
    return [who, { status: entry.status, code: entry.body?.data?.error?.code ?? null, order: JSON.stringify(entry.body ?? {}).includes("orderId"), email: JSON.stringify(entry.body ?? {}).includes(PROOF_EMAIL), paymentsCalls: entry.paymentsCalls }];
  })))}`);
console.log(`orderStatus: ${JSON.stringify(fulfillment)}`);
console.log(`orderStatusHiddenFromOthers: ${otherShopper.ok && ["foreign", "reset", "forged-key", "foreign-origin"].every((who) => refused(cases[`shipped:registry:${who}`])) &&
  ["foreign", "reset"].every((who) => hiddenPage(cases[`shipped:page:${who}`])) && refused(cases["expired:registry:authorized"]) && hiddenPage(cases["expired:page:authorized"])} ${JSON.stringify({
  otherShopper: { status: otherShopper.read.status, order: checkoutOf(otherShopper.read)?.order ?? null, tracking: otherBody.includes(PROOF_TRACKING), page: otherShopper.page.state },
  ...Object.fromEntries(["foreign", "reset", "forged-key", "foreign-origin"].map((who) => {
    const entry = cases[`shipped:registry:${who}`];
    return [who, { status: entry.status, code: entry.body?.data?.error?.code ?? null, order: JSON.stringify(entry.body ?? {}).includes("orderId"), tracking: JSON.stringify(entry.body ?? {}).includes(PROOF_TRACKING) }];
  })),
  expired: { status: cases["expired:registry:authorized"].status, code: cases["expired:registry:authorized"].body?.data?.error?.code ?? null, tracking: JSON.stringify(cases["expired:registry:authorized"].body ?? {}).includes(PROOF_TRACKING) },
})}`);
console.log(`restartRecoveryPaid: ${paidPage(cases["restarted:page:authorized"]) && paidRead(cases["restarted:registry:authorized"])}`);
console.log(`expiredRefused: ${hiddenPage(cases["expired:page:authorized"]) && refused(cases["expired:registry:authorized"])}`);
console.log(`fieldCorrection: ${JSON.stringify(fieldCorrection)}`);
console.log(`tourCard: ${JSON.stringify(guide)}`);
console.log(`unpaidReturn: ${JSON.stringify(unpaid)}`);
console.log(`storefrontRefusals: ${JSON.stringify(storefrontRefusals)}`);
console.log(`sizePicker: ${JSON.stringify(sizePicker)}`);
console.log(`writeRefusals: ${JSON.stringify(writeRefusals)} cartUnchanged=${cartUnchanged}`);
console.log(`sessionCookieName: ${session.split("=")[0]}`);
console.log(`competingCookiePrecedence: ${paidPage(cases["live:page:competing-authorized"]) && paidRead(cases["live:registry:competing-authorized"]) && hiddenPage(cases["live:page:competing-foreign"]) && refused(cases["live:registry:competing-foreign"])}`);
console.log(`resetInvalidation: ${JSON.stringify(resetInvalidation)}`);
console.log(`missingOriginUnavailable: cart=${missingCart} prepare=${missingPrepare.status} checkout=${missingStart.status} paymentsCalls=${missingOriginPaymentsCalls}`);
console.log(JSON.stringify(summary, null, 2));
if (failures.length) throw new Error(`real HTTP paid-order proof failed:\n${failures.join("\n")}`);
console.log("PASS_PLAYGROUND_HTTP_PAID_ORDER");
process.exit(0);
