import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

import { mountedPluginIds } from "../../scripts/deploy.mjs";
import { COMMERCE, deployStore, testKey } from "./helpers/deploy-store.js";

// The one deploy test with a real Cloudflare `astro build`, in a copy of this checkout. The account is still pretend.
it("deletes the plain-text key a real build writes, and reads the built plugins and config", { timeout: 300_000 }, async () => {
  // Under this checkout, so the copy finds its node_modules the way a workspace package does.
  mkdirSync("runs", { recursive: true });
  const store = deployStore({ parent: resolve("runs") });
  try {
    const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "src", "scripts", "seed", "public", "package.json", "astro.config.mjs", "tsconfig.json"], { encoding: "utf8" });
    for (const file of files.split("\0").filter((path) => path && existsSync(path))) {
      mkdirSync(dirname(join(store.root, file)), { recursive: true });
      cpSync(file, join(store.root, file));
    }
    // The two that astro.config.mjs names by path.
    mkdirSync(join(store.root, "node_modules/@dinkuskit"), { recursive: true });
    // The preparation only reads these when the pins match, but it rewrites the packed playground plugins, so those are a copy.
    mkdirSync(join(store.root, ".artifacts"));
    for (const linked of [".artifacts/source-deps", ".artifacts/paired-commerce", "node_modules/@dinkuskit/inventory"]) symlinkSync(resolve(linked), join(store.root, linked));
    cpSync(".artifacts/playground-plugins", join(store.root, ".artifacts/playground-plugins"), { recursive: true });
    // Vite and Wrangler both load the store's .env; a named environment in it must not be built.
    writeFileSync(join(store.root, ".env"), `EMDASH_ENCRYPTION_KEY=${testKey(1)}\nCLOUDFLARE_ENV=staging\n`);
    const starter = join(store.root, "wrangler.jsonc");
    writeFileSync(starter, readFileSync(starter, "utf8").replace("\"preview_urls\": false,", "\"preview_urls\": false,\n\"env\": { \"staging\": { \"name\": \"staging-shop\" } },"));
    // The adapter reads .env beside the generated config, so the key is put where the real build picks it up.
    mkdirSync(join(store.root, "runs/registry"), { recursive: true });
    writeFileSync(join(store.root, "runs/registry/.env"), `EMDASH_ENCRYPTION_KEY=${testKey(1)}\n`);
    const astro = resolve("node_modules/astro/bin/astro.mjs");
    // Astro, then a copy of what it left, run as the one build step.
    writeFileSync(join(store.root, "build-and-look.mjs"), `import { spawnSync } from "node:child_process"; import { copyFileSync } from "node:fs";
      if (process.env.MOUNT_COMMERCE) delete process.env.DINKUS_PAIRED_COMMERCE_DIR;
      const { status } = spawnSync(process.execPath, [${JSON.stringify(astro)}, "build"], { stdio: "inherit" });
      copyFileSync("dist/server/.dev.vars", "dev-vars-after-build"); process.exit(status);`);
    // The preparation is the deploy's own command. This copy was never installed, so pnpm must not try to install it first.
    const real = { prepareStep: ["pnpm", "run", "prepare:sources"], buildStep: [process.execPath, "build-and-look.mjs"],
      env: { pnpm_config_verify_deps_before_run: "false" } };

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
