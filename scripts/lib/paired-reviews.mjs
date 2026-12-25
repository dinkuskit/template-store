import { resolve } from "node:path";
import { PAIRED_REVIEWS_DIR_ENV, hasReviewsBuild, resolvePairedReviewsDir as resolveNamedReviewsDir } from "../../starter/scripts/lib/paired-reviews.mjs";
import { ensurePinnedBuild, readPin } from "./pinned-build.mjs";

// The DinkusKit Reviews the browser tests' proof store runs (template-product-rating-20261122): the Registry build of
// the commit package.json pins. No other store here mounts it; a store's owner installs Reviews from the Registry.

const projectRoot = resolve(import.meta.dirname, "../..");

/** The exact Reviews commit the proof store pairs with, from package.json. */
export function pairedReviewsPin(root = projectRoot) {
  return readPin(root, "sourcePins", "reviews");
}

/** Where the pin's build lives, one directory per commit, under ignored .artifacts. */
export function pairedReviewsDefaultDir(pin, root = projectRoot) {
  return resolve(root, ".artifacts/paired-reviews", pin.commit);
}

/**
 * The built Reviews the proof store mounts, or null when none is prepared. DINKUS_PAIRED_REVIEWS_DIR names a
 * checkout a developer built; set empty, it means none even when the pin's build exists.
 */
export function resolvePairedReviewsDir(env = process.env, root = projectRoot) {
  if (env[PAIRED_REVIEWS_DIR_ENV] !== undefined) return resolveNamedReviewsDir(env, root);
  const dir = pairedReviewsDefaultDir(pairedReviewsPin(root), root);
  return hasReviewsBuild(dir) ? dir : null;
}

/**
 * The pin's build, fetched and built when missing. A developer's own DINKUS_PAIRED_REVIEWS_DIR is used as built, never
 * rebuilt here.
 */
export function ensurePairedReviewsBuild({ env = process.env, root = projectRoot, log = console.log } = {}) {
  if (env[PAIRED_REVIEWS_DIR_ENV] !== undefined) {
    const dir = resolvePairedReviewsDir(env, root);
    log(dir ? `paired reviews: ${dir} (${PAIRED_REVIEWS_DIR_ENV})` : `paired reviews: none (${PAIRED_REVIEWS_DIR_ENV} is empty)`);
    return dir;
  }
  const pin = pairedReviewsPin(root);
  return ensurePinnedBuild({ label: "paired reviews", pin, root, log, dir: pairedReviewsDefaultDir(pin, root), isBuilt: hasReviewsBuild });
}
