import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_IDS, publishedPluginDir } from "./store-plugins.mjs";

// The plugins a store that runs Commerce mounts beside it through EmDash's `sandboxed: [...]`, under their Registry ids.
// Payments and Email are the npm releases package.json pins. DINKUS_PAIRED_PAYMENTS_DIR names a folder with the plugin
// CLI's build instead, or is empty for none. Ship runs only where DINKUS_PAIRED_SHIP_DIR names such a folder, as the
// checkout proof does (scripts/verify-host-checkout.mjs); otherwise a store's owner installs it from the Registry.

const projectRoot = resolve(import.meta.dirname, "../..");

export const PAIRED_PAYMENTS_DIR_ENV = "DINKUS_PAIRED_PAYMENTS_DIR";
export const PAIRED_SHIP_DIR_ENV = "DINKUS_PAIRED_SHIP_DIR";

/** The folder a developer names for a plugin, null when set empty, undefined when not set. */
function namedDir(env, name, root) {
  const named = env[name]?.trim();
  if (!named) return named === "" ? null : undefined;
  const dir = resolve(root, named);
  if (!["index.mjs", "plugin.mjs"].every((file) => existsSync(resolve(dir, file)))) throw new Error(`${name}=${named} has no built plugin (index.mjs, plugin.mjs).`);
  return dir;
}

export async function pairedHostPlugins(env = process.env, root = projectRoot) {
  const payments = namedDir(env, PAIRED_PAYMENTS_DIR_ENV, root);
  const folders = {
    payments: payments === undefined ? publishedPluginDir("payments", root) : payments,
    email: publishedPluginDir("email", root),
    ship: namedDir(env, PAIRED_SHIP_DIR_ENV, root),
  };
  return Promise.all(Object.entries(folders).filter(([, dir]) => dir).map(async ([name, dir]) => ({
    ...(await import(pathToFileURL(resolve(dir, "index.mjs")).href)).default, id: PLUGIN_IDS[name], entrypoint: resolve(dir, "plugin.mjs"),
  })));
}
