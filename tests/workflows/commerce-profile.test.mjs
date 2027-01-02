import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { commerceProfile, commerceProfileDefine } from "../../starter/src/features/commerce-profile/profiles.mjs";
import { extractCommerceRoutes } from "../../scripts/access-route-extractor.mjs";
import { assessSuppliedCommerceManifest, readInstalledCommerce } from "../../scripts/lib/access-policy.mjs";
const tools = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
const { build } = await import(pathToFileURL(tools.resolve("esbuild")));
const manifestBytes = await readFile(new URL("../fixtures/commerce-beta/manifest.json", import.meta.url));
const manifest = JSON.parse(manifestBytes);

test("beta contract is the exact qualified package manifest, with private routes preserved", () => {
  assert.equal(createHash("sha256").update(manifestBytes).digest("hex"), "86cbba303b8780f7a1dfc74dfa7af3404215975f89a98aa4403596992de16e5e");
  assert.equal(manifest.id, commerceProfile("beta").packageId);
  assert.equal(manifest.version, "0.3.0-beta.0");
  assert.equal(manifest.routes.length, 9);
  for (const route of ["admin", "orders"]) assert.equal(manifest.routes.find(r => r.name === route).public, false);
});

for (const profile of ["stable", "beta"]) {
  const { runtimeId } = commerceProfile(profile);
  const otherId = commerceProfile(profile === "stable" ? "beta" : "stable").runtimeId;
  test(`${profile}: server and browser share one immutable namespace; other/private routes stay closed`, async () => {
    await mkdir("runs", { recursive: true });
    const directory = await mkdtemp(join(process.cwd(), "runs/profile-contract-"));
    try {
      const source = `export * from './starter/src/features/guest-cart/checkout-protocol.ts';
        export * from './starter/src/features/guest-cart/checkout-admission.ts';
        export * from './starter/src/features/commerce-catalog/installed.ts';
        export * from './starter/src/features/security/public-boundary.ts';
        export {createPublicPluginApiRouteHandler} from './node_modules/emdash/src/astro/public-plugin-api-routes.ts';`;
      for (const platform of ["node", "browser"]) {
        const outfile = join(directory, platform + ".mjs");
        await build({ stdin: { resolveDir: process.cwd(), contents: source }, bundle: true, platform, format: "esm", outfile,
          define: commerceProfileDefine({ DINKUS_COMMERCE_PROFILE: profile }) });
        const api = await import(pathToFileURL(outfile));
        assert.equal(api.COMMERCE_REGISTRY_RUNTIME_ID, runtimeId);
        for (const route of ["prepare", "cart", "start"]) {
          // Only the store's own code starts a checkout (@dinkuskit/host).
          assert.equal(api.evaluatePublicBoundary("POST", `/_emdash/api/plugins/${runtimeId}/checkout/guest/${route}`).allowed, route !== "start");
          assert.equal(api.isExactGuestCheckoutPath(`/_emdash/api/plugins/${otherId}/checkout/guest/${route}`), false);
          assert.equal(api.evaluatePublicBoundary("POST", `/_emdash/api/plugins/${otherId}/checkout/guest/${route}`).allowed, false);
        }
        for (const path of [
          "admin",
          "orders",
          "checkout/addons/start",
          "checkout/host",
          "checkout/session",
          "checkout/financial-event",
          "fulfillment",
          "courier/outbox",
          "checkout/cart-email",
          "checkout/guest/start/extra",
        ]) {
          assert.equal(api.evaluatePublicBoundary("POST", `/_emdash/api/plugins/${runtimeId}/${path}`).allowed, false);
        }
        const calls = [];
        const backend = {
          // The fixture predates Commerce's cart route (commerce-server-cart-20261113); it is public POST like start.
          getPluginRouteMeta: (id, path) => id !== runtimeId ? null
            : manifest.routes.find(r => r.name === path) ?? (path === "checkout/guest/cart" ? { name: path, public: true, methods: ["POST"] } : null),
          async handlePluginApiRoute(id, method, path, request) {
            calls.push({ id, method, path, url: request.url });
            return { success: true, data: path === "checkout/guest/readiness"
              ? { schema: api.CHECKOUT_READINESS_SCHEMA, status: "supported", mode: "test" }
              : path === "catalog/public" ? { products: [] } : null };
          },
        };
        const runtime = { ...backend, handlePublicPluginApiRoute: api.createPublicPluginApiRouteHandler(backend) };
        const request = new Request("https://store.example.test/");
        assert.deepEqual(await api.readInstalledCommerceCatalog({ runtime, request }), []);
        assert.equal((await api.acquireGuestCheckoutAdmission({ runtime, request })).pluginId, runtimeId);
        assert.deepEqual(calls.map(c => c.path), ["catalog/public", "checkout/guest/readiness"]);
        assert.ok(calls.every(c => c.id === runtimeId && c.url.startsWith(`https://store.example.test/_emdash/api/plugins/${runtimeId}/`)));
        const privateResult = await runtime.handlePublicPluginApiRoute(runtimeId, "POST", "admin", request);
        assert.equal(privateResult.error.code, "NOT_FOUND");
        const wrong = { ...runtime, getPluginRouteMeta: () => null };
        assert.equal(await api.acquireGuestCheckoutAdmission({ runtime: wrong, request }), null);
        await assert.rejects(() => api.readInstalledCommerceCatalog({ runtime: wrong, request }));
        assert.equal(api.resolveGuestCheckoutAdmission({ runtime, catalog: { pluginId: otherId, sameCatalogNamespace: true, checkoutConfiguration: "supported" } }), null);
        for (const bad of [{ public: false, methods: ["POST"] }, { public: true, methods: ["GET"] }, null]) {
          const denied = { ...runtime, getPluginRouteMeta: (id, path) => path === "checkout/guest/start" ? bad : backend.getPluginRouteMeta(id, path) };
          assert.equal(api.canDispatchInstalledGuestCheckout({ runtime: denied, request }), false);
        }
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test(`${profile}: Access rules take the npm Commerce's own routes, under the same identity`, () => {
    const installed = readInstalledCommerce(process.cwd(), { DINKUS_COMMERCE_PROFILE: profile });
    const { deploymentReady, routes } = assessSuppliedCommerceManifest(installed.manifest, installed);
    assert.equal(deploymentReady, true);
    // The release's routes, in source order: since 0.9.0 it has dropped Connect's store proof and the product category
    // panel, and has the private doors of the host seam (its docs/contracts/host-seam.md).
    assert.deepEqual(
      routes.map(({ name, methods, public: isPublic }) => ({ name, methods, public: isPublic })),
      [
        { name: "catalog/public", methods: ["GET"], public: true },
        { name: "catalog/public/item", methods: ["GET"], public: true },
        { name: "admin", methods: ["POST"], public: false },
        { name: "product-panel", methods: ["POST"], public: false },
        { name: "product-media-panel", methods: ["POST"], public: false },
        { name: "catalog-items/set-on-sale", methods: ["POST"], public: false },
        { name: "catalog", methods: ["POST"], public: false },
        { name: "orders", methods: ["POST"], public: false },
        { name: "checkout/guest/prepare", methods: ["POST"], public: true },
        { name: "checkout/guest/start", methods: ["POST"], public: true },
        { name: "checkout/guest/cart", methods: ["POST"], public: true },
        { name: "checkout/addons/start", methods: ["POST"], public: false },
        { name: "checkout/cancel", methods: ["POST"], public: false },
        { name: "checkout/host", methods: ["POST"], public: false },
        { name: "checkout/session", methods: ["POST"], public: false },
        { name: "checkout/financial-event", methods: ["POST"], public: false },
        { name: "fulfillment", methods: ["POST"], public: false },
        { name: "checkout/guest/readiness", methods: ["GET"], public: true },
        { name: "courier/outbox", methods: ["POST"], public: false },
        { name: "checkout/cart-email", methods: ["POST"], public: false },
        { name: "orders/lookup", methods: ["POST"], public: true },
        { name: "list", methods: ["POST"], public: false },
        { name: "show", methods: ["POST"], public: false },
        { name: "update-price", methods: ["POST"], public: false },
      ],
    );
    assert.ok(routes.every(r => r.path.startsWith(`/_emdash/api/plugins/${runtimeId}/`)));
  });
  test(`${profile}: Access AST preview of a Commerce checkout uses same identity and retains strict metadata`, () => {
    // The one Commerce source this checkout prepares: the release the playground runs.
    const source = ".artifacts/source-deps/playground-commerce/src/plugin.ts";
    const extracted = extractCommerceRoutes(source, { profile });
    assert.equal(extracted.unsupported.length, 0);
    assert.ok(extracted.routes.every(r => r.path.startsWith(`/_emdash/api/plugins/${runtimeId}/`)));
    assert.equal(extracted.routes.find(r => r.name === "admin").public, false);
    for (const route of ["checkout/guest/prepare", "checkout/guest/start", "checkout/guest/cart"]) {
      assert.equal(extracted.routes.find(r => r.name === route).public, true);
    }
    assert.throws(() => extractCommerceRoutes(source, { profile: otherId }), /DINKUS_COMMERCE_PROFILE/);
  });
}
