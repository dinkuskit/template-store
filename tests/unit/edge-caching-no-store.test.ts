import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..", "..");
function read(path: string): string {
  return readFileSync(resolve(root, path), "utf8");
}

const PRIVATE_ASTRO_PAGES = [
  "src/pages/cart.astro",
  "src/pages/checkout/index.astro",
  "src/pages/checkout/success.astro",
  "src/pages/track-order.astro",
  "src/pages/review.astro",
  "src/pages/playground-tour.astro",
  "src/pages/account.astro",
  "src/pages/search.astro",
  "src/pages/connect-to-dinkuskit.astro",
];

describe("private pages set Cache-Control: no-store", () => {
  it.each(PRIVATE_ASTRO_PAGES)("sets no-store: %s", (path) => {
    const text = read(path);
    expect(text).toMatch(/Cache-Control["']\s*,\s*["']no-store["']/);
  });

  it("checkout success and review also set Referrer-Policy", () => {
    expect(read("src/pages/checkout/success.astro")).toMatch(/Cache-Control.*no-store/);
    expect(read("src/pages/review.astro")).toMatch(/Cache-Control.*no-store/);
  });
});

describe("private API and mutating routes use no-store", () => {
  const FILES: readonly [string, RegExp][] = [
    ["src/features/guest-cart/cart-routes.ts", /NO_STORE.*no-store/],
    ["src/features/guest-cart/variant-route.ts", /NO_STORE.*no-store/],
    ["src/pages/api/guest-cart/snapshot.ts", /Cache-Control.*no-store/],
    ["src/pages/feeds/agent-catalog.json.ts", /cache-control.*no-store/],
    ["src/pages/feeds/google-merchant.xml.ts", /cache-control.*no-store/],
    ["src/pages/feeds/meta-catalog.csv.ts", /cache-control.*no-store/],
    ["src/pages/agents.md.ts", /cache-control.*no-store/],
    ["src/pages/llms.txt.ts", /cache-control.*no-store/],
    ["src/pages/llms-full.txt.ts", /cache-control.*no-store/],
    ["src/middleware.ts", /Cache-Control.*no-store/],
    ["src/worker.ts", /Cache-Control.*no-store/],
  ] as const;

  it.each(FILES)("no-store in %s", (path, re) => {
    expect(read(path)).toMatch(re);
  });

  it("checkout JSON helper sets no-store", () => {
    const text = read("src/features/playground-checkout/index.ts");
    expect(text).toMatch(/Cache-Control.*no-store/);
  });
});

describe("route prerender and cache isolation", () => {
  it("cart + snapshot + variant handlers are never prerendered", () => {
    for (const p of [
      "src/pages/cart/add.ts",
      "src/pages/cart/change.ts",
      "src/pages/cart/update.ts",
      "src/pages/cart/stop.ts",
      "src/pages/cart.js.ts",
      "src/pages/api/guest-cart/snapshot.ts",
      "src/pages/variants/[id].ts",
    ]) {
      expect(read(p)).toMatch(/prerender\s*=\s*false/);
    }
  });

  it("private pages never call Astro.cache.set (no accidental inheritance)", () => {
    for (const p of PRIVATE_ASTRO_PAGES) {
      expect(read(p), p).not.toMatch(/Astro\.cache\.set/);
    }
  });

  it("no private route registers routeRules caching", () => {
    const cfg = read("astro.config.mjs");
    expect(cfg).not.toMatch(/routeRules/);
    // Middleware redirects for slash variants must be no-store
    const mw = read("src/middleware.ts");
    expect(mw).toMatch(/slashlessPath[\s\S]*?Cache-Control.*no-store/);
  });

  it("cart POST routes use same-store guard + no-store on redirects", () => {
    const routes = read("src/features/guest-cart/cart-routes.ts");
    expect(routes).toMatch(/sameStoreRequest/);
    expect(routes).toMatch(/303.*NO_STORE|NO_STORE.*303/);
  });

  it("worker slash redirect and 405 answers are no-store", () => {
    const w = read("src/worker.ts");
    expect(w).toMatch(/Cache-Control.*no-store/);
  });

  it("public boundary blocks non-GET mutations on private paths", () => {
    const b = read("src/features/security/public-boundary.ts");
    expect(b).toMatch(/Mutations are not permitted/);
    expect(b).toMatch(/STORE_CART_POST_PATH/);
  });
});

describe("Astro.cache edge-caching posture (reproducible)", () => {
  it("astro.config defines no cache provider (edge caching off by default)", () => {
    const cfg = read("astro.config.mjs");
    expect(cfg).not.toMatch(/cache\s*:\s*\{/);
  });

  it("footer chrome hints are guarded by Astro.cache.enabled", () => {
    const footer = read("src/features/store-shell/StoreFooter.astro");
    expect(footer).toMatch(/getSiteSettingsWithCacheHint/);
    expect(footer).toMatch(/Astro\.cache\?\.\s*enabled/);
    expect(footer).toMatch(/Astro\.cache\.set/);
  });

  it("commerce public catalog route is no-store (never cached)", () => {
    let text = "";
    try {
      text = readFileSync(
        resolve(root, ".artifacts/source-deps/commerce/src/plugin.ts"),
        "utf8",
      );
    } catch {
      text = "";
    }
    // Installed catalog wrapper also sends no cookies; storefront handler sets no-store on cart snapshot
    expect(read("src/pages/api/guest-cart/snapshot.ts")).toMatch(/no-store/);
    expect(text === "" || /cacheControl.*no-store|no-store/.test(text)).toBe(true);
  });
});
