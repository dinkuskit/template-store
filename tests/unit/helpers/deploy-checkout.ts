import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { deployStore } from "./deploy-store.js";

/** A pretend account's store that is a copy of this checkout, so its deploys run the real Cloudflare `astro build`. */
export function deployCheckout() {
  // Under this checkout, so the copy finds its node_modules the way a workspace package does.
  mkdirSync("runs", { recursive: true });
  const store = deployStore({ parent: resolve("runs") });
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "src", "scripts", "packages/host", "seed", "public", "package.json", "astro.config.mjs", "tsconfig.json"], { encoding: "utf8" });
  for (const file of files.split("\0").filter((path) => path && existsSync(path))) {
    mkdirSync(dirname(join(store.root, file)), { recursive: true });
    cpSync(file, join(store.root, file));
  }
  // The one that astro.config.mjs names by path. There is no .artifacts: a store builds from its npm packages alone.
  mkdirSync(join(store.root, "node_modules/@dinkuskit"), { recursive: true });
  symlinkSync(resolve("node_modules/@dinkuskit/inventory"), join(store.root, "node_modules/@dinkuskit/inventory"));
  const astro = resolve("node_modules/astro/bin/astro.mjs");
  // Astro, then a copy of what it left, run as the one build step.
  writeFileSync(join(store.root, "build-and-look.mjs"), `import { spawnSync } from "node:child_process"; import { copyFileSync, existsSync } from "node:fs";
    const { status } = spawnSync(process.execPath, [${JSON.stringify(astro)}, "build"], { stdio: "inherit" });
    if (existsSync("dist/server/.dev.vars")) copyFileSync("dist/server/.dev.vars", "dev-vars-after-build"); process.exit(status);`);
  const real = { buildStep: [process.execPath, "build-and-look.mjs"] };
  return { store, real };
}
