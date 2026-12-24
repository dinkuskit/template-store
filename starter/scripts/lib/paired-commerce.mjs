import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { commerceProfile } from "../../src/features/commerce-profile/profiles.mjs";
import { publishedPluginDir } from "./store-plugins.mjs";

// The Commerce this store runs: the Registry (sandboxed) build, the one build Commerce keeps
// (template-one-build-registry-20261031), mounted through EmDash's `sandboxed: [...]`. It is the npm release
// package.json pins (scripts/lib/store-plugins.mjs), or a checkout a developer is building (DINKUS_PAIRED_COMMERCE_DIR),
// which is EmDash's documented loop: build the plugin, run the site.

const projectRoot = resolve(import.meta.dirname, "../..");

export const PAIRED_COMMERCE_DIR_ENV = "DINKUS_PAIRED_COMMERCE_DIR";
/** The files a built Registry bundle has: the plugin workerd runs and the descriptor `sandboxed: [...]` takes. */
export const REGISTRY_BUILD_FILES = Object.freeze(["dist/sandbox/plugin.mjs", "dist/sandbox/index.mjs"]);

/** The Registry id the store runs Commerce under. An npm pre-release is still the stable plugin, so it keeps its data. */
export function pairedCommerceRuntimeId(env = process.env) {
  return commerceProfile(env.DINKUS_COMMERCE_PROFILE).runtimeId;
}

export function hasRegistryBuild(dir) {
  return REGISTRY_BUILD_FILES.every((file) => existsSync(resolve(dir, file)));
}

/**
 * The built Commerce to mount: the installed npm release, or the checkout DINKUS_PAIRED_COMMERCE_DIR names. Null when
 * that is set empty: a store whose owner installs Commerce from the Registry (scripts/build-registry.mjs).
 */
export function resolvePairedCommerceDir(env = process.env, root = projectRoot) {
  const explicit = env[PAIRED_COMMERCE_DIR_ENV];
  if (explicit === undefined) return resolve(publishedPluginDir("commerce", root), "../..");
  if (explicit.trim() === "") return null;
  const dir = resolve(root, explicit.trim());
  if (!hasRegistryBuild(dir)) {
    throw new Error(`${PAIRED_COMMERCE_DIR_ENV}=${explicit} has no built Registry bundle (${REGISTRY_BUILD_FILES.join(", ")}); run npm run build in that Commerce checkout.`);
  }
  return dir;
}

/**
 * The plugin EmDash's `sandboxed: [...]` takes: the built descriptor under the Registry runtime id of the
 * selected profile, as a Registry store installs it, running the built plugin file.
 */
export async function pairedCommerceDescriptor(dir, runtimeId) {
  const descriptor = (await import(pathToFileURL(resolve(dir, "dist/sandbox/index.mjs")).href)).default;
  return { ...descriptor, id: runtimeId, entrypoint: resolve(dir, "dist/sandbox/plugin.mjs") };
}
