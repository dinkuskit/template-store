import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assessSuppliedCommerceManifest, readInstalledCommerce } from "../../scripts/lib/access-policy.mjs";
import { pairedCommerceRuntimeId } from "../../starter/scripts/lib/paired-commerce.mjs";

const execFileAsync = promisify(execFile);
const root = new URL("../..", import.meta.url);
const repo = fileURLToPath(root);
const COMMERCE_VERSION = JSON.parse(await readFile(join(repo, "package.json"), "utf8")).dependencies["@dinkuskit/commerce"];

function boundCommerceRoutes() {
  return [
    { name: "catalog/public", path: "/_emdash/api/plugins/dinkus-commerce/catalog/public", public: true, methods: ["GET"], surface: "registry", auth: "public" },
    { name: "checkout/guest/cart", path: "/_emdash/api/plugins/dinkus-commerce/checkout/guest/cart", public: true, methods: ["POST"], surface: "registry", auth: "public" },
    { name: "admin", path: "/_emdash/api/plugins/dinkus-commerce/admin", public: false, methods: ["POST"], surface: "registry", auth: "emdash", permission: "content:edit_any" },
    { name: "catalog", path: "/_emdash/api/plugins/dinkus-commerce/catalog", public: false, methods: ["POST"], surface: "registry", auth: "emdash", permission: "content:edit_any" },
  ];
}

async function writeInstalledCommerce(dir, { version, sha256, routes = boundCommerceRoutes(), backend = "installed-commerce-backend" } = {}) {
  const bytes = Buffer.from(backend);
  const routesWithPaths = routes;
  const manifest = {
    schema: "dinkus-commerce/route-manifest@1",
    plugin: "dinkus-commerce",
    artifact: {
      package: "@dinkuskit/commerce",
      version: version ?? COMMERCE_VERSION,
      file: "backend.js",
      bytes: bytes.length,
      sha256: sha256 ?? createHash("sha256").update(bytes).digest("hex"),
    },
    routes: routesWithPaths,
    publicRoutes: routesWithPaths.filter((route) => route.public).map((route) => route.path),
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "backend.js"), bytes);
  await writeFile(join(dir, "route-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function installedCommerceEnv(dir) {
  return {
    ...process.env,
    ACCESS_ROUTES_INSTALLED_ROOT: dir,
  };
}

test("generated Access policy has no plugin wildcard and exposes only declared public Commerce routes", async () => {
  const result = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  const policy = JSON.parse(result.stdout);
  // The npm package the store runs, bound to its own bytes.
  assert.equal(policy.authority.kind, "installed-manifest");
  assert.equal(policy.authority.deploymentReady, true);
  assert.equal(policy.authority.version, COMMERCE_VERSION);
  assert.equal(policy.wildcardPluginBypass, false);
  assert.deepEqual(policy.checkoutDisabled.bypasses, []);
  assert.deepEqual(policy.commerce.publicRoutes, [
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public",
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public/item",
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/prepare",
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/start",
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/cart",
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/readiness",
    "/_emdash/api/plugins/r_gshdrqaldna3r7sn/orders/lookup",
  ]);
  assert.deepEqual(policy.payments.publicRoutes, []);
  assert.deepEqual(policy.undeclaredRoutes, []);
});

test("the npm Commerce's route manifest counts only while it says what the plugin itself declares", () => {
  const installed = readInstalledCommerce(repo, {});
  const problems = (change) => {
    const manifest = structuredClone(installed.manifest);
    change(manifest.routes);
    const decision = assessSuppliedCommerceManifest(manifest, { ...installed, manifest });
    assert.equal(decision.deploymentReady, decision.problems.length === 0);
    return decision.problems;
  };
  assert.deepEqual(problems(() => {}), []);
  const mismatch = ["route manifest does not match the routes the installed Commerce declares"];
  const admin = (routes) => routes.find(({ name }) => name === "admin");
  for (const change of [
    (routes) => { routes.pop(); }, (routes) => { admin(routes).public = true; }, (routes) => { delete admin(routes).public; },
    (routes) => { admin(routes).methods = ["GET"]; }, (routes) => { routes.push({ name: "extra", path: "/_emdash/api/plugins/dinkus-commerce/extra", methods: ["GET"], public: true }); },
  ]) assert.deepEqual(problems(change), mismatch);
});

test("check mode fails closed when an upstream route is undeclared", async () => {
  const commerce = await mkdtemp(join(tmpdir(), "access-routes-undeclared-"));
  try {
    await mkdir(join(commerce, "src"), { recursive: true });
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      "const plugin = {",
      "  routes: {",
      '    "undeclared": pluginRoute({ methods: ["POST"] }),',
      "  },",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const env = {
      ...process.env,
      ACCESS_ROUTES_COMMERCE_ROOT: commerce,
    };
    await assert.rejects(
      execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", "--check"], {
        cwd: root,
        encoding: "utf8",
        env,
      }),
      (error) => /lack an explicit public\/admin declaration/u.test(`${error.stdout}\n${error.stderr}`),
    );
  } finally {
    await rm(commerce, { recursive: true, force: true });
  }
});

test("wildcard audit checks only deployment policy inputs and catches named-plugin wildcards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "access-routes-policy-"));
  try {
    await mkdir(join(dir, "starter/docs"), { recursive: true });
    await mkdir(join(dir, "apps/playground"), { recursive: true });
    await writeFile(join(dir, "starter/docs/DEPLOY.md"), [
      "Exact route: /_emdash/api/plugins/dinkus-commerce/catalog/public",
      "Wildcard route: /_emdash/api/plugins/dinkus-commerce/*",
    ].join("\n"));
    await writeFile(join(dir, "apps/playground/wrangler.playground.jsonc"), JSON.stringify({
      access: ["/_emdash/api/plugins/dinkus-payments/checkout"],
    }));
    const commerce = await mkdtemp(join(tmpdir(), "access-routes-commerce-"));
    try {
      await mkdir(join(commerce, "src"), { recursive: true });
      await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
        "const plugin = {",
        "  routes: {",
        '    "catalog/public": pluginRoute({ public: true, methods: ["GET"] }),',
        "  },",
        "};",
        "export default plugin;",
        "",
      ].join("\n"));
      const env = {
        ...process.env,
        ACCESS_ROUTES_COMMERCE_ROOT: commerce,
        ACCESS_ROUTES_POLICY_ROOT: dir,
      };
      const wildcardResult = await execFileAsync(
        process.execPath,
        ["scripts/verify-access-routes.mjs"],
        { cwd: root, encoding: "utf8", env },
      );
      assert.equal(JSON.parse(wildcardResult.stdout).wildcardPluginBypass, true);
      for (const path of [
        "/_emdash/api/plugins/*",
        "/_emdash/api/plugins/<plugin>/*",
        "/_emdash/api/plugins/{plugin}/*",
        "/_emdash/api/plugins/dinkus-commerce/*",
      ]) {
        await writeFile(join(dir, "starter/docs/DEPLOY.md"), path);
        await assert.rejects(
          execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", "--check"], {
            cwd: root, encoding: "utf8", env,
          }),
          (error) => /a wildcard plugin bypass is present/u.test(error.stderr),
        );
      }

      await writeFile(join(dir, "starter/docs/DEPLOY.md"), [
        "Exact route: /_emdash/api/plugins/dinkus-commerce/catalog/public",
        "Exact route: /_emdash/api/plugins/dinkus-commerce/catalog/public/item",
      ].join("\n"));
      const exactResult = await execFileAsync(
        process.execPath,
        ["scripts/verify-access-routes.mjs"],
        { cwd: root, encoding: "utf8", env },
      );
      assert.equal(JSON.parse(exactResult.stdout).wildcardPluginBypass, false);

      // The committed Worker config is a policy input too.
      await writeFile(join(dir, "apps/playground/wrangler.playground.jsonc"), JSON.stringify({
        access: ["/_emdash/api/plugins/dinkus-payments/*"],
      }));
      const configResult = await execFileAsync(
        process.execPath,
        ["scripts/verify-access-routes.mjs"],
        { cwd: root, encoding: "utf8", env },
      );
      assert.equal(JSON.parse(configResult.stdout).wildcardPluginBypass, true);
    } finally {
      await rm(commerce, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("route ids resolve from any Commerce module and unresolved ids fail closed", async () => {
  const commerce = await mkdtemp(join(tmpdir(), "access-routes-"));
  try {
    await mkdir(join(commerce, "src/features/policies"), { recursive: true });
    await writeFile(join(commerce, "src/features/policies/public.ts"), 'export const POLICIES_ROUTE = "policies/public";\n');
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      'import { POLICIES_ROUTE } from "./features/policies/public.js";',
      "const plugin = {",
      "  routes: {",
      "    [POLICIES_ROUTE]: pluginRoute({",
      "      public: true,",
      '      methods: ["GET"],',
      "    }),",
      "    [MISSING_ROUTE]: pluginRoute({",
      "      public: true,",
      '      methods: ["GET"],',
      "    }),",
      "  },",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const env = { ...process.env, ACCESS_ROUTES_COMMERCE_ROOT: commerce };
    const result = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs"], { cwd: root, encoding: "utf8", env });
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.commerce.publicRoutes, ["/_emdash/api/plugins/r_gshdrqaldna3r7sn/policies/public"]);
    assert.deepEqual(policy.unresolvedRouteIds, ["MISSING_ROUTE"]);
    assert.equal(policy.checkoutEnabled.bypasses.some(({ path }) => path.includes("MISSING_ROUTE")), false);
    await assert.rejects(
      execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", "--check"], { cwd: root, encoding: "utf8", env }),
      (error) => /could not be resolved: MISSING_ROUTE/u.test(`${error.stdout}\n${error.stderr}`),
    );
  } finally {
    await rm(commerce, { recursive: true, force: true });
  }
});

test("quoted Commerce route keys are included and undeclared keys fail check mode", async () => {
  const commerce = await mkdtemp(join(tmpdir(), "access-routes-quoted-"));
  try {
    await mkdir(join(commerce, "src"), { recursive: true });
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      "const plugin = {",
      "  routes: {",
      '    \'catalog/public\': pluginRoute({ public: true, methods: ["GET"] }),',
      '    "admin": pluginRoute({ methods: ["GET"] }),',
      "  },",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const env = { ...process.env, ACCESS_ROUTES_COMMERCE_ROOT: commerce };
    const result = await execFileAsync(
      process.execPath,
      ["scripts/verify-access-routes.mjs"],
      { cwd: root, encoding: "utf8", env },
    );
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.commerce.publicRoutes, [
      "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public",
    ]);
    assert.deepEqual(policy.undeclaredRoutes, [
      "/_emdash/api/plugins/r_gshdrqaldna3r7sn/admin",
    ]);
    await assert.rejects(
      execFileAsync(
        process.execPath,
        ["scripts/verify-access-routes.mjs", "--check"],
        { cwd: root, encoding: "utf8", env },
      ),
      (error) => /lack an explicit public\/admin declaration: \/_emdash\/api\/plugins\/r_gshdrqaldna3r7sn\/admin/u.test(
        `${error.stdout}\n${error.stderr}`,
      ),
    );
  } finally {
    await rm(commerce, { recursive: true, force: true });
  }
});

test("Payments manifest routes become bypasses only when exact and authenticated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "access-routes-payments-"));
  // Fixtures are outside the deployment-policy text audit.
  const pluginWide = "/_emdash/api/plugins/" + "*";
  try {
    const manifest = join(dir, "payments-route-manifest.json");
    await writeFile(manifest, JSON.stringify({
      routes: [
        { path: "/webhooks/authorize-net/site-1", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        { path: pluginWide, public: true, method: "POST" },
        { path: "/_emdash/api/plugins/dinkus-payments/*", public: true, method: "POST" },
        { path: "/_emdash/api/plugins/dinkus-commerce/admin", public: true, method: "POST", surface: "registry", auth: "provider-signature" },
        { path: "/webhooks/authorize-net/{siteId}", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        { path: "/webhooks/stripe", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        { path: "/webhooks/payments/stripe", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        { path: "/webhooks/payments/paypal", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        { path: "/webhooks/not-a-provider", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        { path: "/_emdash/api/plugins/dinkus-payments", public: true, method: "POST" },
        { path: "/_emdash/api/plugins/dinkus-payments/admin", public: false, method: "POST" },
      ],
    }));
    const args = ["scripts/verify-access-routes.mjs", `--payments-manifest=${manifest}`];
    const result = await execFileAsync(process.execPath, args, { cwd: root, encoding: "utf8" });
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.payments.publicRoutes, ["/webhooks/authorize-net/site-1", "/webhooks/stripe", "/webhooks/payments/stripe"]);
    assert.deepEqual(policy.invalidPublicRoutes.map(({ path }) => path), [
      pluginWide,
      "/_emdash/api/plugins/dinkus-payments/*",
      "/_emdash/api/plugins/dinkus-commerce/admin",
      "/webhooks/authorize-net/{siteId}",
      "/webhooks/payments/paypal",
      "/webhooks/not-a-provider",
      "/_emdash/api/plugins/dinkus-payments",
    ]);
    const bypassPaths = policy.checkoutEnabled.bypasses.map(({ path }) => path);
    assert.equal(bypassPaths.some((path) => /[*{}]/u.test(path)), false);
    assert.deepEqual(
      policy.checkoutEnabled.bypasses.find(({ path }) => path === "/webhooks/authorize-net/site-1"),
      { path: "/webhooks/authorize-net/site-1", methods: ["POST"], surface: "hosted", auth: "provider-signature" },
    );
    await assert.rejects(
      execFileAsync(process.execPath, [...args, "--check"], { cwd: root, encoding: "utf8" }),
      (error) => /refused public route "\/_emdash\/api\/plugins\/\*"/u.test(`${error.stdout}\n${error.stderr}`) &&
        /Payments registry route must belong to dinkus-payments/u.test(`${error.stdout}\n${error.stderr}`) &&
        /outside the documented provider webhook paths/u.test(`${error.stdout}\n${error.stderr}`),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Payments rejects every auth declaration except provider-signature", async () => {
  const dir = await mkdtemp(join(tmpdir(), "access-routes-payments-auth-"));
  try {
    const commerce = join(dir, "commerce");
    await mkdir(join(commerce, "src"), { recursive: true });
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      "const plugin = {",
      "  routes: {",
      '    "catalog/public": pluginRoute({',
      "      public: true,",
      '      methods: ["GET"],',
      "    }),",
      "  },",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const manifest = join(dir, "payments-route-manifest.json");
    const rejectedAuth = ["none", "public", "unknown", "", "   ", 42];
    await writeFile(manifest, JSON.stringify({
      routes: [
        { path: "/webhooks/stripe", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
        ...rejectedAuth.map((auth, index) => ({
          path: `/webhooks/authorize-net/rejected-${index}`,
          public: true,
          method: "POST",
          surface: "hosted",
          auth,
        })),
      ],
    }));
    const args = [
      "scripts/verify-access-routes.mjs",
      `--payments-manifest=${manifest}`,
    ];
    const env = { ...process.env, ACCESS_ROUTES_COMMERCE_ROOT: commerce };
    const result = await execFileAsync(process.execPath, [...args], { cwd: root, encoding: "utf8", env });
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.payments.publicRoutes, ["/webhooks/stripe"]);
    assert.deepEqual(
      policy.invalidPublicRoutes.filter(({ path }) => path.startsWith("/webhooks/authorize-net/rejected-")).map(({ path }) => path),
      rejectedAuth.map((_, index) => `/webhooks/authorize-net/rejected-${index}`),
    );

    await assert.rejects(
      execFileAsync(process.execPath, [...args, "--check"], { cwd: root, encoding: "utf8", env }),
      (error) => {
        const output = `${error.stdout}\n${error.stderr}`;
        return /must declare auth exactly as provider-signature/u.test(output) &&
          !/lack an explicit public\/admin declaration/u.test(output);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("route ids follow plugin import bindings and do not use colliding filesystem exports", async () => {
  const commerce = await mkdtemp(join(tmpdir(), "access-routes-imports-"));
  try {
    await mkdir(join(commerce, "src"), { recursive: true });
    await writeFile(join(commerce, "src/a.ts"), 'export const PUBLIC_ROUTE = "catalog/from-a";\n');
    await writeFile(join(commerce, "src/b.ts"), 'export const PUBLIC_ROUTE = "catalog/from-b";\n');
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      'import { PUBLIC_ROUTE as LEGITIMATE_ROUTE } from "./a.js";',
      "const plugin = {",
      "  routes: {",
      "    [LEGITIMATE_ROUTE]: pluginRoute({ public: true, methods: [\"GET\"] }),",
      "  },",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const env = { ...process.env, ACCESS_ROUTES_COMMERCE_ROOT: commerce };
    const result = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs"], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.commerce.publicRoutes, [
      "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/from-a",
    ]);
    assert.equal(policy.commerce.publicRoutes.includes("/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/from-b"), false);
    assert.deepEqual(policy.unresolvedRouteIds, []);
  } finally {
    await rm(commerce, { recursive: true, force: true });
  }
});

test("AST extraction ignores formatting, comments, and nested handler text", async () => {
  const commerce = await mkdtemp(join(tmpdir(), "access-routes-ast-invariance-"));
  try {
    await mkdir(join(commerce, "src"), { recursive: true });
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      "const plugin = {",
      "routes: {",
      "  // public: false, methods: [\"DELETE\"]",
      "  'catalog/public': pluginRoute({",
      "    methods: [\"GET\"], public: true,",
      "    handler: async () => ({ text: 'public: false, methods: [\"POST\"]' }),",
      "  }),",
      "},",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const env = { ...process.env, ACCESS_ROUTES_COMMERCE_ROOT: commerce };
    const result = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs"], { cwd: root, encoding: "utf8", env });
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.commerce.publicRoutes, [
      "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public",
    ]);
    assert.deepEqual(policy.unsupportedDeclarations, []);
  } finally {
    await rm(commerce, { recursive: true, force: true });
  }
});

test("unsupported static declarations are reported and fail check without emitting a bypass", async () => {
  const commerce = await mkdtemp(join(tmpdir(), "access-routes-ast-unsupported-"));
  try {
    await mkdir(join(commerce, "src"), { recursive: true });
    await writeFile(join(commerce, "src/plugin.ts"), [
      'import { pluginRoute } from "emdash/plugin";',
      "const dynamic = true;",
      "const metadata = { public: true, methods: [\"GET\"] };",
      "const plugin = {",
      "  routes: {",
      "    'dynamic': pluginRoute({ ...metadata }),",
      "    'computed': pluginRoute({ public: dynamic, methods: [\"GET\"] }),",
      "  },",
      "};",
      "export default plugin;",
      "",
    ].join("\n"));
    const env = { ...process.env, ACCESS_ROUTES_COMMERCE_ROOT: commerce };
    const args = ["scripts/verify-access-routes.mjs"];
    const result = await execFileAsync(process.execPath, args, { cwd: root, encoding: "utf8", env });
    const policy = JSON.parse(result.stdout);
    assert.deepEqual(policy.commerce.publicRoutes, []);
    assert.deepEqual(policy.checkoutEnabled.bypasses, []);
    assert.equal(policy.unsupportedDeclarations.length, 2);
    await assert.rejects(
      execFileAsync(process.execPath, [...args, "--check"], { cwd: root, encoding: "utf8", env }),
      (error) => /unsupported route declaration/u.test(`${error.stdout}\n${error.stderr}`),
    );
  } finally {
    await rm(commerce, { recursive: true, force: true });
  }
});


test("checkout-off CLI outputs zero bypasses even with public manifest routes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "access-checkout-off-"));
  try {
    const commerceManifest = join(dir, "commerce-route-manifest.json");
    await writeFile(commerceManifest, JSON.stringify({
      routes: [
        { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", public: true, method: "POST", surface: "registry" },
        { path: "/_emdash/api/plugins/example-commerce/catalog/public", public: true, method: "GET", surface: "registry" },
      ],
    }));
    const args = ["scripts/verify-access-routes.mjs", `--commerce-manifest=${commerceManifest}`];
    const off = await execFileAsync(process.execPath, [...args, "--checkout=off"], { cwd: root, encoding: "utf8" });
    const offPolicy = JSON.parse(off.stdout);
    assert.equal(offPolicy.mode, "checkout-off");
    assert.equal(offPolicy.authority.deploymentReady, false);
    assert.equal(offPolicy.authority.kind, "unbound-manifest");
    assert.deepEqual(offPolicy.bypasses, []);
    assert.deepEqual(offPolicy.checkoutDisabled.bypasses, []);
    const on = await execFileAsync(process.execPath, [...args, "--checkout=on"], { cwd: root, encoding: "utf8" });
    const onPolicy = JSON.parse(on.stdout);
    assert.equal(onPolicy.authority.deploymentReady, false);
    assert.equal(onPolicy.mode, "checkout-on");
    assert.deepEqual(onPolicy.bypasses.map(({ path }) => path), [
      "/_emdash/api/plugins/example-commerce/catalog/public",
      "/_emdash/api/plugins/example-commerce/checkout/guest/cart",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("manifest derivation keeps only exact public routes and refuses wildcards and admin routes", async () => {
  const { deriveBypasses, normalizeManifestRoutes } = await import("../../scripts/lib/access-policy.mjs");
  const routes = [
    ...normalizeManifestRoutes({ routes: [
      { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", public: true, method: "POST", surface: "registry" },
      { path: "/_emdash/api/plugins/example-commerce/checkout/guest/prepare", public: true, method: "POST", surface: "registry" },
      { path: "/_emdash/api/plugins/example-commerce/orders/lookup", public: true, method: "POST", surface: "registry" },
      { path: "/_emdash/api/plugins/example-commerce/admin", public: true, method: "POST", surface: "registry" },
      { path: "/_emdash/api/plugins/example-commerce/admin/orders", public: true, method: "POST", surface: "registry" },
      { path: "/_emdash/api/plugins/example-commerce/catalog/public", public: false, method: "GET", surface: "registry" },
      { path: "/_emdash/api/plugins/" + "*", public: true, method: "POST", surface: "registry" },
      { path: "/_emdash/api/plugins/example-commerce/" + "*", public: true, method: "POST", surface: "registry" },
    ] }, "commerce"),
    ...normalizeManifestRoutes({ routes: [
      { path: "/webhooks/stripe", public: true, method: "POST", surface: "hosted", auth: "provider-signature" },
      { path: "/_emdash/api/plugins/dinkus-payments/admin", public: true, method: "POST", surface: "registry", auth: "provider-signature" },
    ] }, "payments"),
  ];
  const off = deriveBypasses(routes, { checkout: "off" });
  assert.deepEqual(off.bypasses, []);
  const on = deriveBypasses(routes, { checkout: "on" });
  assert.deepEqual(on.bypasses.map(({ path }) => path), [
    "/_emdash/api/plugins/example-commerce/checkout/guest/cart",
    "/_emdash/api/plugins/example-commerce/checkout/guest/prepare",
    "/_emdash/api/plugins/example-commerce/orders/lookup",
    "/webhooks/stripe",
  ]);
  assert.equal(on.bypasses.some(({ path }) => path.includes("*") || path.split("/").includes("admin")), false);
  assert.deepEqual(on.invalid.map(({ route }) => route.path), [
    "/_emdash/api/plugins/example-commerce/admin",
    "/_emdash/api/plugins/example-commerce/admin/orders",
    "/_emdash/api/plugins/" + "*",
    "/_emdash/api/plugins/example-commerce/" + "*",
    "/_emdash/api/plugins/dinkus-payments/admin",
  ]);
});

test("Access probe evaluation passes protected probes and fails closed on worker-reached probes", async () => {
  const { accessCheckFailures, isAccessProtected, pinnedPaymentsProbeRoutes, planAccessProbes } = await import("../../scripts/lib/access-policy.mjs");
  assert.equal(isAccessProtected({ status: 302, location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" }), true);
  assert.equal(isAccessProtected({ status: 302, location: "https://cloudflareaccess.com/cdn-cgi/access/login" }), true);
  assert.equal(isAccessProtected({ status: 302, location: "http://example.cloudflareaccess.com/cdn-cgi/access/login" }), false);
  assert.equal(isAccessProtected({ status: 403, cfAccessDomain: "example.cloudflareaccess.com" }), true);
  assert.equal(isAccessProtected({ status: 403, cfMitigated: "challenge" }), false);
  assert.equal(isAccessProtected({ status: 403, cfMitigated: "challenge", contentType: "text/html", server: "cloudflare", body: "<html>Just a moment...</html>" }), false);
  assert.equal(isAccessProtected({
    status: 403,
    contentType: "text/html; charset=utf-8",
    server: "cloudflare",
    body: "<!doctype html><title>Access Denied - Cloudflare Access</title>",
  }), true);
  assert.equal(isAccessProtected({ status: 403, location: null }), false);
  assert.equal(isAccessProtected({ status: 403, contentType: "application/json", server: "cloudflare" }), false);
  assert.equal(isAccessProtected({ status: 403, contentType: "application/json; charset=utf-8", server: "cloudflare", body: '{"error":"Forbidden"}' }), false);
  assert.equal(isAccessProtected({ status: 403, contentType: "text/html; charset=utf-8", server: "cloudflare", body: "<html><body>Forbidden</body></html>" }), false);
  assert.equal(isAccessProtected({ status: 403, contentType: "text/html; charset=utf-8", server: "cloudflare" }), false);
  assert.equal(isAccessProtected({ status: 403, contentType: "text/html; charset=utf-8", server: "nginx", body: "<title>Cloudflare Access</title>" }), false);
  assert.equal(isAccessProtected({ status: 302, location: "https://example.com/" }), false);
  assert.equal(isAccessProtected({ status: 200, location: null }), false);
  assert.equal(isAccessProtected({ status: 404, location: null }), false);
  const pinnedPayments = pinnedPaymentsProbeRoutes();
  assert.ok(pinnedPayments.some(({ path }) => path === "/_emdash/api/plugins/dinkus-payments/admin"));
  assert.ok(pinnedPayments.some(({ path }) => path === "/_emdash/api/plugins/r_3brsc2on3bu673rn/admin"));
  const bypasses = [
    { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", methods: ["POST"], surface: "registry" },
    { path: "/webhooks/stripe", methods: ["POST"], surface: "hosted", auth: "provider-signature" },
  ];
  const plan = planAccessProbes(bypasses);
  assert.deepEqual(plan.allowed, [
    { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", method: "GET", kind: "allowed" },
    { path: "/webhooks/stripe", method: "GET", kind: "allowed" },
  ]);
  assert.deepEqual(plan.protected.map(({ path }) => path), [
    "/_emdash/api/plugins/__probe__",
    "/_emdash/api/plugins/example-commerce/admin",
  ]);
  assert.throws(() => planAccessProbes([]), /coverage cannot be established/u);
  assert.deepEqual(planAccessProbes([], {
    pinnedRoutes: [{ path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin", methods: ["GET"] }],
  }).protected.map(({ path }) => path), [
    "/_emdash/api/plugins/__probe__",
    "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin",
  ]);
  const installedId = "r_gshdrqaldna3r7sn";
  const checkoutOff = planAccessProbes([], {
    installedRoutes: [
      { path: `/_emdash/api/plugins/${installedId}/catalog/public`, methods: ["GET"] },
      { path: `/_emdash/api/plugins/${installedId}/admin`, methods: ["POST"] },
      { path: `/_emdash/api/plugins/${installedId}/catalog`, methods: ["POST"] },
    ],
  });
  assert.deepEqual(checkoutOff.allowed, []);
  assert.deepEqual(checkoutOff.protected.map(({ path, method }) => [path, method]), [
    ["/_emdash/api/plugins/__probe__", "GET"],
    [`/_emdash/api/plugins/${installedId}/catalog/public`, "GET"],
    [`/_emdash/api/plugins/${installedId}/admin`, "GET"],
    [`/_emdash/api/plugins/${installedId}/catalog`, "GET"],
  ]);
  for (const entry of [
    { path: "https://other.example/resource", methods: ["DELETE"] },
    { path: "//other.example/resource", methods: ["GET"] },
    { path: "/_emdash/../secret", methods: ["GET"] },
    { path: "/_emdash/api/plugins/example/admin?x=1", methods: ["GET"] },
    { path: "/_emdash/api/plugins/example/admin#frag", methods: ["GET"] },
    { path: "/_emdash/api/plugins/example/admin", methods: ["PUT"] },
    { path: "/_emdash/api/plugins/example/admin", methods: ["PATCH"] },
  ]) {
    assert.throws(() => planAccessProbes([entry]), /canonical|query|fragment|control|read-only|refused/u);
  }
  const passing = [
    { path: "/_emdash/api/plugins/__probe__", kind: "protected", status: 302, location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" },
    { path: "/_emdash/api/plugins/example-commerce/admin", kind: "protected", status: 403, cfAccessDomain: "example.cloudflareaccess.com", location: null },
    { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", kind: "allowed", status: 400, location: null },
    { path: "/webhooks/stripe", kind: "allowed", status: 403, contentType: "application/json", server: "cloudflare", location: null },
  ];
  assert.deepEqual(accessCheckFailures(passing), []);
  for (const leaked of [
    { status: 200, location: null },
    { status: 404, location: null },
    { status: 403, location: null },
    { status: 403, location: null, contentType: "application/json", server: "cloudflare" },
    { status: 403, location: null, cfMitigated: "challenge", contentType: "text/html", server: "cloudflare" },
  ]) {
    const failures = accessCheckFailures([
      { path: "/_emdash/api/plugins/__probe__", kind: "protected", ...leaked },
      { path: "/_emdash/api/plugins/example-commerce/admin", kind: "protected", status: 403, cfAccessDomain: "example.cloudflareaccess.com", location: null },
    ]);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /__probe__/u);
  }
  for (const edgeBlocked of [
    { status: 403, cfMitigated: "challenge", contentType: "text/html", server: "cloudflare", body: "<html>Attention Required! | Cloudflare</html>" },
    { status: 403, contentType: "text/html; charset=utf-8", server: "cloudflare", body: "<html>Sorry, you have been blocked</html>" },
  ]) {
    const failures = accessCheckFailures([
      { path: "/_emdash/api/plugins/example-commerce/catalog/public", kind: "allowed", ...edgeBlocked },
    ]);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /edge\/WAF/u);
  }
  const blocked = accessCheckFailures([
    { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", kind: "allowed", status: 302, location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" },
  ]);
  assert.equal(blocked.length, 1);
  assert.match(blocked[0], /checkout\/guest\/cart/u);
  for (const edgeError of [500, 502, 503, 504, 520]) {
    const edgeFailures = accessCheckFailures([
      { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", kind: "allowed", status: edgeError, location: null },
    ]);
    assert.equal(edgeFailures.length, 1, `expected failure for allowed status ${edgeError}`);
    assert.match(edgeFailures[0], /edge\/server error/u);
  }
});

test("static wrapper metadata, duplicates, missing wrappers and syntax errors fail safely", async () => {
  const { extractCommerceRoutes } = await import("../../scripts/access-route-extractor.mjs");
  const dir = await mkdtemp(join(tmpdir(), "access-static-boundary-"));
  const file = join(dir, "plugin.ts");
  const declaration = (routes, helper = "") => `import { pluginRoute } from "emdash/plugin";
${helper}
const plugin = { routes: { ${routes} } };
export default plugin;`;
  try {
    await writeFile(file, declaration('private: guestRoute(handler)', 'function guestRoute(handler) { return pluginRoute({public:false, methods:["GET"], request:guestRequest, handler}); }'));
    const privateWrapper = extractCommerceRoutes(file);
    assert.equal(privateWrapper.routes[0].public, false);
    assert.deepEqual(privateWrapper.routes[0].methods, ["GET"]);
    await writeFile(file, declaration('unknown: guestRoute(handler)'));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    assert.equal(extractCommerceRoutes(file).unsupported.length, 1);
    const shopperHelper = 'function shopperRoute(methods, request, handler) { return pluginRoute({public:false, methods, request, cacheControl:"no-store", handler}); }';
    await writeFile(file, declaration('private: shopperRoute(["GET", "POST"], request, handler)', shopperHelper));
    const privateShopper = extractCommerceRoutes(file);
    assert.equal(privateShopper.routes[0].public, false);
    assert.deepEqual(privateShopper.routes[0].methods, ["GET", "POST"]);
    await writeFile(file, declaration('dynamic: shopperRoute(methods, request, handler)', shopperHelper));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    assert.match(extractCommerceRoutes(file).unsupported[0].diagnostic, /methods must be an array of string literals/);
    await writeFile(file, declaration('fixed: shopperRoute(["GET"], request, handler)', 'function shopperRoute(methods, request, handler) { return pluginRoute({public:true, methods:["POST"], request, cacheControl:"no-store", handler}); }'));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    assert.match(extractCommerceRoutes(file).unsupported[0].diagnostic, /shopperRoute methods must be its methods parameter/);
    await writeFile(file, declaration('unknown: shopperRoute(["GET"], request, handler)'));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    assert.equal(extractCommerceRoutes(file).unsupported.length, 1);
    const readHelper = 'const publicRead = (handler, headers) => pluginRoute({ public: true, methods: ["GET"], request: { body: "none" }, cacheControl: "no-store", handler });';
    await writeFile(file, declaration('read: publicRead(handler)', readHelper));
    assert.deepEqual(extractCommerceRoutes(file).routes.map(({ public: isPublic, methods }) => ({ isPublic, methods })), [{ isPublic: true, methods: ["GET"] }]);
    await writeFile(file, declaration('read: publicRead(handler)', readHelper.replace("cacheControl", "...spread, cacheControl")));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    await writeFile(file, declaration('read: publicRead(handler)', readHelper.replace(", handler })", ", handler: other })")));
    assert.match(extractCommerceRoutes(file).unsupported[0].diagnostic, /publicRead handler must be its handler parameter/);
    const postHelper = 'const privatePost = (permission, handler) => ({ public: false, permission, methods: ["POST"], handler });';
    await writeFile(file, declaration('admin: privatePost("content:edit_any", handler)', postHelper));
    assert.deepEqual(extractCommerceRoutes(file).routes.map(({ public: isPublic, methods }) => ({ isPublic, methods })), [{ isPublic: false, methods: ["POST"] }]);
    await writeFile(file, declaration('admin: privatePost("content:edit_any", handler)', postHelper.replace("public: false", "public: open")));
    assert.match(extractCommerceRoutes(file).unsupported[0].diagnostic, /public must be a literal boolean/);
    await writeFile(file, declaration('admin: privatePost("content:edit_any", handler)', 'let privatePost = (permission, handler) => ({ public: false, permission, methods: ["POST"], handler });'));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    await writeFile(file, declaration('same: pluginRoute({public:true, methods:["GET"]}), "same": {public:false, methods:["POST"]}'));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    assert.match(extractCommerceRoutes(file).unsupported[0].diagnostic, /duplicate route/);
    await writeFile(file, declaration('x: pluginRoute({public:true, methods:["GET"]})').replace('import { pluginRoute } from "emdash/plugin";', ''));
    assert.equal(extractCommerceRoutes(file).routes.length, 0);
    assert.match(extractCommerceRoutes(file).unsupported[0].diagnostic, /named import/);
    await writeFile(file, 'const plugin = { routes: { broken: ');
    assert.throws(() => extractCommerceRoutes(file), /malformed TypeScript/);
    await writeFile(file, declaration('') + '\nplugin.routes.admin = {};');
    assert.throws(() => extractCommerceRoutes(file), /top-level executable statement/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a commerce manifest is deployment authority only when it matches the installed artifact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "access-installed-manifest-"));
  try {
    const installed = join(dir, "installed");
    await writeInstalledCommerce(installed);
    const env = installedCommerceEnv(installed);
    const runtimeId = pairedCommerceRuntimeId(env);
    const manifestPath = join(installed, "route-manifest.json");
    const matched = await execFileAsync(process.execPath, [
      "scripts/verify-access-routes.mjs",
      `--commerce-manifest=${manifestPath}`,
      "--checkout=on",
      "--check",
    ], { cwd: root, encoding: "utf8", env });
    const ready = JSON.parse(matched.stdout);
    assert.equal(ready.authority.deploymentReady, true);
    assert.equal(ready.authority.kind, "installed-manifest");
    assert.equal(ready.authority.version, COMMERCE_VERSION);
    assert.equal(ready.authority.runtimeId, runtimeId);
    assert.deepEqual(ready.bypasses.map(({ path, methods }) => ({ path, methods })), [
      { path: `/_emdash/api/plugins/${runtimeId}/catalog/public`, methods: ["GET"] },
      { path: `/_emdash/api/plugins/${runtimeId}/checkout/guest/cart`, methods: ["POST"] },
    ]);
    assert.equal(ready.bypasses.some(({ path }) => path.includes("/admin")), false);

    const stalePath = join(dir, "stale.json");
    const stale = JSON.parse(await readFile(manifestPath, "utf8"));
    stale.artifact.version = "0.0.0";
    await writeFile(stalePath, JSON.stringify(stale));
    const emptyPath = join(dir, "empty.json");
    await writeFile(emptyPath, JSON.stringify({ routes: [] }));
    const unboundPath = join(dir, "unbound.json");
    await writeFile(unboundPath, JSON.stringify({
      routes: [{ path: `/_emdash/api/plugins/${runtimeId}/catalog`, public: true, method: "POST", surface: "registry" }],
    }));
    const digestDir = join(dir, "digest");
    await writeInstalledCommerce(digestDir, { sha256: "0".repeat(64) });
    for (const [label, args, pattern] of [
      ["stale", [`--commerce-manifest=${stalePath}`], /does not match the installed Commerce artifact/u],
      ["empty", [`--commerce-manifest=${emptyPath}`], /empty routes are not deployment authority/u],
      ["unbound", [`--commerce-manifest=${unboundPath}`], /no artifact identity/u],
      ["digest", [`--commerce-manifest=${join(digestDir, "route-manifest.json")}`], /digest does not match the installed backend/u],
    ]) {
      const preview = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", ...args, "--checkout=on"], {
        cwd: root,
        encoding: "utf8",
        env: label === "digest" ? installedCommerceEnv(digestDir) : env,
      });
      const policy = JSON.parse(preview.stdout);
      assert.equal(policy.authority.deploymentReady, false, label);
      assert.equal(policy.authority.kind, "unbound-manifest", label);
      assert.match(policy.authority.reason, pattern, label);
      await assert.rejects(
        execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", ...args, "--check"], {
          cwd: root,
          encoding: "utf8",
          env: label === "digest" ? installedCommerceEnv(digestDir) : env,
        }),
        (error) => pattern.test(`${error.stdout}\n${error.stderr}`),
        label,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("planAccessProbes unions bypass-derived admin probes with installed routes and pinned fallback", async () => {
  const { accessCheckFailures, planAccessProbes } = await import("../../scripts/lib/access-policy.mjs");
  const stableId = "r_gshdrqaldna3r7sn";
  const betaId = "r_fjzjvld3ssb4j63o";
  const stablePublic = `/_emdash/api/plugins/${stableId}/catalog/public`;
  const bypasses = [{ path: stablePublic, methods: ["GET"], surface: "registry" }];
  const installedRoutes = [{ path: `/_emdash/api/plugins/${betaId}/catalog/public`, methods: ["GET"] }, { path: `/_emdash/api/plugins/${betaId}/admin`, methods: ["GET"] }];
  const pinnedRoutes = [{ path: `/_emdash/api/plugins/${stableId}/admin`, methods: ["GET"] }, { path: `/_emdash/api/plugins/${betaId}/admin`, methods: ["GET"] }];
  const plan = planAccessProbes(bypasses, { installedRoutes, pinnedRoutes });
  const protectedPaths = plan.protected.map(({ path }) => path);
  assert.ok(protectedPaths.includes(`/_emdash/api/plugins/${stableId}/admin`), "stable per-plugin admin probe retained");
  assert.ok(protectedPaths.includes(`/_emdash/api/plugins/${betaId}/catalog/public`), "installed beta route probed");
  assert.ok(protectedPaths.includes(`/_emdash/api/plugins/${betaId}/admin`), "installed beta admin probed");
  assert.equal(new Set(protectedPaths).size, protectedPaths.length, "probes deduplicated");
  const wildcardObservations = [
    { path: "/_emdash/api/plugins/__probe__", kind: "protected", status: 302, location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" },
    { path: `/_emdash/api/plugins/${stableId}/admin`, kind: "protected", status: 200, location: null },
    { path: `/_emdash/api/plugins/${betaId}/catalog/public`, kind: "protected", status: 403, cfAccessDomain: "example.cloudflareaccess.com", location: null },
    { path: stablePublic, kind: "allowed", status: 200, location: null },
  ];
  const failures = accessCheckFailures(wildcardObservations);
  assert.ok(failures.some((message) => message.includes(`${stableId}/admin`)), "wildcard bypass on stable id caught");
});

test("checkout-off without installed routes falls back to pinned probes and fails closed when uncovered", async () => {
  const { accessCheckFailures, installedCommerceDiscovery, pinnedCommerceProbeRoutes, planAccessProbes } = await import("../../scripts/lib/access-policy.mjs");
  const emptyDir = await mkdtemp(join(tmpdir(), "access-missing-installed-"));
  try {
    const discovery = installedCommerceDiscovery(repo, { ...process.env, ACCESS_ROUTES_INSTALLED_ROOT: emptyDir });
    assert.deepEqual(discovery.routes, []);
    assert.equal(discovery.available, false);
    const pinned = pinnedCommerceProbeRoutes(repo, { ...process.env, ACCESS_ROUTES_INSTALLED_ROOT: emptyDir });
    assert.ok(pinned.length > 0, "pinned probes independently of installed artifacts");
    assert.ok(pinned.some(({ path }) => path.startsWith("/_emdash/api/plugins/r_fjzjvld3ssb4j63o/")), "pinned includes beta admin");
    assert.ok(pinned.some(({ path }) => path.startsWith("/_emdash/api/plugins/r_gshdrqaldna3r7sn/")), "pinned includes stable admin");
    const plan = planAccessProbes([], { installedRoutes: [], pinnedRoutes: pinned });
    assert.ok(plan.protected.some(({ path }) => path.includes("r_fjzjvld3ssb4j63o/admin")), "pinned plan probes beta");
    assert.ok(plan.protected.some(({ path }) => path.includes("r_gshdrqaldna3r7sn/admin")), "pinned plan probes stable");
    const leaked = accessCheckFailures(plan.protected.map(({ path }) => ({ path, kind: "protected", status: path.includes("__probe__") ? 302 : 200, location: path.includes("__probe__") ? "https://example.cloudflareaccess.com/cdn-cgi/access/login" : null })));
    assert.ok(leaked.length > 0, "wildcard bypass on pinned route caught when worker reached");
    assert.throws(() => planAccessProbes([], { installedRoutes: [], pinnedRoutes: [] }), /coverage cannot be established/u);
    assert.throws(() => planAccessProbes([], { installedRoutes: [], pinnedRoutes: [] }), /refusing to pass with only sentinel/u);
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test("administrative bypass entries are rejected before protected probes are computed", async () => {
  const { accessPolicyBypassProblem, accessPolicyEntryProtected, deriveBypasses, normalizeManifestRoutes, planAccessProbes } = await import("../../scripts/lib/access-policy.mjs");
  const betaAdmin = "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin";
  const pinnedRoutes = [{ path: betaAdmin, methods: ["GET"], public: false }];
  const administrative = [
    betaAdmin,
    `${betaAdmin}/orders`,
    "/_emdash/api/plugins/example-commerce/Admin",
    "/_emdash/admin",
    "/_emdash/admin/settings",
    "/_emdash/api/admin",
    "/_emdash/api/auth",
    "/_emdash/api/auth/me",
    "/_emdash/api/setup",
    "/_emdash/api/setup/dev-bypass",
    "/_emdash/api/schema/collections",
    "/_emdash/api/content/products",
    "/_emdash/api/settings/email",
    "/_emdash/api/plugins/__probe__",
    "/_emdash/api/plugins/r_fjzjvld3ssb4j63o",
    "/_emdash",
  ];
  for (const path of administrative) {
    assert.equal(accessPolicyEntryProtected(path), true, path);
    assert.match(accessPolicyBypassProblem({ path, methods: ["GET"] }, "https://verify-site.invalid") ?? "", /must not be an Access bypass/u, path);
    // Bare policy array, with no discovery context to rescue the plan.
    assert.throws(
      () => planAccessProbes([{ path, methods: ["GET"] }]),
      (error) => error.code === "ACCESS_POLICY_INVALID" && /must not be an Access bypass/u.test(error.message),
      path,
    );
    // The same entry beside the pinned probe it targets: rejected, never subtracted.
    assert.throws(
      () => planAccessProbes([{ path, methods: ["GET"] }], { pinnedRoutes }),
      /must not be an Access bypass/u,
      path,
    );
  }
  // A bypass may not redeclare an installed non-public route as public.
  assert.throws(
    () => planAccessProbes(
      [{ path: "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog", methods: ["GET"] }],
      { installedRoutes: [{ path: "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog", methods: ["POST"], public: false }] },
    ),
    /declared non-public/u,
  );
  // Manifest derivation refuses the same administrative routes as public.
  const derived = deriveBypasses(normalizeManifestRoutes({ routes: [
    { path: betaAdmin, public: true, method: "GET", surface: "registry" },
    { path: "/_emdash/api/auth/me", public: true, method: "GET", surface: "registry" },
    { path: "/_emdash/admin", public: true, method: "GET", surface: "hosted" },
    { path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/catalog/public", public: true, method: "GET", surface: "registry" },
  ] }, "commerce"), { checkout: "on" });
  assert.deepEqual(derived.bypasses.map(({ path }) => path), [
    "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/catalog/public",
  ]);
  assert.deepEqual(derived.invalid.map(({ route }) => route.path), [
    betaAdmin,
    "/_emdash/api/auth/me",
    "/_emdash/admin",
  ]);
  // Legitimate public storefront and plugin bypasses still pass, and the
  // pinned admin probe survives planning untouched.
  const legitimate = [
    { path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/catalog/public", methods: ["GET"], surface: "registry" },
    { path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/checkout/guest/cart", methods: ["POST"], surface: "registry" },
    { path: "/webhooks/stripe", methods: ["POST"], surface: "hosted", auth: "provider-signature" },
  ];
  for (const { path } of legitimate) assert.equal(accessPolicyEntryProtected(path), false, path);
  const plan = planAccessProbes(legitimate, { pinnedRoutes });
  assert.deepEqual(plan.allowed.map(({ path }) => path), legitimate.map(({ path }) => path));
  assert.ok(plan.protected.some(({ path }) => path === betaAdmin), "pinned admin probe retained");
  assert.equal(plan.allowed.some(({ path }) => path === betaAdmin), false);
});

const COMMERCE = "/_emdash/api/plugins/r_gshdrqaldna3r7sn/";
const PAYMENTS = "/_emdash/api/plugins/r_3brsc2on3bu673rn/";
const SHIP = "/_emdash/api/plugins/r_ehdlg5cxkb3ffqvr/";
const EMAIL = "/_emdash/api/plugins/r_u4r5iuhb2q7onxac/";

async function generatedPolicy(...args) {
  const { stdout } = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", ...args], { cwd: root, encoding: "utf8" });
  return args.some((arg) => arg.startsWith("--format=")) ? stdout : JSON.parse(stdout);
}

test("one command lists every plugin's public routes, and the media and search addresses, for template-store#348", async () => {
  const policy = await generatedPolicy("--checkout=on");
  assert.deepEqual(policy.conditional.map(({ surface, path, methods }) => [surface, path, methods.join()]), [
    ["ship", `${SHIP}store-proof`, "GET"],
    ["email", `${EMAIL}logo`, "GET"],
    ["emdash", "/_emdash/api/media/file/*", "GET"],
    ["emdash", "/_emdash/api/search", "GET"],
  ]);
  for (const { path, when } of policy.conditional) assert.ok(when, path);
  // The Payments the store runs declares routes, none of them public.
  assert.ok(policy.payments.routes.some(({ path }) => path === `${PAYMENTS}settlement/start`));
  assert.ok(policy.payments.routes.every((route) => route.public === false));
  // A path with no Access rule of its own takes the rule of the one above it, so no private route may sit under a bypass.
  const open = [...policy.bypasses, ...policy.conditional].map(({ path }) => path);
  for (const { routes } of [policy.commerce, policy.payments, policy.email, policy.ship]) {
    for (const route of routes) {
      if (route.public !== true) assert.equal(open.some((path) => route.path === path || route.path.startsWith(`${path}/`)), false, route.path);
    }
  }
  // Turning checkout off takes away the checkout ones only.
  const off = await generatedPolicy("--checkout=off");
  assert.deepEqual(off.bypasses, []);
  assert.deepEqual(off.conditional, policy.conditional);
  for (const format of ["markdown", "checklist"]) {
    const text = await generatedPolicy(`--format=${format}`);
    for (const path of open) assert.ok(text.includes(path), `${format} lists ${path}`);
  }
});

test("the media and search addresses are ones EmDash answers signed out, and the ones the storefront uses", async () => {
  const auth = await readFile(join(repo, "node_modules/emdash/src/astro/middleware/auth.ts"), "utf8");
  const list = (name, end) => auth.slice(auth.indexOf(`const ${name} = `), auth.indexOf(end, auth.indexOf(`const ${name} = `)));
  assert.ok(list("PUBLIC_API_PREFIXES", "];").includes('"/_emdash/api/media/file/"'));
  assert.ok(list("PUBLIC_API_EXACT", "]);").includes('"/_emdash/api/search",'));
  const liveSearch = await readFile(join(repo, "node_modules/emdash/src/components/LiveSearch.astro"), "utf8");
  assert.match(liveSearch, /suggestMode\s*\? "\/_emdash\/api\/search\/suggest"\s*: "\/_emdash\/api\/search"/u);
  // The store's dropdown doesn't turn suggest mode on, so it needs only /_emdash/api/search.
  const searchPage = await readFile(join(repo, "starter/src/pages/search.astro"), "utf8");
  assert.match(searchPage, /<LiveSearch\b/u);
  assert.equal(/<LiveSearch\b[^>]*\ssuggest(?:Mode)?[\s=/>]/u.test(searchPage), false);
});

test("starter/docs/DEPLOY.md lists exactly the generated bypasses, and older releases' as those releases declare them", async () => {
  const docs = await readFile(join(repo, "starter/docs/DEPLOY.md"), "utf8");
  const rows = (heading) => {
    const section = docs.slice(docs.indexOf(heading) + heading.length).split(/^#{2,3} /mu)[0];
    return [...section.matchAll(/^\| [^|]+ \| `([A-Z]+)` \| `([^`]+)` \|/gmu)].map(([, method, path]) => `${method} ${path}`).sort();
  };
  const facts = (routes) => routes.map(({ methods, path }) => `${methods.join()} ${path}`).sort();
  const policy = await generatedPolicy("--checkout=on");
  assert.deepEqual(rows("### For checkout"), facts(policy.bypasses));
  assert.deepEqual(rows("### For a feature you use"), facts(policy.conditional));

  // The playground still runs those older releases, packed from their tags.
  const olderPublic = async (name) => JSON.parse(await readFile(join(repo, `.artifacts/playground-plugins/${name}/package/manifest.json`), "utf8"));
  const commerce = await olderPublic("commerce");
  const payments = await olderPublic("payments");
  assert.match(commerce.version, /^0\.9\./u);
  assert.match(payments.version, /^0\.6\./u);
  const now = new Set(policy.commerce.routes.filter((route) => route.public).map(({ path }) => path));
  assert.deepEqual(rows("### DinkusKit Payments, and older releases"), facts([
    ...commerce.routes.filter((route) => route.public).map((route) => ({ ...route, path: COMMERCE + route.name })).filter(({ path }) => !now.has(path)),
    ...payments.routes.filter((route) => route.public).map((route) => ({ ...route, path: PAYMENTS + route.name })),
  ]));
});

test("an older Payments' store-proof is allowed as exactly one read-only route", async () => {
  const { bypassProblem } = await import("../../scripts/lib/access-policy.mjs");
  const route = (change = {}) => ({ source: "payments", surface: "registry", path: `${PAYMENTS}store-proof`, methods: ["GET"], auth: null, ...change });
  assert.equal(bypassProblem(route()), null);
  assert.equal(bypassProblem(route({ path: "/_emdash/api/plugins/dinkus-payments/store-proof" })), null);
  for (const change of [
    { methods: ["POST"] }, { methods: ["GET", "POST"] }, { path: `${PAYMENTS}settlement/start` },
    { path: `${PAYMENTS}store-proof/extra` }, { path: `${PAYMENTS}settlement/store-proof` },
  ]) assert.equal(bypassProblem(route(change)), "public Payments route must declare auth exactly as provider-signature", JSON.stringify(change));
  assert.equal(bypassProblem(route({ path: `${SHIP}store-proof` })), "Payments registry route must belong to dinkus-payments");
  assert.match(bypassProblem(route({ path: `${PAYMENTS}*` })), /exact literal path/u);
});

test("Ship's routes come only from the pinned release", async () => {
  const { readRegistryShip } = await import("../../scripts/lib/access-policy.mjs");
  const dir = await mkdtemp(join(tmpdir(), "access-routes-ship-"));
  try {
    const pack = async (commit) => {
      await mkdir(join(dir, ".artifacts/playground-plugins/ship/package"), { recursive: true });
      await writeFile(join(dir, ".artifacts/playground-plugins/ship/source.json"), JSON.stringify({ commit }));
      await writeFile(join(dir, ".artifacts/playground-plugins/ship/package/manifest.json"), JSON.stringify({ version: "9.9.9", routes: [
        { name: "admin", methods: ["POST"], public: false }, { name: "store-proof", methods: ["GET"], public: true },
      ] }));
    };
    await writeFile(join(dir, "package.json"), JSON.stringify({ dinkuskit: { playgroundPlugins: { ship: { commit: "pinned" } } } }));
    assert.equal(readRegistryShip(dir), null);
    await pack("another");
    assert.equal(readRegistryShip(dir), null);
    await pack("pinned");
    const ship = readRegistryShip(dir);
    assert.equal(ship.version, "9.9.9");
    assert.deepEqual(ship.routes.map((route) => [route.path, route.public]), [[`${SHIP}admin`, false], [`${SHIP}store-proof`, true]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
