import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  PLAYGROUND_INSTALLED_PLUGIN_IDS,
  playgroundRegistryPlugins,
  playgroundPluginReplyRewriter,
} from "../../src/features/playground-plugins/registry-plugins.mjs";
import { playgroundDinkusKitFetch, playgroundPluginSettingsKey } from "../../src/features/playground-plugins/dinkuskit-stand-in.js";
import { PLAYGROUND_TOUR_PAGE_ENTRY, readTourCopy, TOUR_COPY_DEFAULTS } from "../../src/features/playground-tour/copy.js";
import { EMPTY_TOUR_STATE, nextTourStep, tourSteps, type TourState } from "../../src/features/playground-tour/state.js";
import { tourBlocks } from "../../src/features/playground-tour/tour-plugin.js";
import { retargetPlaygroundDeployLink, START_REAL_STORE_URL } from "../../src/features/playground/contract.js";

describe("Playground Payments, Ship and tour", () => {
  it("installs the pinned Commerce and the released Payments and Ship Registry bundles under their Registry ids", () => {
    const { sourcePins, playgroundPlugins: pins } = JSON.parse(readFileSync("package.json", "utf8")).dinkuskit;
    const plugins = playgroundRegistryPlugins();
    expect(plugins.map((plugin) => [plugin.id, plugin.version])).toEqual([
      [PLAYGROUND_INSTALLED_PLUGIN_IDS.commerce, sourcePins.commerce.tag.slice(1)],
      [PLAYGROUND_INSTALLED_PLUGIN_IDS.payments, pins.payments.tag.slice(1)],
      [PLAYGROUND_INSTALLED_PLUGIN_IDS.ship, pins.ship.tag.slice(1)],
    ]);
    expect(PLAYGROUND_INSTALLED_PLUGIN_IDS.commerce).toBe("r_gshdrqaldna3r7sn");
    for (const plugin of plugins) {
      expect(plugin.format).toBe("standard");
      expect(plugin.entrypoint).toMatch(/\.artifacts\/playground-plugins\/(commerce|payments|ship)\/package\/backend\.js$/);
      expect(plugin.adminPages.length).toBeGreaterThan(0);
    }
  });

  it("runs them inside the visitor's store, not EmDash's sandbox", () => {
    const config = readFileSync("astro.playground.config.mjs", "utf8");
    expect(config).not.toMatch(/sandboxed:|sandboxRunner:/);
    expect(readFileSync("wrangler.playground.jsonc", "utf8")).not.toContain("worker_loaders");
  });

  describe("pretend DinkusKit.com", () => {
    const network = vi.fn(async () => new Response("network", { status: 599 }));
    const standIn = playgroundDinkusKitFetch(network as unknown as typeof fetch, {
      env: () => ({}),
      origin: () => "https://playground.dinkuskit.com",
    });
    const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
      standIn(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

    const connectClient = async (clientId: string, service: string) => {
      const verifier = `playground-connect-pkce-verifier-${service}-0123456789abcdef`;
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const started = await (await post("https://dinkuskit.com/api/store-connections", {
        protocol_version: 2, client_id: clientId, service,
        site_origin: "https://playground.dinkuskit.com", callback_uri: "https://playground.dinkuskit.com/cb",
        code_challenge: challenge, code_challenge_method: "S256",
      })).json() as Record<string, unknown>;
      expect(started.verification_uri).toBe(`https://dinkuskit.com/account/connect?connection_id=${started.connection_id}`);
      return await (await post("https://dinkuskit.com/api/store-connections/token", {
        client_id: clientId, connection_id: started.connection_id, code_verifier: verifier,
      })).json() as Record<string, string>;
    };

    it("approves Connect at once and hands Payments a CSPRNG store key and a signed pass", async () => {
      const approved = await connectClient("dinkus-payments-emdash", "payments");
      expect(approved.store_key).toMatch(/^dk_store_[A-Za-z0-9_-]{43}$/);
      expect(approved.token_type).toBe("Bearer");

      const status = await standIn("https://payments.dinkuskit.com/v1/status", { headers: { authorization: `Bearer ${approved.access_token}` } });
      expect(await status.json()).toMatchObject({ state: "ready", mode: "test", connectionEvidence: { provider: "stripe", result: "verified" } });
      const jwks = await (await standIn("https://dinkuskit.com/account/.well-known/jwks.json")).json() as { keys: { kid: string }[] };
      expect(jwks.keys).toHaveLength(1);
      expect(jwks.keys[0]!.kid).toMatch(/^dinkuskit-playground-stand-in:[A-Za-z0-9_-]+$/u);
      expect(network).not.toHaveBeenCalled();
    });

    it("keeps everything it hands out inside the playground", async () => {
      network.mockClear();
      // Legacy pre-upgrade deterministic stand-in key is fenced locally (401) and never forwarded upstream.
      const legacyDeterministicKey = `dk_store_${createHash("sha256").update("dinkuskit-playground-stand-in:key:dinkus-ship-emdash").digest("base64url")}`;
      const legacyRefused = await post("https://dinkuskit.com/api/store-passes",
        { site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" },
        { authorization: `Bearer ${legacyDeterministicKey}` });
      expect(legacyRefused.status).toBe(401);
      expect(network).not.toHaveBeenCalled();
      // Genuine external keys whose random suffix happens to start with `playground__` or `pg_` are NOT intercepted locally.
      const externalPlaygroundPrefixKey = `dk_store_playground__${"a".repeat(31)}`;
      expect((await post("https://dinkuskit.com/api/store-passes",
        { site_id: "s", scope: "ship:admin", audience: "dinkus-ship" },
        { authorization: `Bearer ${externalPlaygroundPrefixKey}` })).status).toBe(599);
      const externalPgKey = `dk_store_pg_${"a".repeat(40)}`;
      expect((await post("https://dinkuskit.com/api/store-passes",
        { site_id: "s", scope: "ship:admin", audience: "dinkus-ship" },
        { authorization: `Bearer ${externalPgKey}` })).status).toBe(599);
      expect(network).toHaveBeenCalledTimes(2);
      network.mockClear();
      const { store_key: storeKey } = await connectClient("dinkus-ship-emdash", "ship");
      // Evicted/rotated stand-in key (after 4 subsequent Connect redemptions) stays fenced locally (401, never leaks).
      for (let i = 0; i < 4; i += 1) {
        await connectClient("dinkus-ship-emdash", "ship");
      }
      expect((await post("https://dinkuskit.com/api/store-passes",
        { site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" },
        { authorization: `Bearer ${storeKey}` })).status).toBe(401);
      expect((await standIn("https://evil.example/leak", { headers: { authorization: `Bearer ${storeKey}` } })).status).toBe(401);
      expect(network).not.toHaveBeenCalled();
      const { store_key: activeShipKey } = await connectClient("dinkus-ship-emdash", "ship");
      const refused = await post("https://dinkuskit.com/api/store-passes", { site_id: "someone-else", scope: "ship:admin", audience: "dinkus-ship" },
        { authorization: `Bearer ${activeShipKey}` });
      expect(refused.status).toBe(403);
      const wrongService = await post("https://dinkuskit.com/api/store-passes", { site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" },
        { authorization: `Bearer ${activeShipKey}` });
      expect(wrongService.status).toBe(403);
      const pass = await (await post("https://dinkuskit.com/api/store-passes", { site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" },
        { authorization: `Bearer ${activeShipKey}` })).json() as { access_token: string };
      // A pretend pass answers here even for a page the pretend Ship doesn't have; it never reaches the real Ship or Payments.
      const unknown = await standIn("https://ship.dinkuskit.com/v1/admin/refunds", { headers: { authorization: `Bearer ${pass.access_token}` } });
      expect(unknown.ok).toBe(false);
      // A Ship pass is rejected at Payments (audience/scope mismatch) and never reaches real Payments.
      const wrongAudience = await standIn("https://payments.dinkuskit.com/v1/checkout", { method: "POST", headers: { authorization: `Bearer ${pass.access_token}` } });
      expect(wrongAudience.status).toBe(401);
      // A pretend Payments pass answers locally even for an unknown Payments route.
      const { store_key: paymentsKey } = await connectClient("dinkus-payments-emdash", "payments");
      const paymentsPass = await (await post("https://dinkuskit.com/api/store-passes", { site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" },
        { authorization: `Bearer ${paymentsKey}` })).json() as { access_token: string };
      const payments = await standIn("https://payments.dinkuskit.com/v1/checkout", { method: "POST", headers: { authorization: `Bearer ${paymentsPass.access_token}` } });
      expect(payments.status).toBe(404);
      expect(network).not.toHaveBeenCalled();
    });

    it("leaves a real store key and other hosts to the real services, and guards every real-pass Payments call", async () => {
      network.mockClear();
      await post("https://dinkuskit.com/api/store-passes", { site_id: "s", scope: "payments:checkout", audience: "dinkus-payments" },
        { authorization: "Bearer dk_store_real" });
      await standIn("https://example.com/");
      expect(network).toHaveBeenCalledTimes(2);
      // Without the playground's Payments tenant configured, the guard refuses before the network.
      const guarded = await standIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST", headers: { authorization: "Bearer real.pass.token" }, body: new TextEncoder().encode("{}"),
      });
      expect(guarded.status).toBe(503);
      expect(network).toHaveBeenCalledTimes(2);
    });
  });

  it("encrypts plugin settings with one key every isolate agrees on", async () => {
    const off = await playgroundPluginSettingsKey({});
    expect(off).toMatch(/^emdash_enc_v1_[A-Za-z0-9_-]{43}$/);
    expect(await playgroundPluginSettingsKey({})).toBe(off);
    const on = await playgroundPluginSettingsKey({ PAYMENTS_STORE_KEY: "dk_store_secret" });
    expect(on).toBe(await playgroundPluginSettingsKey({ PAYMENTS_STORE_KEY: "dk_store_secret" }));
    expect(on).not.toBe(off);
    expect(on).not.toContain("secret");
  });

  it("sends Connect and Ship's own pages to the playground's Connect page", () => {
    const ship = PLAYGROUND_INSTALLED_PLUGIN_IDS.ship;
    const rewrite = playgroundPluginReplyRewriter(`/_emdash/api/plugins/${ship}/admin`, "https://playground.dinkuskit.com");
    expect(rewrite).not.toBeNull();
    const body = rewrite!(JSON.stringify({ a: "https://dinkuskit.com/account/connect?connection_id=abc", b: "https://ship.dinkuskit.com/stores/x/labels" }));
    expect(body).toContain(`https://playground.dinkuskit.com/connect-to-dinkuskit?back=${encodeURIComponent(`/_emdash/admin/plugins/${ship}/shipping`)}&connection_id=abc`);
    expect(body).not.toContain("ship.dinkuskit.com");
    expect(playgroundPluginReplyRewriter("/_emdash/api/plugins/dinkus-commerce/admin", "https://x")).toBeNull();
  });

  const ORIGIN = "https://playground.dinkuskit.com";

  it("explains only the playground Ship practice-label cancellation", () => {
    const ship = PLAYGROUND_INSTALLED_PLUGIN_IDS.ship;
    const shipAdmin = `/_emdash/api/plugins/${ship}/admin`;
    const before = "The practice label is thrown away. The order stays as it is in Commerce.";
    const after = "This discards the practice label. If the order still uses this label's tracking number, it moves back to Processing without tracking.";
    const cancel = (action_id: string, text: string) => ({
      type: "button", label: "Cancel label", action_id, value: "label-1", style: "danger",
      confirm: { title: "Cancel this label?", text, confirm: "Cancel label", deny: "Keep label", style: "danger" },
    });
    const practice = cancel("cancel:order-1", before);
    const sandbox = cancel("cancel:order-2", "The sandbox label is voided with Pitney Bowes. The order stays as it is in Commerce.");
    const live = cancel("cancel:order-3", "The label is voided with Pitney Bowes and USPS refunds your postage account within about 14 days. The order stays as it is in Commerce.");
    const differentAction = cancel("list", before);
    const differentBlock = { type: "context", text: before };
    const data = { blocks: [{ type: "actions", elements: [practice, sandbox, live, differentAction] }, differentBlock], toast: { type: "success", message: before } };
    const raw = JSON.stringify({ success: true, data });
    const rewrite = playgroundPluginReplyRewriter(shipAdmin, ORIGIN)!;
    const changed = { ...practice, confirm: { ...practice.confirm, text: after } };
    expect(JSON.parse(rewrite(raw))).toEqual({ success: true, data: { ...data, blocks: [{ type: "actions", elements: [changed, sandbox, live, differentAction] }, differentBlock] } });
    expect(playgroundPluginReplyRewriter(`/_emdash/api/plugins/${ship}/other`, ORIGIN)!(raw)).toBe(raw);
    expect(playgroundPluginReplyRewriter(`/_emdash/api/plugins/${PLAYGROUND_INSTALLED_PLUGIN_IDS.payments}/admin`, ORIGIN)!(raw)).toBe(raw);
    const refused = JSON.stringify({ success: false, data });
    expect(rewrite(refused)).toBe(refused);
    const unknown = JSON.stringify({ success: true, data: { text: before } });
    const malformed = `unrecognized response: ${before}`;
    expect(rewrite(unknown)).toBe(unknown);
    expect(rewrite(malformed)).toBe(malformed);
  });

  const copy = readTourCopy(PLAYGROUND_TOUR_PAGE_ENTRY.data.content as never);
  const state = (patch: Partial<TourState> = {}): TourState => ({ ...EMPTY_TOUR_STATE, checkoutOpen: true, ...patch });

  it("walks the tour in order: edit a product, connect Payments, order, ship, then start a real store", () => {
    const order = (patch: Partial<TourState>) => nextTourStep(tourSteps(state(patch))).id;
    expect(order({})).toBe("edit-product");
    expect(order({ productEdited: true })).toBe("connect-payments");
    expect(order({ productEdited: true, paymentsConnected: true })).toBe("place-order");
    expect(order({ productEdited: true, paymentsConnected: true, orders: 1 })).toBe("ship-order");
    expect(order({ productEdited: true, paymentsConnected: true, orders: 1, labels: 1 })).toBe("real-store");
    // A step done out of order still ticks; the next one is the first not done.
    expect(order({ productEdited: true, labels: 1 })).toBe("connect-payments");
  });

  it("shows one next step with Take me there, ticks done steps and keeps one link out to DinkusKit.com", () => {
    const fresh = JSON.stringify(tourBlocks(ORIGIN, state(), copy));
    expect(fresh).toContain("0 of 4 steps done");
    expect(fresh).toContain("Next: Edit a product");
    expect(fresh).toContain("Take me there");
    expect(fresh).toContain('"action_id":"tour_check_progress"');
    expect(fresh).toContain("→ Edit a product (next)");
    expect(fresh).toContain("○ Connect Payments");
    expect(fresh).toContain(`${ORIGIN}/_emdash/admin/content/products`);
    expect(fresh).toContain(`${ORIGIN}/_emdash/admin/plugins/${PLAYGROUND_INSTALLED_PLUGIN_IDS.payments}/status`);
    expect(fresh).toContain(`${ORIGIN}/_emdash/admin/plugins/${PLAYGROUND_INSTALLED_PLUGIN_IDS.ship}/shipping`);
    expect(fresh).toContain(`${ORIGIN}/playground-tour`);

    const halfway = JSON.stringify(tourBlocks(ORIGIN, state({ productEdited: true, paymentsConnected: true }), copy, ["connect-payments"]));
    expect(halfway).toContain("Done: Connect Payments ✓");
    expect(halfway).toContain("Next: Place a test order.");
    expect(halfway).toContain("✓ Edit a product (done)");
    expect(halfway).toContain("4242 4242 4242 4242");

    const finished = tourBlocks(ORIGIN, state({ productEdited: true, paymentsConnected: true, orders: 1, labels: 2 }), copy);
    const text = JSON.stringify(finished);
    expect(text).toContain("4 of 4 steps done");
    expect(text).not.toContain("tour_check_progress");
    const outside = [...text.matchAll(/"url":"(https:\/\/[^"]+)"/g)]
      .map(([, url]) => new URL(url).origin)
      .filter((origin) => origin !== ORIGIN);
    expect(new Set(outside)).toEqual(new Set(["https://dinkuskit.com"]));
    expect(text).toContain(START_REAL_STORE_URL);
  });

  it("only invites a test order when the playground's checkout is open", () => {
    const closed = JSON.stringify(tourBlocks("https://pr-137.playground.dinkuskit.com", state({ checkoutOpen: false, productEdited: true, paymentsConnected: true }), copy));
    expect(closed).not.toContain("4242");
    expect(closed).not.toContain("Place a test order");
    expect(closed).toContain("Next: Look at your shop");
    expect(closed).toContain("Checkout is switched off in this playground");
    expect(nextTourStep(tourSteps(state({ checkoutOpen: false, productEdited: true, paymentsConnected: true, shopVisited: true }))).id).toBe("ship-order");
  });

  it("takes the tour's words from the CMS page, falling back to its own for a missing step", () => {
    const content = PLAYGROUND_TOUR_PAGE_ENTRY.data.content.map((block) =>
      block._key === "edit-product-title" ? { ...block, children: [{ ...block.children[0]!, text: "Change a price" }] } : block,
    ).filter((block) => block._key !== "ship-order-text");
    const edited = readTourCopy(content as never);
    expect(edited["edit-product"].title).toBe("Change a price");
    expect(edited["ship-order"].text).toBe(TOUR_COPY_DEFAULTS["ship-order"].text);
    expect(readTourCopy(undefined)).toEqual(copy);
    // Every step and hint has a heading and a paragraph in the seeded page.
    const keys = new Set(PLAYGROUND_TOUR_PAGE_ENTRY.data.content.map((block) => block._key));
    for (const key of Object.keys(TOUR_COPY_DEFAULTS)) {
      expect(keys.has(`${key}-title`) && keys.has(`${key}-text`)).toBe(true);
    }
  });

  it("sends Start your real store to DinkusKit.com's onboarding page", () => {
    expect(START_REAL_STORE_URL).toBe("https://dinkuskit.com/start");
  });

  it("turns EmDash's toolbar Deploy your own button into Start your real store", () => {
    // The toolbar EmDash 1.7.1 really injects, so an upstream markup change fails here.
    const toolbar = readFileSync("node_modules/@emdash-cms/cloudflare/dist/db/playground-middleware.mjs", "utf8");
    const page = `<body>${toolbar}</body>`;
    const retargeted = retargetPlaygroundDeployLink(page);
    expect(retargeted).not.toContain("https://github.com/emdash-cms/emdash");
    expect(retargeted).not.toContain("Deploy your own");
    expect(retargeted).toContain(`href="${START_REAL_STORE_URL}" target="_blank" rel="noopener">\n      Start your real store`);
    expect(retargetPlaygroundDeployLink("<p>no toolbar</p>")).toBe("<p>no toolbar</p>");
  });
});
