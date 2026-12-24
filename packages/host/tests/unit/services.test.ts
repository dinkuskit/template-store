import { describe, expect, test } from "vitest";
import { createStoreServices, type StoreServices } from "../../src/index.ts";

/** A merchant's own services: what its Worker is configured with, plus one thing its pages ask for. */
interface Shop extends StoreServices {
  guide: string | null;
}
const D1 = { prepare: () => "the merchant's D1 binding" };
const EVIL = { prepare: () => "somebody else's database" };
const ENV = { EMDASH_SITE_URL: "https://store.example" };
const shop = () => createStoreServices<Shop>({ database: D1, env: ENV, guide: null });

/** Every name a request could hope is read somewhere: this package's own, and the ones a demo has used. */
const HOSTILE = {
  database: EVIL, env: { EMDASH_SITE_URL: "https://evil.example" }, isDemoStore: true, guide: "demo",
  services: { database: EVIL, isDemoStore: true }, storeServices: { database: EVIL, isDemoStore: true },
  __playgroundDb: EVIL, __playgroundEnv: { EMDASH_SITE_URL: "https://evil.example" }, __playgroundCheckoutLimiter: {},
};
const hostileText = JSON.stringify({ ...HOSTILE, database: "evil", __playgroundDb: "evil" });

/** A request that asks for the demo in every way a request can. */
function hostileRequest(): Request {
  const query = new URLSearchParams({ isDemoStore: "true", demo: "1", playground: "1", __playgroundDb: "evil", database: "evil" });
  return new Request(`https://store.example/checkout?${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-demo-store": "1", "x-playground": "1", "x-playground-db": "evil", "x-astro-locals": hostileText,
      cookie: "emdash_playground=01HZZZZZZZZZZZZZZZZZZZZZZZ; __Host-emdash_playground=01HZZZZZZZZZZZZZZZZZZZZZZZ; __playgroundDb=evil; isDemoStore=true",
    },
    body: hostileText,
  });
}

function expectMerchant(services: Readonly<Shop>) {
  expect(services.database).toBe(D1);
  expect(services.env).toBe(ENV);
  expect(services.isDemoStore).toBe(false);
  expect(services.guide).toBeNull();
}

describe("a store that registers nothing runs on the merchant's own services", () => {
  test("whatever the request says in its headers, address, cookies or body", async () => {
    const { resolve } = shop(), request = hostileRequest();
    const cookies = Object.fromEntries((request.headers.get("cookie") ?? "").split("; ").map((pair) => pair.split("=") as [string, string]));
    const asData: Record<string, unknown>[] = [
      Object.fromEntries(request.headers),
      Object.fromEntries(new URL(request.url).searchParams),
      cookies,
      JSON.parse(request.headers.get("x-astro-locals")!) as Record<string, unknown>,
      await request.clone().json() as Record<string, unknown>,
    ];
    for (const locals of [...asData, Object.assign({}, ...asData) as object, { request }, request]) expectMerchant(resolve(locals));
  });

  test("whatever properties `locals` has, by whichever names or symbols", () => {
    const { resolve } = shop();
    expectMerchant(resolve(HOSTILE));
    expectMerchant(resolve(Object.create(HOSTILE)));
    for (const name of ["services", "storeServices", "dinkuskit.services", "@dinkuskit/host", "@dinkuskit/host:services"]) {
      expectMerchant(resolve({ [Symbol.for(name)]: HOSTILE, [Symbol(name)]: HOSTILE }));
    }
    expectMerchant(resolve(JSON.parse(`{"__proto__":${hostileText},"constructor":{"prototype":${hostileText}}}`)));
  });

  test("without reading a single one of them", () => {
    const { provide, resolve } = shop();
    // Whatever is asked of this object throws, and says what was asked.
    const locals = new Proxy({}, new Proxy({}, { get: (_target, asked) => () => { throw new Error(`locals were asked: ${String(asked)}`); } }));
    expect(() => Object.keys(locals)).toThrow("locals were asked: ownKeys");
    expectMerchant(resolve(locals));
    provide(locals, { guide: "tour" });
    expect(resolve(locals).guide).toBe("tour");
  });

  test("when there are no locals at all, or none that are an object", () => {
    const { resolve } = shop();
    for (const locals of [undefined, null, "", hostileText, 0, 1, true, Symbol.for("services"), () => HOSTILE]) expectMerchant(resolve(locals));
  });

  test("even with a polluted Object.prototype", () => {
    const { resolve } = shop(), names = ["isDemoStore", "database", "env", "guide", "__playgroundDb"] as const;
    try {
      for (const name of names) Object.defineProperty(Object.prototype, name, { value: HOSTILE[name], configurable: true, enumerable: false, writable: true });
      expectMerchant(resolve({}));
      expectMerchant(shop().resolve({}));
    } finally {
      for (const name of names) Reflect.deleteProperty(Object.prototype, name);
    }
  });

  test("and a merchant's own services can't call themselves a demo or be changed by a page", () => {
    const { resolve } = createStoreServices<Shop>({ database: D1, env: ENV, guide: null, isDemoStore: true } as never);
    const services = resolve({}) as Shop;
    expectMerchant(services);
    expect(() => { services.isDemoStore = true; }).toThrow(TypeError);
    expect(() => { services.database = EVIL; }).toThrow(TypeError);
    expectMerchant(resolve({}));
  });
});

describe("code that provides other services", () => {
  const demo = { isDemoStore: true, database: { prepare: () => "this visitor's own" }, env: { EMDASH_SITE_URL: "https://demo.example" }, guide: "tour" };

  test("reaches the one request whose locals it holds, and no copy of them", () => {
    const { provide, resolve } = shop(), locals = { user: "visitor" };
    provide(locals, demo);
    expect(resolve(locals)).toEqual(demo);
    expect(resolve(locals).database).toBe(demo.database);
    for (const other of [{ user: "visitor" }, { ...locals }, structuredClone(locals), Object.create(locals) as object, Object.assign({}, locals)]) expectMerchant(resolve(other));
    expect(Object.keys(locals)).toEqual(["user"]);
    expect(Object.getOwnPropertySymbols(locals)).toEqual([]);
  });

  test("leaves what it doesn't name to the merchant", () => {
    const { provide, resolve } = shop(), locals = {};
    provide(locals, { guide: "art only", env: undefined });
    expect(resolve(locals)).toEqual({ database: D1, env: ENV, isDemoStore: false, guide: "art only" });
    expect(resolve(locals).database).toBe(D1);
  });

  test("starts over from the merchant's when it is called again for the same request", () => {
    const { provide, resolve } = shop(), locals = {};
    provide(locals, demo);
    provide(locals, { guide: "art only" });
    expect(resolve(locals)).toEqual({ database: D1, env: ENV, isDemoStore: false, guide: "art only" });
  });

  test("can't make a demo of the merchant's database, and a refused one leaves the store a merchant's", () => {
    const { provide, resolve } = shop(), locals = {};
    for (const services of [{ isDemoStore: true }, { isDemoStore: true, database: undefined }, { isDemoStore: true, database: null }, { isDemoStore: true, database: D1 }]) {
      expect(() => provide(locals, services)).toThrow(/^DEMO_STORE_DATABASE/);
      expectMerchant(resolve(locals));
    }
  });

  test("makes a demo only by saying exactly true", () => {
    const { provide, resolve } = shop();
    for (const isDemoStore of ["true", 1, {}, [], "false", null]) {
      const locals = {};
      provide(locals, { ...demo, isDemoStore } as never);
      expect(resolve(locals).isDemoStore).toBe(false);
    }
  });

  test("can't change its mind through the object it passed, nor can a page", () => {
    const { provide, resolve } = shop(), locals = {}, services = { ...demo };
    provide(locals, services);
    services.database = EVIL as never;
    services.isDemoStore = false;
    expect(resolve(locals)).toEqual(demo);
    expect(() => { (resolve(locals) as Shop).guide = "other"; }).toThrow(TypeError);
  });

  test("speaks for its own storefront alone", () => {
    const one = shop(), other = shop(), locals = {};
    one.provide(locals, demo);
    expect(one.resolve(locals).isDemoStore).toBe(true);
    expectMerchant(other.resolve(locals));
    expect(Object.isFrozen(one)).toBe(true);
  });

  test("needs the request's own object", () => {
    const { provide } = shop();
    for (const locals of [undefined, null, "locals", 1]) expect(() => provide(locals as never, demo)).toThrow(TypeError);
  });
});
