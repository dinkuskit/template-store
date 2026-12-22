#!/usr/bin/env node
// Decides whether the Deploy playground workflow ships a main commit. A scheduled
// run skips a commit that is already live; a manual run always redeploys. Both
// need CI's Store verification to have passed on that exact commit's push to main.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERIFY_JOB = "Store verification";
const DEPLOY_JOB = "Production playground deployment";
const POLL_MS = 30_000;
const WAIT_MS = 30 * 60_000;

// `api` takes a path under the repository and returns its parsed JSON.
async function jobsNamed(api, run, name) {
  const { jobs } = await api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  return jobs.filter((job) => job.name === name);
}

// Deployment records cannot answer this: PR previews share the environment, and a
// scheduled run that skipped is also a successful run. Only the deploy job counts.
export async function alreadyLive(api, sha) {
  const { workflow_runs: runs } = await api(`actions/workflows/deploy-playground.yml/runs?branch=main&head_sha=${sha}&status=success&per_page=100`);
  // Oldest first: the run that deployed a commit comes before the ones that skipped it.
  for (const run of runs.toSorted((a, b) => a.id - b.id)) {
    if ((await jobsNamed(api, run, DEPLOY_JOB)).some((job) => job.conclusion === "success")) return true;
  }
  return false;
}

export async function verification(api, sha) {
  const { workflow_runs: runs } = await api(`actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=100`);
  let pending = runs.length === 0;
  for (const run of runs) {
    if ((await jobsNamed(api, run, VERIFY_JOB)).some((job) => job.conclusion === "success")) return "passed";
    if (run.status !== "completed") pending = true;
  }
  return pending ? "pending" : "failed";
}

export async function plan(api, { sha, event, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), log = console.log }) {
  if (!/^[a-f0-9]{40}$/u.test(sha ?? "")) throw new Error("Missing exact SOURCE_SHA");
  if (!["schedule", "workflow_dispatch"].includes(event)) throw new Error(`Unexpected workflow event ${event}`);
  if (event === "schedule" && (await alreadyLive(api, sha))) {
    return { deploy: false, reason: `${sha} is already live; nothing to deploy.` };
  }
  const deadline = now() + WAIT_MS;
  for (;;) {
    let state = "pending";
    // A failed read is not a pass: keep waiting, and refuse at the deadline.
    try { state = await verification(api, sha); } catch (error) { log(`Could not read CI: ${error.message}`); }
    if (state === "passed") return { deploy: true, reason: `${VERIFY_JOB} passed on ${sha}; deploying.` };
    if (state === "failed") throw new Error(`${VERIFY_JOB} did not pass on ${sha}; refusing to deploy.`);
    if (now() >= deadline) throw new Error(`${VERIFY_JOB} has no result for ${sha} after 30 minutes; refusing to deploy.`);
    log(`Waiting for ${VERIFY_JOB} on ${sha}.`);
    await sleep(POLL_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_API_URL = "https://api.github.com", GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_EVENT_NAME, GITHUB_OUTPUT, SOURCE_SHA } = process.env;
  const api = async (path) => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${GITHUB_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split("?")[0]}`);
    return response.json();
  };
  try {
    const { deploy, reason } = await plan(api, { sha: SOURCE_SHA, event: GITHUB_EVENT_NAME });
    console.log(`::notice title=Playground deploy plan::${reason}`);
    if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `deploy=${deploy}\n`);
  } catch (error) {
    console.log(`::error title=Playground deploy plan::${error.message}`);
    process.exitCode = 1;
  }
}
