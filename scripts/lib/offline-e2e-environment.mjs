import { resolve } from "node:path";
import { PAIRED_COMMERCE_DIR_ENV, resolvePairedCommerceDir } from "./paired-commerce.mjs";
import { PAIRED_REVIEWS_DIR_ENV, resolvePairedReviewsDir } from "./paired-reviews.mjs";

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

export function validateOfflineE2EOptions({ root, profile, port }) {
  if (!PROFILE_VALUES.has(profile)) {
    throw new Error(`offline e2e server refuses unknown profile: ${String(profile)}`);
  }
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
    throw new Error(`offline e2e server refuses invalid port: ${String(port)}`);
  }
  const relativeDir = ROOTS[profile];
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
 * DINKUS_PAIRED_COMMERCE_DIR (a checkout being developed), else the pin's prepared build, else none, which
 * the proof store refuses to start on.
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
      throw new Error("offline e2e proof store needs the paired Commerce Registry build; run pnpm prepare:commerce (or set DINKUS_PAIRED_COMMERCE_DIR)");
    }
  }
  // The proof store also mounts the pinned DinkusKit Reviews when it is built (pnpm prepare:reviews), for the
  // product page's stars and reviews; without it the store runs as one that has not installed Reviews.
  const pairedReviews = validated.profile === "proof"
    ? resolveReviews({ [PAIRED_REVIEWS_DIR_ENV]: inherited?.[PAIRED_REVIEWS_DIR_ENV] }, validated.root) ?? ""
    : "";
  // The proof store turns on the bulk pieces' two store settings (src/features/bulk-wedge), so the browser
  // tests see the cart's free-shipping progress bar and the ladder's quote link; the shipping store sets
  // neither and shows neither.
  const bulkWedge = validated.profile === "proof"
    ? { DINKUS_FREE_SHIPPING_OVER_MINOR: "7500", DINKUS_WHOLESALE_QUOTE_URL: "mailto:wholesale@example.test" }
    : {};
  return {
    ...env,
    ...bulkWedge,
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
