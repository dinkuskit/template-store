// Shared Cloudflare Access bypass policy for the route generator and
// bin/verify-site. Manifest input is untrusted: a bypass is emitted only
// for one exact literal public path with explicit methods. Checkout-off
// mode always derives zero bypasses. A supplied Commerce manifest is
// deployment authority only after it matches the installed artifact.
// Administrative and other protected routes are rejected as bypasses and
// kept in the protected probe set by accessPolicyEntryProtected, a hard
// invariant no supplied policy array can weaken.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { commerceProfile } from "../../starter/src/features/commerce-profile/profiles.mjs";
import { PLAYGROUND_INSTALLED_PLUGIN_IDS } from "../../apps/playground/src/features/playground-plugins/registry-plugins.mjs";
import { pairedCommerceRuntimeId } from "../../starter/scripts/lib/paired-commerce.mjs";
import { PLUGIN_IDS, publishedPluginDir } from "../../starter/scripts/lib/store-plugins.mjs";

export const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
// Probes are read-only. POST may be declared on a public route, but it is never sent.
const DECLARED_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST"]);
const READ_ONLY_PROBE_METHODS = ["GET", "HEAD", "OPTIONS"];
export const COMMERCE_ROUTE_SCHEMA = "dinkus-commerce/route-manifest@1";
export const COMMERCE_PACKAGE = "@dinkuskit/commerce";
export const COMMERCE_PLUGIN = "dinkus-commerce";

// Policy-independent classification of routes that must stay behind
// Cloudflare Access. Under /_emdash only one exact route below a named
// plugin may ever be public, and no public route may carry an admin
// segment. That one rule covers the admin UI, plugin admin routes, and
// the CMS auth, setup, schema, content, and settings APIs, so a supplied
// policy never gets to name (or un-name) a protected route.
export function accessPolicyEntryProtected(path) {
  if (typeof path !== "string") return true;
  const segments = path.split("/").slice(1).map((part) => part.toLowerCase());
  if (segments.includes("admin")) return true;
  if (path.toLowerCase().includes("dev-bypass")) return true;
  if (segments[0] === "_emdash") {
    return !(
      segments[1] === "api" &&
      segments[2] === "plugins" &&
      /^[a-z0-9_-]+$/u.test(segments[3] ?? "") &&
      segments[3] !== "__probe__" &&
      segments.length > 4
    );
  }
  if (segments[0] === "api" && ["auth", "schema", "proof"].includes(segments[1] ?? "")) return true;
  return false;
}

/** A route of Payments, by its package's name or the id a store runs it under. */
const PAYMENTS_ROUTE = new RegExp(`^/_emdash/api/plugins/(?:dinkus-payments|${PLUGIN_IDS.payments})/([^/].*)$`, "u");

export function normalizeManifestRoutes(manifest, source) {
  if (!manifest || !Array.isArray(manifest.routes)) {
    throw new Error(`${source} manifest must contain routes[]`);
  }
  return manifest.routes.map((route) => ({
    name: route.name ?? route.path,
    path: route.path,
    public: typeof route.public === "boolean" ? route.public : null,
    methods: route.method ? [route.method] : route.methods ?? [],
    surface: route.surface ?? "registry",
    auth: route.auth ?? null,
    source,
  }));
}

export function bypassProblem(route) {
  const { path, methods, surface } = route;
  if (typeof path !== "string" || !/^\/[A-Za-z0-9._~\/-]+$/u.test(path)) {
    return "path is not an exact literal path (wildcards, placeholders, queries and spaces are refused)";
  }
  if (path.includes("//") || path.endsWith("/") || path.split("/").some((part) => part === "." || part === "..")) {
    return "path is not a canonical exact path";
  }
  if (!Array.isArray(methods) || methods.length === 0 || methods.some((method) => !HTTP_METHODS.has(method))) {
    return "route must declare explicit HTTP methods";
  }
  if (surface === "registry") {
    if (!/^\/_emdash\/api\/plugins\/[a-z0-9_-]+\/[^/]/u.test(path)) {
      return "registry route must be one exact route under a named plugin";
    }
    if (route.source === "payments" && !PAYMENTS_ROUTE.test(path)) {
      return "Payments registry route must belong to dinkus-payments";
    }
  } else if (surface === "hosted") {
    if (path.startsWith("/_emdash")) return "hosted route must not be an /_emdash path";
    if (route.source === "payments" && !(
      // The store's own addresses (@dinkuskit/host), then the hosted service's.
      path === "/webhooks/payments/stripe" || path === "/webhooks/payments/authorize-net" ||
      path === "/webhooks/stripe" ||
      /^\/webhooks\/authorize-net\/[A-Za-z0-9._~-]+$/u.test(path)
    )) {
      return "Payments hosted route is outside the documented provider webhook paths";
    }
  } else {
    return `unknown surface ${JSON.stringify(surface)}`;
  }
  if (accessPolicyEntryProtected(path)) {
    return "admin or protected route must not be an Access bypass";
  }
  // An older Payments (0.6) answers DinkusKit.com's Connect at one read-only route; every other public one is a provider's.
  const storeProof = surface === "registry" && PAYMENTS_ROUTE.exec(path)?.[1] === "store-proof" && methods.join() === "GET";
  if (route.source === "payments" && !storeProof && route.auth !== "provider-signature") {
    return "public Payments route must declare auth exactly as provider-signature";
  }
  return null;
}

export function deriveBypasses(routes, { checkout = "on" } = {}) {
  if (checkout !== "on" && checkout !== "off") {
    throw new Error(`checkout must be "on" or "off", got ${JSON.stringify(checkout)}`);
  }
  const invalid = routes
    .filter((route) => route.public === true)
    .map((route) => ({ route, problem: bypassProblem({ surface: "registry", ...route }) }))
    .filter(({ problem }) => problem !== null);
  const undeclared = routes.filter((route) => route.path !== null && route.public === null);
  const publicRoutes = routes.filter(
    (route) => route.public === true && !invalid.some(({ route: bad }) => bad === route),
  );
  const bypasses = checkout === "off"
    ? []
    : publicRoutes
      // Commerce declares it public, but the store's Worker refuses it: checkout starts on the store's own page.
      .filter(({ path, surface = "registry" }) => surface !== "registry" || !path.endsWith("/checkout/guest/start"))
      .map(({ path, methods, surface = "registry", auth }) => ({
        path,
        methods: [...methods],
        surface,
        ...(auth ? { auth } : {}),
      }))
      .sort((left, right) => left.path.localeCompare(right.path) || left.methods.join(",").localeCompare(right.methods.join(",")));
  return { bypasses, publicRoutes, invalid, undeclared };
}

function hasNonEmptyHeader(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isJsonContentType(contentType) {
  return typeof contentType === "string" && /\b(?:application\/(?:[a-z0-9.+-]+\+)?json|text\/json)\b/iu.test(contentType);
}

function isHtmlContentType(contentType) {
  return typeof contentType === "string" && /\btext\/html\b/iu.test(contentType);
}

function isCloudflareServer(server) {
  return typeof server === "string" && /^cloudflare$/iu.test(server.trim());
}

function isCloudflareAccessHtmlBody(body) {
  return typeof body === "string" && /cloudflare access|cloudflareaccess\.com|\/cdn-cgi\/access\//iu.test(body);
}

function isEdgeDenial({ status, contentType, cfMitigated, server } = {}) {
  if (hasNonEmptyHeader(cfMitigated)) return true;
  return status === 403 && isCloudflareServer(server) && isHtmlContentType(contentType);
}

export function isAccessProtected({ status, location, contentType, cfAccessDomain, server, body } = {}) {
  if (status === 403) {
    if (hasNonEmptyHeader(cfAccessDomain)) return true;
    if (isJsonContentType(contentType)) return false;
    if (isHtmlContentType(contentType) && isCloudflareServer(server)) {
      return isCloudflareAccessHtmlBody(body);
    }
    return false;
  }
  if (status !== 302 || !location) return false;
  try {
    const parsed = new URL(location);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname;
    return host === "cloudflareaccess.com" || host.endsWith(".cloudflareaccess.com");
  } catch {
    return false;
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function policyError(message) {
  const error = new Error(message);
  error.code = "ACCESS_POLICY_INVALID";
  return error;
}

// Reject anything absoluteUrl() could send to another origin or a non-canonical path.
export function accessPolicyEntryProblem(entry, origin) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "policy entry must be an object";
  const { path, methods } = entry;
  if (typeof path !== "string" || path.length === 0) return "path must be a canonical root-relative path";
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) return "path must be a canonical root-relative path";
  if (/[\u0000-\u001f\u007f\\?#\s]/u.test(path)) return "path must not contain a query, fragment, space, or control character";
  const segments = path.split("/").slice(1);
  if (segments.some((part) => part === "" || part === "." || part === "..")) return "path is not a canonical root-relative path";
  if (!/^\/[A-Za-z0-9._~/-]+$/u.test(path)) return "path is not a canonical root-relative path";
  let baseUrl;
  try {
    baseUrl = new URL(origin);
  } catch {
    return "verifier origin is invalid";
  }
  let resolved;
  try {
    resolved = new URL(path, baseUrl);
  } catch {
    return "path is not a canonical root-relative path";
  }
  if (resolved.origin !== baseUrl.origin || resolved.pathname !== path || resolved.search || resolved.hash) {
    return "path is not a canonical root-relative path on the verifier origin";
  }
  if (!Array.isArray(methods) || methods.length === 0 || methods.some((method) => typeof method !== "string")) {
    return "route must declare explicit HTTP methods";
  }
  if (methods.some((method) => !DECLARED_METHODS.has(method))) {
    return `probe method ${methods.find((method) => !DECLARED_METHODS.has(method))} is not read-only; DELETE, PUT, and PATCH are refused`;
  }
  return null;
}

// Validation for entries a caller proposes as Access bypasses. Canonical
// shape alone is not enough: a protected route is refused here, before it
// can reach probe planning or subtract itself from the protected probes.
export function accessPolicyBypassProblem(entry, origin) {
  const problem = accessPolicyEntryProblem(entry, origin);
  if (problem) return problem;
  if (accessPolicyEntryProtected(entry.path)) {
    return "admin or protected route must not be an Access bypass";
  }
  return null;
}

export function nonMutatingProbeMethod(methods) {
  for (const method of READ_ONLY_PROBE_METHODS) {
    if (methods.includes(method)) return method;
  }
  return "GET";
}

function canonicalManifest(manifest) {
  return JSON.stringify({
    schema: manifest?.schema ?? null,
    plugin: manifest?.plugin ?? null,
    artifact: {
      package: manifest?.artifact?.package ?? null,
      version: manifest?.artifact?.version ?? null,
      file: manifest?.artifact?.file ?? null,
      bytes: manifest?.artifact?.bytes ?? null,
      sha256: manifest?.artifact?.sha256 ?? null,
    },
    routes: Array.isArray(manifest?.routes)
      ? manifest.routes.map((route) => ({
        name: route?.name ?? null,
        path: route?.path ?? null,
        public: route?.public ?? null,
        methods: route?.methods ?? null,
        surface: route?.surface ?? null,
        auth: route?.auth ?? null,
        permission: route?.permission ?? null,
      }))
      : null,
    publicRoutes: manifest?.publicRoutes ?? null,
  });
}

function identityProblems(manifest, pinVersion, backend) {
  const problems = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    problems.push("manifest must be an object");
    return problems;
  }
  if (manifest.schema !== COMMERCE_ROUTE_SCHEMA) problems.push(`manifest schema must be ${COMMERCE_ROUTE_SCHEMA}`);
  if (manifest.plugin !== COMMERCE_PLUGIN) problems.push(`manifest plugin must be ${COMMERCE_PLUGIN}`);
  const artifact = manifest.artifact;
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) problems.push("manifest has no artifact identity");
  else {
    if (artifact.package !== COMMERCE_PACKAGE) problems.push(`artifact package must be ${COMMERCE_PACKAGE}`);
    if (artifact.version !== pinVersion) problems.push(`artifact version must be the installed release ${pinVersion}`);
    if (artifact.file !== "backend.js") problems.push("artifact file must be backend.js");
    if (!Number.isInteger(artifact.bytes) || artifact.bytes < 1) problems.push("artifact bytes must be a positive integer");
    if (typeof artifact.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(artifact.sha256)) {
      problems.push("artifact sha256 must be 64 lowercase hex characters");
    }
    if (backend) {
      if (artifact.bytes !== backend.length) problems.push("artifact bytes do not match the installed backend");
      if (artifact.sha256 !== sha256(backend)) problems.push("artifact digest does not match the installed backend");
    }
  }
  if (!Array.isArray(manifest.routes) || manifest.routes.length === 0) problems.push("empty routes are not deployment authority");
  else if (manifest.routes.some((route) => !route || route.path !== `/_emdash/api/plugins/${COMMERCE_PLUGIN}/${route.name}`)) {
    problems.push("a route path does not belong to the manifest plugin");
  }
  return problems;
}

/** The installed Commerce's own route manifest and code: the npm package, or a folder ACCESS_ROUTES_INSTALLED_ROOT names. */
export function readInstalledCommerce(root, env = process.env) {
  const override = env.ACCESS_ROUTES_INSTALLED_ROOT;
  const dir = override ? resolve(override) : publishedPluginDir("commerce", root);
  const manifestPath = resolve(dir, "route-manifest.json");
  const backendPath = resolve(dir, override ? "backend.js" : "plugin.mjs");
  if (!existsSync(manifestPath) || !existsSync(backendPath)) return null;
  return {
    manifest: JSON.parse(readFileSync(manifestPath, "utf8")),
    // What EmDash is told of the plugin's routes when the store mounts the package: the ones it really answers.
    ...(override ? {} : { declared: JSON.parse(readFileSync(resolve(dir, "manifest.json"), "utf8")).routes }),
    backend: readFileSync(backendPath),
    runtimeId: pairedCommerceRuntimeId(env),
    // The release the store pins, whatever the manifest itself says.
    version: JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dependencies[COMMERCE_PACKAGE],
  };
}

export function installedCommerceDiscovery(root, env = process.env) {
  let installed;
  try {
    installed = readInstalledCommerce(root, env);
  } catch (error) {
    return { routes: [], error: error.message, available: false };
  }
  if (!installed || !Array.isArray(installed.manifest.routes)) return { routes: [], error: installed ? "installed manifest has no routes" : "installed Commerce artifact is not available", available: false };
  const routes = [];
  for (const route of installed.manifest.routes) {
    if (!route || typeof route.name !== "string" || !/^[A-Za-z0-9._~/-]+$/u.test(route.name)) continue;
    if (route.name.split("/").some((part) => part === "" || part === "." || part === "..")) continue;
    routes.push({
      path: `/_emdash/api/plugins/${installed.runtimeId}/${route.name}`,
      methods: Array.isArray(route.methods) && route.methods.length > 0 ? route.methods : ["GET"],
      public: route.public === true,
    });
  }
  return { routes, error: null, available: true };
}

export function installedCommerceProbeRoutes(root, env = process.env) {
  return installedCommerceDiscovery(root, env).routes;
}

export function pinnedCommerceDiscovery(root, env = process.env) {
  try {
    const runtimeId = pairedCommerceRuntimeId(env);
    const ids = new Set([runtimeId]);
    for (const name of ["stable", "beta"]) {
      try {
        ids.add(commerceProfile(name).runtimeId);
      } catch {
        // Keep the pinned id even if a profile is unavailable.
      }
    }
    return {
      routes: [...ids].sort().map((id) => ({
        path: `/_emdash/api/plugins/${id}/admin`,
        methods: ["GET"],
        public: false,
      })),
      error: null,
      available: true,
    };
  } catch (error) {
    return { routes: [], error: error.message, available: false };
  }
}

export function pinnedCommerceProbeRoutes(root, env = process.env) {
  return pinnedCommerceDiscovery(root, env).routes;
}

export function pinnedPaymentsDiscovery() {
  const ids = new Set(["dinkus-payments"]);
  if (typeof PLAYGROUND_INSTALLED_PLUGIN_IDS.payments === "string" && PLAYGROUND_INSTALLED_PLUGIN_IDS.payments) {
    ids.add(PLAYGROUND_INSTALLED_PLUGIN_IDS.payments);
  }
  return {
    routes: [...ids].sort().map((id) => ({
      path: `/_emdash/api/plugins/${id}/admin`,
      methods: ["GET"],
      public: false,
    })),
    error: null,
    available: true,
  };
}

export function pinnedPaymentsProbeRoutes() {
  return pinnedPaymentsDiscovery().routes;
}

/** A plugin's routes as its own built manifest declares them, at the addresses a store answers them on. */
function declaredRoutes(source, manifest) {
  return normalizeManifestRoutes({
    routes: manifest.routes.map((route) => ({ ...route, path: `/_emdash/api/plugins/${PLUGIN_IDS[source]}/${route.name}` })),
  }, source);
}

/** The Payments or Email release a store runs from its config, and its declared routes. */
export function readInstalledPlugin(name, root) {
  const manifest = JSON.parse(readFileSync(resolve(publishedPluginDir(name, root), "manifest.json"), "utf8"));
  return { version: manifest.version, runtimeId: PLUGIN_IDS[name], routes: declaredRoutes(name, manifest) };
}

/**
 * The Ship release an owner installs from the Registry, as `pnpm prepare:sources` packs it from the release tag
 * package.json pins. Null until that has run, or while the packed one is not the pinned one.
 */
export function readRegistryShip(root) {
  const packed = resolve(root, ".artifacts/playground-plugins/ship");
  const pin = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dinkuskit.playgroundPlugins.ship;
  if (!["source.json", "package/manifest.json"].every((file) => existsSync(resolve(packed, file)))) return null;
  if (JSON.parse(readFileSync(resolve(packed, "source.json"), "utf8")).commit !== pin.commit) return null;
  const manifest = JSON.parse(readFileSync(resolve(packed, "package/manifest.json"), "utf8"));
  return { version: manifest.version, runtimeId: PLUGIN_IDS.ship, routes: declaredRoutes("ship", manifest) };
}

/** What a store loses while Access blocks each plugin's public routes; a plugin not named here needs none of them. */
const PLUGIN_ROUTE_NEEDS = {
  ship: "you installed DinkusKit Ship: DinkusKit.com reads it when you press Connect",
  email: "your store emails show a logo: the customer's mail app loads it",
};

/** EmDash's own public addresses the storefront's pages use. EmDash answers them signed out (its auth middleware's list). */
const EMDASH_ROUTE_NEEDS = [
  { path: "/_emdash/api/media/file/*", when: "your store shows uploaded pictures: pages and product feeds link to them here" },
  { path: "/_emdash/api/search", when: "you want the instant search dropdown; the /search page works without it" },
];

/**
 * The bypasses a store needs only for a feature it uses, whether or not checkout is on. They are kept apart from the
 * checkout ones because a store may rightly leave each out, so nothing checks that they are there.
 */
export function deriveConditionalBypasses(routes) {
  const { bypasses } = deriveBypasses(routes);
  const owner = new Map(routes.map((route) => [route.path, route.source]));
  return [
    ...bypasses.map(({ path, methods }) => ({ surface: owner.get(path), path, methods, when: PLUGIN_ROUTE_NEEDS[owner.get(path)] })),
    ...EMDASH_ROUTE_NEEDS.map(({ path, when }) => ({ surface: "emdash", path, methods: ["GET"], when })),
  ];
}

/** Each route's name, methods and whether it is public, in one comparable text. An undeclared `public` stays undeclared. */
const routeFacts = (routes) => JSON.stringify((Array.isArray(routes) ? routes : [])
  .map((route) => [route?.name, [...(route?.methods ?? [])].sort(), route?.public ?? null]).sort(([left], [right]) => (String(left) < String(right) ? -1 : 1)));

export function assessSuppliedCommerceManifest(supplied, installed) {
  const problems = [];
  if (!installed) problems.push("installed Commerce artifact is not available");
  if (!supplied?.artifact) problems.push("manifest has no artifact identity");
  if (Array.isArray(supplied?.routes) && supplied.routes.length === 0) problems.push("empty routes are not deployment authority");
  if (installed?.declared && routeFacts(installed.manifest.routes) !== routeFacts(installed.declared)) {
    problems.push("route manifest does not match the routes the installed Commerce declares");
  }
  if (installed) {
    problems.push(...identityProblems(installed.manifest, installed.version, installed.backend));
    if (canonicalManifest(supplied) !== canonicalManifest(installed.manifest)) {
      problems.push("supplied manifest does not match the installed Commerce artifact");
    }
  }
  const unique = [...new Set(problems)];
  if (unique.length > 0 || !installed) return { deploymentReady: false, problems: unique, routes: [] };
  const routes = installed.manifest.routes.map((route) => ({
    name: route.name,
    path: `/_emdash/api/plugins/${installed.runtimeId}/${route.name}`,
    public: route.public === true,
    methods: Array.isArray(route.methods) ? [...route.methods] : [],
    surface: route.surface ?? "registry",
    auth: route.auth ?? null,
    source: "commerce",
  }));
  const derived = deriveBypasses(routes, { checkout: "on" });
  if (derived.invalid.length > 0 || derived.undeclared.length > 0) {
    return {
      deploymentReady: false,
      problems: ["installed routes failed validation"],
      routes: [],
    };
  }
  return {
    deploymentReady: true,
    problems: [],
    routes,
    identity: {
      package: installed.manifest.artifact.package,
      version: installed.manifest.artifact.version,
      plugin: installed.manifest.plugin,
      runtimeId: installed.runtimeId,
      sha256: installed.manifest.artifact.sha256,
    },
  };
}

export function planAccessProbes(bypasses, { origin = "https://verify-site.invalid", installedRoutes = [], pinnedRoutes = [] } = {}) {
  if (!Array.isArray(bypasses)) throw policyError("access policy bypasses must be an array");
  if (!Array.isArray(installedRoutes)) throw policyError("installedRoutes must be an array");
  if (!Array.isArray(pinnedRoutes)) throw policyError("pinnedRoutes must be an array");
  const problems = [];
  // Reject administrative and other protected bypass entries first, before
  // the protected probe set is computed, so no policy entry can subtract
  // a protected route from verification.
  bypasses.forEach((entry, index) => {
    const problem = accessPolicyBypassProblem(entry, origin);
    if (problem) problems.push(`bypasses[${index}]: ${problem}`);
  });
  installedRoutes.forEach((entry, index) => {
    const problem = accessPolicyEntryProblem({ path: entry?.path, methods: ["GET"] }, origin);
    if (problem) problems.push(`installedRoutes[${index}]: ${problem}`);
  });
  pinnedRoutes.forEach((entry, index) => {
    const problem = accessPolicyEntryProblem({ path: entry?.path, methods: ["GET"] }, origin);
    if (problem) problems.push(`pinnedRoutes[${index}]: ${problem}`);
  });
  // Installed and pinned discovery, never the supplied policy, decides
  // which discovered routes are non-public. A bypass naming such a route
  // is a conflict to refuse, not an instruction to stop probing it.
  const authoritativeNonPublic = new Set(
    [...installedRoutes, ...pinnedRoutes]
      .filter((route) => route?.public === false && typeof route.path === "string")
      .map((route) => route.path),
  );
  bypasses.forEach((entry, index) => {
    if (entry && authoritativeNonPublic.has(entry.path)) {
      problems.push(`bypasses[${index}]: route is declared non-public by installed or pinned discovery and must not be an Access bypass`);
    }
  });
  if (problems.length > 0) throw policyError(problems.join("; "));
  const allowed = bypasses.map(({ path, methods }) => ({
    path,
    method: nonMutatingProbeMethod(methods),
    kind: "allowed",
  }));
  const allowedPaths = new Set(allowed.map(({ path }) => path));
  // Mandatory probes are probed even if a path also appears in the bypass
  // list; subtraction below may only retire ordinary public candidates.
  const mandatoryPaths = new Set(["/_emdash/api/plugins/__probe__"]);
  const protectedPaths = ["/_emdash/api/plugins/__probe__"];
  const plugins = new Set();
  for (const { path } of bypasses) {
    const match = /^\/_emdash\/api\/plugins\/([a-z0-9_-]+)\//u.exec(path);
    if (match) plugins.add(match[1]);
  }
  for (const plugin of [...plugins].sort()) {
    const adminPath = `/_emdash/api/plugins/${plugin}/admin`;
    mandatoryPaths.add(adminPath);
    protectedPaths.push(adminPath);
  }
  const addProtectedRoute = (route) => {
    const mandatory = route.public === false || accessPolicyEntryProtected(route.path);
    if (mandatory) mandatoryPaths.add(route.path);
    if (mandatory || !allowedPaths.has(route.path)) protectedPaths.push(route.path);
  };
  for (const route of installedRoutes) addProtectedRoute(route);
  for (const route of pinnedRoutes) addProtectedRoute(route);
  const seen = new Set();
  const protectedProbes = protectedPaths.filter((path) => {
    if (seen.has(path)) return false;
    if (allowedPaths.has(path) && !mandatoryPaths.has(path)) return false;
    seen.add(path);
    return true;
  }).map((path) => ({ path, method: "GET", kind: "protected" }));
  const hasConcretePluginProbe = protectedProbes.some(
    ({ path }) => /^\/_emdash\/api\/plugins\/[a-z0-9_-]+\//u.test(path) && !path.startsWith("/_emdash/api/plugins/__probe__"),
  );
  if (!hasConcretePluginProbe) {
    throw policyError("Access enforcement coverage cannot be established: no concrete plugin protected probe could be derived from bypasses, installed routes, or the pinned plugin registry; refusing to pass with only sentinel probes");
  }
  return { allowed, protected: protectedProbes };
}

// observations: [{ path, kind: "protected" | "allowed", status, location, contentType, cfMitigated, cfAccessDomain, server, body }]
export function accessCheckFailures(observations) {
  const failures = [];
  for (const observation of observations) {
    const protectedByAccess = isAccessProtected(observation);
    if (observation.kind === "protected" && !protectedByAccess) {
      failures.push(
        `${observation.path} reached the Worker (status ${observation.status}) without Cloudflare Access protection; expected 302 to *.cloudflareaccess.com or a Cloudflare Access 403`,
      );
    }
    if (observation.kind === "allowed") {
      if (protectedByAccess) {
        failures.push(
          `${observation.path} is an allowlisted exact public route but was blocked by Cloudflare Access (status ${observation.status})`,
        );
      } else if (isEdgeDenial(observation)) {
        failures.push(
          `${observation.path} is an allowlisted exact public route but was blocked at the Cloudflare edge/WAF (status ${observation.status}); Worker reachability could not be verified`,
        );
      } else if (!Number.isInteger(observation.status) || observation.status < 100 || observation.status >= 500) {
        failures.push(
          `${observation.path} is an allowlisted exact public route but returned edge/server error ${observation.status}; Worker reachability could not be verified`,
        );
      }
    }
  }
  return failures;
}
