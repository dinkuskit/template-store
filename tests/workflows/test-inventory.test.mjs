import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import test from "node:test";

import { discoverSpecs } from "../../scripts/e2e-shards.mjs";
import vitestConfig from "../../vitest.config.ts";

const root = resolve(import.meta.dirname, "../..");
const rel = (path) => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);

const EXPECTED_PAIRED_SPECS = [
  "tests/paired/abandoned-cart-email.spec.ts",
  "tests/paired/catalog-card-availability.spec.ts",
  "tests/paired/category-membership.spec.ts",
  "tests/paired/product-on-sale.spec.ts",
  "tests/paired/simple-digital-cart.spec.ts",
  "tests/paired/variant-cart.spec.ts",
  "tests/paired/variant-link.spec.ts",
];

test("every repository test or spec belongs to an explicit CI or documented paired tier", () => {
  const vitestProjects = vitestConfig.test.projects.map(({ test: project }) => project);
  const workflowFiles = new Set(globSync("tests/workflows/*.test.mjs").map(rel));
  const e2eFiles = new Set(discoverSpecs(resolve(root, "tests/e2e")).map((name) => `tests/e2e/${name}.spec.ts`));
  const hostFiles = new Set(globSync("tests/host-checkout/*.spec.ts").map(rel));
  const pairedFiles = new Set(globSync("tests/paired/*.spec.ts").map(rel));
  const disk = new Set([
    ...globSync("tests/**/*.{test,spec}.{ts,mjs}"),
    ...globSync("packages/**/tests/**/*.{test,spec}.{ts,mjs}"),
  ].map(rel));

  for (const file of disk) {
    const vitestOwners = vitestProjects
      .filter(({ include, exclude }) => include.some((p) => matchesGlob(file, p)) && !exclude?.some((p) => matchesGlob(file, p)))
      .map(({ name }) => `vitest:${name}`);
    const otherOwners = [];
    if (workflowFiles.has(file)) otherOwners.push("node:workflows");
    if (e2eFiles.has(file)) otherOwners.push("playwright:e2e");
    if (hostFiles.has(file)) otherOwners.push("playwright:host-checkout");
    if (pairedFiles.has(file)) otherOwners.push("playwright:paired");

    const owners = [...vitestOwners, ...otherOwners];
    assert.equal(owners.length, 1, `expected exactly one runner tier for ${file}, got [${owners.join(", ")}]`);
  }

  assert.deepEqual([...pairedFiles].sort(), EXPECTED_PAIRED_SPECS);
  const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.equal(packageJson.scripts["verify:paired-product-on-sale"], "node scripts/verify-paired-product-on-sale.mjs");
});
