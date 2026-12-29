import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflows = new URL("../../.github/workflows/", import.meta.url);
const workflow = readFileSync(new URL("release-starter.yml", workflows), "utf8");
const ci = readFileSync(new URL("ci.yml", workflows), "utf8");

function jobBody(source, job) {
  const body = source.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  return body;
}

test("release-starter triggers only on version tags, published releases, or manual dispatch with dry_run", () => {
  const triggers = workflow.split("\non:\n")[1].split("\npermissions:")[0];
  assert.deepEqual([...triggers.matchAll(/^ {2}([a-z_]+):/gmu)].map((match) => match[1]), [
    "push",
    "release",
    "workflow_dispatch",
  ]);
  assert.match(triggers, /tags:\n {6}- 'v\*\.\*\.\*'/u);
  assert.match(triggers, /release:\n {4}types: \[published\]/u);
  assert.match(triggers, /dry_run:\n[\s\S]*default: true/u);
  assert.match(workflow, /^permissions: \{\}$/mu);
});

test("release-starter isolates read-only packaging from release asset publishing and guards tag TOCTOU", () => {
  const packJob = jobBody(workflow, "package");
  const publishJob = jobBody(workflow, "publish");

  assert.match(packJob, /^ {6}contents: read$/mu);
  assert.doesNotMatch(packJob, /contents: write/u);
  assert.doesNotMatch(packJob, /gh release/u);
  assert.match(packJob, /persist-credentials: false/u);
  assert.match(packJob, /if \[ "\$INPUT_DRY_RUN" = "false" \]; then\n {16}dry_run="false"\n {14}else\n {16}dry_run="true"\n {14}fi/u);
  assert.match(packJob, /\[ "\$EVENT_NAME" = "push" \] && \[ "\$head_commit" != "\$PUSHED_SHA" \]/u);
  assert.match(packJob, /pnpm starter:export --check --tag "\$TAG"/u);
  assert.match(packJob, /pnpm scaffold:proof --release-gate/u);
  assert.match(packJob, /pnpm starter:export --out "\$out_dir" --tag "\$TAG"/u);

  assert.match(publishJob, /^ {4}needs: package$/mu);
  assert.match(publishJob, /^ {4}if: needs\.package\.outputs\.dry_run == 'false' && github\.repository == 'dinkuskit\/template-store'$/mu);
  assert.match(publishJob, /^ {6}contents: write$/mu);
  assert.match(publishJob, /sha256sum --check --strict/u);
  assert.match(publishJob, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/commits\/tags\/\$\{TAG\}" --jq \.sha/u);
  assert.match(publishJob, /\[ "\$remote_commit" != "\$COMMIT" \]/u);
  assert.match(publishJob, /gh release upload "\$TAG"/u);
  assert.match(publishJob, /gh release create "\$TAG"/u);
});

test("release-starter pins every action SHA to ci.yml, avoids shell injection, and never publishes npm", () => {
  const ciPins = new Map();
  for (const [, action, ref] of ci.matchAll(/uses: ([^\s@.][^\s@]*)@(\S+)/gu)) {
    ciPins.set(action, ref);
  }
  const usedActions = [...workflow.matchAll(/uses: ([^\s@.][^\s@]*)@(\S+)/gu)];
  assert.ok(usedActions.length >= 5);
  for (const [, action, ref] of usedActions) {
    assert.match(ref, /^[a-f0-9]{40}$/u, `unpinned action ${action}@${ref}`);
    if (ciPins.has(action)) {
      assert.equal(ref, ciPins.get(action), `${action} ref should match ci.yml`);
    }
  }
  let checkedRunSteps = 0;
  for (const job of ["package", "publish"]) {
    const stepsSection = jobBody(workflow, job).split("    steps:\n")[1];
    assert.ok(stepsSection, `missing steps in ${job}`);
    for (const step of `\n${stepsSection}`.split(/\n {6}- /u).slice(1)) {
      if (/^(?:uses:|name:[^\n]*\n {8}uses:)/u.test(step)) continue;
      const multiline = step.match(/(?:^|\n {8})run:\s*\|?\n([\s\S]*?)(?=\n {8}[a-z-]+:|\n {2}[a-z-]+:|$)/u);
      const singleline = step.match(/(?:^|\n {8})run: ([^\n]+)/u);
      const body = multiline?.[1] ?? singleline?.[1];
      assert.ok(body, `expected run script in non-uses step (${job}):\n${step}`);
      assert.doesNotMatch(body, /\$\{\{/u, `expression interpolated directly in run block:\n${body}`);
      checkedRunSteps += 1;
    }
  }
  assert.ok(checkedRunSteps >= 7, `expected at least 7 run steps, checked ${checkedRunSteps}`);
  assert.doesNotMatch(workflow, /\bnpm publish\b|\bpnpm publish\b/u);
});
