import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

import { PRIVATE_PAGE, SHARED_BROWSER_PAGE, SHARED_EDGE_PAGE, isPrivateLabel } from "../../starter/src/features/page-caching/labels.js";
import { COMMERCE, openStore, type Store } from "./store.js";

/*
 * Edge page caching on the Worker as it is built (starter/src/features/page-caching). Cloudflare's own cache does not run on a
 * developer's machine, so this reads what the Worker tells it: which answers it may keep, and when to clear them.
 */
test.describe.configure({ mode: "serial" });
test.skip(({ isMobile }) => Boolean(isMobile), "nothing here is drawn, so one size will do");

let store: Store;
let mug: { catalogItemId: string };
type Answer = Awaited<ReturnType<Store["ask"]>>;
type Visit = NonNullable<Parameters<Store["ask"]>[2]>;
type Jar = Map<string, string>;
let visits = 0;
/** One page view, each from an address of its own, so the store's rate limit never answers for the page. */
async function open(path: string, { headers, ...visit }: Visit = {}): Promise<Answer> {
  visits += 1;
  const answer = await store.ask("GET", path, { ...visit, headers: { "cf-connecting-ip": `203.0.${visits >> 8}.${visits & 255}`, ...headers } });
  expect(answer.status, path).not.toBe(429);
  return answer;
}
const label = ({ headers }: Answer) => headers.get("cache-control") ?? "";
/** What Cloudflare goes by: its own label, else the browser's. */
const edge = ({ headers }: Answer) => headers.get("cloudflare-cdn-cache-control") ?? headers.get("cache-control") ?? "";
const keptAtEdge = (answer: Answer) => !isPrivateLabel(edge(answer)) || answer.headers.has("cache-tag");
const SHARED = ["/", "/products/camp-mug", "/categories/camp", "/about-us"];
/** A shopper with a cart of their own, as the browser would send it. */
async function shopper() {
  const jar: Jar = new Map([["dinkus_theme", "dark"]]);
  const added = await store.ask("POST", "/cart/add", { jar, body: `id=${mug.catalogItemId}&quantity=1`, headers: { "content-type": "application/x-www-form-urlencoded" } });
  expect([added.status, jar.has("dk_cart"), jar.get("dk_cart_count")]).toEqual([303, true, "1"]);
  return jar;
}

test.beforeAll(async ({}, info) => {
  if (info.project.name !== "desktop") return;
  store = await openStore();
  await store.connectStripe();
  await store.minute();
  mug = await store.product("camp-mug", "Camp mug", "18.00");
  for (const [collection, slug, title] of [["categories", "camp", "Camp"], ["pages", "about-us", "About us"]] as const) {
    const { item } = await store.admin("POST", `/_emdash/api/content/${collection}`, { slug, data: { title } });
    await store.admin("POST", `/_emdash/api/content/${collection}/${item.id}/publish`, {});
  }
});
test.afterAll(() => store?.close());

test("nothing is shared until the owner presses Go live, and the build turns Cloudflare's cache on", async () => {
  expect(JSON.parse(readFileSync("starter/dist/server/wrangler.json", "utf8")).cache).toEqual({ enabled: true });
  for (const path of SHARED) expect(label(await open(path)), path).toBe(PRIVATE_PAGE);
  await store.admin("POST", "/_emdash/api/settings", { staging: false });
});

test("a page is shared only when it is the same for everyone", async () => {
  for (const path of SHARED) {
    const page = await open(path);
    expect([page.status, label(page), edge(page)], path).toEqual([200, SHARED_BROWSER_PAGE, SHARED_EDGE_PAGE]);
    // What EmDash clears on a publish, a menu or a settings change, and what the store clears after a price change.
    expect(page.headers.get("cache-tag")?.split(",")).toEqual(expect.arrayContaining(["all", "products", "categories", "pages", "emdash:settings", "emdash:menu:primary", "emdash:widget-area:footer"]));
    for (const headers of [{ "cf-connecting-ip": "2001:db8::1", "cf-ipcountry": "DE" } as Record<string, string>, { "user-agent": "Googlebot/2.1", "accept-language": "de" },
      { "x-forwarded-host": "evil.example", forwarded: "host=evil.example", referer: "https://evil.example/" }, { "x-original-url": "/cart", "x-http-method-override": "POST" }]) {
      expect((await open(path, { headers })).text === page.text, `${path} ${JSON.stringify(headers)}`).toBe(true);
    }
  }
  // This one does change the page, which then names http:// as its address. Shared, it would be everyone's.
  const poisoned = await open("/products/camp-mug", { headers: { "x-forwarded-proto": "http" } });
  expect([poisoned.text.includes('rel="canonical" href="http://shop.example/'), label(poisoned)]).toEqual([true, PRIVATE_PAGE]);
});

test("a cart, a sign-in, a token, a question mark, checkout and what is not there are never shared", async () => {
  const cart = await shopper();
  for (const path of SHARED) {
    const known: Record<string, Visit> = {
      cart: { jar: cart }, theme: { headers: { cookie: "dinkus_theme=dark" } }, owner: { jar: store.owner }, token: { headers: { authorization: "Bearer token" } },
    };
    for (const [who, visit] of Object.entries(known)) {
      const page = await open(path, visit);
      expect([page.status, label(page), keptAtEdge(page)], `${who} ${path}`).toEqual([200, PRIVATE_PAGE, false]);
    }
    expect(label(await open(`${path}?utm_source=mail`)), path).toBe(PRIVATE_PAGE);
  }
  for (const path of ["/cart", "/checkout", "/checkout/success", "/checkout/pay", "/track-order", "/review", "/account", "/search", "/search?q=mug", "/cart.js",
    "/no-such-page", "/products/no-such", "/variants/x", "/feeds/agent-catalog.json", "/api/nope", "/_emdash/admin", "/_emdash/api/auth/me", "/_emdash/api/content/products"]) {
    for (const visit of [{}, { jar: cart }, { jar: store.owner }]) {
      const answer = await open(path, visit);
      expect([isPrivateLabel(label(answer)), keptAtEdge(answer)], `${path}: ${label(answer)} / ${edge(answer)}`).toEqual([true, false]);
    }
  }
});

test("the only copy a cache may keep is a stranger's, so no visitor can be handed another's page", async () => {
  const visitors: Record<string, Visit> = { cart: { jar: await shopper() }, "another cart": { jar: await shopper() }, owner: { jar: store.owner }, stranger: {} };
  const kept: string[] = [];
  for (const path of [...SHARED, "/cart", "/checkout", "/track-order"]) {
    const strangers = (await open(path)).text;
    for (const [who, visit] of Object.entries(visitors)) {
      const page = await open(path, visit);
      if (!keptAtEdge(page)) continue;
      kept.push(`${who} ${path}`);
      // From here on everyone may be given this copy, even by a cache that ignores Vary and cookies.
      expect(page.text === strangers, `${who} ${path}`).toBe(true);
    }
  }
  expect(kept).toEqual(SHARED.map((path) => `stranger ${path}`));
});

test("a changed price clears the shared pages, and a page from before it still sells at the new price", async () => {
  const clearing = () => store.logs.filter((line) => line.includes("[page-caching] the catalog changed")).length;
  // The products were made in staging, when there was nothing to clear.
  expect(clearing()).toBe(0);
  const old = await open("/products/camp-mug");
  expect(old.text).toContain("$18.00");
  await store.plugin(COMMERCE, "catalog", { op: "prices", catalogItemId: mug.catalogItemId, regular: "20.00", sale: "", stockStatus: "in-stock" });
  await expect.poll(clearing).toBeGreaterThan(0);
  expect((await open("/products/camp-mug")).text).toContain("$20.00");
  // Someone still looking at the old page buys from its form.
  const [, id] = /name="id" value="([^"]+)"/.exec(old.text)!, jar: Jar = new Map();
  await store.ask("POST", "/cart/add", { jar, body: `id=${id}&quantity=1`, headers: { "content-type": "application/x-www-form-urlencoded" } });
  const cart = await open("/cart", { jar });
  expect([cart.text.includes("$20.00"), cart.text.includes("$18.00")]).toEqual([true, false]);
});

test("a page that says the catalog is unavailable is never kept", async () => {
  const commerce = (state: string) => store.admin("POST", `/_emdash/api/admin/plugins/${COMMERCE}/${state}`, {});
  await commerce("disable");
  const home = await open("/"), product = await open("/products/camp-mug");
  expect([home.status, home.text.includes("temporarily unavailable"), label(home), keptAtEdge(home)]).toEqual([200, true, PRIVATE_PAGE, false]);
  expect([product.status, label(product), keptAtEdge(product)]).toEqual([503, PRIVATE_PAGE, false]);
  await commerce("enable");
  await expect.poll(async () => { const p = await open("/"); return [label(p), edge(p)]; }).toEqual([SHARED_BROWSER_PAGE, SHARED_EDGE_PAGE]);
});
