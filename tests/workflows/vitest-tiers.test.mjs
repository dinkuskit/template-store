import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import test from "node:test";

import config from "../../vitest.config.ts";

test("every store and host test belongs to exactly its intended Vitest project", () => {
  const projects = config.test.projects.map(({ test }) => test);
  assert.deepEqual(projects.map(({ name }) => name).sort(), ["host-unit", "runtime", "store"]);
  const deploy = ["deploy-build", "deploy-first-admin", "deploy-wrangler"].map((name) => `tests/unit/${name}.test.ts`);
  const files = globSync(["tests/unit/**/*.test.ts", "packages/host/tests/**/*.test.ts"]);
  const integration = files.filter((file) => file.startsWith("packages/host/tests/integration/"));
  assert.ok(integration.length >= 6);
  for (const file of [...deploy, "tests/unit/deploy-key.test.ts"]) assert.ok(files.includes(file), file);
  for (const file of files) {
    const matches = (pattern) => matchesGlob(file, pattern);
    const owners = projects.filter(({ include, exclude }) => include.some(matches) && !exclude?.some(matches));
    const expected = deploy.includes(file) || integration.includes(file) ? "runtime"
      : file.startsWith("packages/host/tests/unit/") ? "host-unit" : "store";
    assert.deepEqual(owners.map(({ name }) => name), [expected], file);
  }
});

test("verify-web runs the required commands once in each mode and propagates failures", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "verify-web-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Exercise the actual shell branches without starting a server or recursing into this suite.
  for (const tool of ["pnpm", "node", "git", "curl"]) {
    writeFileSync(join(dir, tool), `#!/bin/sh
echo "${tool} $*"
case "$*" in
  "exec astro build --config apps/proof/astro.config.mjs"|"exec playwright test") echo "ENV($*): db=\${DINKUS_TEMPLATE_DB_URL:-} profile=\${DINKUS_STOREFRONT_PROFILE:-}" ;;
esac
case "$0" in
  */curl) case "$*" in *"http://127.0.0.1:4640/"*) echo "Dinkus Demo Heavyweight T-Shirt" ;; esac ;;
esac
if [ "$*" = "$FAIL_AT" ]; then exit 9; fi
`, { mode: 0o755 });
  }
  function run(mode, extra = {}) {
    return spawnSync("bin/verify-web", [mode], {
      env: { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir, ...extra },
      encoding: "utf8",
    });
  }
  const quick = [
    "pnpm prepare:sources", "pnpm exec astro sync --root starter",
    `node --test ${globSync("tests/workflows/*.test.mjs").sort().join(" ")}`,
    "pnpm exec vitest run --project store --project host-unit",
    "node scripts/check-features.mjs", "node scripts/check-import-boundaries.mjs", "node scripts/check-worktree-text.mjs",
    "node scripts/verify-media-mapping.mjs",
    "git diff --check",
  ];
  const runtime = ["pnpm exec vitest run --project runtime"];
  const reviews = "node scripts/prepare-paired-reviews.mjs";
  const build = "pnpm exec astro build --config apps/proof/astro.config.mjs";
  const browser = "pnpm exec playwright test";
  const crawl = "node bin/verify-site http://127.0.0.1:4640 --strict-crawl --demo-host";
  for (const [mode, commands] of Object.entries({
    quick, runtime, browser: [reviews, browser],
    checks: [...quick, reviews, build, crawl],
    full: [...quick, ...runtime, reviews, build, browser, crawl],
  })) {
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
    const observed = result.stdout.split("\n").filter((line) => /^(pnpm|node|git) /u.test(line));
    // The background type check may report before or after the test processes.
    const typecheck = "pnpm exec astro check";
    assert.equal(observed.filter((line) => line === typecheck).length, commands.includes(quick[0]) ? 1 : 0, mode);
    assert.deepEqual(observed.filter((line) => line !== typecheck), commands, mode);
    if (mode === "checks" || mode === "full") {
      assert.match(result.stdout, /ENV\(exec astro build --config apps\/proof\/astro\.config\.mjs\): db=file:.*\.artifacts\/verify-site\/content\.db profile=proof/u, mode);
    }
    if (mode === "full") {
      assert.match(result.stdout, /ENV\(exec playwright test\): db= profile=$/mu, mode);
    }
  }
  assert.equal(run("unknown").status, 2);
  assert.equal(run("quick", { FAIL_AT: "exec astro check" }).status, 9);
  assert.equal(run("runtime", { FAIL_AT: "exec vitest run --project runtime" }).status, 9);
  assert.equal(run("browser", { VERIFY_E2E_LANES: "3" }).status, 2);
  assert.match(run("browser", { VERIFY_E2E_LANES: "2", VERIFY_E2E_SHARD: "1" }).stdout, /pnpm exec playwright test/u);
});
