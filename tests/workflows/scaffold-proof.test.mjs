import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { BEFORE_THE_SPLIT, BUDGETS, currentBudget, overBudget } from "../../scripts/lib/starter-budget.mjs";
import { lockfileGaps, readLockfile } from "../../scripts/scaffold-proof.mjs";

const repository = resolve(import.meta.dirname, "../..");
const read = (path) => readFileSync(resolve(repository, path), "utf8");
const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@dinkuskit/host':
        specifier: ^0.1.0
        version: 0.1.0(emdash@1.8.0)
      emdash:
        specifier: 1.8.0
        version: 1.8.0
    devDependencies:
      wrangler:
        specifier: 4.145.0
        version: 4.145.0

packages:

  '@dinkuskit/host@0.1.0':
    resolution: {integrity: sha512-a}

  emdash@1.8.0:
    resolution: {integrity: sha512-b}

snapshots:

  other@1.0.0: {}
`;
const PACKAGE = { dependencies: { "@dinkuskit/host": "^0.1.0", emdash: "1.8.0" }, devDependencies: { wrangler: "4.145.0" } };

test("the budget is tight, far below what a store was, and grows only by a new line with a reason", () => {
  // The first line stays as it was agreed. A larger budget is a line after it.
  assert.deepEqual({ ...BUDGETS[0], why: undefined }, { fileCount: 200, unpackedBytes: 1_975_000, why: undefined });
  assert.equal(currentBudget(), BUDGETS.at(-1));
  const budget = currentBudget();
  assert.ok(budget.fileCount < BEFORE_THE_SPLIT.fileCount && budget.unpackedBytes < BEFORE_THE_SPLIT.unpackedBytes);
  assert.throws(() => currentBudget([...BUDGETS, { fileCount: 300, unpackedBytes: 3_000_000 }]), /why/u);
  assert.throws(() => currentBudget([...BUDGETS, { fileCount: 300, unpackedBytes: 3_000_000, why: "bigger" }]), /why/u);
  assert.deepEqual(overBudget(budget), []);
  assert.match(overBudget({ ...budget, fileCount: budget.fileCount + 1 }).join(), /fileCount is \d+, over the budget of \d+/u);
  assert.match(overBudget({ ...budget, unpackedBytes: budget.unpackedBytes + 1 }).join(), /unpackedBytes is \d+, over/u);
});

test("the lockfile has to lock what package.json asks for", () => {
  assert.deepEqual(readLockfile(LOCK).direct, { "@dinkuskit/host": "^0.1.0", emdash: "1.8.0", wrangler: "4.145.0" });
  assert.deepEqual([...readLockfile(LOCK).packages], ["@dinkuskit/host@0.1.0", "emdash@1.8.0"]);
  assert.deepEqual(lockfileGaps(PACKAGE, LOCK), { gaps: [], awaitsHost: false });
  const withoutHost = LOCK.replace(/ {6}'@dinkuskit\/host':\n.*\n.*\n/u, "");
  assert.equal(lockfileGaps(PACKAGE, withoutHost).awaitsHost, true);
  // Only the missing host is excused: not another version of it, and nothing else beside it.
  assert.equal(lockfileGaps(PACKAGE, LOCK.replace("specifier: ^0.1.0", "specifier: ^0.0.9")).awaitsHost, false);
  assert.equal(lockfileGaps({ ...PACKAGE, devDependencies: { wrangler: "4.146.0" } }, withoutHost).awaitsHost, false);
  assert.equal(lockfileGaps({ ...PACKAGE, devDependencies: {} }, LOCK).gaps[0].why, "locked, but not in package.json");
  assert.equal(lockfileGaps(PACKAGE, "lockfileVersion: '9.0'\n").awaitsHost, false);
});

test("the store's lockfile lacks nothing but a host npm doesn't have yet, and locks the versions tested here", () => {
  const { gaps, awaitsHost } = lockfileGaps(JSON.parse(read("starter/package.json")), read("starter/pnpm-lock.yaml"));
  assert.ok(gaps.length === 0 || awaitsHost, JSON.stringify(gaps));
  const tested = readLockfile(read("pnpm-lock.yaml")).packages;
  assert.deepEqual([...readLockfile(read("starter/pnpm-lock.yaml")).packages].filter((name) => !tested.has(name) && !name.startsWith("@dinkuskit/host@")), []);
});

test("starter/ is no part of this repository's workspace", () => {
  const workspace = read("pnpm-workspace.yaml");
  assert.deepEqual(/^packages:\n((?: {2}- .*\n)+)/mu.exec(workspace)?.[1].trim().split(/\n\s*/u), ["- packages/*"]);
  assert.equal(readLockfile(read("pnpm-lock.yaml")).direct["@dinkuskit/host"], "workspace:*");
  assert.doesNotMatch(read("pnpm-lock.yaml"), /^ {2}starter:$/mu);
  assert.ok(existsSync(resolve(repository, "starter/pnpm-lock.yaml")));
});

test("an unknown flag proves nothing", () => {
  const { status, stderr } = spawnSync(process.execPath, [resolve(repository, "scripts/scaffold-proof.mjs"), "--report-only"], { encoding: "utf8" });
  assert.equal(status, 2);
  assert.match(stderr, /usage: /u);
});
