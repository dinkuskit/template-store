#!/usr/bin/env node
// Splits the browser tests into the CI shards that run side by side. Each shard
// runs its spec files at every size (desktop, phone and the shipping store), on
// its own runner with its own disposable stores.
//
// Deterministic Longest-Processing-Time-First (LPT) scheduling grounded in main
// CI run 51426332205 (desktop + mobile combined seconds). Specs that require the
// shipping store server (see SHIPPING_SPEC_PATHS) are
// co-located into one shard when balance allows, saving a second Astro dev
// server boot in the other three shards.
//
//   node scripts/e2e-shards.mjs <shard>   one Playwright file filter per line
//   node scripts/e2e-shards.mjs --check   manifest validation + shard balance
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { SHIPPING_SPEC_PATHS } from "./lib/e2e-server-plan.mjs";

export const SHARDS = 4;
export const DEFAULT_SPEC_DURATION = 45;
export const SHIPPING_SERVER_BOOT_PENALTY = 15;
export const SHIPPING_SERVER_SPECS = new Set(
  SHIPPING_SPEC_PATHS.map((path) => path.slice("tests/e2e/".length, -".spec.ts".length)),
);

// Measured per-spec durations (desktop + mobile combined seconds) from main CI run 51426332205.
export const SPEC_DURATIONS = Object.freeze({
  "guest-cart": 115,
  "commerce-catalog": 108,
  "upstream-blocks": 103,
  "native-edit": DEFAULT_SPEC_DURATION, // Start with the default pending first CI timings.
  "egress-guard": 45,
  "review-form": 89,
  "admin-product-categories": 74,
  "unmanaged-product-sellability": 62,
  "shipping-storefront-profile": 57,
  "store-shell-controls": 51,
  "site-visibility": 40,
  "checkout-confirm-polling": 34,
  "checkout-coupon-unavailable": 34,
  "product-reviews": 33,
  "structured-data-policy-feed": 33,
  "built-unknown-fallback": 30,
  "order-lookup": 14,
  "merch-catalog": 13,
  "search-page-controls": 13,
  "store-header-nav": 12,
  "managed-product-availability": 10,
  "product-page-content": 9,
  "initial-variant-sellability": 6,
  "product-pages": 6,
  "review-pagination": 5,
  "home-site-title": 4,
  "policy-publication": 4,
  "store-footer-contrast": 4,
  "cms-pages-and-redirects": 3,
  "product-stock-status": 2,
  "agent-catalog-feed": 1,
  "sitemap-visibility": 5,
});

export function discoverSpecs(testDir = resolve(import.meta.dirname, "..", "tests", "e2e")) {
  return readdirSync(testDir)
    .filter((name) => name.endsWith(".spec.ts"))
    .map((name) => name.slice(0, -".spec.ts".length))
    .sort((a, b) => a.localeCompare(b, "en"));
}

export function validateManifest(specs, durations = SPEC_DURATIONS) {
  const specSet = new Set(specs);
  const missingFromManifest = specs
    .filter((spec) => !Object.hasOwn(durations, spec))
    .sort((a, b) => a.localeCompare(b, "en"));
  const missingFromDisk = Object.keys(durations)
    .filter((spec) => !specSet.has(spec))
    .sort((a, b) => a.localeCompare(b, "en"));
  const invalidWeights = Object.entries(durations)
    .filter(([, weight]) => typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0)
    .map(([spec]) => spec)
    .sort((a, b) => a.localeCompare(b, "en"));

  const errors = [];
  if (missingFromManifest.length > 0) {
    errors.push(
      `spec(s) on disk missing from timing manifest: ${missingFromManifest.map((s) => `${s}.spec.ts`).join(", ")}`,
    );
  }
  if (missingFromDisk.length > 0) {
    errors.push(
      `timing manifest lists deleted/nonexistent spec(s): ${missingFromDisk.map((s) => `${s}.spec.ts`).join(", ")}`,
    );
  }
  if (invalidWeights.length > 0) {
    errors.push(
      `timing manifest has non-positive weight(s) for: ${invalidWeights.join(", ")}`,
    );
  }
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
}

export function planShards(specs, options = {}) {
  const {
    shards = SHARDS,
    durations = SPEC_DURATIONS,
    defaultDuration = DEFAULT_SPEC_DURATION,
    shippingSpecs = SHIPPING_SERVER_SPECS,
    shippingBootPenalty = SHIPPING_SERVER_BOOT_PENALTY,
  } = options;

  if (!Number.isInteger(shards) || shards < 1) {
    throw new Error(`shards must be a positive integer (received ${shards})`);
  }

  const uniqueSpecs = [...new Set(specs)].sort((a, b) => a.localeCompare(b, "en"));
  const weightOf = (spec) => (Object.hasOwn(durations, spec) ? durations[spec] : defaultDuration);

  const shippingList = uniqueSpecs
    .filter((spec) => shippingSpecs.has(spec))
    .sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b, "en"));
  const otherList = uniqueSpecs.filter((spec) => !shippingSpecs.has(spec));

  // Co-locate shipping-server specs into one shard whenever enough non-shipping specs exist
  // to populate the remaining shards, avoiding a second Astro dev server boot in 3 of 4 shards.
  const colocateShipping = shippingList.length >= 2 && otherList.length >= shards - 1;
  const items = [];

  if (colocateShipping) {
    const shippingWeight = shippingList.reduce((sum, spec) => sum + weightOf(spec), 0);
    items.push({
      specs: shippingList,
      specWeight: shippingWeight,
      bootPenalty: shippingBootPenalty,
      totalWeight: shippingWeight + shippingBootPenalty,
      sortKey: shippingList[0],
    });
    for (const spec of otherList) {
      const weight = weightOf(spec);
      items.push({
        specs: [spec],
        specWeight: weight,
        bootPenalty: 0,
        totalWeight: weight,
        sortKey: spec,
      });
    }
  } else {
    for (const spec of uniqueSpecs) {
      const weight = weightOf(spec);
      const penalty = shippingSpecs.has(spec) ? shippingBootPenalty : 0;
      items.push({
        specs: [spec],
        specWeight: weight,
        bootPenalty: penalty,
        totalWeight: weight + penalty,
        sortKey: spec,
      });
    }
  }

  items.sort((a, b) => b.totalWeight - a.totalWeight || a.sortKey.localeCompare(b.sortKey, "en"));

  const buckets = Array.from({ length: shards }, (_, index) => ({
    shard: index + 1,
    specs: [],
    specWeight: 0,
    bootPenalty: 0,
    totalWeight: 0,
    needsShippingServer: false,
  }));

  for (const item of items) {
    let target = buckets[0];
    for (let index = 1; index < buckets.length; index += 1) {
      if (buckets[index].totalWeight < target.totalWeight) {
        target = buckets[index];
      }
    }
    target.specs.push(...item.specs);
    target.specWeight += item.specWeight;
    if (item.bootPenalty > 0 && !target.needsShippingServer) {
      target.needsShippingServer = true;
      target.bootPenalty = item.bootPenalty;
      target.totalWeight += item.bootPenalty;
    }
    target.totalWeight += item.specWeight;
  }

  const totalWeight = buckets.reduce((sum, bucket) => sum + bucket.totalWeight, 0);
  const meanWeight = totalWeight / shards;
  const maxWeight = Math.max(...buckets.map((bucket) => bucket.totalWeight));
  const maxToMeanRatio = meanWeight > 0 ? maxWeight / meanWeight : 0;

  const totalSpecWeight = buckets.reduce((sum, bucket) => sum + bucket.specWeight, 0);
  const specOnlyMean = totalSpecWeight / shards;
  const specOnlyMax = Math.max(...buckets.map((bucket) => bucket.specWeight));
  const specOnlyRatio = specOnlyMean > 0 ? specOnlyMax / specOnlyMean : 0;

  return {
    shards: buckets,
    totalWeight,
    meanWeight,
    maxWeight,
    maxToMeanRatio,
    specOnlyMean,
    specOnlyMax,
    specOnlyRatio,
  };
}

export function getShardFilters(plan, shardNumber) {
  if (!Number.isInteger(shardNumber) || shardNumber < 1 || shardNumber > plan.shards.length) {
    throw new Error(`shard must be an integer between 1 and ${plan.shards.length}`);
  }
  const bucket = plan.shards[shardNumber - 1];
  if (!bucket || bucket.specs.length === 0) {
    throw new Error(
      `shard ${shardNumber}/${plan.shards.length} resolved to 0 specs; refusing to emit an empty Playwright filter`,
    );
  }
  // Playwright reads each argument as a regular expression over the spec path, so
  // anchor it: one name must not also select a longer name that starts with it.
  return bucket.specs.map((file) => `tests/e2e/${file}\\.spec\\.ts$`);
}

export function formatCheckReport(plan) {
  const shardCount = plan.shards.length;
  const lines = plan.shards.map((bucket) => {
    const weightSummary = bucket.bootPenalty > 0
      ? `${bucket.specWeight}s + ${bucket.bootPenalty}s shipping = ${bucket.totalWeight}s`
      : `${bucket.totalWeight}s`;
    return `${bucket.shard}/${shardCount} (${weightSummary}): ${bucket.specs.join(", ")}`;
  });
  lines.push(
    `balance: mean=${plan.meanWeight.toFixed(1)}s max=${plan.maxWeight}s max/mean=${plan.maxToMeanRatio.toFixed(3)} (spec-only mean=${plan.specOnlyMean.toFixed(1)}s max=${plan.specOnlyMax}s max/mean=${plan.specOnlyRatio.toFixed(3)})`,
  );
  return lines.join("\n");
}

export function runCli(args = process.argv.slice(2), options = {}) {
  const {
    testDir = resolve(import.meta.dirname, "..", "tests", "e2e"),
    durations = SPEC_DURATIONS,
    shards = SHARDS,
  } = options;
  const specs = discoverSpecs(testDir);
  const arg = args[0];

  if (arg === "--check") {
    validateManifest(specs, durations);
    const plan = planShards(specs, { shards, durations });
    for (const bucket of plan.shards) {
      if (bucket.specs.length === 0) {
        throw new Error(`shard ${bucket.shard}/${shards} resolved to 0 specs`);
      }
    }
    return { exitCode: 0, stdout: `${formatCheckReport(plan)}\n` };
  }

  const shard = Number(arg);
  if (!/^[1-9][0-9]*$/u.test(arg ?? "") || shard > shards) {
    return {
      exitCode: 2,
      stderr: `usage: node scripts/e2e-shards.mjs <1-${shards}> | --check\n`,
    };
  }

  const plan = planShards(specs, { shards, durations });
  const filters = getShardFilters(plan, shard);
  return { exitCode: 0, stdout: `${filters.join("\n")}\n` };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  try {
    const result = runCli(process.argv.slice(2));
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.exitCode);
  } catch (error) {
    console.error(`e2e-shards: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
