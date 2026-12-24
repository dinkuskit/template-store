#!/usr/bin/env node

/**
 * What `npm create @dinkuskit@latest` would put on a merchant's disk from the current commit, and what in it isn't
 * theirs: the ties to this repository's own packages, sources, playground and tests. It reads the commit and changes
 * nothing.
 *
 * Usage: node scripts/scaffold-proof-baseline.mjs [--report-only]
 * Reports either way. Without --report-only it exits 1 while a tie is left or the scaffold is larger than the baseline.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** What the scaffolder leaves out (dinkuskit/create, src/template-pin.mjs): these, and the repository's own dot folders. */
const LEFT_OUT = new Set(["AGENTS.md", "FEATURE_MAP.md", "design.md", "proof", "skills"]);
function isScaffolded(path) {
  const [top, ...inside] = path.split("/");
  return !LEFT_OUT.has(top) && !(top.startsWith(".") && inside.length > 0);
}
/** The scaffold of commit 5dc3b45, measured the same way: 497 files, 5.14 MB. */
export const BASELINE = Object.freeze({ files: 497, bytes: 5_136_080 });
const LARGEST = 15;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const TEST_TOOLS = ["@playwright/test", "better-sqlite3"];
/** The playground's Connect page is its own too, whatever it is called: every other store answers it with a 404. */
const PLAYGROUND_ROUTE = /^src\/pages\/(?:(?:api\/)?playground|connect-to-dinkuskit\.)/u;

function git(root, args, { mayFindNothing = false } = {}) {
  const { status, stdout, stderr, error } = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (mayFindNothing && status === 1) return "";
  if (status !== 0) throw new Error(`git ${args[0]} failed: ${(error?.message ?? stderr).trim()}`);
  return stdout;
}

/** The scaffold of the commit checked out in `root`. */
export function measureScaffold(root) {
  const commit = git(root, ["rev-parse", "HEAD"]).trim();
  const files = git(root, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]).split("\0").filter(Boolean).map((entry) => {
    const tab = entry.indexOf("\t");
    return { path: entry.slice(tab + 1), bytes: Number(entry.slice(0, tab).split(/\s+/u)[3]) || 0 };
  }).filter(({ path }) => isScaffolded(path));
  const read = (path) => JSON.parse(git(root, ["show", `${commit}:${path}`]));
  const manifests = files.filter(({ path }) => /(?:^|\/)package\.json$/u.test(path)).map(({ path }) => ({ path, manifest: read(path) }));
  const { dinkuskit = {}, scripts = {}, devDependencies = {} } = manifests.find(({ path }) => path === "package.json")?.manifest ?? {};

  const playground = files.filter(({ path }) => /playground/iu.test(path));
  const routes = files.filter(({ path }) => PLAYGROUND_ROUTE.test(path));
  const hostByPath = git(root, ["grep", "-nE", String.raw`(from|import\(|import) *["'][^"']*packages/host/`, commit, "--", "*.ts", "*.mjs", "*.astro"], { mayFindNothing: true })
    .split("\n").filter(Boolean).map((line) => line.slice(commit.length + 1)).filter((line) => isScaffolded(line) && !line.startsWith("packages/host/"))
    .map((line) => line.split(":").slice(0, 2).join(":"));
  const ties = [
    ["workspace:* dependencies", manifests.flatMap(({ path, manifest }) => DEPENDENCY_FIELDS.flatMap((field) =>
      Object.entries(manifest[field] ?? {}).filter(([, range]) => range.startsWith("workspace:")).map(([name, range]) => `${path} ${field}: ${name} ${range}`)))],
    ...["sourcePins", "playgroundPlugins"].map((key) => [`dinkuskit.${key}`, Object.entries(dinkuskit[key] ?? {}).map(([name, pin]) => `${name} ${pin.tag ?? pin.commit}`)]),
    ["prepare:sources", Object.entries(scripts).filter(([name, command]) => name === "prepare:sources" || /\bprepare:sources\b|prepare-source-deps/u.test(command)).map(([name, command]) => `${name}: ${command}`)],
    ["playground routes", routes.map(({ path }) => path)],
    ["other playground files", playground.filter((file) => !routes.includes(file)).map(({ path }) => path)],
    ["browser and database test tools", TEST_TOOLS.filter((name) => name in devDependencies).map((name) => `devDependencies: ${name} ${devDependencies[name]}`)],
    // A store that installs @dinkuskit/host from npm has no packages/host to reach into.
    ["imports of packages/host by its path", hostByPath],
  ].map(([kind, found]) => ({ kind, found }));
  return {
    commit,
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    largest: files.toSorted((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)).slice(0, LARGEST),
    ties,
  };
}

const signed = (number) => `${number > 0 ? "+" : ""}${number}`;
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;

export function reportScaffold({ commit, files, bytes, largest, ties }) {
  const found = ties.filter((tie) => tie.found.length > 0);
  return [
    `scaffold of ${commit}`,
    `files: ${files} (baseline ${BASELINE.files}, ${signed(files - BASELINE.files)})`,
    `unpacked bytes: ${bytes}, ${megabytes(bytes)} (baseline ${BASELINE.bytes}, ${megabytes(BASELINE.bytes)}, ${signed(bytes - BASELINE.bytes)})`,
    "",
    `largest ${largest.length} files:`,
    ...largest.map((file) => `${String(file.bytes).padStart(9)}  ${file.path}`),
    "",
    `not the merchant's: ${found.reduce((sum, tie) => sum + tie.found.length, 0)} in ${found.length} of ${ties.length} kinds`,
    ...ties.flatMap(({ kind, found: list }) => [`- ${kind}: ${list.length}`, ...list.map((item) => `    ${item}`)]),
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const options = process.argv.slice(2), reportOnly = options.includes("--report-only");
  if (options.some((option) => option !== "--report-only")) {
    console.error("usage: node scripts/scaffold-proof-baseline.mjs [--report-only]");
    process.exit(2);
  }
  const scaffold = measureScaffold(resolve(import.meta.dirname, ".."));
  console.log(reportScaffold(scaffold));
  const clean = scaffold.ties.every(({ found }) => found.length === 0) && scaffold.files <= BASELINE.files && scaffold.bytes <= BASELINE.bytes;
  if (!clean && !reportOnly) process.exit(1);
}
