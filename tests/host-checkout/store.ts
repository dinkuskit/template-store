import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer as createPages } from "node:https";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { unstable_startWorker } from "wrangler";

import { newPasskey } from "../unit/helpers/passkey.js";
import { assertNoDinkusKitEgress } from "../lib/egress-guard.mjs";

/*
 * The built store (scripts/verify-host-checkout.mjs) in workerd on its own D1 database, set up over HTTP the way its
 * owner does it: EmDash's setup with a passkey, products in the admin, and the payment keys pasted on Payment settings.
 *
 * Stand-ins, and only these: Stripe and Authorize.net (Payments' own test doubles, from its release), public DNS
 * for EmDash's address check, and the two providers' payment pages, which the browser finds under their real names on a
 * local server. Any other address, asked by the Worker or by the browser, fails and is kept in `elsewhere`.
 */
export const SITE = "https://shop.example";
export const COMMERCE = "r_gshdrqaldna3r7sn";
export const PAYMENTS = "r_3brsc2on3bu673rn";
export const EMAIL = "r_u4r5iuhb2q7onxac";

/** What the tests use of Payments' doubles. Their keys are made at run time, so none is written here. */
export interface StripeDouble {
  sessions: Map<string, Record<string, unknown>>;
  requests: Array<{ method: string; path: string; form: URLSearchParams }>;
  pay(sessionId?: string): string;
  expire(sessionId?: string): void;
  count(method: string, path: string): number;
  fetch(input: string, init: RequestInit): Promise<Response>;
}
export interface AuthorizeNetDouble {
  tokens: Array<{ token: string; invoice: string }>;
  transactions: Array<Record<string, unknown>>;
  publicClientKey: string | null;
  nextChargeOutcome: "approved" | "declined" | "held" | "error";
  count(name: string): number;
  add(changes?: Record<string, unknown>): Record<string, unknown>;
  pay(changes?: Record<string, unknown>): Record<string, unknown>;
  decline(): Record<string, unknown>;
  fetch(input: string, init: RequestInit): Promise<Response>;
}
const doubles = (file: string) => import(join(process.env.HOST_CHECKOUT_PAYMENTS!, "tests/helpers", file)) as Promise<Record<string, unknown>>;

const freePort = () => new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
});

/** Stripe's and Authorize.net's payment pages as the browser meets them, and every form posted to them. */
async function openPages(directory: string, elsewhere: string[]) {
  const key = join(directory, "key.pem"), cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=stand-in"], { stdio: "ignore" });
  const posted: Array<{ url: string; body: URLSearchParams }> = [];
  const server = createPages({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const url = `https://${request.headers.host}${request.url}`;
    if (request.method === "GET" && url === "https://jstest.authorize.net/v3/AcceptUI.js") {
      response.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      response.end(`(function(){
  document.addEventListener("click", function(event) {
    var btn = event.target && event.target.closest ? event.target.closest(".AcceptUI") : null;
    if (!btn) return;
    var handler = window[btn.getAttribute("data-responseHandler")];
    if (typeof handler === "function") {
      handler({
        messages: { resultCode: "Ok", message: [{ code: "I_WC_01", text: "Successful." }] },
        opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "synthetic-accept-ui-nonce-001" }
      });
    }
  });
})();`);
      return;
    }
    if (request.method === "POST") posted.push({ url, body: new URLSearchParams(body) });
    const name = request.method === "GET" && url.startsWith("https://checkout.stripe.com/") ? "stripe"
      : request.method === "POST" && url === "https://test.authorize.net/payment/payment" ? "authorize-net" : null;
    if (!name && request.url !== "/favicon.ico") elsewhere.push(`browser: ${request.method} ${url}`);
    response.writeHead(name ? 200 : 404, { "content-type": "text/html" });
    response.end(name ? `<h1 data-provider-page="${name}">${name} stand-in</h1><a data-back href="${SITE}/checkout/success">Back to the store</a>` : "");
  });
  const port = await freePort();
  await new Promise<void>((ready) => { server.listen(port, "127.0.0.1", ready); });
  return { port, posted, close: () => { server.closeAllConnections(); server.close(); } };
}

export async function openStore() {
  const stripeKit = await doubles("fake-stripe.ts") as { fakeStripe(): StripeDouble; TEST_KEY: string; PASTED_SECRET: string;
    stripeSignature(payload: string, secret: string): Promise<string>; stripeEvent(type: string, object: unknown): unknown };
  const anetKit = await doubles("fake-anet.ts") as { fakeAnet(): AuthorizeNetDouble; LOGIN: string; TRANSACTION_KEY: string; SIGNATURE_KEY: string; OTHER_SIGNATURE_KEY: string;
    anetNotice(event: string, transaction: unknown): unknown; anetSignature(payload: string, key?: string): Promise<string> };
  const stripe = stripeKit.fakeStripe(), anet = anetKit.fakeAnet();
  const elsewhere: string[] = [];
  const outside = async (request: { url: string; method: string; headers: Iterable<[string, string]>; arrayBuffer(): Promise<ArrayBuffer> }) => {
    const url = new URL(request.url);
    try {
      assertNoDinkusKitEgress(url.href);
    } catch (error) {
      elsewhere.push(`worker: refused ${url.href}`);
      return new Response(error instanceof Error ? error.message : "egress refused", { status: 599 });
    }
    const init: RequestInit = { method: request.method, headers: [...request.headers], ...(request.method === "GET" ? {} : { body: await request.arrayBuffer() }) };
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({ Status: 0, Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "104.16.0.1" }] : [] });
    }
    if (url.hostname === "api.stripe.com") return stripe.fetch(url.href, init);
    if (url.hostname === "apitest.authorize.net") return anet.fetch(url.href, init);
    elsewhere.push(url.href);
    return new Response("refused", { status: 599 });
  };

  const persist = mkdtempSync(join(process.env.HOST_CHECKOUT_STATE!, "store-")), port = await freePort();
  const pages = await openPages(persist, elsewhere);
  const logs: string[] = [];
  const setupToken = randomBytes(32).toString("hex");
  const worker = await unstable_startWorker({
    config: resolve("starter/dist/server/wrangler.json"),
    bindings: {
      EMDASH_ENCRYPTION_KEY: { type: "secret_text", value: `emdash_enc_v1_${randomBytes(32).toString("base64url")}` },
      DINKUS_BOOTSTRAP_TOKEN: { type: "secret_text", value: setupToken },
    },
    dev: {
      // The browser reaches it as https://shop.example (see `shopper`), as the Worker knows itself.
      server: { hostname: "127.0.0.1", port, secure: true }, origin: { hostname: new URL(SITE).hostname, secure: true },
      persist, watch: false, inspector: false, logLevel: "none", registry: undefined,
      outboundService: outside as never,
      structuredLogsHandler: ({ message }: { message: string }) => { logs.push(message); },
    },
  } as Parameters<typeof unstable_startWorker>[0]);
  await worker.ready;
  // Wrangler's own handle looks for the Worker in its proxy, which only forwards requests.
  const runtime = (worker as unknown as { raw: { runtimes: Array<{ mf: { getWorker(name: string): Promise<{ scheduled(event: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> }> } }> } }).raw.runtimes[0]!;

  // The store limits what one address may ask in a minute, and nobody is as fast as these tests. So every shopper has an
  // address of their own, and everyone else takes a new one after a hundred requests.
  const addresses = new WeakMap<BrowserContext, string>();
  let shoppers = 0, asked = 0;
  /** One request to the Worker, with redirects read and not followed. */
  async function ask(method: string, path: string, { body, headers = {}, jar }: { body?: unknown; headers?: Record<string, string>; jar?: Map<string, string> } = {}) {
    const raw = body === undefined || typeof body === "string" || body instanceof Uint8Array;
    const answer = await worker.fetch(`${SITE}${path}`, {
      method, redirect: "manual",
      headers: { "cf-connecting-ip": `198.51.100.${1 + Math.floor((asked += 1) / 100)}`, ...(raw ? {} : { "content-type": "application/json" }), ...(jar ? { "x-emdash-request": "1", origin: SITE } : {}),
        ...(jar?.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}), ...headers },
      ...(body === undefined ? {} : { body: raw ? body as string : JSON.stringify(body) }),
    });
    for (const cookie of jar ? answer.headers.getSetCookie() : []) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (/max-age=0|expires=Thu, 01 Jan 1970/i.test(cookie)) jar!.delete(name!); else jar!.set(name!, value!);
    }
    const text = await answer.text();
    let json;
    try { json = JSON.parse(text.startsWith("event:") ? text.slice(text.indexOf("data:") + 5) : text); } catch { /* a page */ }
    return { status: answer.status, headers: answer.headers, text, json };
  }

  /** The owner's browser, signed in. */
  const owner = new Map<string, string>();
  const admin = async (method: string, path: string, body?: unknown) => {
    const answer = await ask(method, path, { body, jar: owner });
    expect(answer.status, `${method} ${path}: ${answer.text.slice(0, 500)}`).toBeLessThan(300);
    return answer.json?.data ?? answer.json;
  };
  const plugin = (id: string, route: string, body: unknown) => admin("POST", `/_emdash/api/plugins/${id}/${route}`, body);
  expect((await ask("GET", `/_emdash/admin?setup=${setupToken}`, { jar: owner })).status).toBe(303);
  for (let step = 0; !(await admin("POST", "/_emdash/api/setup", { title: "Camp Shop", includeContent: false })).seedComplete; step += 1) expect(step).toBeLessThan(30);
  const { options } = await admin("POST", "/_emdash/api/setup/admin", { email: "owner@example.test", name: "Owner" });
  await admin("POST", "/_emdash/api/setup/admin/verify", { credential: newPasskey({ challenge: options.challenge, rpId: options.rp.id, origin: SITE }) });

  /** Everything the store's plugins keep, read from D1 itself. */
  function rows(collection: string, id = COMMERCE): Array<Record<string, never>> {
    const directory = join(persist, "v3/d1/miniflare-D1DatabaseObject");
    const file = readdirSync(directory).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite")!;
    const database = new DatabaseSync(join(directory, file), { readOnly: true });
    try {
      return database.prepare("SELECT data FROM _plugin_storage WHERE plugin_id = ? AND collection = ?").all(id, collection).map(({ data }) => JSON.parse(String(data)));
    } finally { database.close(); }
  }

  return {
    worker, ask, admin, plugin, rows, stripe, anet, stripeKit, anetKit, elsewhere, logs, owner,
    /** The one-minute timer, once. */
    async minute() {
      const { outcome } = await (await runtime.mf.getWorker(worker.config.name!)).scheduled({ cron: "* * * * *", scheduledTime: new Date() });
      expect(outcome).toBe("ok");
    },
    orders: () => rows("orders") as unknown as Array<{ number: number; paidOrder: { orderId: string } }>,
    /** A digital product on the shop, sold as it is. */
    async product(slug: string, title: string, regular: string) {
      const { item: { id: entryId } } = await admin("POST", "/_emdash/api/content/products", { slug, data: { title } });
      const { catalogItemId } = await plugin(COMMERCE, "catalog", { op: "create", entryId, commandId: slug, name: title, sku: slug.toUpperCase(), fulfillment: "digital" });
      await plugin(COMMERCE, "catalog", { op: "prices", catalogItemId, regular, sale: "", stockStatus: "in-stock" });
      await admin("POST", `/_emdash/api/content/products/${entryId}/publish`, {});
      return { entryId, catalogItemId: String(catalogItemId) };
    },
    connectStripe: () => plugin(PAYMENTS, "admin", { type: "form_submit", page: "/status", action_id: "save_stripe_key", values: { stripeKey: stripeKit.TEST_KEY, webhookSecret: stripeKit.PASTED_SECRET } }),
    connectAuthorizeNet: (apiLoginId = anetKit.LOGIN, signatureKey = anetKit.SIGNATURE_KEY) => plugin(PAYMENTS, "admin", { type: "form_submit", page: "/status", action_id: "save_authorize_net",
      values: { mode: "test", merchantId: "", apiLoginId, transactionKey: anetKit.TRANSACTION_KEY, signatureKey } }),
    posted: pages.posted,
    /** A shopper's browser. */
    async shopper(browser: Browser, info: TestInfo, options: { javaScriptEnabled?: boolean } = {}): Promise<BrowserContext> {
      const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = info.project.use, address = `203.0.113.${shoppers += 1}`;
      const context = await browser.newContext({
        viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, ...options,
        baseURL: SITE, ignoreHTTPSErrors: true, extraHTTPHeaders: { "cf-connecting-ip": address },
      });
      addresses.set(context, address);
      return context;
    },
    /** Chromium's address book: the store's name is the local Worker, and every other name is the stand-in pages. */
    launchArgs: [`--host-resolver-rules=MAP ${new URL(SITE).hostname}:443 127.0.0.1:${port}, MAP *:443 127.0.0.1:${pages.port}, MAP * ~NOTFOUND`],
    /** One request with this browser's cookies, as its own script or form sends it; redirects are read, not followed. */
    async send(context: BrowserContext, method: string, path: string, body?: Record<string, unknown> | URLSearchParams) {
      const jar = new Map((await context.cookies(SITE)).map(({ name, value }) => [name, value]));
      const answer = await ask(method, path, { jar, body: body instanceof URLSearchParams ? String(body) : body,
        headers: { "cf-connecting-ip": addresses.get(context)!, ...(body instanceof URLSearchParams ? { "content-type": "application/x-www-form-urlencoded" } : {}) } });
      await context.addCookies([...jar].map(([name, value]) => ({ name, value, url: SITE, secure: true, httpOnly: name === "dk_cart" })));
      return answer;
    },
    /** Opens the checkout page and sends its form filled in, as this browser does with script off. */
    async checkout(context: BrowserContext, extra: Record<string, string> = {}) {
      const form = await this.send(context, "GET", "/checkout");
      return this.send(context, "POST", "/checkout", new URLSearchParams({ ...CONTACT, ...shown(form.text), ...extra }));
    },
    async close() {
      pages.close();
      await worker.dispose();
    },
  };
}
export type Store = Awaited<ReturnType<typeof openStore>>;

/** The checkout form as a shopper fills it in for a digital order. */
export const CONTACT = {
  email: "private-shopper@example.test", "billing[name]": "Private Shopper", "billing[line1]": "1 Hidden Way",
  "billing[city]": "Testville", "billing[region]": "CA", "billing[postalCode]": "90000", "billing[country]": "US",
} as const;

/** What the checkout page's form says of the cart it shows (template-store#287). */
export const shown = (html: string) => ({ reviewToken: html.match(/name="reviewToken" value="([^"]+)"/)![1]! });

/** Adds the product at its own page and fills in the checkout form, up to pressing the button. */
export async function fillCheckout(page: Page, slug: string) {
  await page.goto(`/products/${slug}`);
  await page.locator("[data-add-to-cart]").click();
  await expect(page.locator("[data-add-to-cart-status]")).toHaveText("Added to your cart.");
  await page.goto("/checkout");
  return fillContact(page);
}
export async function fillContact(page: Page) {
  await page.locator("[data-guest-cart-email]").fill(CONTACT.email);
  for (const [field, value] of [["name", "Private Shopper"], ["line1", "1 Hidden Way"], ["city", "Testville"], ["region", "CA"], ["postal-code", "90000"]]) {
    await page.locator(`[data-guest-cart-billing-${field}]`).fill(value!);
  }
  await page.locator("[data-guest-cart-billing-country]").selectOption("US");
  return page.locator("[data-guest-cart-checkout]");
}
