import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { mountedPluginIds } from "../../scripts/deploy.mjs";
import { deployCheckout } from "./helpers/deploy-checkout.js";
import { COMMERCE, testKey } from "./helpers/deploy-store.js";

// A real Cloudflare `astro build`, in a copy of this checkout. The account is still pretend.
it("deletes the plain-text key a real build writes, and reads the built plugins and config", { timeout: 300_000 }, async () => {
  const { store, real } = deployCheckout();
  try {
    // Vite and Wrangler both load the store's .env; a named environment in it must not be built.
    writeFileSync(join(store.root, ".env"), `EMDASH_ENCRYPTION_KEY=${testKey(1)}\nCLOUDFLARE_ENV=staging\n`);
    const starter = join(store.root, "wrangler.jsonc");
    writeFileSync(starter, readFileSync(starter, "utf8").replace("\"preview_urls\": false,", "\"preview_urls\": false,\n\"env\": { \"staging\": { \"name\": \"staging-shop\" } },"));
    // The adapter reads .env beside the generated config, so the key is put where the real build picks it up.
    mkdirSync(join(store.root, "runs/registry"), { recursive: true });
    writeFileSync(join(store.root, "runs/registry/.env"), `EMDASH_ENCRYPTION_KEY=${testKey(1)}\n`);
    expect(await store.deploy(["--yes", "--name", "camp-shop"], real), store.output.join("\n")).toBeNull();
    expect(readFileSync(join(store.root, "dev-vars-after-build"), "utf8")).toContain(testKey(1));
    expect(store.devVars()).toBe(false);
    expect(store.account().devVarsAtDeploy).toBe(false);
    expect(store.output.join("\n")).not.toContain(testKey(1));

    const built = JSON.parse(readFileSync(join(store.root, "dist/server/wrangler.json"), "utf8"));
    const saved = store.config();
    expect(built).toMatchObject({
      name: "camp-shop", workers_dev: true, account_id: saved.account_id, secrets: { required: ["EMDASH_ENCRYPTION_KEY"] },
      vars: { EMDASH_SITE_URL: saved.vars.EMDASH_SITE_URL, DINKUS_EMDASH_ADMIN_ENABLED: "1", DINKUS_CATALOG_PROFILE: "shipping", DINKUS_PROOF_MODE: "0" },
      worker_loaders: [{ binding: "LOADER" }], triggers: { crons: ["* * * * *"] }, send_email: [{ name: "EMAIL" }], ratelimits: saved.ratelimits,
      kv_namespaces: saved.kv_namespaces,
    });
    expect(built.d1_databases).toMatchObject(saved.d1_databases);
    expect([...mountedPluginIds(join(store.root, "dist/server"))]).toEqual([]);

    // The same store with Commerce built in, as well as installed from the Registry.
    store.live("CREATE TABLE _plugin_state (plugin_id TEXT PRIMARY KEY, source TEXT NOT NULL)");
    store.live("INSERT INTO _plugin_state VALUES (?, ?)", COMMERCE, "registry");
    const stop = await store.deploy([], { ...real, prepareStep: [process.execPath, "--version"], env: { MOUNT_COMMERCE: "1" } });
    expect(stop?.message).toContain("KEEPING ITS DATA");
    expect([...mountedPluginIds(join(store.root, "dist/server"))]).toEqual([COMMERCE]);
    expect(store.commands().filter((command: string) => command.startsWith("deploy"))).toHaveLength(1);
  } finally {
    store.remove();
  }
});
