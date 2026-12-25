import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../../.github/workflows/publish-host.yml", import.meta.url), "utf8");

function jobBody(job) {
  const body = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z-]+:\n/u)[0];
  assert.ok(body, `missing job ${job}`);
  return body;
}

test("publish-host uses 2-job OIDC isolation with zero static npm secrets", () => {
  const active = workflow.replace(/^\s*#.*$/gmu, "");
  assert.match(active, /^permissions: \{\}$/mu);
  assert.doesNotMatch(active, /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./u);
  const pack = jobBody("pack");
  const publish = jobBody("publish");
  assert.match(pack, /contents: read/u);
  assert.doesNotMatch(pack, /id-token:/u);
  assert.match(publish, /id-token: write/u);
  assert.match(publish, /if: needs\.pack\.outputs\.dry_run == 'false'/u);
  assert.doesNotMatch(publish, /actions\/checkout/u);
});

test("publish-host packs with pnpm, checks ./dist/ exports, and publishes verified tarball via OIDC", () => {
  const pack = jobBody("pack");
  const publish = jobBody("publish");
  assert.match(pack, /pnpm --filter @dinkuskit\/host pack/u);
  assert.match(pack, /!val\.startsWith\("\.\/dist\/"\)/u);
  assert.match(pack, /workspace:\|file:\|link:\|github:\|git\\\+/u);
  assert.match(publish, /actualSri !== expectedSri/u);
  assert.match(publish, /existing\.dist\?\.integrity !== actualSri/u);
  assert.match(publish, /channelHigherThanIncoming\("beta", incoming\)/u);
  assert.match(publish, /channelHigherThanIncoming\(maintTag, incoming\)/u);
  assert.match(publish, /"--ignore-scripts", "--provenance", "--access", "public"/u);
  assert.match(publish, /PACKAGE_ABSENT/u);
});

test("publish-host pins every GitHub Action to a 40-char commit SHA", () => {
  const uses = [...workflow.matchAll(/uses:\s+([^\s#]+)/gu)].map((match) => match[1]);
  assert.ok(uses.length >= 5, "expected pinned actions");
  for (const ref of uses) {
    assert.match(ref, /@[0-9a-f]{40}$/u, `action must be SHA-pinned: ${ref}`);
  }
});
