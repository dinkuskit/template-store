import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { ARCHIVE, MANIFEST, buildStarterArtifact } from "../../scripts/lib/starter-archive.mjs";

const root = resolve(import.meta.dirname, "../..");
const BLOCK = 512;
const tempDirs: string[] = [];

const MANIFEST_KEYS = [
  "sourceRepository",
  "sourceCommit",
  "starterVersion",
  "sha256",
  "fileCount",
  "unpackedBytes",
  "expectedPnpm",
  "emdashVersion",
];

// Creates a hermetic committed git repository from starter/ so tests stay isolated even on dirty worktrees.
function createHermeticStarterCheckout() {
  const repoDir = mkdtempSync(join(tmpdir(), "starter-release-repo-"));
  tempDirs.push(repoDir);

  const listed = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "starter"],
    { cwd: root, encoding: "utf8" },
  );
  expect(listed.status, listed.stderr).toBe(0);

  for (const relPath of listed.stdout.split("\0").filter(Boolean)) {
    const src = join(root, relPath);
    const dst = join(repoDir, relPath);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst);
    chmodSync(dst, statSync(src).mode & 0o777);
  }
  for (const tool of ["scripts/export-starter-artifact.mjs", "scripts/lib/starter-archive.mjs"]) {
    const dst = join(repoDir, tool);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(join(root, tool), dst);
  }

  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args],
      { cwd: repoDir, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  git("init", "--quiet");
  git("add", "--all", "--force");
  git("commit", "--quiet", "--message", "starter snapshot");
  return { repoDir, commit: git("rev-parse", "HEAD") };
}

// Mirrors dinkuskit/create's src/starter.mjs readArchive + describeArchive contract so any drift fails here.
function parseArchiveLikeCreate(archive: Buffer) {
  const tar = gunzipSync(archive);
  const entries: Array<{ path: string; directory: boolean; executable: boolean; data: Buffer }> = [];
  const seen = new Set<string>();
  for (let at = 0; at < tar.length && tar[at] !== 0; ) {
    const header = tar.subarray(at, at + BLOCK);
    const field = (start: number, length: number) =>
      header.subarray(start, start + length).toString("utf8").split("\0", 1)[0];
    const octal = field(124, 12).trim();
    const size = Number.parseInt(octal, 8);
    const start = at + BLOCK;
    expect(field(257, 5)).toBe("ustar");
    expect(octal).toMatch(/^[0-7]+$/);
    expect(start + size).toBeLessThanOrEqual(tar.length);
    at = start + Math.ceil(size / BLOCK) * BLOCK;

    const type = field(156, 1);
    expect(["0", "5"]).toContain(type);
    const prefix = field(257, 6) === "ustar" ? field(345, 155) : "";
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    expect(name).not.toMatch(/^\/|\\|(?:^|\/)\.\.(?:\/|$)/);
    const file = posix.normalize(name).replace(/\/$/, "");
    expect(file).not.toBe(".");
    expect(seen.has(file.toLowerCase())).toBe(false);
    seen.add(file.toLowerCase());
    entries.push({
      path: file,
      directory: type === "5",
      executable: (Number.parseInt(field(100, 8), 8) & 0o100) !== 0,
      data: tar.subarray(start, start + size),
    });
  }
  return entries;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("starter release artifact", () => {
  it("packs starter.tar.gz and manifest.json matching dinkuskit/create release verification rules", () => {
    const { repoDir, commit } = createHermeticStarterCheckout();
    const outDir = mkdtempSync(join(tmpdir(), "starter-release-unit-"));
    tempDirs.push(outDir);
    const starterPkg = JSON.parse(readFileSync(join(repoDir, "starter/package.json"), "utf8"));
    const tag = `v${starterPkg.version}`;

    const exportResult = spawnSync(
      process.execPath,
      [join(repoDir, "scripts/export-starter-artifact.mjs"), "--out", outDir, "--tag", tag],
      { cwd: repoDir, encoding: "utf8" },
    );
    expect(exportResult.status, exportResult.stderr).toBe(0);

    const checkResult = spawnSync(
      process.execPath,
      [join(repoDir, "scripts/export-starter-artifact.mjs"), "--check", "--out", outDir, "--tag", tag],
      { cwd: repoDir, encoding: "utf8" },
    );
    expect(checkResult.status, checkResult.stderr).toBe(0);

    const archive = readFileSync(join(outDir, ARCHIVE));
    const manifest = JSON.parse(readFileSync(join(outDir, MANIFEST), "utf8"));
    const entries = parseArchiveLikeCreate(archive);
    const files = entries.filter((entry) => !entry.directory);

    expect(Object.keys(manifest)).toEqual(MANIFEST_KEYS);
    expect(manifest.sourceRepository).toBe("dinkuskit/template-store");
    expect(manifest.sourceCommit).toBe(commit);
    expect(manifest.starterVersion).toBe(starterPkg.version);
    expect(manifest.sha256).toBe(createHash("sha256").update(archive).digest("hex"));
    expect(manifest.fileCount).toBe(files.length);
    expect(manifest.unpackedBytes).toBe(files.reduce((sum, { data }) => sum + data.length, 0));
    expect(manifest.expectedPnpm).toBe("11.9.0");
    expect(manifest.emdashVersion).toBe(starterPkg.dependencies.emdash);

    const paths = new Set(files.map((file) => file.path));
    for (const required of [".gitignore", ".nvmrc", "package.json", "pnpm-lock.yaml", "astro.config.mjs"]) {
      expect(paths.has(required), `missing ${required} at archive root`).toBe(true);
    }
    for (const file of paths) {
      expect(file.startsWith("starter/")).toBe(false);
      expect(file).not.toMatch(/^(?:apps|packages|\.github|patches)\//);
      expect(file).not.toMatch(/^(?:AGENTS\.md|FEATURE_MAP\.md|\.env(?:\..*)?)$/);
      expect(file).not.toMatch(/playground/i);
    }

    const packagedPkg = JSON.parse(files.find((file) => file.path === "package.json")!.data.toString("utf8"));
    expect(packagedPkg.patchedDependencies).toBeUndefined();
    expect(packagedPkg.pnpm?.patchedDependencies).toBeUndefined();
  });

  it("produces deterministic bytes matching buildStarterArtifact", () => {
    const { repoDir } = createHermeticStarterCheckout();
    const first = buildStarterArtifact(repoDir);
    const second = buildStarterArtifact(repoDir);
    expect(first.archive.equals(second.archive)).toBe(true);
    expect(first.manifest).toEqual(second.manifest);
  });

  it("rejects mismatched or malformed --tag arguments", () => {
    const { repoDir } = createHermeticStarterCheckout();
    const mismatch = spawnSync(
      process.execPath,
      [join(repoDir, "scripts/export-starter-artifact.mjs"), "--check", "--tag", "v99.99.99"],
      { cwd: repoDir, encoding: "utf8" },
    );
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toMatch(/does not match release tag v99\.99\.99/);

    const malformed = spawnSync(
      process.execPath,
      [join(repoDir, "scripts/export-starter-artifact.mjs"), "--check", "--tag", "not-a-tag"],
      { cwd: repoDir, encoding: "utf8" },
    );
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).toMatch(/release tag must look like/);
  });
});
