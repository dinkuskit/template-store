import { readFileSync } from "node:fs";
import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const featureMap = readFileSync(resolve(root, "FEATURE_MAP.md"), "utf8");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const expectedPins = {
  "@dinkuskit/inventory":
    "github:dinkuskit/inventory#11c317bfd348e91d68cde932c0ab695df838d65c",
};

const failures = [];
for (const feature of [
  "dinkus.store-shell",
  "dinkus.managed-product-availability",
  "dinkus.unmanaged-product-sellability",
  "dinkus.guest-cart",
  "dinkus.order-lookup",
  "dinkus.review-form",
  "dinkus.product-reviews",
  "dinkus.store-host",
]) {
  if (!featureMap.includes(`\`${feature}\``)) {
    failures.push(`FEATURE_MAP.md is missing ${feature}`);
  }
}
for (const [group, tagged] of [["sourcePins", false], ["playgroundPlugins", true]]) {
  const pin = manifest.dinkuskit?.[group]?.commerce;
  if (
    pin?.repository !== "https://github.com/dinkuskit/commerce.git" ||
    !/^[0-9a-f]{40}$/u.test(pin.commit ?? "") ||
    // The store may pin a commit no release has yet, or a beta (template-no-commerce-box-20261029); it then names no tag, or the beta's.
    !(pin.tag === undefined ? !tagged : /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(pin.tag))
  ) {
    failures.push(`${group} must pin Commerce by its exact repository, commit and release tag, if it has one`);
  }
}
// The store runs exact npm releases, and the source its tests take stand-ins and fixtures from is those same releases.
for (const [name, plugin] of [["@dinkuskit/commerce", "commerce"], ["@dinkuskit/payments", "payments"], ["@dinkuskit/email", null], ["@dinkuskit/courier", null], ["@dinkuskit/host", null]]) {
  const version = manifest.dependencies?.[name];
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(version ?? "")) failures.push(`${name} must be pinned to one exact npm version`);
  if (plugin && manifest.dinkuskit?.sourcePins?.[plugin]?.tag !== `v${version}`) failures.push(`sourcePins.${plugin} must be the source of ${name} ${version}`);
}
// One courier in the store: the host brings its own, and two copies would each keep their place in the news.
const hostPkgPath = resolve(root, "node_modules/@dinkuskit/host/package.json");
const { version: hostVersion, dependencies: hostDependencies } = JSON.parse(readFileSync(hostPkgPath, "utf8"));
if (manifest.dependencies?.["@dinkuskit/host"] !== hostVersion) {
  failures.push(`the store pins @dinkuskit/host ${manifest.dependencies?.["@dinkuskit/host"]}, but ${hostVersion} is installed`);
}
if (manifest.dependencies?.["@dinkuskit/courier"] !== hostDependencies?.["@dinkuskit/courier"]) {
  failures.push("the store and @dinkuskit/host must pin the same @dinkuskit/courier version");
}
// starter/ installs by itself, so what this repository tests it with has to be what a merchant gets.
const starter = JSON.parse(readFileSync(resolve(root, "starter/package.json"), "utf8"));
const expectedStarterHost = hostVersion.includes("-") ? hostVersion : `^${hostVersion}`;
const tested = { ...manifest.devDependencies, ...manifest.dependencies, "@dinkuskit/host": expectedStarterHost };
for (const [name, range] of Object.entries({ ...starter.dependencies, ...starter.devDependencies })) {
  if (tested[name] !== range) failures.push(`starter/package.json has ${name} ${range}, but this repository tests ${tested[name] ?? "none"}`);
}
if (starter.packageManager !== manifest.packageManager || starter.engines?.node !== manifest.engines.node) {
  failures.push("starter/package.json must name the pnpm and Node this repository runs");
}
if (readFileSync(resolve(root, "starter/.nvmrc"), "utf8") !== readFileSync(resolve(root, ".nvmrc"), "utf8")) {
  failures.push("starter/.nvmrc must name the Node in .nvmrc");
}

const managedProductRuntime = readFileSync(
  resolve(root, "apps/proof/src/features/managed-product-availability/runtime.ts"),
  "utf8",
);
for (const officialAction of [
  "createStoreInventoryConfiguration",
  "configureCatalogItemInventory",
]) {
  if (!managedProductRuntime.includes(officialAction)) {
    failures.push(`managed-product runtime must use ${officialAction}`);
  }
}
if (managedProductRuntime.includes("startManagedSkuRegistration")) {
  failures.push(
    "managed-product runtime must not bypass Configure Inventory with startManagedSkuRegistration",
  );
}
const unmanagedProductRuntime = readFileSync(
  resolve(root, "apps/proof/src/features/unmanaged-product-sellability/runtime.ts"),
  "utf8",
);
for (const officialAction of [
  "resolveStorefrontAvailability",
  "setCatalogItemManualAvailability",
  "setCatalogItemRegularPrice",
  "setCatalogItemSalePrice",
]) {
  if (!unmanagedProductRuntime.includes(officialAction)) {
    failures.push(`unmanaged-product runtime must use ${officialAction}`);
  }
}
if (!managedProductRuntime.includes("setCatalogItemRegularPrice")) {
  failures.push("managed-product runtime must set Regular through Commerce");
}
if (unmanagedProductRuntime.includes("@dinkuskit/inventory")) {
  failures.push("unmanaged-product runtime must not contact Inventory");
}
if (
  !featureMap.includes("How to reach") ||
  !featureMap.includes("[data-unmanaged-product]") ||
  !featureMap.includes("[data-stock-value]") ||
  !featureMap.includes("[data-regular-price]") ||
  !featureMap.includes("DINKUS-DEMO-UNPRICED")
) {
  failures.push(
    "FEATURE_MAP.md must include storefront driver rows for managed 8-5-8 and unmanaged manual availability",
  );
}
for (const path of [
  "starter/src/styles/tokens.css",
  "starter/src/styles/theme.css",
  "starter/src/features/store-shell/index.ts",
  "starter/src/features/store-shell/StoreFooter.astro",
  "starter/src/features/store-shell/price.ts",
  "apps/proof/src/pages/proof.astro",
  "starter/src/pages/search.astro",
  "starter/scripts/upgrade-storefront-search.ts",
  "docs/implementation/unpriced-public-home.md",
  "apps/proof/src/features/managed-product-availability/index.ts",
  "apps/proof/src/features/unmanaged-product-sellability/index.ts",
  "starter/src/features/guest-cart/index.ts",
  "starter/src/features/guest-cart/GuestCheckout.astro",
  "starter/src/pages/checkout/index.astro",
  "starter/src/features/order-lookup/index.ts",
  "starter/src/features/order-lookup/ui.ts",
  "starter/src/pages/track-order.astro",
  "starter/src/features/review-form/index.ts",
  "starter/src/features/review-form/ui.ts",
  "starter/src/pages/review.astro",
  "starter/src/features/product-reviews/index.ts",
  "starter/src/features/product-reviews/ui.ts",
  "starter/src/pages/account.astro",
  "starter/src/features/store-host/index.ts",
  "starter/src/features/guest-cart/host-checkout.ts",
  "starter/src/pages/checkout/pay.astro",
  "starter/src/pages/webhooks/payments/[provider].ts",
  "scripts/verify-host-checkout.mjs",
  "bin/verify-web",
  "scripts/check-worktree-text.mjs",
  "skills/managed-product-verification/SKILL.md",
]) {
  try {
    statSync(resolve(root, path));
  } catch {
    failures.push(`required path is missing: ${path}`);
  }
}
for (const [name, expected] of Object.entries(expectedPins)) {
  if (manifest.dependencies?.[name] !== expected) {
    failures.push(`${name} must remain pinned to ${expected}`);
  }
}
if (JSON.stringify(manifest.dependencies ?? {}).includes("@dinkuskit/blocks")) {
  failures.push("@dinkuskit/blocks must be absent from active dependencies");
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(path)
      : /\.(?:astro|mjs|ts)$/u.test(entry.name)
        ? [path]
        : [];
  });
}

for (const path of ["starter/src", "apps"].flatMap((folder) => sourceFiles(resolve(root, folder)))) {
  const source = readFileSync(path, "utf8");
  if (/from\s+["']@dinkuskit\/(?:blocks|commerce|inventory)\/src\//u.test(source)) {
    failures.push(`${path} imports a Dinkus package internal`);
  }
  if (/\bany\b/u.test(source)) {
    failures.push(`${path} contains an explicit any`);
  }
}

for (const relative of [
  "starter/src/pages/index.astro",
  "apps/proof/src/pages/proof.astro",
  "starter/src/pages/search.astro",
  "starter/src/pages/categories/[slug].astro",
  "starter/src/pages/products/[id].astro",
  "starter/src/pages/cart.astro",
  "starter/src/pages/checkout/index.astro",
  "starter/src/pages/account.astro",
  "starter/src/pages/track-order.astro",
  "starter/src/pages/review.astro",
  "starter/src/pages/api/guest-cart/snapshot.ts",
  "apps/proof/src/pages/api/proof/stock.ts",
  "apps/proof/src/pages/api/proof/unmanaged-availability.ts",
]) {
  const source = readFileSync(resolve(root, relative), "utf8");
  if (
    /from\s+["'][^"']*(?:managed-product-availability|unmanaged-product-sellability)\/index(?:\.(?:js|ts))?["']/u.test(
      source,
    ) ||
    /from\s+["']@dinkuskit\/inventory["']/u.test(source)
  ) {
    failures.push(
      `${relative} must not statically import demonstration runtimes or Inventory`,
    );
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`feature audit: ${failure}`);
  process.exit(1);
}

console.log("feature audit: ok");
