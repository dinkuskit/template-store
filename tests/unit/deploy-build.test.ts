import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { PLUGIN_IDS } from "../../packages/host/src/contract.js";
import { mountedPluginIds } from "../../starter/scripts/deploy.mjs";
import { deployCheckout } from "./helpers/deploy-checkout.js";
import { testKey } from "./helpers/deploy-store.js";

// A real Cloudflare `astro build`, in a copy of this checkout. The account is still pretend.
it("builds Commerce, Payments and Email in from npm alone, and deletes the plain-text key a real build writes", { timeout: 300_000 }, async () => {
  const { store, real } = deployCheckout();
  try {
    // Vite and Wrangler both load the store's .env; a named environment in it must not be built.
    // Its local demo settings must not reach the live store either.
    writeFileSync(join(store.root, ".env"), `EMDASH_ENCRYPTION_KEY=${testKey(1)}\nCLOUDFLARE_ENV=staging\nDINKUS_STOREFRONT_PROFILE=proof\nEMDASH_SITE_URL=http://127.0.0.1:4321\n`);
    const starter = join(store.root, "wrangler.jsonc");
    writeFileSync(starter, readFileSync(starter, "utf8").replace("\"preview_urls\": false,", "\"preview_urls\": false,\n\"env\": { \"staging\": { \"name\": \"staging-shop\" } },"));
    // The adapter reads .env beside the generated config, so the key is put where the real build picks it up.
    mkdirSync(join(store.root, "runs/registry"), { recursive: true });
    writeFileSync(join(store.root, "runs/registry/.env"), `EMDASH_ENCRYPTION_KEY=${testKey(1)}\n`);
    // A developer's own plugin builds, named in this shell, never go live: these folders don't exist, so using one fails.
    const env = Object.fromEntries(["COMMERCE", "PAYMENTS", "SHIP", "REVIEWS", "COUPONS", "TAX"].map((name) => [`DINKUS_PAIRED_${name}_DIR`, "no-such-build"]));
    expect(await store.deploy(["--yes", "--name", "camp-shop"], { ...real, env }), store.output.join("\n")).toBeNull();
    // Nothing was fetched or built from GitHub on the way.
    for (const source of ["source-deps", "paired-commerce", "playground-plugins"]) expect(existsSync(join(store.root, ".artifacts", source))).toBe(false);
    expect(readFileSync(join(store.root, "dev-vars-after-build"), "utf8")).toContain(testKey(1));
    expect(store.devVars()).toBe(false);
    expect(store.account().devVarsAtDeploy).toBe(false);
    expect(store.output.join("\n")).not.toContain(testKey(1));

    const built = JSON.parse(readFileSync(join(store.root, "dist/server/wrangler.json"), "utf8"));
    const saved = store.config();
    expect(built).toMatchObject({
      name: "camp-shop", workers_dev: true, account_id: saved.account_id, secrets: { required: ["EMDASH_ENCRYPTION_KEY"] },
      vars: { EMDASH_SITE_URL: saved.vars.EMDASH_SITE_URL, DINKUS_EMDASH_ADMIN_ENABLED: "1", DINKUS_CATALOG_PROFILE: "shipping", DINKUS_STOREFRONT_PROFILE: "shipping", DINKUS_PROOF_MODE: "0" },
      worker_loaders: [{ binding: "LOADER" }], triggers: { crons: ["* * * * *"] }, send_email: [{ name: "EMAIL" }], ratelimits: saved.ratelimits,
      kv_namespaces: saved.kv_namespaces,
      // starter/src/features/page-caching: the adapter turns this on for the cache provider in starter/astro.config.mjs.
      cache: { enabled: true },
    });
    expect(built.d1_databases).toMatchObject(saved.d1_databases);
    const mounted = [PLUGIN_IDS.commerce, PLUGIN_IDS.payments, PLUGIN_IDS.email];
    expect([...mountedPluginIds(join(store.root, "dist/server"))]).toEqual(mounted);

    // That build again, for a store that has one of them from the Registry as well.
    store.live("CREATE TABLE _plugin_state (plugin_id TEXT PRIMARY KEY, source TEXT NOT NULL)");
    for (const id of mounted) {
      store.live("DELETE FROM _plugin_state");
      store.live("INSERT INTO _plugin_state VALUES (?, ?)", id, "registry");
      const stop = await store.deploy([], { buildStep: [process.execPath, "--version"] });
      expect(stop?.message).toContain("KEEPING ITS DATA");
      expect(stop?.message).toContain(id);
    }
    expect(store.commands().filter((command: string) => command.startsWith("deploy"))).toHaveLength(1);
  } finally {
    store.remove();
  }
});
