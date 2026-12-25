import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");

function jobCondition(job) {
  const body = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  const condition = body.match(/^    if: >-\n((?:      .+\n)+)/mu)?.[1];
  assert.ok(condition, `missing folded condition for ${job}`);
  return condition.trim().replaceAll("github.event.pull_request.labels.*.name", "labels");
}

function allowed(job, { event = "pull_request", action = "synchronize", labels = [], sameRepo = true, enabled = true, draft = false } = {}) {
  const github = {
    event_name: event,
    repository: "example/store",
    event: {
      action,
      pull_request: { draft, head: { repo: { full_name: sameRepo ? "example/store" : "fork/store" } } },
    },
  };
  // Evaluate only the fixed, repository-owned condition with equivalent contains semantics.
  return Function("github", "vars", "labels", "contains", `return (${jobCondition(job)});`)(
    github,
    { PLAYGROUND_DEPLOY_ENABLED: enabled ? "true" : "false" },
    labels,
    (values, value) => values.some((item) => item.toLowerCase() === value.toLowerCase()),
  );
}

test("verification-only PRs cannot deploy or delete previews", () => {
  for (const action of ["opened", "synchronize", "reopened", "closed"]) {
    for (const labels of [["verification-only"], ["P2", "Verification-Only"]]) {
      for (const job of ["deploy-playground", "cleanup-playground-preview"]) {
        assert.equal(allowed(job, { action, labels }), false, `${job}: ${action}`);
      }
    }
  }
});

test("draft opening cannot publish before the verification-only label is added", () => {
  for (const action of ["opened", "synchronize", "reopened"]) {
    assert.equal(allowed("deploy-playground", { action, draft: true }), false);
    assert.equal(allowed("deploy-playground", { action, draft: true, labels: ["verification-only"] }), false);
    assert.equal(allowed("deploy-playground", { action, draft: false, labels: ["verification-only"] }), false);
    assert.equal(allowed("deploy-playground", { action, draft: false }), true);
  }
});

test("verification-only guard preserves ordinary deployment and fork boundaries", () => {
  assert.equal(allowed("deploy-playground"), true);
  assert.equal(allowed("cleanup-playground-preview", { action: "closed" }), true);
  assert.equal(allowed("deploy-playground", { action: "closed" }), false);
  assert.equal(allowed("cleanup-playground-preview"), false);
  for (const job of ["deploy-playground", "cleanup-playground-preview"]) {
    for (const action of ["synchronize", "closed"]) {
      assert.equal(allowed(job, { action, sameRepo: false }), false);
      assert.equal(allowed(job, { action, enabled: false }), false);
    }
  }
});

test("a push to main never deploys from CI", () => {
  assert.equal(allowed("deploy-playground", { event: "push" }), false);
  assert.equal(allowed("cleanup-playground-preview", { event: "push" }), false);
  assert.doesNotMatch(workflow, /wrangler deploy(?! --dry-run)/u);
});

function jobBody(job) {
  const body = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  return body;
}

test("verification and build jobs remain available to labeled PRs", () => {
  for (const job of ["workflows", "checks", "runtime", "browser", "host-checkout", "build-registry", "scaffold-proof", "build-playground"]) {
    assert.match(jobBody(job), /^    if: github.event.action != 'closed'$/mu);
  }
  assert.match(jobBody("verify"), /^    if: \$\{\{ !cancelled\(\) && github.event.action != 'closed' \}\}$/mu);
});

test("Store verification requires the checks, runtime proofs, every browser shard, the checkout proof, the Registry build and the scaffold proof", () => {
  const body = jobBody("verify");
  assert.match(body, /^    name: Store verification$/mu);
  assert.match(body, /^    needs: \[checks, runtime, browser, host-checkout, build-registry, scaffold-proof\]$/mu);
  assert.match(body, /CHECKS: \$\{\{ needs\.checks\.result \}\}/u);
  assert.match(body, /test "\$CHECKS" = success/u);
  assert.match(body, /RUNTIME: \$\{\{ needs\.runtime\.result \}\}/u);
  assert.match(body, /^ +test "\$RUNTIME" = success$/mu);
  assert.doesNotMatch(body, /continue-on-error/u);
  // A matrix job's result is success only when every shard succeeded.
  assert.match(body, /BROWSER: \$\{\{ needs\.browser\.result \}\}/u);
  assert.match(body, /test "\$BROWSER" = success/u);
  assert.match(body, /HOST_CHECKOUT: \$\{\{ needs\.host-checkout\.result \}\}/u);
  assert.match(body, /test "\$HOST_CHECKOUT" = success/u);
  assert.match(body, /REGISTRY: \$\{\{ needs\.build-registry\.result \}\}/u);
  assert.match(body, /test "\$REGISTRY" = success/u);
  assert.match(body, /SCAFFOLD: \$\{\{ needs\.scaffold-proof\.result \}\}/u);
  assert.match(body, /^ +test "\$SCAFFOLD" = success$/mu);
});

test("runtime uses a successful docs-only step and guards every expensive step", () => {
  const body = jobBody("runtime");
  assert.match(body, /^    name: Store runtime proofs$/mu);
  assert.match(body, /^    needs: plan$/mu);
  assert.doesNotMatch(body, /continue-on-error|secrets\./u);
  const [skip, ...steps] = body.split(/^      - /mu).slice(1);
  assert.match(skip, /^if: needs\.plan\.outputs\.browser != 'true'\n +run: echo "Only records and docs changed; runtime proofs are skipped\."/u);
  for (const step of steps) assert.match(step, /^if: needs\.plan\.outputs\.browser == 'true'\n/u);
  assert.deepEqual(steps.map((step) => step.match(/^ +(?:uses|run): ([^@\n]+)/mu)?.[1]), [
    "actions/checkout", "pnpm/action-setup", "actions/setup-node", "pnpm install --frozen-lockfile", "bin/verify-web runtime",
  ]);
  // Before the split docs-only PRs ran all Vitest projects and all workflow tests.
  const checks = jobBody("checks");
  assert.match(checks, /if: needs\.plan\.outputs\.browser != 'true'\n +run: bin\/verify-web quick$/mu);
  assert.match(checks, /if: needs\.plan\.outputs\.browser != 'true'\n +run: bin\/verify-web runtime$/mu);
});

test("the checks and browser cache keys track every Reviews build input", () => {
  for (const job of ["checks", "browser"]) {
    const body = jobBody(job);
    assert.doesNotMatch(body, /\.artifacts\/paired-commerce/u);
    assert.match(body, /path: \.artifacts\/paired-reviews$/mu);
    const key = body.match(/^ +key: paired-reviews-.*$/mu)?.[0];
    for (const file of ["package.json", "pnpm-lock.yaml", "scripts/prepare-paired-reviews.mjs", "scripts/lib/paired-reviews.mjs", "scripts/lib/pinned-build.mjs", "starter/scripts/lib/paired-reviews.mjs"]) {
      assert.ok(key?.includes(`'${file}'`), `${job} must invalidate its cache on ${file}`);
    }
  }
});

test("the checkout proof runs on every change the browser tests run on, without credentials", () => {
  const body = jobBody("host-checkout");
  assert.match(body, /if: needs\.plan\.outputs\.browser == 'true'\n {8}run: pnpm verify:host-checkout$/mu);
  assert.doesNotMatch(body, /secrets\.|continue-on-error/u);
});

test("the browser shards together run every browser test, desktop and phone", () => {
  const body = jobBody("browser");
  assert.match(body, /^        shard: \['1', '2', '3', '4'\]$/mu);
  assert.match(body, /^      fail-fast: false$/mu);
  assert.match(body, /run: bin\/verify-web browser\n {8}env:\n {10}VERIFY_E2E_SHARD: \$\{\{ matrix\.shard \}\}$/mu);
  // No project filter: each shard runs desktop, phone and the shipping store projects.
  assert.doesNotMatch(workflow, /VERIFY_E2E_PROJECTS/u);
  const checks = jobBody("checks");
  assert.match(checks, /run: bin\/verify-web checks$/mu);
  assert.match(checks, /run: bin\/verify-web quick$/mu);
  assert.doesNotMatch(checks, /playwright test|setup-chromium|VERIFY_E2E/u);
});

test("Registry CI compiles the actual store without deployment credentials", () => {
  const body = jobBody("build-registry");
  assert.match(body, /pnpm run build:registry\n/u);
  assert.match(body, /node \.github\/scripts\/assert-registry-build\.mjs/u);
  assert.match(body, /EMDASH_SITE_URL: https:\/\/store\.example\.test/u);
  assert.doesNotMatch(body, /secrets\.|environment:|--config-only|--dry-run|wrangler (?:deploy|preview)|WORKERS_CI:/u);
  assert.doesNotMatch(body, /^    needs:/mu);
});

test("the scaffold proof runs on every change, fails closed and needs no credentials", () => {
  const body = jobBody("scaffold-proof");
  assert.match(body, /^    name: Scaffold proof$/mu);
  assert.doesNotMatch(body, /secrets\.|environment:|continue-on-error|\|\| true|needs\.plan|^    needs:/mu);
  assert.deepEqual([...body.matchAll(/^      - run: (.+)$/gmu)].map((match) => match[1]), [
    "pnpm install --frozen-lockfile", "pnpm starter:export --check", "pnpm scaffold:proof",
  ]);
});

test("preview cleanup finds the playground config on bases from before and after apps/playground/", () => {
  const body = jobBody("cleanup-playground-preview");
  assert.match(body, /config=apps\/playground\/wrangler\.playground\.jsonc\n +test -f "\$config" \|\| config=wrangler\.playground\.jsonc\n/u);
  assert.match(body, /wrangler preview delete --config "\$config" --name "pr-\$\{PR_NUMBER\}" --skip-confirmation/u);
});

test("playground builds beside verification but previews only after it", () => {
  assert.doesNotMatch(jobBody("build-playground"), /^    needs:/mu);
  assert.match(jobBody("deploy-playground"), /^    needs: \[verify, build-playground\]$/mu);
  assert.doesNotMatch(jobBody("deploy-playground"), /always\(\)|!cancelled\(\)|failure\(\)/u);
});

test("every browser spec file runs in exactly one shard, and CI runs every shard", () => {
  const script = new URL("../../scripts/e2e-shards.mjs", import.meta.url).pathname;
  const lines = execFileSync(process.execPath, [script, "--check"], { encoding: "utf8" }).trim().split("\n");
  const plan = lines.filter((line) => /^\d+\/4\b/u.test(line));
  assert.equal(plan.length, 4);
  const seen = [];
  plan.forEach((line, index) => {
    const [label, files] = line.split(": ");
    assert.match(label, new RegExp(`^${index + 1}/4\\b`, "u"));
    seen.push(...files.split(", "));
  });
  const specs = readdirSync(new URL("../e2e/", import.meta.url))
    .filter((name) => name.endsWith(".spec.ts"))
    .map((name) => name.slice(0, -".spec.ts".length));
  assert.deepEqual([...seen].sort(), [...specs].sort());
  // The filters are anchored, so one spec name cannot also select a longer one that starts with it.
  for (let shard = 1; shard <= 4; shard += 1) {
    const filters = execFileSync(process.execPath, [script, String(shard)], { encoding: "utf8" }).trim().split("\n");
    for (const filter of filters) assert.match(filter, /^tests\/e2e\/[a-z0-9-]+\\\.spec\\\.ts\$$/u);
  }
  assert.match(jobBody("browser"), /^    name: Store browser tests \(\$\{\{ matrix\.shard \}\}\/4\)$/mu);
});
