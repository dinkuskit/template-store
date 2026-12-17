import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  exportPinnedSourceSnapshot,
  readPinnedSourceCommit,
  readSourcePinMetadata,
  SOURCE_PIN_METADATA_FILE,
} from "../../scripts/lib/source-snapshot.mjs";

const repoRoot = realpathSync(resolve(import.meta.dirname, "../.."));

function findNestedGitEntries(dir, found = []) {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.name === ".git") {
      found.push(full);
      continue;
    }
    if (entry.isDirectory()) {
      findNestedGitEntries(full, found);
    }
  }
  return found;
}

function makeLocalGitRepo(root) {
  const origin = join(root, "origin-repo");
  mkdirSync(join(origin, "src"), { recursive: true });
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-C", origin, ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "fixture-dep", version: "1.0.0" }) + "\n");
  writeFileSync(join(origin, "src/index.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-qm", "v1");
  const commit1 = git("rev-parse", "HEAD");
  writeFileSync(join(origin, "src/index.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-qm", "v2");
  const commit2 = git("rev-parse", "HEAD");
  return { originUrl: pathToFileURL(origin).href, origin, commit1, commit2 };
}

test("exportPinnedSourceSnapshot exports clean pinned snapshot without .git and preserves commit metadata", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "source-snapshot-"));
  try {
    const { originUrl, commit1, commit2 } = makeLocalGitRepo(sandbox);
    // Nest destination inside an outer git repo to verify parent .git is never leaked.
    const outer = join(sandbox, "outer");
    mkdirSync(outer, { recursive: true });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "-c", "user.name=Outer", "-c", "user.email=outer@example.test", "-C", outer, "init", "-q"],
      { stdio: "ignore" },
    );
    writeFileSync(join(outer, "README.md"), "outer\n");
    execFileSync("git", ["-C", outer, "add", "README.md"], { stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "-c", "user.name=Outer", "-c", "user.email=outer@example.test", "-C", outer, "commit", "-qm", "outer"],
      { stdio: "ignore" },
    );

    const bareSubdir = join(outer, ".artifacts/uninitialized");
    mkdirSync(bareSubdir, { recursive: true });
    assert.equal(readPinnedSourceCommit(bareSubdir), null);

    const dest = join(outer, ".artifacts/source-deps/commerce");
    exportPinnedSourceSnapshot({
      repository: originUrl,
      commit: commit1,
      tag: "v1.0.0",
      destDir: dest,
      quiet: true,
    });

    assert.deepEqual(findNestedGitEntries(dest), []);
    assert.equal(readFileSync(join(dest, "src/index.ts"), "utf8"), "export const v = 1;\n");
    assert.equal(readPinnedSourceCommit(dest), commit1);
    assert.deepEqual(readSourcePinMetadata(dest), {
      repository: originUrl,
      commit: commit1,
      tag: "v1.0.0",
    });

    // Updating the snapshot to commit2 replaces files and pin metadata cleanly without .git.
    exportPinnedSourceSnapshot({
      repository: originUrl,
      commit: commit2,
      destDir: dest,
      quiet: true,
    });
    assert.deepEqual(findNestedGitEntries(dest), []);
    assert.equal(readFileSync(join(dest, "src/index.ts"), "utf8"), "export const v = 2;\n");
    assert.equal(readPinnedSourceCommit(dest), commit2);
    assert.notEqual(commit1, commit2);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("readPinnedSourceCommit still supports a developer Git checkout without escaping upward", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "source-checkout-"));
  try {
    const { origin, commit2 } = makeLocalGitRepo(sandbox);
    assert.equal(readPinnedSourceCommit(origin), commit2);
    assert.equal(readPinnedSourceCommit(join(sandbox, "missing")), null);
    assert.throws(
      () =>
        exportPinnedSourceSnapshot({
          repository: pathToFileURL(origin).href,
          commit: "0".repeat(40),
          destDir: join(sandbox, "bad"),
          quiet: true,
        }),
      /git fetch failed/u,
    );
    assert.equal(existsSync(join(sandbox, "bad")), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("worktree keeps pnpm store external and leaves zero .pnpm-store or nested .git directories", () => {
  assert.equal(existsSync(join(repoRoot, ".pnpm-store")), false);
  const storePath = realpathSync(
    dirname(execFileSync("pnpm", ["store", "path"], { cwd: repoRoot, encoding: "utf8" }).trim()),
  );
  const rel = relative(repoRoot, storePath);
  assert.ok(
    rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel),
    `Expected pnpm store (${storePath}) to live outside ${repoRoot}`,
  );

  // When artifacts have been prepared, verify zero nested .git directories remain inside .artifacts/.
  const artifactsDir = join(repoRoot, ".artifacts");
  if (existsSync(artifactsDir) && statSync(artifactsDir).isDirectory()) {
    assert.deepEqual(findNestedGitEntries(artifactsDir), []);
  }
  assert.equal(existsSync(join(repoRoot, SOURCE_PIN_METADATA_FILE)), false);
});
