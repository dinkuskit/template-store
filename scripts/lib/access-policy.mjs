// Shared Cloudflare Access bypass policy for the route generator and
// bin/verify-site. Manifest input is untrusted: a bypass is emitted only
// for one exact literal public path with explicit methods. Checkout-off
// mode always derives zero bypasses.

export const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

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
    if (route.source === "payments" && !/^\/_emdash\/api\/plugins\/dinkus-payments\/[^/]/u.test(path)) {
      return "Payments registry route must belong to dinkus-payments";
    }
  } else if (surface === "hosted") {
    if (path.startsWith("/_emdash")) return "hosted route must not be an /_emdash path";
    if (route.source === "payments" && !(
      path === "/webhooks/stripe" ||
      /^\/webhooks\/authorize-net\/[A-Za-z0-9._~-]+$/u.test(path)
    )) {
      return "Payments hosted route is outside the documented provider webhook paths";
    }
  } else {
    return `unknown surface ${JSON.stringify(surface)}`;
  }
  if (path.split("/").includes("admin")) {
    return "admin route must not be an Access bypass";
  }
  if (route.source === "payments" && route.auth !== "provider-signature") {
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
      .map(({ path, methods, surface = "registry", auth }) => ({
        path,
        methods: [...methods],
        surface,
        ...(auth ? { auth } : {}),
      }))
      .sort((left, right) => left.path.localeCompare(right.path) || left.methods.join(",").localeCompare(right.methods.join(",")));
  return { bypasses, publicRoutes, invalid, undeclared };
}

export function isAccessProtected({ status, location }) {
  if (status === 403) return true;
  if (status !== 302 || !location) return false;
  try {
    const host = new URL(location).hostname;
    return host === "cloudflareaccess.com" || host.endsWith(".cloudflareaccess.com");
  } catch {
    return false;
  }
}

export function planAccessProbes(bypasses) {
  const allowed = bypasses.map(({ path, methods }) => ({
    path,
    method: Array.isArray(methods) && methods.length > 0 ? methods[0] : "GET",
    kind: "allowed",
  }));
  const plugins = new Set();
  for (const { path } of bypasses) {
    const match = /^\/_emdash\/api\/plugins\/([a-z0-9_-]+)\//u.exec(path);
    if (match) plugins.add(match[1]);
  }
  const protectedPaths = ["/_emdash/api/plugins/__probe__"];
  if (plugins.size === 0) {
    protectedPaths.push("/_emdash/api/plugins/__probe__/admin");
  } else {
    for (const plugin of [...plugins].sort()) {
      protectedPaths.push(`/_emdash/api/plugins/${plugin}/admin`);
    }
  }
  const allowedPaths = new Set(allowed.map(({ path }) => path));
  return {
    allowed,
    protected: protectedPaths
      .filter((path) => !allowedPaths.has(path))
      .map((path) => ({ path, method: "GET", kind: "protected" })),
  };
}

// observations: [{ path, kind: "protected" | "allowed", status, location }]
export function accessCheckFailures(observations) {
  const failures = [];
  for (const observation of observations) {
    const protectedByAccess = isAccessProtected(observation);
    if (observation.kind === "protected" && !protectedByAccess) {
      failures.push(
        `${observation.path} reached the Worker (status ${observation.status}) without Cloudflare Access protection; expected 302 to *.cloudflareaccess.com or 403`,
      );
    }
    if (observation.kind === "allowed" && protectedByAccess) {
      failures.push(
        `${observation.path} is an allowlisted exact public route but was blocked by Cloudflare Access (status ${observation.status})`,
      );
    }
  }
  return failures;
}
