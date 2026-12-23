import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { deployStore } from "./deploy-store.js";

/** A pretend account's store that is a copy of this checkout, so its deploys run the real Cloudflare `astro build`. */
export function deployCheckout() {
  // Under this checkout, so the copy finds its node_modules the way a workspace package does.
  mkdirSync("runs", { recursive: true });
  const store = deployStore({ parent: resolve("runs") });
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
  const astro = resolve("node_modules/astro/bin/astro.mjs");
  // Astro, then a copy of what it left, run as the one build step.
  writeFileSync(join(store.root, "build-and-look.mjs"), `import { spawnSync } from "node:child_process"; import { copyFileSync, existsSync } from "node:fs";
    if (process.env.MOUNT_COMMERCE) delete process.env.DINKUS_PAIRED_COMMERCE_DIR;
    const { status } = spawnSync(process.execPath, [${JSON.stringify(astro)}, "build"], { stdio: "inherit" });
    if (existsSync("dist/server/.dev.vars")) copyFileSync("dist/server/.dev.vars", "dev-vars-after-build"); process.exit(status);`);
  // The preparation is the deploy's own command. This copy was never installed, so pnpm must not try to install it first.
  const real = { prepareStep: ["pnpm", "run", "prepare:sources"], buildStep: [process.execPath, "build-and-look.mjs"],
    env: { pnpm_config_verify_deps_before_run: "false" } };
  return { store, real };
}
