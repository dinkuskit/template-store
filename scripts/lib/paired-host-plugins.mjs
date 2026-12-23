import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// DinkusKit Payments and Ship as a store that installed them runs them: their built plugins under their Registry ids,
// mounted through EmDash's `sandboxed: [...]`. Only where DINKUS_PAIRED_PAYMENTS_DIR or DINKUS_PAIRED_SHIP_DIR names a
// folder with the plugin CLI's build, which the checkout proof does (scripts/verify-host-checkout.mjs): local dev and
// every store build mount none, because a store's owner installs them from the Registry.

const projectRoot = resolve(import.meta.dirname, "../..");
const PLUGINS = Object.freeze({
  DINKUS_PAIRED_PAYMENTS_DIR: "r_3brsc2on3bu673rn",
  DINKUS_PAIRED_SHIP_DIR: "r_ehdlg5cxkb3ffqvr",
});

export async function pairedHostPlugins(env = process.env, root = projectRoot) {
  const mounted = [];
  for (const [name, id] of Object.entries(PLUGINS)) {
    const named = env[name]?.trim();
    if (!named) continue;
    const [index, entrypoint] = ["index.mjs", "plugin.mjs"].map((file) => resolve(root, named, file));
    if (!existsSync(index) || !existsSync(entrypoint)) throw new Error(`${name}=${named} has no built plugin (index.mjs, plugin.mjs).`);
    mounted.push({ ...(await import(pathToFileURL(index).href)).default, id, entrypoint });
  }
  return mounted;
}
