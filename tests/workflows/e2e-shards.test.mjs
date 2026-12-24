import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { browserLanes } from "../../scripts/e2e-lanes.mjs";
import { buildOfflineE2EEnvironment, disposableDirectory } from "../../scripts/lib/offline-e2e-environment.mjs";
import {
  DEFAULT_SPEC_DURATION,
  SHARDS,
  SHIPPING_SERVER_SPECS,
  SPEC_DURATIONS,
  discoverSpecs,
  getShardFilters,
  planShards,
  runCli,
  validateManifest,
} from "../../scripts/e2e-shards.mjs";
import {
  planE2EServers,
  planE2EServersFromArgv,
} from "../../scripts/lib/e2e-server-plan.mjs";

test("LPT shard plan is non-empty, co-locates shipping specs, drops retired spec, and keeps max/mean <= 1.15", () => {
  const onDisk = discoverSpecs();
  assert.ok(!onDisk.includes("home-opener-section"), "retired home-opener-section spec must stay deleted");
  const plan = planShards(onDisk);

  assert.equal(plan.shards.length, SHARDS);
  for (const bucket of plan.shards) {
    assert.ok(bucket.specs.length > 0, `shard ${bucket.shard} must be non-empty`);
    assert.ok(bucket.totalWeight > 0, `shard ${bucket.shard} must have positive weight`);
  }
  assert.ok(plan.maxToMeanRatio <= 1.15, `expected max/mean <= 1.15, got ${plan.maxToMeanRatio.toFixed(3)}`);
  assert.ok(plan.specOnlyRatio <= 1.15, `expected spec-only max/mean <= 1.15, got ${plan.specOnlyRatio.toFixed(3)}`);

  // Both shipping-server specs land in the same shard so 3 of 4 shards skip booting the shipping server.
  const shippingShards = plan.shards.filter((bucket) =>
    bucket.specs.some((spec) => SHIPPING_SERVER_SPECS.has(spec)),
  );
  assert.equal(shippingShards.length, 1, "all shipping-server specs should be co-located in one shard");

  // Determinism check: calling planShards with reversed input produces the exact same plan.
  const reversed = planShards([...onDisk].reverse());
  assert.deepEqual(
    plan.shards.map((b) => b.specs),
    reversed.shards.map((b) => b.specs),
  );
});

test("two local lanes cover every spec once with separate servers, stores and cleanup paths", () => {
  const specs = discoverSpecs();
  const plan = planShards(specs, { shards: 2 });
  assert.ok(plan.maxToMeanRatio <= 1.15);
  const lanes = browserLanes();
  assert.equal(lanes.length, 2);
  const ports = new Set();
  const paths = new Set();
  const selected = [];
  const reserve = (set, value) => {
    assert.ok(value && !set.has(value), `missing or reused lane resource: ${value}`);
    set.add(value);
  };
  for (const [index, { args, env }] of lanes.entries()) {
    const filters = getShardFilters(plan, index + 1);
    assert.deepEqual(args, [`--output=test-results/playwright-lane-${index + 1}`, ...filters]);
    reserve(paths, args[0]);
    selected.push(...specs.filter((spec) => filters.some((pattern) => new RegExp(pattern, "u").test(`tests/e2e/${spec}.spec.ts`))));
    for (const key of ["DINKUS_E2E_PORT", "DINKUS_SHIPPING_E2E_PORT", "DINKUS_BUILT_FALLBACK_PREP_PORT", "DINKUS_BUILT_FALLBACK_PORT"]) {
      reserve(ports, env[key]);
    }
    reserve(paths, disposableDirectory(".artifacts/built-unknown-fallback", env.DINKUS_BUILT_FALLBACK_DIR));
    for (const [profile, prefix] of [["proof", "DINKUS_E2E"], ["shipping", "DINKUS_SHIPPING_E2E"]]) {
      const relativeDir = env[`${prefix}_ARTIFACT_DIR`];
      reserve(paths, relativeDir);
      const child = buildOfflineE2EEnvironment({}, {
        root: process.cwd(), profile, port: env[`${prefix}_PORT`], relativeDir,
      }, () => "/commerce", () => null);
      assert.equal(child.DINKUS_TEMPLATE_DB_URL, `file:./${relativeDir}/content.db`);
      assert.equal(child.DINKUS_TEMPLATE_UPLOADS_DIR, `./${relativeDir}/uploads`);
    }
  }
  assert.deepEqual(selected.sort(), [...specs].sort());
  assert.equal(lanes.filter(({ args }) => planE2EServers(args).shipping).length, 1);
  assert.equal(browserLanes(["--project=shipping-chromium-desktop"]).length, 1);
  for (const path of ["", ".artifacts", ".artifacts/e2e-shipping", ".artifacts/e2e-lane-1/..", "/tmp"]) {
    assert.throws(() => disposableDirectory(".artifacts/e2e", path), /Invalid disposable directory/u);
  }
});

test("--check fails loudly on an unknown/unweighted spec on disk or a deleted spec in the manifest", () => {
  const onDisk = discoverSpecs();
  assert.doesNotThrow(() => validateManifest(onDisk));

  const tempDir = mkdtempSync(join(tmpdir(), "e2e-shards-test-"));
  try {
    for (const spec of onDisk) {
      writeFileSync(join(tempDir, `${spec}.spec.ts`), "");
    }
    // 1. Unknown spec added on disk -> --check fails, while shard scheduling still includes it.
    writeFileSync(join(tempDir, "brand-new-unweighted.spec.ts"), "");
    assert.throws(
      () => runCli(["--check"], { testDir: tempDir }),
      /missing from timing manifest.*brand-new-unweighted\.spec\.ts/u,
    );
    const scheduled = [];
    for (let shard = 1; shard <= SHARDS; shard += 1) {
      const result = runCli([String(shard)], { testDir: tempDir });
      assert.equal(result.exitCode, 0);
      scheduled.push(...result.stdout.trim().split("\n"));
    }
    assert.ok(
      scheduled.includes("tests/e2e/brand-new-unweighted\\.spec\\.ts$"),
      "unknown spec must still be scheduled with default duration",
    );
    const withUnknown = planShards([...onDisk, "brand-new-unweighted"]);
    const baseTotal = planShards(onDisk).shards.reduce((sum, b) => sum + b.specWeight, 0);
    const unknownTotal = withUnknown.shards.reduce((sum, b) => sum + b.specWeight, 0);
    assert.equal(unknownTotal - baseTotal, DEFAULT_SPEC_DURATION);

    // 2. Deleted spec in manifest -> --check fails loudly.
    const extraManifest = { ...SPEC_DURATIONS, "deleted-ghost-spec": 20 };
    assert.throws(
      () => validateManifest(onDisk, extraManifest),
      /deleted\/nonexistent spec\(s\).*deleted-ghost-spec\.spec\.ts/u,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("empty shard selection fails closed instead of emitting an empty filter", () => {
  const sparsePlan = planShards(["guest-cart", "order-lookup"], { shards: 4 });
  assert.doesNotThrow(() => getShardFilters(sparsePlan, 1));
  assert.doesNotThrow(() => getShardFilters(sparsePlan, 2));
  assert.throws(
    () => getShardFilters(sparsePlan, 3),
    /resolved to 0 specs; refusing to emit an empty Playwright filter/u,
  );
  assert.throws(
    () => getShardFilters(sparsePlan, 4),
    /resolved to 0 specs; refusing to emit an empty Playwright filter/u,
  );

  const tempDir = mkdtempSync(join(tmpdir(), "e2e-shards-empty-"));
  try {
    writeFileSync(join(tempDir, "guest-cart.spec.ts"), "");
    assert.throws(
      () => runCli(["2"], { testDir: tempDir, durations: { "guest-cart": 115 } }),
      /resolved to 0 specs/u,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("e2e-server-plan selects proof and shipping servers from CLI args", () => {
  // Unfiltered full run: both servers.
  assert.deepEqual(planE2EServers([]), { proof: true, shipping: true });

  // Single non-shipping spec: proof only.
  assert.deepEqual(planE2EServers(["tests/e2e/guest-cart.spec.ts"]), { proof: true, shipping: false });

  // site-visibility runs on both proof and shipping projects when unfiltered by project.
  assert.deepEqual(planE2EServers(["tests/e2e/site-visibility.spec.ts"]), { proof: true, shipping: true });

  // shipping-storefront-profile runs only on shipping projects.
  assert.deepEqual(planE2EServers(["tests/e2e/shipping-storefront-profile.spec.ts"]), { proof: false, shipping: true });

  // Explicit desktop project with non-shipping spec: proof only.
  assert.deepEqual(
    planE2EServers(["tests/e2e/guest-cart.spec.ts", "--project=chromium-desktop"]),
    { proof: true, shipping: false },
  );

  // Explicit desktop project with site-visibility: proof only (shipping projects excluded).
  assert.deepEqual(
    planE2EServers(["tests/e2e/site-visibility.spec.ts", "--project", "chromium-desktop"]),
    { proof: true, shipping: false },
  );

  // Explicit shipping project: fail-closed shipping=true, proof skipped when no proof project requested.
  assert.deepEqual(
    planE2EServers(["--project=shipping-chromium-desktop"]),
    { proof: false, shipping: true },
  );
  assert.deepEqual(
    planE2EServers(["--project=shipping-chromium-desktop", "tests/e2e/guest-cart.spec.ts"]),
    { proof: false, shipping: true },
  );

  // Variadic `--project a b` consumes all consecutive project names until the next flag or `--`.
  assert.deepEqual(
    planE2EServers(["--project", "chromium-desktop", "shipping-chromium-desktop"]),
    { proof: true, shipping: true },
  );
  assert.deepEqual(
    planE2EServers([
      "--project",
      "chromium-desktop",
      "shipping-chromium-desktop",
      "--",
      "tests/e2e/shipping-storefront-profile.spec.ts",
    ]),
    { proof: false, shipping: true },
  );
  assert.deepEqual(
    planE2EServers([
      "--project",
      "chromium-desktop",
      "shipping-chromium-desktop",
      "--",
      "tests/e2e/guest-cart.spec.ts",
    ]),
    { proof: true, shipping: false },
  );

  // Wildcard project selectors resolve against configured projects instead of literal prefixes.
  assert.deepEqual(
    planE2EServers(["--project=*chromium-desktop"]),
    { proof: true, shipping: true },
  );
  assert.deepEqual(
    planE2EServers(["--project=*chromium-desktop", "tests/e2e/site-visibility.spec.ts"]),
    { proof: true, shipping: true },
  );
  assert.deepEqual(
    planE2EServers(["--project=*chromium-desktop", "tests/e2e/guest-cart.spec.ts"]),
    { proof: true, shipping: false },
  );
  assert.deepEqual(
    planE2EServers(["--project=shipping-*"]),
    { proof: false, shipping: true },
  );
  assert.deepEqual(
    planE2EServers(["--project=unknown-project"]),
    { proof: true, shipping: true },
  );

  // Absolute spec paths match shipping specs (and keep guest-cart proof-only).
  const fakeCwd = "/workspace/template-store";
  assert.deepEqual(
    planE2EServers([`${fakeCwd}/tests/e2e/shipping-storefront-profile.spec.ts`], { cwd: fakeCwd }),
    { proof: false, shipping: true },
  );
  assert.deepEqual(
    planE2EServers([`${fakeCwd}/tests/e2e/site-visibility.spec.ts`], { cwd: fakeCwd }),
    { proof: true, shipping: true },
  );
  assert.deepEqual(
    planE2EServers([`${fakeCwd}/tests/e2e/guest-cart.spec.ts`], { cwd: fakeCwd }),
    { proof: true, shipping: false },
  );
  assert.deepEqual(
    planE2EServers([`${fakeCwd}/tests/e2e/shipping-storefront-profile.spec.ts:12`], { cwd: fakeCwd }),
    { proof: false, shipping: true },
  );
  assert.deepEqual(
    planE2EServers(["./tests/e2e/shipping-storefront-profile.spec.ts"], { cwd: fakeCwd }),
    { proof: false, shipping: true },
  );

  // Sharded regex args matching site-visibility: needs both servers.
  assert.deepEqual(
    planE2EServers(["tests/e2e/site-visibility\\.spec\\.ts$", "tests/e2e/order-lookup\\.spec\\.ts$"]),
    { proof: true, shipping: true },
  );

  // Sharded regex args without shipping specs: skips shipping server.
  assert.deepEqual(
    planE2EServers(["tests/e2e/guest-cart\\.spec\\.ts$", "tests/e2e/store-shell-controls\\.spec\\.ts$"]),
    { proof: true, shipping: false },
  );

  // Value-taking flags (like --reporter line or -g shipping) are not mistaken for spec args.
  assert.deepEqual(
    planE2EServers(["--reporter", "line", "-g", "shipping", "tests/e2e/guest-cart.spec.ts"]),
    { proof: true, shipping: false },
  );

  // From full process.argv: extracts args after `test`, and fails closed if `test` is absent.
  assert.deepEqual(
    planE2EServersFromArgv(["node", "/bin/playwright", "test", "tests/e2e/guest-cart.spec.ts"]),
    { proof: true, shipping: false },
  );
  assert.deepEqual(
    planE2EServersFromArgv(["node", "/bin/playwright", "test", "tests/e2e/site-visibility\\.spec\\.ts$"]),
    { proof: true, shipping: true },
  );
  assert.deepEqual(
    planE2EServersFromArgv(["node", "/bin/playwright", "show-report"]),
    { proof: true, shipping: true },
  );
});
