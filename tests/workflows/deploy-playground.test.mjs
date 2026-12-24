import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { alreadyLive, latestDeployedSha, plan, verification } from "../../.github/scripts/playground-deploy-plan.mjs";

const workflows = new URL("../../.github/workflows/", import.meta.url);
const read = (name) => readFileSync(new URL(name, workflows), "utf8");
const ci = read("ci.yml");
const production = read("deploy-playground.yml");

function jobBody(workflow, job) {
  const body = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  return body;
}

// A job's steps from the first up to `end`, without comments and with one spelling of the source commit.
function steps(workflow, job, end) {
  const body = jobBody(workflow, job).split("    steps:\n")[1];
  assert.ok(body.includes(end), `missing "${end}" in ${job}`);
  return body.split(end)[0].replace(/^ {6}#.*\n/gmu, "")
    .replaceAll("${{ github.event.pull_request.head.sha || github.sha }}", "${{ env.SOURCE_SHA }}");
}

const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const deployRun = (id, conclusion, { head_sha = SHA, created_at, updated_at, completed_at } = {}) => ({
  id,
  head_sha,
  status: "completed",
  ...(created_at ? { created_at } : {}),
  ...(updated_at ? { updated_at } : {}),
  jobs: [
    { name: "Production deploy plan", conclusion: "success" },
    { name: "Production playground deployment", conclusion, ...(completed_at ? { completed_at } : {}) },
  ],
});
const ciRun = (id, status, conclusion) => ({ id, status, jobs: [{ name: "Playground build", conclusion: "success" }, ...(conclusion === undefined ? [] : [{ name: "Store verification", conclusion }])] });

// Answers like GitHub: paginated workflow runs on main, newest created first, then each run's jobs.
function github({ deploys = [], checks = [] } = {}) {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    const job = path.match(/^actions\/runs\/(\d+)\/jobs\?filter=latest/u);
    if (job) return { jobs: [...deploys, ...checks].find((run) => run.id === Number(job[1])).jobs };
    if (path.startsWith("actions/workflows/deploy-playground.yml/runs?")) {
      assert.ok(path.includes("branch=main") && path.includes("status=success") && !path.includes("head_sha="), path);
      const page = Number(path.match(/[?&]page=(\d+)/u)?.[1] ?? "1");
      const perPage = Number(path.match(/[?&]per_page=(\d+)/u)?.[1] ?? "100");
      const start = (page - 1) * perPage;
      return { workflow_runs: deploys.slice(start, start + perPage) };
    }
    assert.ok(path.includes(`head_sha=${SHA}`) && path.includes("branch=main"), path);
    assert.match(path, /^actions\/workflows\/ci\.yml\/runs\?event=push&/u);
    return { workflow_runs: checks };
  };
  return { api, calls };
}

// A clock that only moves when the plan sleeps.
function run(api, event, onSleep = () => {}) {
  let time = 0;
  return plan(api, { sha: SHA, event, log: () => {}, now: () => time, sleep: async (ms) => { time += ms; onSleep(time); } });
}

test("production deploys only on the four-hour schedule or by hand, one at a time", () => {
  const triggers = production.split("\non:\n")[1].split("\npermissions:")[0];
  assert.deepEqual([...triggers.matchAll(/^ {2}([a-z_]+):/gmu)].map((match) => match[1]), ["workflow_dispatch", "schedule"]);
  assert.match(triggers, /- cron: '17 \*\/4 \* \* \*'/u);
  assert.match(production, /^concurrency:\n {2}group: deploy-playground-production\n {2}cancel-in-progress: false$/mu);
});

test("nothing builds or deploys unless enabled, on main and admitted by the plan", () => {
  assert.match(jobBody(production, "plan"), /^ {4}if: vars\.PLAYGROUND_DEPLOY_ENABLED == 'true' && github\.ref == 'refs\/heads\/main'$/mu);
  for (const job of ["build-playground", "deploy-playground"]) {
    assert.match(jobBody(production, job), /^ {4}if: needs\.plan\.outputs\.deploy == 'true'$/mu);
  }
  assert.match(jobBody(production, "build-playground"), /^ {4}needs: plan$/mu);
  assert.match(jobBody(production, "deploy-playground"), /^ {4}needs: \[plan, build-playground\]$/mu);
  assert.doesNotMatch(production, /always\(\)|!cancelled\(\)|failure\(\)/u);
});

test("the Cloudflare token stays in the deploying job", () => {
  assert.match(jobBody(production, "deploy-playground"), /^ {4}environment: playground$/mu);
  for (const job of ["plan", "build-playground"]) assert.doesNotMatch(jobBody(production, job), /secrets\.|environment:/u);
  assert.match(jobBody(production, "deploy-playground"), /wrangler deploy\n {10}--config dist\/server\/wrangler\.json\n {10}--keep-vars\n/u);
});

test("production builds and restores the playground with CI's exact steps", () => {
  const pack = "      - name: Package playground build\n";
  assert.equal(steps(production, "build-playground", pack), steps(ci, "build-playground", pack));
  assert.equal(
    steps(production, "deploy-playground", "      - name: Deploy main playground\n"),
    steps(ci, "deploy-playground", "      - name: Publish PR preview\n"),
  );
});

test("previews and production record the starter commit they are built on", () => {
  for (const workflow of [ci, production]) {
    const body = jobBody(workflow, "deploy-playground");
    assert.match(body, /ref: \$\{\{ env\.SOURCE_SHA \}\}\n(?: +#.*\n)? +fetch-depth: 0\n/u);
    assert.match(body, /starter_commit="\$\(git log -1 --format=%H "\$SOURCE_SHA" -- starter\)"\n +test -n "\$starter_commit"\n/u);
    assert.match(body, /message="template-store=\$\{SOURCE_SHA\} starter=\$\{starter_commit\} commerce=\$\{commerce_commit\}"/u);
    assert.match(body, /--message "\$\{\{ steps\.commits\.outputs\.message \}\}"/u);
  }
});

test("every workflow action is pinned to a full commit, the same one everywhere", () => {
  const pins = new Map();
  for (const name of readdirSync(workflows)) {
    for (const [, action, ref] of read(name).matchAll(/uses: ([^\s@.][^\s@]*)@(\S+)/gu)) {
      assert.match(ref, /^[a-f0-9]{40}$/u, `${name}: ${action}`);
      if (name === "ci.yml" || name === "deploy-playground.yml") {
        assert.equal(pins.get(action) ?? ref, ref, `${name}: ${action}`);
        pins.set(action, ref);
      }
    }
  }
  assert.ok(pins.size >= 5);
});

test("the plan reads job names that exist in the workflows", () => {
  assert.match(jobBody(ci, "verify"), /^ {4}name: Store verification$/mu);
  assert.match(jobBody(production, "deploy-playground"), /^ {4}name: Production playground deployment$/mu);
  assert.match(jobBody(production, "plan"), /^ {6}actions: read$/mu);
});

test("a schedule deploys a new verified commit and skips one already live", async () => {
  const checks = [ciRun(1, "completed", "success")];
  assert.equal((await run(github({ checks }).api, "schedule")).deploy, true);
  const live = github({
    checks,
    deploys: [
      deployRun(12, "skipped", { updated_at: "2026-12-22T08:00:00Z" }),
      deployRun(11, "skipped", { updated_at: "2026-12-22T04:00:00Z" }),
      deployRun(10, "success", { updated_at: "2026-12-22T00:00:00Z", completed_at: "2026-12-22T00:00:00Z" }),
      deployRun(9, "success", { head_sha: OLD_SHA, updated_at: "2026-12-21T20:00:00Z", completed_at: "2026-12-21T20:00:00Z" }),
    ],
  });
  assert.equal((await run(live.api, "schedule")).deploy, false);
  // Stops once the newest deployment is found; older runs before it are never fetched.
  assert.equal(live.calls.length, 4);
});

test("a rollback rerun of an older commit supersedes a newer commit's earlier deploy", async () => {
  const deploys = [
    deployRun(20, "success", { head_sha: SHA, created_at: "2026-12-22T02:00:00Z", updated_at: "2026-12-22T02:05:00Z", completed_at: "2026-12-22T02:05:00Z" }),
    // Older run ID for OLD_SHA was rerun AFTER run 20 to roll production back.
    deployRun(10, "success", { head_sha: OLD_SHA, created_at: "2026-12-22T00:00:00Z", updated_at: "2026-12-22T03:00:00Z", completed_at: "2026-12-22T03:00:00Z" }),
  ];
  const { api } = github({ deploys, checks: [ciRun(1, "completed", "success")] });
  assert.equal(await latestDeployedSha(api), OLD_SHA);
  assert.equal(await alreadyLive(api, SHA), false);
  assert.equal((await run(api, "schedule")).deploy, true);
});

test("more than 100 skipped scheduled runs still find the original deployment on page 2", async () => {
  const skipped = Array.from({ length: 105 }, (_, index) => {
    const id = 300 - index;
    const ts = new Date(Date.UTC(2026, 11, 22, 0, 0, 0) - index * 60_000).toISOString();
    return deployRun(id, "skipped", { head_sha: SHA, created_at: ts, updated_at: ts });
  });
  const deployed = deployRun(100, "success", {
    head_sha: SHA,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:05:00Z",
    completed_at: "2026-12-20T00:05:00Z",
  });
  const { api, calls } = github({ deploys: [...skipped, deployed] });
  assert.equal(await latestDeployedSha(api), SHA);
  assert.equal(await alreadyLive(api, SHA), true);
  assert.ok(calls.some((call) => call.includes("page=2")), calls.join("\n"));
});

test("a run that skipped its deploy job does not count as live", async () => {
  assert.equal(await alreadyLive(github({ deploys: [deployRun(11, "skipped")] }).api, SHA), false);
  assert.equal(await alreadyLive(github().api, SHA), false);
});

test("a manual run redeploys a live commit but still needs Store verification", async () => {
  const deploys = [deployRun(10, "success")];
  assert.equal((await run(github({ deploys, checks: [ciRun(1, "completed", "success")] }).api, "workflow_dispatch")).deploy, true);
  await assert.rejects(run(github({ deploys, checks: [ciRun(1, "completed", "failure")] }).api, "workflow_dispatch"), /did not pass/u);
});

test("only a passed Store verification job counts", async () => {
  for (const [runs, expected] of [
    [[], "pending"], [[ciRun(1, "in_progress")], "pending"], [[ciRun(1, "in_progress", null)], "pending"],
    [[ciRun(1, "in_progress", "success")], "passed"], [[ciRun(1, "completed", "success")], "passed"],
    [[ciRun(1, "completed", "failure")], "failed"], [[ciRun(1, "completed", "skipped")], "failed"],
    [[ciRun(1, "completed", "cancelled")], "failed"], [[ciRun(1, "completed")], "failed"],
  ]) assert.equal(await verification(github({ checks: runs }).api, SHA), expected);
});

test("a just-merged commit waits for its checks, and refuses when they never report", async () => {
  const checks = [ciRun(1, "in_progress")];
  const waited = run(github({ checks }).api, "schedule", (time) => { if (time >= 480_000) checks[0] = ciRun(1, "completed", "success"); });
  assert.equal((await waited).deploy, true);
  await assert.rejects(run(github().api, "schedule"), /no result .* after 30 minutes/u);
});

test("an unreadable CI answer waits, and never passes", async () => {
  const { api } = github({ checks: [ciRun(1, "completed", "success")] });
  let failures = 2;
  const flaky = async (path) => { if (failures-- > 0) throw new Error("GitHub answered 502"); return api(path); };
  assert.equal((await run(flaky, "workflow_dispatch")).deploy, true);
  await assert.rejects(run(async () => { throw new Error("GitHub answered 403"); }, "workflow_dispatch"), /refusing to deploy/u);
});

test("the plan refuses an unknown commit or event", async () => {
  await assert.rejects(plan(github().api, { sha: "main", event: "schedule" }), /SOURCE_SHA/u);
  await assert.rejects(plan(github().api, { sha: SHA, event: "push" }), /Unexpected workflow event/u);
});
