import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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

const shardsScript = new URL("../../scripts/e2e-shards.mjs", import.meta.url).pathname;

test("shards 1..4 partition all tests/e2e/*.spec.ts files with zero duplicates and zero gaps", () => {
  const onDisk = discoverSpecs();
  assert.ok(onDisk.length > 0);
  assert.ok(!onDisk.includes("home-opener-section"), "retired home-opener-section spec must stay deleted");

  const seen = [];
  for (let shard = 1; shard <= SHARDS; shard += 1) {
    const output = execFileSync(process.execPath, [shardsScript, String(shard)], { encoding: "utf8" }).trim();
    assert.ok(output.length > 0, `shard ${shard} must not be empty`);
    const filters = output.split("\n");
    for (const filter of filters) {
      const match = filter.match(/^tests\/e2e\/([a-z0-9-]+)\\\.spec\\\.ts\$$/u);
      assert.ok(match, `unexpected filter format: ${filter}`);
      seen.push(match[1]);
    }
  }

  assert.equal(seen.length, new Set(seen).size, "no spec may appear in multiple shards");
  assert.deepEqual([...seen].sort(), [...onDisk].sort(), "union of shards must equal specs on disk");
});

test("LPT shard plan is non-empty, co-locates shipping specs, and keeps max/mean <= 1.15", () => {
  const onDisk = discoverSpecs();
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
