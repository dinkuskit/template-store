import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { PLUGIN_IDS } from "../../packages/host/src/contract.ts";

// The DinkusKit plugins every store runs from its own config: Commerce, Payments and Email, the exact npm releases
// package.json pins, mounted through EmDash's `sandboxed: [...]`. Nothing is fetched or built from GitHub for them.
// Each runs under the id the Registry gives it, so a store's data stays where it is whichever way it got the plugin.

const projectRoot = resolve(import.meta.dirname, "../..");

/** Each package's built sandbox file. Payments' package has no `exports`, so its file is named by path. */
const SANDBOX_FILES = Object.freeze({
  commerce: "@dinkuskit/commerce/sandbox",
  payments: "@dinkuskit/payments/dist/sandbox/plugin.mjs",
  email: "@dinkuskit/email/sandbox",
});

/** The ids the store's own code calls these plugins by (@dinkuskit/host). */
export { PLUGIN_IDS };

const readPackage = (dir) => JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"));

/**
 * The folder with an installed plugin's descriptor (index.mjs) and code (plugin.mjs). It must be the very version
 * package.json pins: a stale install or a linked checkout would otherwise go live under the release's id.
 */
export function publishedPluginDir(name, root = projectRoot) {
  const packageName = `@dinkuskit/${name}`;
  if (!Object.hasOwn(SANDBOX_FILES, name)) throw new Error(`Unknown required mounted plugin: ${packageName}`);
  let dir;
  try {
    dir = dirname(createRequire(resolve(root, "package.json")).resolve(SANDBOX_FILES[name]));
  } catch (cause) {
    throw new Error(`${packageName} is not installed. Run \`pnpm install\`.`, { cause });
  }
  let home = dir;
  while (!existsSync(resolve(home, "package.json"))) home = dirname(home);
  const pinned = readPackage(root).dependencies?.[packageName], { version } = readPackage(home);
  if (version !== pinned) throw new Error(`package.json pins ${packageName} ${pinned}, but ${version} is installed. Run \`pnpm install --frozen-lockfile\`.`);
  if (!existsSync(resolve(dir, "index.mjs")) || !existsSync(resolve(dir, "plugin.mjs"))) {
    throw new Error(`${packageName} mounted directory is missing required index.mjs or plugin.mjs: ${dir}`);
  }
  return dir;
}
