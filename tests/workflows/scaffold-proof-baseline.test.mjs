import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { BASELINE, measureScaffold } from "../../scripts/scaffold-proof-baseline.mjs";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/scaffold-proof-baseline.mjs");
/** Written this way so that the report doesn't take the sample imports below for this repository's own. */
const HOST = "packages/host";
const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

/** A committed repository with these files and the script itself, which it reports on. */
function repository(t, files) {
  const root = mkdtempSync(join(tmpdir(), "scaffold-baseline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const done = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const script = join(root, "scripts/scaffold-proof-baseline.mjs");
  cpSync(SCRIPT, script);
  git("init", "--quiet");
  git("add", "--all", "--force");
  git("commit", "--quiet", "--message", "store");
  return { root, script };
}
const tiesOf = (root) => Object.fromEntries(measureScaffold(root).ties.map(({ kind, found }) => [kind, found]));

test("reports this repository beside the baseline and never fails with --report-only", () => {
  const { status, stdout, stderr } = run(SCRIPT, "--report-only");
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^scaffold of [0-9a-f]{40}\nfiles: \d+ \(baseline 497, [+-]?\d+\)\nunpacked bytes: \d+, \d+\.\d\d MB \(baseline 5136080, 5\.14 MB, [+-]?\d+\)$/mu);
  assert.equal(/^largest 15 files:\n((?: +\d+ {2}\S.*\n)+)/mu.exec(stdout)?.[1].trim().split("\n").length, 15);
  assert.match(stdout, /^not the merchant's: \d+ in \d+ of 8 kinds$/mu);
  assert.deepEqual(BASELINE, { files: 497, bytes: 5_136_080 });
});

test("counts the commit's files as the scaffolder would leave them, not the working tree's", (t) => {
  const left = { "package.json": `{"name":"store"}`, ".gitignore": "kept: a dot file, not a folder\n", "src/pages/index.astro": "<h1>Shop</h1>\n", "proofs.md": "kept: only the exact names are left out\n", "docs/AGENTS.md": "kept\n", "name with\ttab.txt": "é" };
  const { root } = repository(t, { ...left, "AGENTS.md": "x", "FEATURE_MAP.md": "x", "design.md": "x", ".github/workflows/ci.yml": "x", ".grilltrack/a.json": "x", ".stitch/D.md": "x", "proof/a.png": "x", "skills/a/SKILL.md": "x" });
  writeFileSync(join(root, "untracked.txt"), "not committed");
  writeFileSync(join(root, "src/pages/index.astro"), "changed since");
  const { files, bytes, largest } = measureScaffold(root), script = largest.find(({ path }) => path.startsWith("scripts/"));
  assert.equal(files, Object.keys(left).length + 1);
  assert.deepEqual(largest.map(({ path }) => path).filter((path) => path !== script.path).sort(), Object.keys(left).sort());
  assert.equal(bytes - script.bytes, Object.values(left).reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  assert.deepEqual(largest.map(({ bytes: size }) => size), largest.map(({ bytes: size }) => size).toSorted((a, b) => b - a));
});

test("names every tie to this repository, and passes a store without one", (t) => {
  const clean = { "package.json": JSON.stringify({ dependencies: { "@dinkuskit/host": "0.1.0" }, scripts: { dev: "astro dev" }, devDependencies: { typescript: "6.0.3" } }), "src/a.ts": `import { PLUGIN_IDS } from "@dinkuskit/host";\n` };
  const store = repository(t, clean);
  assert.ok(Object.values(tiesOf(store.root)).every((found) => found.length === 0));
  assert.equal(run(store.script).status, 0);

  const tied = repository(t, {
    ...clean,
    "package.json": JSON.stringify({
      dependencies: { "@dinkuskit/host": "workspace:*" }, devDependencies: { "@playwright/test": "1.61.1", "better-sqlite3": "12.11.1" },
      scripts: { "prepare:sources": "node a.mjs", pretest: "pnpm prepare:sources", dev: "astro dev" },
      dinkuskit: { sourcePins: { commerce: { tag: "v1.0.0", commit: "abc" }, ship: { commit: "def" } }, playgroundPlugins: { commerce: { tag: "v0.9.0" } } },
    }),
    [`${HOST}/package.json`]: `{"peerDependencies":{"emdash":">=1.7.1 <2"}}`, [`${HOST}/src/a.ts`]: `import "../../../${HOST}/src/b.ts";\n`,
    "scripts/lib/plugins.mjs": `\nimport { PLUGIN_IDS } from "../../${HOST}/src/contract.ts";\n// ${HOST}/README.md says more\n`,
    "src/pages/playground-tour.astro": "", "src/pages/api/playground/reset.ts": "", "src/pages/connect-to-dinkuskit.astro": "", "src/playground-worker.ts": "", "proof/playground.png": "",
  });
  assert.deepEqual(tiesOf(tied.root), {
    "workspace:* dependencies": ["package.json dependencies: @dinkuskit/host workspace:*"],
    "dinkuskit.sourcePins": ["commerce v1.0.0", "ship def"],
    "dinkuskit.playgroundPlugins": ["commerce v0.9.0"],
    "prepare:sources": ["prepare:sources: node a.mjs", "pretest: pnpm prepare:sources"],
    "playground routes": ["src/pages/api/playground/reset.ts", "src/pages/connect-to-dinkuskit.astro", "src/pages/playground-tour.astro"],
    "other playground files": ["src/playground-worker.ts"],
    "browser and database test tools": ["devDependencies: @playwright/test 1.61.1", "devDependencies: better-sqlite3 12.11.1"],
    "imports of packages/host by its path": ["scripts/lib/plugins.mjs:2"],
  });
  assert.equal(run(tied.script).status, 1);
  assert.equal(run(tied.script, "--report-only").status, 0);
  assert.equal(run(tied.script, "--report-onyl").status, 2);
});

test("a scaffold larger than the baseline fails without --report-only", (t) => {
  const { script } = repository(t, { "package.json": "{}", "big.bin": "x".repeat(BASELINE.bytes) });
  assert.equal(run(script).status, 1);
  assert.equal(run(script, "--report-only").status, 0);
});
