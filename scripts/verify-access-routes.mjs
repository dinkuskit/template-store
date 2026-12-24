#!/usr/bin/env node

/**
 * Derive the store's Cloudflare Access exceptions from plugin route code.
 *
 * This deliberately does not maintain a second hand-written path list. The
 * installed @dinkuskit/commerce package supplies its own route manifest, or
 * --commerce-manifest names one to compare with it. Payments and Email are read
 * from their installed packages too, and Ship from the Registry release
 * `pnpm prepare:sources` packs; --payments-manifest names another Payments.
 * ACCESS_ROUTES_COMMERCE_ROOT previews a Commerce source checkout instead.
 * Missing route declarations fail closed.
 *
 * Modes: --checkout=off always emits zero bypasses (the
 * PAYMENTS_UNAVAILABLE=1 shipping default). --checkout=on emits only the
 * exact public routes from the manifests. With no --checkout flag the JSON
 * carries both modes, and the effective mode follows PAYMENTS_UNAVAILABLE.
 * Either way `conditional` lists the ones a store needs only for a feature it uses.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { extractCommerceRoutes } from "./access-route-extractor.mjs";
import { assessSuppliedCommerceManifest, deriveBypasses, deriveConditionalBypasses, normalizeManifestRoutes, readInstalledCommerce, readInstalledPlugin, readRegistryShip } from "./lib/access-policy.mjs";

const root = resolve(import.meta.dirname, "..");
const commerceManifestArg = process.argv.find((value) => value.startsWith("--commerce-manifest="));
/** A Commerce source checkout to preview, instead of the installed package. */
const commerceRoot = !commerceManifestArg && process.env.ACCESS_ROUTES_COMMERCE_ROOT
  ? resolve(process.env.ACCESS_ROUTES_COMMERCE_ROOT)
  : null;
const paymentsManifestArg = process.argv.find((value) => value.startsWith("--payments-manifest="));
const checkoutArg = process.argv.find((value) => value.startsWith("--checkout="));
const formatArg = process.argv.find((value) => value.startsWith("--format="))?.slice("--format=".length);
const format = formatArg ?? "json";
const check = process.argv.includes("--check");

function fail(message) {
  console.error(`access-routes: ${message}`);
  process.exitCode = 1;
}

if (!["json", "markdown", "checklist"].includes(format)) {
  fail(`unknown --format=${format}; expected json, markdown, or checklist`);
  process.exit();
}

let checkout = null;
if (checkoutArg) {
  checkout = checkoutArg.slice("--checkout=".length);
  if (checkout !== "on" && checkout !== "off") {
    fail(`unknown --checkout=${checkout}; expected on or off`);
    process.exit();
  }
}
const mode = checkout === "off" || (checkout === null && process.env.PAYMENTS_UNAVAILABLE === "1")
  ? "checkout-off"
  : "checkout-on";

function readManifest(arg) {
  const path = arg.slice(arg.indexOf("=") + 1);
  return JSON.parse(readFileSync(resolve(root, path), "utf8"));
}

function wildcardBypassExists() {
  const policyRoot = process.env.ACCESS_ROUTES_POLICY_ROOT
    ? resolve(process.env.ACCESS_ROUTES_POLICY_ROOT)
    : root;
  // The committed Worker configs: a store's own, which `pnpm run deploy` completes, and the playground's.
  const policyFiles = ["starter/docs/DEPLOY.md", "starter/wrangler.jsonc", "apps/playground/wrangler.playground.jsonc"];
  const wildcard = /\/_emdash\/api\/plugins\/(?:\*|(?:[a-z0-9_-]+|<plugin>|\{plugin\})\/\*)/u;
  return policyFiles.some((file) => {
    const path = resolve(policyRoot, file);
    try {
      return wildcard.test(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  });
}

let commerce = [];
let payments = [];
let email = null;
let ship = null;
let extractionUnsupported = [];
let unresolvedRouteIds = [];
let manifestDecision = null;
try {
  if (!commerceRoot) {
    const installed = readInstalledCommerce(root, process.env);
    const supplied = commerceManifestArg ? readManifest(commerceManifestArg) : installed?.manifest;
    manifestDecision = assessSuppliedCommerceManifest(supplied, installed);
    commerce = manifestDecision.deploymentReady
      ? manifestDecision.routes
      : (supplied && Array.isArray(supplied.routes) ? normalizeManifestRoutes({ routes: supplied.routes }, "commerce") : []);
  } else {
    const extracted = extractCommerceRoutes(resolve(commerceRoot, "src/plugin.ts"));
    commerce = extracted.routes;
    extractionUnsupported = extracted.unsupported;
    unresolvedRouteIds = extracted.unresolved.map((constant) => ({ constant }));
  }
  payments = paymentsManifestArg ? normalizeManifestRoutes(readManifest(paymentsManifestArg), "payments") : readInstalledPlugin("payments", root).routes;
  email = readInstalledPlugin("email", root);
  ship = readRegistryShip(root);
} catch (error) {
  fail(error.message);
  process.exit();
}

const all = [...commerce, ...payments];
const unresolved = unresolvedRouteIds;
const on = deriveBypasses(all, { checkout: "on" });
const { publicRoutes } = on;
const others = [...email.routes, ...(ship?.routes ?? [])];
const otherRoutes = deriveBypasses(others);
const conditional = deriveConditionalBypasses(others);
const invalid = [...on.invalid, ...otherRoutes.invalid];
const undeclared = [...on.undeclared, ...otherRoutes.undeclared];
const shipMissing = "Ship's release is not prepared, so its routes are not listed; run `pnpm prepare:sources` first.";
const wildcard = wildcardBypassExists();
function commerceSourceCommit() {
  if (!commerceRoot) return null;
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: commerceRoot, encoding: "utf8" });
  return head.status === 0 ? head.stdout.trim() : null;
}

// A supplied file is deployment authority only when it matches the installed
// Commerce artifact's identity, digest, and routes. Anything else stays a preview.
const sourceCommit = commerceSourceCommit();
const manifestReady = manifestDecision?.deploymentReady === true;
const policy = {
  authority: manifestReady
    ? {
      kind: "installed-manifest",
      commerceSourceCommit: null,
      deploymentReady: true,
      package: manifestDecision.identity.package,
      version: manifestDecision.identity.version,
      plugin: manifestDecision.identity.plugin,
      runtimeId: manifestDecision.identity.runtimeId,
      sha256: manifestDecision.identity.sha256,
      reason: "Commerce route manifest matches the installed artifact identity, digest, and routes.",
    }
    : !commerceRoot
      ? {
        kind: "unbound-manifest",
        commerceSourceCommit: null,
        deploymentReady: false,
        reason: `Commerce manifest is not deployment authority: ${(manifestDecision?.problems ?? ["manifest was not checked"]).join("; ")}.`,
      }
      : {
        kind: "source-pin",
        commerceSourceCommit: sourceCommit,
        deploymentReady: false,
        reason: "Commerce routes come from a source checkout; live Access rules need the installed Commerce route manifest with artifact identity (dinkuskit/commerce#79).",
      },
  mode,
  bypasses: mode === "checkout-off" ? [] : on.bypasses,
  checkoutDisabled: { bypasses: [] },
  checkoutEnabled: { bypasses: on.bypasses },
  commerce: { routes: commerce, publicRoutes: publicRoutes.filter((route) => route.source !== "payments").map((route) => route.path) },
  payments: { routes: payments, publicRoutes: publicRoutes.filter((route) => route.source === "payments").map((route) => route.path) },
  email: { version: email.version, routes: email.routes },
  ship: ship ? { version: ship.version, routes: ship.routes } : null,
  conditional,
  invalidPublicRoutes: invalid.map(({ route, problem }) => ({ path: route.path, problem })),
  undeclaredRoutes: undeclared.map((route) => route.path),
  unresolvedRouteIds: unresolved.map((route) => route.constant),
  unsupportedDeclarations: extractionUnsupported,
  wildcardPluginBypass: wildcard,
};

if (format === "markdown") {
  console.log(manifestReady
    ? "# Access route policy (installed manifest)\n"
    : "# Access route policy preview (not deployment authority)\n");
  console.log(manifestReady
    ? `Installed ${policy.authority.package}@${policy.authority.version} (${policy.authority.runtimeId}, sha256 \`${policy.authority.sha256}\`).\n`
    : `Commerce source commit: \`${policy.authority.commerceSourceCommit ?? "unknown"}\`. Do not apply these rows as live Access rules; checkout-on exceptions need the installed Commerce route manifest (dinkuskit/commerce#79).\n`);
  console.log(manifestReady
    ? "Checkout off: no `/_emdash` exceptions.\n\nCheckout on: exact public routes from the installed artifact, under its Registry runtime id:\n"
    : "Checkout off: no `/_emdash` exceptions.\n\nCheckout on (preview): exact public routes derived from plugin source:\n");
  console.log("| Surface | Method | Exact path | Authentication declaration |\n| --- | --- | --- | --- |");
  for (const route of on.bypasses) console.log(`| ${route.surface ?? "registry"} | ${route.methods.join(", ")} | \`${route.path}\` | ${route.auth ? `public, ${route.auth}` : "public"} |`);
  for (const { route, problem } of invalid) console.log(`| blocked | ${(route.methods ?? []).join(", ") || "unknown"} | \`${String(route.path)}\` | **refused: ${problem}** |`);
  for (const route of undeclared) console.log(`| blocked | ${route.methods.join(", ") || "unknown"} | \`${route.path}\` | **missing declaration** |`);
  for (const route of unresolved) console.log(`| blocked | unknown | \`${route.constant}\` | **unresolved route id** |`);
  for (const declaration of extractionUnsupported) console.log(`| blocked | unknown | \`${declaration.path ?? declaration.name ?? "unknown"}\` | **unsupported: ${declaration.diagnostic}** |`);
  console.log("\nOnly for a feature the store uses, whether checkout is on or off:\n");
  console.log("| Surface | Method | Path | Needed when |\n| --- | --- | --- | --- |");
  for (const route of conditional) console.log(`| ${route.surface} | ${route.methods.join(", ")} | \`${route.path}\` | ${route.when} |`);
  if (!ship) console.log(`\n${shipMissing}`);
}

if (format === "checklist") {
  console.log("Cloudflare Access bypass checklist (exact paths only; never a plugin-wide wildcard)");
  console.log(`Authority: ${policy.authority.kind}${policy.authority.deploymentReady ? "" : " (preview only, not deployment authority)"}`);
  console.log("");
  console.log("Only needed if Cloudflare Access covers /_emdash. EmDash's own sign-in already lets these through.");
  console.log("");
  console.log("Checkout off (PAYMENTS_UNAVAILABLE=1): nothing for checkout.");
  console.log("  bypasses: []");
  console.log("");
  console.log("Checkout on: create one Access bypass per exact path below.");
  if (on.bypasses.length === 0) console.log("  (no exact public routes derived)");
  for (const bypass of on.bypasses) {
    console.log(`  [ ] ${bypass.methods.join(", ")} ${bypass.path}${bypass.auth ? ` (${bypass.auth})` : ""}`);
  }
  console.log("");
  console.log("Checkout on or off: add one of these only for what your store uses.");
  for (const route of conditional) console.log(`  [ ] ${route.methods.join(", ")} ${route.path}\n      if ${route.when}`);
  if (!ship) console.log(`  ${shipMissing}`);
  for (const { route, problem } of invalid) console.log(`  [x] REFUSED ${String(route.path)}: ${problem}`);
  for (const route of undeclared) console.log(`  [x] REFUSED ${route.path}: missing public/admin declaration`);
  console.log("");
  console.log(`Effective mode for this run: ${mode} (${policy.bypasses.length} bypass(es))`);
}

if (format === "json") console.log(JSON.stringify(policy, null, 2));
if (check && (wildcard || undeclared.length > 0 || unresolved.length > 0 || invalid.length > 0 || extractionUnsupported.length > 0 || !ship || (!commerceRoot && !manifestReady))) {
  if (!commerceRoot && !manifestReady) fail(policy.authority.reason);
  if (!ship) fail(shipMissing);
  if (wildcard) fail("a wildcard plugin bypass is present");
  for (const { route, problem } of invalid) fail(`refused public route ${JSON.stringify(route.path)}: ${problem}`);
  if (unresolved.length) fail(`route id(s) could not be resolved: ${unresolved.map((route) => route.constant).join(", ")}`);
  if (undeclared.length) fail(`route(s) lack an explicit public/admin declaration: ${undeclared.map((route) => route.path).join(", ")}`);
  for (const declaration of extractionUnsupported) fail(`unsupported route declaration${declaration.path ? ` ${declaration.path}` : ""}: ${declaration.diagnostic}`);
}
