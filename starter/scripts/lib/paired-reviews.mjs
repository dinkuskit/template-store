import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// A DinkusKit Reviews checkout a developer built, mounted through EmDash's `sandboxed: [...]` under Reviews' Registry id,
// the way a store that installed Reviews runs it (template-product-rating-20261122). Only where DINKUS_PAIRED_REVIEWS_DIR
// names it: local dev and every store build mount none, because a store's owner installs Reviews from the Registry.

const projectRoot = resolve(import.meta.dirname, "../..");

export const PAIRED_REVIEWS_DIR_ENV = "DINKUS_PAIRED_REVIEWS_DIR";
/** DinkusKit Reviews' Registry id, derived by EmDash from its publisher and the slug `dinkus-reviews`. */
export const REVIEWS_REGISTRY_RUNTIME_ID = "r_t7rmn7qidmbmuyge";
/** The files a built Reviews bundle has: the plugin workerd runs and the descriptor `sandboxed: [...]` takes. */
export const REVIEWS_BUILD_FILES = Object.freeze(["dist/plugin.mjs", "dist/index.mjs"]);

export function hasReviewsBuild(dir) {
  return REVIEWS_BUILD_FILES.every((file) => existsSync(resolve(dir, file)));
}

/** The built Reviews DINKUS_PAIRED_REVIEWS_DIR names, or null: a store mounts none otherwise. */
export function resolvePairedReviewsDir(env = process.env, root = projectRoot) {
  const named = env[PAIRED_REVIEWS_DIR_ENV]?.trim();
  if (!named) return null;
  const dir = resolve(root, named);
  if (!hasReviewsBuild(dir)) {
    throw new Error(`${PAIRED_REVIEWS_DIR_ENV}=${named} has no built Reviews bundle (${REVIEWS_BUILD_FILES.join(", ")}); run npm run build in that Reviews checkout.`);
  }
  return dir;
}

/** The plugin EmDash's `sandboxed: [...]` takes: the built descriptor under Reviews' Registry id. */
export async function pairedReviewsDescriptor(dir) {
  const descriptor = (await import(pathToFileURL(resolve(dir, "dist/index.mjs")).href)).default;
  return { ...descriptor, id: REVIEWS_REGISTRY_RUNTIME_ID, entrypoint: resolve(dir, "dist/plugin.mjs") };
}
