import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { registryAccessOptions, registryConfigPath } from "./registry-access.mjs";

import { commerceProfile } from "../src/features/commerce-profile/profiles.mjs";
import { storeEmailFrom } from "../src/features/store-email/sender.mjs";

const root = resolve(import.meta.dirname, "..");
const configRelativePath = registryConfigPath;
const configPath = resolve(root, configRelativePath);

function required(env, name, pattern) {
  const value = env[name]?.trim();
  if (!value || !pattern.test(value)) throw new Error(`Missing or invalid ${name}`);
  return value;
}

// Only this project checkout can establish the source used by the build. Git
// errors/status details never reach the receipt or operator logs.
function readCheckoutGit(checkoutRoot, args) {
  const result = spawnSync("git", ["-C", checkoutRoot, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000, maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    throw new Error("Unable to verify Workers Builds Git checkout");
  }
  return result.stdout.trim();
}

export function assertBuildSource(env, checkoutRoot = root) {
  if (!env.WORKERS_CI) return;
  const branch = required(env, "DINKUS_EXPECTED_BRANCH", /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/);
  const commit = required(env, "DINKUS_EXPECTED_COMMIT", /^[a-f0-9]{40}$/i).toLowerCase();
  const account = required(env, "DINKUS_EXPECTED_ACCOUNT_ID", /^[a-f0-9]{32}$/i);
  if (env.WORKERS_CI_BRANCH !== branch) throw new Error("Workers Builds branch does not match DINKUS_EXPECTED_BRANCH");
  if (env.CLOUDFLARE_ACCOUNT_ID !== account) throw new Error("Workers Builds account does not match DINKUS_EXPECTED_ACCOUNT_ID");
  let projectRoot;
  try { projectRoot = realpathSync(checkoutRoot); }
  catch { throw new Error("Unable to verify Workers Builds Git checkout"); }
  // The store may be the whole repository, or one folder of it (Workers Builds' "root directory").
  const tracked = readCheckoutGit(projectRoot, ["ls-files", "--full-name", "--", "scripts/build-registry.mjs"]);
  if (resolve(readCheckoutGit(projectRoot, ["rev-parse", "--show-toplevel"]), tracked) !== join(projectRoot, "scripts/build-registry.mjs")) {
    throw new Error("Workers Builds Git root does not match the project root");
  }
  const head = readCheckoutGit(projectRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head !== commit) throw new Error("Workers Builds Git HEAD does not match DINKUS_EXPECTED_COMMIT");
  const tree = readCheckoutGit(projectRoot, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error("Unable to verify Workers Builds Git tree");
  if (readCheckoutGit(projectRoot, ["status", "--porcelain=v1", "--untracked-files=no"])) {
    throw new Error("Workers Builds tracked source is not clean");
  }
  const stamp = typeof env.WORKERS_CI_COMMIT_SHA === "string" ? env.WORKERS_CI_COMMIT_SHA : "";
  return { authority: "git-checkout", commit: head, tree, trackedClean: true,
    providerCommitStamp: { role: "observational", length: stamp.length, matchesCheckout: stamp === head } };
}

/** The generated Worker config. `starter` is a store made by `pnpm run deploy`: workers.dev and admin on, key required. */
export function registryConfig(env, { starter = false } = {}) {
  const resourceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const accountId = required(env, "CLOUDFLARE_ACCOUNT_ID", /^[a-f0-9]{32}$/i);
  const workerName = required(env, "DINKUS_WORKER_NAME", resourceName);
  const databaseName = required(env, "DINKUS_D1_DATABASE_NAME", resourceName);
  const databaseId = required(env, "DINKUS_D1_DATABASE_ID", /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  const bucketName = required(env, "DINKUS_R2_BUCKET_NAME", resourceName);
  const sessionId = required(env, "DINKUS_SESSION_KV_ID", /^[a-f0-9]{32}$/i);
  const rateNamespace = required(env, "DINKUS_RATE_LIMIT_NAMESPACE_ID", /^[1-9][0-9]{0,9}$/);
  if (Number(rateNamespace) > 4294967295) throw new Error("Invalid DINKUS_RATE_LIMIT_NAMESPACE_ID");
  let siteUrl;
  try {
    siteUrl = new URL(env.EMDASH_SITE_URL);
  } catch {
    throw new Error("Missing or invalid EMDASH_SITE_URL");
  }
  if (siteUrl.protocol !== "https:" || siteUrl.username || siteUrl.password ||
      siteUrl.port || siteUrl.pathname !== "/" || siteUrl.search || siteUrl.hash) {
    throw new Error("EMDASH_SITE_URL must be an HTTPS origin without credentials, port, path, query or fragment");
  }
  const adminEnabled = env.DINKUS_EMDASH_ADMIN_ENABLED ?? (starter ? "1" : "0");
  if (adminEnabled !== "0" && adminEnabled !== "1") throw new Error("Invalid DINKUS_EMDASH_ADMIN_ENABLED");
  const accessOptions = registryAccessOptions(env);
  const emailFrom = storeEmailFrom(env, siteUrl.origin);
  const inventoryId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  const inventoryStore = resolveInventoryStoreVar(env, {
    storeId: siteUrl.origin,
    siteId: workerName,
    pattern: inventoryId,
  });
  return {
    $schema: "../../node_modules/wrangler/config-schema.json",
    name: workerName,
    account_id: accountId,
    main: "../../src/worker.ts",
    compatibility_date: "2026-10-07",
    compatibility_flags: ["nodejs_compat"],
    workers_dev: starter,
    preview_urls: false,
    vars: {
      DINKUS_COMMERCE_PROFILE: commerceProfile(env.DINKUS_COMMERCE_PROFILE).name,
      DINKUS_CATALOG_PROFILE: "shipping",
      DINKUS_STOREFRONT_PROFILE: "shipping",
      DINKUS_PROOF_MODE: "0",
      DINKUS_EMDASH_ADMIN_ENABLED: adminEnabled,
      EMDASH_SITE_URL: siteUrl.origin,
      DINKUS_EMAIL_FROM: emailFrom,
      DINKUS_REGISTRY_ACCESS_ENABLED: accessOptions ? "1" : "0",
      ...(accessOptions ? { DINKUS_REGISTRY_ACCESS_TEAM_DOMAIN: accessOptions.teamDomain } : {}),
      INVENTORY_STORE: inventoryStore,
    },
    assets: { binding: "ASSETS", directory: "../../dist/client", run_worker_first: true },
    d1_databases: [{ binding: "DB", database_name: databaseName, database_id: databaseId }],
    r2_buckets: [{ binding: "MEDIA", bucket_name: bucketName }],
    kv_namespaces: [{ binding: "SESSION", id: sessionId }],
    worker_loaders: [{ binding: "LOADER" }],
    durable_objects: { bindings: [{ name: "INVENTORY_POOL", class_name: "InventoryPool" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["InventoryPool"] }],
    triggers: { crons: ["* * * * *"] },
    ratelimits: [{ name: "RATE_LIMITER", namespace_id: rateNamespace, simple: { limit: 120, period: 60 } }],
    // The store's Cloudflare sender (store-email-sender-20261122), sending from DINKUS_EMAIL_FROM.
    send_email: [{ name: "EMAIL" }],
    // Wrangler then keeps the Worker's saved key on every deploy, or refuses to deploy without one.
    ...(starter ? { secrets: { required: ["EMDASH_ENCRYPTION_KEY"] } } : {}),
  };
}

/** Validates and preserves a saved `INVENTORY_STORE` object/JSON var, falling back to defaults when absent. */
function resolveInventoryStoreVar(env, { storeId, siteId, pattern }) {
  let saved = env.INVENTORY_STORE;
  if (typeof saved === "string") {
    const trimmed = saved.trim();
    if (!trimmed) {
      saved = undefined;
    } else {
      try { saved = JSON.parse(trimmed); }
      catch { throw new Error("Invalid Store Worker inventory binding configuration"); }
    }
  }
  if (saved !== undefined) {
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
      throw new Error("Invalid Store Worker inventory binding configuration");
    }
    const readOrigin = (value, fallback) => {
      if (value === undefined) return fallback;
      if (typeof value !== "string" || value.trim() !== value) throw new Error("Invalid Store Worker inventory binding configuration");
      let parsed;
      try { parsed = new URL(value); }
      catch { throw new Error("Invalid Store Worker inventory binding configuration"); }
      if (parsed.protocol !== "https:" || parsed.origin !== value) {
        throw new Error("Invalid Store Worker inventory binding configuration");
      }
      return value;
    };
    const readId = (value, fallback) => {
      if (value === undefined) return fallback;
      if (typeof value !== "string" || !pattern.test(value)) {
        throw new Error("Invalid Store Worker inventory binding configuration");
      }
      return value;
    };
    const resolved = {
      storeId: readOrigin(saved.storeId, storeId),
      siteId: readId(saved.siteId, siteId),
      poolId: readId(saved.poolId, env.DINKUS_INVENTORY_POOL_ID?.trim() || "primary"),
      locationId: readId(saved.locationId, env.DINKUS_INVENTORY_LOCATION_ID?.trim() || "location_1"),
      returnsId: readId(saved.returnsId, env.DINKUS_INVENTORY_RETURNS_ID?.trim() || "location_2"),
    };
    if (resolved.locationId === resolved.returnsId) {
      throw new Error("Invalid Store Worker inventory binding configuration");
    }
    return resolved;
  }
  const poolId = env.DINKUS_INVENTORY_POOL_ID?.trim() || "primary";
  const locationId = env.DINKUS_INVENTORY_LOCATION_ID?.trim() || "location_1";
  const returnsId = env.DINKUS_INVENTORY_RETURNS_ID?.trim() || "location_2";
  if (!pattern.test(poolId) || !pattern.test(locationId) || !pattern.test(returnsId) || locationId === returnsId) {
    throw new Error("Invalid Store Worker inventory binding configuration");
  }
  return { storeId, siteId, poolId, locationId, returnsId };
}

/**
 * Idempotently adds the Store Worker `INVENTORY_POOL` SQLite Durable Object binding and migration to a retained
 * pre-inventory `wrangler.jsonc`, preserving existing bindings, routes, and prior migration tags.
 */
export function upgradeInventoryConfig(config) {
  const existingBindings = Array.isArray(config.durable_objects?.bindings) ? config.durable_objects.bindings : [];
  const hasPoolBinding = existingBindings.some((entry) => entry?.name === "INVENTORY_POOL");
  const existingMigrations = Array.isArray(config.migrations) ? config.migrations : [];
  const hasPoolMigration = existingMigrations.some(
    (entry) =>
      (Array.isArray(entry?.new_sqlite_classes) && entry.new_sqlite_classes.includes("InventoryPool")) ||
      (Array.isArray(entry?.new_classes) && entry.new_classes.includes("InventoryPool")),
  );

  const patch = {};
  if (!hasPoolBinding) {
    patch.durable_objects = {
      ...(config.durable_objects && typeof config.durable_objects === "object" ? config.durable_objects : {}),
      bindings: [...existingBindings, { name: "INVENTORY_POOL", class_name: "InventoryPool" }],
    };
  }
  if (!hasPoolMigration) {
    const usedTags = new Set(existingMigrations.map((entry) => entry?.tag).filter((tag) => typeof tag === "string"));
    let index = existingMigrations.length === 0 ? 1 : existingMigrations.length + 1;
    let tag = `v${index}`;
    while (usedTags.has(tag)) {
      index += 1;
      tag = `v${index}`;
    }
    patch.migrations = [...existingMigrations, { tag, new_sqlite_classes: ["InventoryPool"] }];
  }
  const changed = Object.keys(patch).length > 0;
  return { config: changed ? { ...config, ...patch } : config, patch, changed };
}

/**
 * The build config of a starter store, from its own root wrangler.jsonc (scripts/deploy.mjs). The owner's file wins:
 * their routes and extra bindings stay. It is checked like a Registry store's variables, must keep what the store
 * cannot run without, and its paths are rewritten for registryConfigPath.
 */
export function starterBuildConfig(store) {
  const bound = (key, binding) => store[key]?.find?.((entry) => entry?.binding === binding) ?? {};
  const limiter = store.ratelimits?.find?.((entry) => entry?.name === "RATE_LIMITER");
  const checked = registryConfig({
    ...store.vars,
    CLOUDFLARE_ACCOUNT_ID: store.account_id,
    DINKUS_WORKER_NAME: store.name,
    DINKUS_D1_DATABASE_NAME: bound("d1_databases", "DB").database_name,
    DINKUS_D1_DATABASE_ID: bound("d1_databases", "DB").database_id,
    DINKUS_R2_BUCKET_NAME: bound("r2_buckets", "MEDIA").bucket_name,
    DINKUS_SESSION_KV_ID: bound("kv_namespaces", "SESSION").id,
    DINKUS_RATE_LIMIT_NAMESPACE_ID: limiter?.namespace_id,
  }, { starter: true });
  if (Object.hasOwn(store.vars ?? {}, "EMDASH_ENCRYPTION_KEY")) {
    throw new Error("EMDASH_ENCRYPTION_KEY must not be in vars: it is a secret, and a variable would replace the Worker's saved key");
  }
  if (Object.hasOwn(store.vars ?? {}, "DINKUS_BOOTSTRAP_TOKEN")) {
    throw new Error("DINKUS_BOOTSTRAP_TOKEN must not be in vars: anyone who can read the file could take the admin account");
  }
  for (const [kept, what] of [
    // Wrangler finds a database by binding or by name, whichever comes first.
    [store.d1_databases.filter((entry) => entry.binding === "DB" || entry.database_name === "DB").length === 1, "exactly one D1 database called DB"],
    [store.secrets?.required?.includes("EMDASH_ENCRYPTION_KEY"), "secrets.required EMDASH_ENCRYPTION_KEY"],
    [store.worker_loaders?.some(({ binding }) => binding === "LOADER"), "worker_loaders LOADER"],
    [store.durable_objects?.bindings?.some((entry) => entry?.name === "INVENTORY_POOL" && entry?.class_name === "InventoryPool"), "durable_objects INVENTORY_POOL bound to InventoryPool"],
    [store.migrations?.some((entry) => Array.isArray(entry?.new_sqlite_classes) && entry.new_sqlite_classes.includes("InventoryPool")), "SQLite Durable Object migration for InventoryPool"],
    [store.send_email?.some(({ name }) => name === "EMAIL"), "send_email EMAIL"],
    [store.triggers?.crons?.includes("* * * * *"), "the one-minute cron trigger"],
    [store.main && typeof store.main === "string", "main"],
    [store.compatibility_flags?.includes("nodejs_compat"), "the nodejs_compat compatibility flag"],
    [store.compatibility_date >= checked.compatibility_date, `compatibility_date ${checked.compatibility_date} or later`],
    [limiter.simple?.limit > 0 && [10, 60].includes(limiter.simple.period), "a RATE_LIMITER with simple.limit and a simple.period of 10 or 60"],
    [store.assets?.binding === "ASSETS" && store.assets.directory && store.assets.run_worker_first === true, "assets with binding ASSETS, a directory and run_worker_first"],
  ]) if (!kept) throw new Error(`The store needs ${what}`);
  const fromConfigPath = (path) => posix.join("../..", path);
  return {
    ...store,
    $schema: checked.$schema,
    main: fromConfigPath(store.main),
    assets: { ...store.assets, directory: fromConfigPath(store.assets.directory) },
    vars: { ...store.vars, ...checked.vars },
  };
}

/** Where a developer's own plugin builds are named. A live store never runs them. */
const LOCAL_PLUGIN_BUILDS = ["COMMERCE", "PAYMENTS", "SHIP", "REVIEWS", "COUPONS", "TAX"].map((name) => `DINKUS_PAIRED_${name}_DIR`);

export function registryBuildEnv(env, config, { starter = false } = {}) {
  const stringVars = Object.fromEntries(
    Object.entries(config.vars ?? {}).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
  );
  const childEnv = { ...env, ...stringVars,
    DINKUS_HOSTING_PROFILE: "cloudflare", ASTRO_ADAPTER: "cloudflare",
    DINKUS_WRANGLER_CONFIG: configRelativePath,
    // A starter runs the npm plugins its package.json pins. A Registry store installs its plugins from the Registry
    // itself, so its build has none.
    ...(starter ? Object.fromEntries(LOCAL_PLUGIN_BUILDS.map((name) => [name, undefined])) : { DINKUS_PAIRED_COMMERCE_DIR: "" }) };
  delete childEnv.CLOUDFLARE_ENV;
  return childEnv;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/build-registry.mjs [--dry-run | --config-only] [--json]\nValidate required non-secret deployment variables, write ignored Registry config, and build. Never provisions or deploys. See docs/registry-git-build.md.");
  } else {
    try {
      if (args.some(arg => !["--dry-run", "--config-only", "--json"].includes(arg)) ||
          (args.includes("--dry-run") && args.includes("--config-only"))) throw new Error("Invalid arguments; use --help");
      const source = assertBuildSource(process.env);
      if (source && !source.providerCommitStamp.matchesCheckout) {
        console.error("Workers Builds commit stamp is unqualified; source verified from the clean Git checkout.");
      }
      const config = registryConfig(process.env);
      const dryRun = args.includes("--dry-run");
      let status = dryRun ? "validated" : "configured";
      if (!dryRun) {
        mkdirSync(dirname(configPath), { recursive: true });
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
        if (!args.includes("--config-only")) {
          // registryBuildEnv carries the shipping vars and selects this config; Astro reads both.
          const build = spawnSync("pnpm", ["exec", "astro", "build"], {
            cwd: root, env: registryBuildEnv(process.env, config),
            stdio: args.includes("--json") ? ["ignore", process.stderr, process.stderr] : "inherit",
          });
          if (build.error) throw new Error("Unable to start Registry build");
          if (build.status !== 0) process.exit(build.status ?? 1);
          status = "built";
        }
      }
      const receipt = { ...(source ? { source } : {}), status, config: configRelativePath, profile: "shipping", adminEnabled: config.vars.DINKUS_EMDASH_ADMIN_ENABLED === "1", deployed: false };
      console.log(args.includes("--json") ? JSON.stringify(receipt) : `Registry ${status}: ${configRelativePath}; no deployment performed.`);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2;
    }
  }
}
