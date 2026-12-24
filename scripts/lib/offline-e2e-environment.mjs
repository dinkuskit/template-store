import { resolve } from "node:path";
import { PAIRED_COMMERCE_DIR_ENV, resolvePairedCommerceDir } from "../../starter/scripts/lib/paired-commerce.mjs";
import { PAIRED_REVIEWS_DIR_ENV } from "../../starter/scripts/lib/paired-reviews.mjs";
import { resolvePairedReviewsDir } from "./paired-reviews.mjs";

const ROOTS = Object.freeze({
  proof: ".artifacts/e2e",
  shipping: ".artifacts/e2e-shipping",
});
const PROFILE_VALUES = new Set(Object.keys(ROOTS));
const SAFE_INHERITED_ENV = new Set([
  "CI",
  "FORCE_COLOR",
  "HOME",
  "LANG",
  "NO_COLOR",
  "PATH",
  "PNPM_HOME",
  "PWD",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TZ",
]);
const SENSITIVE_ENV = /(?:token|secret|password|credential|cookie|authorization|api[_-]?key|payment|stripe|paypal|checkout)/iu;

// These roots are recursively reset. An environment override may select only
// one of the two sibling slots for this particular store.
export function disposableDirectory(base, selected = base) {
  if (![base, `${base}-lane-1`, `${base}-lane-2`].includes(selected)) {
    throw new Error(`Invalid disposable directory for ${base}`);
  }
  return selected;
}

export function validateOfflineE2EOptions({ root, profile, port, relativeDir }) {
  if (!PROFILE_VALUES.has(profile)) {
    throw new Error(`offline e2e server refuses unknown profile: ${String(profile)}`);
  }
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
    throw new Error(`offline e2e server refuses invalid port: ${String(port)}`);
  }
  relativeDir = disposableDirectory(ROOTS[profile], relativeDir);
  const artifactDir = resolve(root, relativeDir);
  const expectedRoot = resolve(root, ".artifacts");
  if (!artifactDir.startsWith(`${expectedRoot}/`)) {
    throw new Error("offline e2e server refuses a disposable directory outside .artifacts");
  }
  const siteOrigin = `http://127.0.0.1:${numericPort}`;
  const parsedOrigin = new URL(siteOrigin);
  if (parsedOrigin.protocol !== "http:" || parsedOrigin.hostname !== "127.0.0.1") {
    throw new Error("offline e2e server requires a loopback HTTP origin");
  }
  return Object.freeze({
    root: resolve(root),
    profile,
    port: numericPort,
    relativeDir,
    artifactDir,
    siteOrigin,
  });
}

/**
 * The proof store mounts the paired Commerce Registry build (template-one-build-registry-20261031); the
 * shipping store mounts no Commerce at all and must fail closed. `resolve` finds the build: the inherited
 * DINKUS_PAIRED_COMMERCE_DIR (a checkout being developed), else the installed npm release. Set empty it means
 * none, which the proof store refuses to start on.
 */
export function buildOfflineE2EEnvironment(inherited, options, resolve = resolvePairedCommerceDir, resolveReviews = resolvePairedReviewsDir) {
  const validated = validateOfflineE2EOptions(options);
  const env = {};
  for (const [key, value] of Object.entries(inherited ?? {})) {
    if (value !== undefined && SAFE_INHERITED_ENV.has(key) && !SENSITIVE_ENV.test(key)) {
      env[key] = value;
    }
  }
  let pairedCommerce = "";
  if (validated.profile === "proof") {
    pairedCommerce = resolve({ [PAIRED_COMMERCE_DIR_ENV]: inherited?.[PAIRED_COMMERCE_DIR_ENV] }, validated.root) ?? "";
    if (!pairedCommerce) {
      throw new Error("offline e2e proof store needs Commerce; unset DINKUS_PAIRED_COMMERCE_DIR or name a built checkout in it");
    }
  }
  // The proof store also mounts the pinned DinkusKit Reviews when it is built (pnpm prepare:reviews), for the
  // product page's stars and reviews; without it the store runs as one that has not installed Reviews.
  const pairedReviews = validated.profile === "proof"
    ? resolveReviews({ [PAIRED_REVIEWS_DIR_ENV]: inherited?.[PAIRED_REVIEWS_DIR_ENV] }, validated.root) ?? ""
    : "";
  return {
    ...env,
    ASTRO_DEV_BACKGROUND: "0",
    DINKUS_PROOF_MODE: validated.profile === "proof" ? "1" : "0",
    DINKUS_STOREFRONT_PROFILE: validated.profile,
    [PAIRED_COMMERCE_DIR_ENV]: pairedCommerce,
    [PAIRED_REVIEWS_DIR_ENV]: pairedReviews,
    DINKUS_TEMPLATE_DB_URL: `file:./${validated.relativeDir}/content.db`,
    DINKUS_TEMPLATE_UPLOADS_DIR: `./${validated.relativeDir}/uploads`,
    EMDASH_SITE_URL: validated.siteOrigin,
  };
}

export { ROOTS as OFFLINE_E2E_ARTIFACT_ROOTS };
