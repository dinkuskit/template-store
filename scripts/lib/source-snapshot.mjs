import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const SOURCE_PIN_METADATA_FILE = ".dinkus-source-pin.json";

const COMMIT_RE = /^[0-9a-f]{40}$/u;

function runGit(args, cwd, quiet = false) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: quiet ? "pipe" : "inherit",
  });
  if (result.status !== 0) {
    const detail = quiet && result.stderr ? `: ${result.stderr.trim()}` : "";
    throw new Error(`git ${args[0]} failed with status ${result.status ?? "unknown"}${detail}`);
  }
  return result;
}

function revParse(cwd, ref) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", ref], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(realpathSync(cwd)) },
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Reads pinned commit metadata recorded on an exported source snapshot.
 */
export function readSourcePinMetadata(dir) {
  if (!dir) return null;
  const metaPath = resolve(dir, SOURCE_PIN_METADATA_FILE);
  if (!existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !COMMIT_RE.test(parsed.commit ?? "")) {
      return null;
    }
    return {
      repository: typeof parsed.repository === "string" ? parsed.repository : null,
      commit: parsed.commit,
      tag: typeof parsed.tag === "string" ? parsed.tag : null,
    };
  } catch {
    return null;
  }
}

/**
 * Returns the commit SHA for either a Git checkout (e.g. a developer override
 * directory) or an exported source snapshot without walking up to a parent repo.
 */
export function readPinnedSourceCommit(dir) {
  if (!dir || !existsSync(dir)) return null;
  const resolved = realpathSync(dir);
  if (existsSync(resolve(resolved, ".git"))) {
    return revParse(resolved, "HEAD");
  }
  return readSourcePinMetadata(resolved)?.commit ?? null;
}

/**
 * Fetches an exact pinned Git commit in an isolated temp repository outside the
 * worktree, verifies the resolved commit SHA, and exports a clean working tree
 * snapshot without `.git` plus `.dinkus-source-pin.json` metadata.
 */
export function exportPinnedSourceSnapshot({
  repository,
  commit,
  tag = null,
  destDir,
  quiet = false,
}) {
  if (typeof repository !== "string" || repository.length === 0) {
    throw new Error("Source snapshot repository must be a non-empty string.");
  }
  if (!COMMIT_RE.test(commit ?? "")) {
    throw new Error("Source snapshot commit must be a 40-character hex SHA.");
  }
  const targetDir = resolve(destDir);
  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });

  const tmpRoot = mkdtempSync(join(tmpdir(), "dinkuskit-source-snapshot-"));
  const stageDir = mkdtempSync(join(parentDir, ".snapshot-stage-"));
  try {
    const gitDir = join(tmpRoot, "git");
    runGit(quiet ? ["init", "--quiet", gitDir] : ["init", gitDir], tmpRoot, quiet);
    runGit(["remote", "add", "origin", repository], gitDir, quiet);
    runGit(
      quiet ? ["fetch", "--quiet", "--depth", "1", "origin", commit] : ["fetch", "--depth", "1", "origin", commit],
      gitDir,
      quiet,
    );
    const verified = revParse(gitDir, "FETCH_HEAD");
    if (verified !== commit) {
      throw new Error(`Fetched source for ${repository} did not resolve to ${commit}`);
    }
    runGit(["read-tree", commit], gitDir, quiet);
    runGit(["checkout-index", "-a", "-f", `--prefix=${stageDir}${sep}`], gitDir, quiet);
    if (existsSync(join(stageDir, ".git"))) {
      throw new Error(`Exported source snapshot unexpectedly contains .git at ${targetDir}`);
    }
    const metadata = tag ? { repository, tag, commit } : { repository, commit };
    writeFileSync(join(stageDir, SOURCE_PIN_METADATA_FILE), `${JSON.stringify(metadata, null, 2)}\n`);
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(stageDir, targetDir);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(stageDir, { recursive: true, force: true });
  }
}
