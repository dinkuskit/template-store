import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ensurePinnedBuild, headOf, PIN_STAMP, stripNestedGit, writePinStamp } from "../../scripts/lib/pinned-build.mjs";

const root = resolve(import.meta.dirname, "../..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

test("writePinStamp and stripNestedGit remove .git while headOf still resolves the pinned commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-pin-stamp-"));
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    assert.equal(existsSync(join(dir, ".git")), true);

    writePinStamp(dir, COMMIT);
    stripNestedGit(dir);

    assert.equal(existsSync(join(dir, ".git")), false);
    assert.equal(readFileSync(join(dir, PIN_STAMP), "utf8"), `${COMMIT}\n`);
    assert.equal(headOf(dir), COMMIT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writePinStamp rejects non-SHA values", () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-pin-invalid-"));
  try {
    assert.throws(() => writePinStamp(dir, "main"), /invalid pin stamp/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact preparation scripts write pin stamps and strip nested .git", () => {
  for (const rel of [
    "scripts/lib/pinned-build.mjs",
    "scripts/lib/pinned-plugin.mjs",
    "scripts/prepare-source-deps.mjs",
    "scripts/prepare-playground-plugins.mjs",
  ]) {
    const src = readFileSync(join(root, rel), "utf8");
    assert.match(src, /writePinStamp\(/u, `${rel} should call writePinStamp`);
    assert.match(src, /stripNestedGit\(/u, `${rel} should call stripNestedGit`);
  }
  const access = readFileSync(join(root, "scripts/verify-access-routes.mjs"), "utf8");
  assert.match(access, /return headOf\(commerceRoot\);/u, "verify-access-routes.mjs should read commerce commit via headOf()");
});

test("ensurePinnedBuild upgrades a legacy git-backed cache in place and reuses it without .git", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "ts-cache-upgrade-"));
  const cacheDir = join(tmpRoot, ".artifacts/paired-commerce/cache");
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: cacheDir, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  try {
    mkdirSync(cacheDir, { recursive: true });
    git(["init", "--quiet"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    writeFileSync(join(cacheDir, "built.ok"), "ready\n", "utf8");
    git(["add", "built.ok"]);
    git(["commit", "--quiet", "-m", "legacy cache"]);
    const realCommit = git(["rev-parse", "HEAD"]);
    assert.match(realCommit, /^[0-9a-f]{40}$/u);
    assert.equal(existsSync(join(cacheDir, PIN_STAMP)), false);
    assert.equal(existsSync(join(cacheDir, ".git")), true);
    assert.equal(headOf(cacheDir), realCommit);

    const opts = {
      label: "test-cache",
      pin: { repository: "https://github.com/dinkuskit/commerce.git", commit: realCommit },
      dir: cacheDir,
      root: tmpRoot,
      isBuilt: (d) => existsSync(join(d, "built.ok")),
      log: () => {},
    };

    // First call upgrades legacy .git cache to stamp-only without rebuilding or fetching.
    assert.equal(ensurePinnedBuild(opts), cacheDir);
    assert.equal(existsSync(join(cacheDir, ".git")), false);
    assert.equal(existsSync(join(cacheDir, "built.ok")), true);
    assert.equal(readFileSync(join(cacheDir, PIN_STAMP), "utf8"), `${realCommit}\n`);
    assert.equal(headOf(cacheDir), realCommit);

    // Second call reuses the stamp-only cache cleanly with no .git and no network.
    assert.equal(ensurePinnedBuild(opts), cacheDir);
    assert.equal(existsSync(join(cacheDir, ".git")), false);
    assert.equal(existsSync(join(cacheDir, "built.ok")), true);
    assert.equal(readFileSync(join(cacheDir, PIN_STAMP), "utf8"), `${realCommit}\n`);
    assert.equal(headOf(cacheDir), realCommit);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
