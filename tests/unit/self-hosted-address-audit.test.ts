import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { readInstalledCommerceCatalog } from "../../starter/src/features/commerce-catalog/installed.js";
import { commerceProfile } from "../../starter/src/features/commerce-profile/profiles.mjs";
import { COMMERCE_REGISTRY_RUNTIME_ID } from "../../starter/src/features/guest-cart/checkout-protocol.js";

// A hosted service host: dinkuskit.com or one of its subdomains, used as a
// host. Schema identifiers such as "dinkuskit.commerce.product-variants/v1"
// are shared names, not hosts, and must not match: the negative lookahead
// refuses "com" followed by more hostname characters ("commerce...").
const HOSTED_HOST = /(?:[a-z0-9-]+\.)*dinkuskit\.com(?![a-z0-9-])/iu;

// The only source files that may name a hosted DinkusKit host. Each is
// playground-only surface that a shipping store never mounts as its own
// service client: the pretend DinkusKit stand-in intercepts those hosts
// inside the playground, the playground checkout talks to the shared
// playground tenant, and the rest is playground copy, tour text, or the
// Connect page only the playground seeds. A shipping or self-hosted store
// reaches Payments, Ship, and sign-in only through its installed Commerce.
const PLAYGROUND_HOST_FILES = [
  "apps/playground/src/features/playground-checkout/index.ts",
  "apps/playground/src/features/playground-plugins/dinkuskit-stand-in.ts",
  "apps/playground/src/features/playground-plugins/mail-delivery.ts",
  "apps/playground/src/features/playground-plugins/registry-plugins.mjs",
  "apps/playground/src/features/playground-tour/copy.ts",
  "apps/playground/src/features/playground/contract.ts",
  "apps/playground/src/features/playground/demo-commerce-seed.ts",
  "apps/playground/src/pages/connect-to-dinkuskit.astro",
  "apps/playground/src/playground-worker.ts",
].sort();

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:astro|js|json|mjs|ts)$/u.test(entry.name) ? [path] : [];
  });
}

function filesMatching(pattern: RegExp): string[] {
  const found: string[] = [];
  for (const path of ["starter/src", "apps/playground/src", "apps/proof/src"].flatMap((folder) => sourceFiles(resolve(folder)))) {
    if (pattern.test(readFileSync(path, "utf8"))) {
      found.push(relative(".", path).split("\\").join("/"));
    }
  }
  return found.sort();
}

describe("self-hosted store address audit", () => {
  it("detects hosted service hosts without flagging shared schema names", () => {
    expect(HOSTED_HOST.test("https://payments.dinkuskit.com/v1/checkout")).toBe(true);
    expect(HOSTED_HOST.test("https://ship.dinkuskit.com/v1/admin")).toBe(true);
    expect(HOSTED_HOST.test("https://dinkuskit.com/api/store-passes")).toBe(true);
    expect(HOSTED_HOST.test("dinkuskit.commerce.product-variants/v1")).toBe(false);
    expect(HOSTED_HOST.test("https://store.example.test/api/store-passes")).toBe(false);
  });

  it("keeps hosted DinkusKit hosts out of shipping runtime code", () => {
    // Exact set equality: a new hosted address anywhere else fails, and a
    // playground file that stops naming one must leave the list.
    expect(filesMatching(HOSTED_HOST)).toEqual(PLAYGROUND_HOST_FILES);
  });

  it("selects the installed Commerce identity from one reviewed profile", () => {
    const stable = commerceProfile("stable");
    const beta = commerceProfile("beta");
    expect(stable.runtimeId).not.toBe(beta.runtimeId);
    expect(stable.packageId).not.toBe(beta.packageId);
    expect(() => commerceProfile("hosted-elsewhere")).toThrow();
    // The runtime reads the selected profile, and the reviewed runtime ids
    // are written down in that one module only, never scattered as literals.
    expect(COMMERCE_REGISTRY_RUNTIME_ID).toBe(commerceProfile().runtimeId);
    const ids = new RegExp(`${stable.runtimeId}|${beta.runtimeId}`, "u");
    expect(filesMatching(ids)).toEqual(["starter/src/features/commerce-profile/profiles.mjs"]);
  });

  it("reads the public catalog from the installed Commerce on the store's own origin", async () => {
    const item = {
      id: "item",
      name: "Neutral product",
      sku: "NEUTRAL",
      price: { currency: "USD", minor: "125" },
      availability: { status: "in-stock", sellable: true, listable: true },
    };
    const dispatch = vi.fn(async () => ({ success: true, data: { products: [item] } }));
    // A self-hosted store on its own domain: the template dispatches
    // in-process to whichever Commerce listing is installed under the
    // selected identity, addressed relative to the store itself.
    const origin = "https://store.example.test";
    const products = await readInstalledCommerceCatalog({
      request: new Request(`${origin}/`),
      runtime: {
        getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
        handlePublicPluginApiRoute: dispatch,
      },
    });
    expect(products.map((product) => product.id)).toEqual(["item"]);
    expect(products[0]!.price.regularText).toBe("$1.25");
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [pluginId, method, route, request] = dispatch.mock.calls[0]! as unknown as [string, string, string, Request];
    expect([pluginId, method, route]).toEqual([COMMERCE_REGISTRY_RUNTIME_ID, "GET", "catalog/public"]);
    expect(new URL(request.url).origin).toBe(origin);
    expect(request.url).not.toMatch(HOSTED_HOST);
    expect([...request.headers]).toEqual([]);
  });

  it("tells owners to publish the product page before checking the Shop", () => {
    // A new product page starts as a draft and stays off the public Shop
    // until its owner publishes it (see the catalog browser test), so the
    // owner guides name that action before the Shop check.
    const guide = readFileSync(resolve("starter/docs/self-hosting.md"), "utf8");
    const step = guide.slice(guide.indexOf("4. Add a product"), guide.indexOf("4. Add a product") + 600);
    const lowered = step.toLowerCase();
    expect(lowered).toContain("publish the product page");
    expect(lowered.indexOf("publish the product page")).toBeLessThan(lowered.indexOf("reload the shop"));
    expect(readFileSync(resolve("docs/v1-setup.md"), "utf8")).toMatch(/publish the product page/i);
    expect(readFileSync(resolve("README.md"), "utf8")).toMatch(/publish the product page/i);
  });
});
