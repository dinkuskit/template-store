/**
 * The archive a merchant's new store is made from: starter.tar.gz, with the store's files at its root, and the
 * manifest.json dinkuskit/create checks it against. Packing reads one commit of this repository and never the working
 * folder, so what is on a computer beside the committed files can't get in. Reading trusts nothing it is given.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { constants, gunzipSync, gzipSync } from "node:zlib";

export const SOURCE_REPOSITORY = "dinkuskit/template-store";
export const ARCHIVE = "starter.tar.gz";
export const MANIFEST = "manifest.json";
/** A store without one of these can't be made. */
export const REQUIRED_FILES = Object.freeze([".gitignore", ".nvmrc", "package.json", "pnpm-lock.yaml"]);
/**
 * All a merchant gets, by file or by folder and kind of file. A file in starter/ that nothing here names stops the
 * export, so a new one is a decision. dinkuskit/create keeps its own list of the top names (MERCHANT_PATHS); add one
 * there first.
 */
const FILES = new Set([
  ...REQUIRED_FILES, "LICENSE", "README.md", "astro.config.mjs", "emdash-env.d.ts", "pnpm-workspace.yaml", "tsconfig.json",
  "wrangler.jsonc", "seed/seed.json",
]);
const FOLDERS = [
  /^seed\/merch\/[\w-]+\.svg$/u,
  /^docs\/[\w-]+\.md$/u,
  /^public\/(?:[\w-]+\/)*[\w.-]+\.(?:svg|png|jpe?g|webp|avif|ico|woff2?|txt)$/u,
  /^scripts\/(?:lib\/)?[\w-]+\.(?:mjs|ts|sh)$/u,
  /^src\/(?:[\w-]+\/|\[[\w-]+\]\/)*(?:[\w-]|\[(?:\.\.\.)?[\w-]+\])[\w.[\]-]*\.(?:astro|css|json|mjs|ts)$/u,
  /^tests\/[\w-]+\.test\.mjs$/u,
];
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const TEST_TOOLS = ["@playwright/test", "playwright", "better-sqlite3"];
const PUBLISHED = /^[\^~]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
/** This repository's folders and files for the people who work on it. */
const GOVERNANCE = /^(?:\.(?!gitignore$|nvmrc$)[^/]+|(?!README\.)[A-Z_]+\.md|design\.md|proof|skills|apps|packages|bin)(?:\/|$)/u;
/** Google's own list of product kinds has "Playground" in it. */
const TAXONOMY = "src/features/product-category/taxonomy.json";
const BLOCK = 512;
/** Every entry's time, so that the bytes follow from the files alone: 1980-01-01, the earliest a zip can hold too. */
const TIME = 315_532_800;

export class StarterArchiveError extends Error {}
const fail = (message) => { throw new StarterArchiveError(message); };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function isAllowed(path) {
  return FILES.has(path) || FOLDERS.some((pattern) => pattern.test(path));
}

/** A plain relative path, written one way, that means the same file on every computer. */
function assertSafePath(path) {
  if (!path || path.startsWith("/") || /^[a-z]:/iu.test(path) || /[\\\0-\x1f\x7f]/u.test(path)
    || path.split("/").some((part) => part === "" || part === "." || part === "..")) fail(`unsafe path: ${JSON.stringify(path)}`);
}

function assertInventory(paths) {
  const seen = new Map();
  for (const path of paths) {
    assertSafePath(path);
    // Folders too: "Docs/a.md" and "docs/b.md" are one folder on some computers.
    for (let name = path; name !== "."; name = posix.dirname(name)) {
      const folded = name.normalize("NFC").toLowerCase();
      const other = seen.get(folded);
      if (other !== undefined && (other !== name || name === path)) fail(`${name} and ${other} are one path on some computers`);
      seen.set(folded, name);
    }
  }
  const unexpected = paths.filter((path) => !isAllowed(path));
  if (unexpected.length > 0) fail(`not on the list of files a merchant gets (scripts/lib/starter-archive.mjs): ${unexpected.join(", ")}`);
  const missing = REQUIRED_FILES.filter((path) => !paths.includes(path));
  if (missing.length > 0) fail(`missing: ${missing.join(", ")}`);
}

/** Reads blobs, never files on disk, so no line-ending setting changes what is packed. */
function git(root, args, input) {
  const { status, stdout, stderr, error } = spawnSync("git", args, { cwd: root, input, maxBuffer: 512 * 1024 * 1024 });
  if (status !== 0) fail(`git ${args[0]} failed: ${(error?.message ?? String(stderr)).trim()}`);
  return stdout;
}

/** The files of starter/ in the commit checked out in `root`, which has to hold every change made to them. */
export function readStarterCommit(root) {
  const commit = String(git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const changed = String(git(root, ["status", "--porcelain", "--untracked-files=all", "--", "starter"])).trim();
  if (changed) fail(`starter/ has changes that no commit holds, and the archive names its commit:\n${changed}`);
  const entries = String(git(root, ["ls-tree", "-r", "-z", "--full-tree", commit, "starter/"])).split("\0").filter(Boolean).map((entry) => {
    const [, mode, type, object, path] = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/su.exec(entry) ?? fail(`unreadable git entry: ${entry}`);
    const name = path.slice("starter/".length);
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) fail(`${name} is a link or a submodule, not a file`);
    return { path: name, executable: mode === "100755", object };
  });
  const blobs = git(root, ["cat-file", "--batch"], entries.map(({ object }) => `${object}\n`).join(""));
  let at = 0;
  const files = entries.map(({ path, executable, object }) => {
    const end = blobs.indexOf(10, at);
    const [name, type, size] = blobs.toString("utf8", at, end).split(" ");
    if (name !== object || type !== "blob") fail(`git gave no contents for ${path}`);
    const data = Buffer.from(blobs.subarray(end + 1, end + 1 + Number(size)));
    at = end + 1 + Number(size) + 1;
    return { path, executable, data };
  });
  return { commit, files };
}

function header({ path, type, mode, size }) {
  const name = Buffer.from(path);
  let split = 0;
  if (name.length > 100) {
    // POSIX keeps a long path in two fields, parted at a slash.
    split = name.indexOf("/", name.length - 101);
    if (split <= 0 || split > 155 || split === name.length - 1) fail(`path too long for a plain tar: ${path}`);
  }
  const block = Buffer.alloc(BLOCK);
  const octal = (value, offset, length) => block.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, "latin1");
  name.copy(block, 0, split ? split + 1 : 0);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(TIME, 136, 12);
  block.fill(" ", 148, 156);
  block.write(type, 156, "latin1");
  block.write("ustar\x0000", 257, "latin1");
  octal(0, 329, 8);
  octal(0, 337, 8);
  if (split) name.copy(block, 345, 0, split);
  block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

/** The files as a POSIX ustar archive: folders and plain files in one order, no owner, one time and two modes. */
export function packTar(files) {
  assertInventory(files.map(({ path }) => path));
  const folders = new Set();
  for (const { path } of files) for (let name = posix.dirname(path); name !== "."; name = posix.dirname(name)) folders.add(`${name}/`);
  const entries = [
    ...[...folders].map((path) => ({ path, type: "5", mode: 0o755, data: Buffer.alloc(0) })),
    ...files.map(({ path, executable, data }) => ({ path, type: "0", mode: executable ? 0o755 : 0o644, data })),
  ].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return Buffer.concat([
    ...entries.flatMap(({ data, ...entry }) => [header({ ...entry, size: data.length }), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]),
    Buffer.alloc(2 * BLOCK),
  ]);
}

/** The archive of the commit checked out in `root`, and its manifest. Writes nothing. */
export function buildStarterArtifact(root) {
  const { commit, files } = readStarterCommit(root);
  const archive = gzipSync(packTar(files), { level: constants.Z_BEST_COMPRESSION });
  // The gzip header names the system it was made on. "Unknown" is the same everywhere.
  archive[9] = 255;
  const manifest = manifestFor(archive, files, commit);
  verifyStarterArtifact(archive, manifest);
  return { archive, manifest, files };
}

/** What the archive's own files say about it. */
function manifestFor(archive, files, sourceCommit) {
  const read = (path) => String(files.find((file) => file.path === path)?.data ?? fail(`missing: ${path}`));
  let pkg;
  try { pkg = JSON.parse(read("package.json")); } catch { fail("package.json is not JSON"); }
  return {
    sourceRepository: SOURCE_REPOSITORY,
    sourceCommit,
    starterVersion: pkg.version,
    sha256: sha256(archive),
    fileCount: files.length,
    unpackedBytes: files.reduce((sum, { data }) => sum + data.length, 0),
    expectedPnpm: /^pnpm@(\d+\.\d+\.\d+)$/u.exec(pkg.packageManager ?? "")?.[1] ?? fail("package.json packageManager names no exact pnpm"),
    emdashVersion: pkg.dependencies?.emdash,
  };
}

const text = (block, offset, length) => {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end < 0 ? length : end);
};
const number = (block, offset, length, what) => {
  const value = text(block, offset, length).trim();
  if (!/^[0-7]+$/u.test(value)) fail(`unreadable ${what} in the archive`);
  return Number.parseInt(value, 8);
};

/** The plain files in an archive, refusing everything but POSIX ustar files and folders with safe paths. */
export function readTar(tar) {
  const files = [];
  let at = 0;
  for (; ; at += BLOCK) {
    if (at + BLOCK > tar.length) fail("the archive ends early");
    const block = tar.subarray(at, at + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    if (block.toString("latin1", 257, 265) !== "ustar\x0000") fail("an entry is not POSIX ustar");
    const sum = block.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (number(block, 148, 8, "checksum") !== sum) fail("an entry's checksum is wrong");
    const prefix = text(block, 345, 155);
    const path = `${prefix ? `${prefix}/` : ""}${text(block, 0, 100)}`;
    const type = block.toString("latin1", 156, 157);
    const size = number(block, 124, 12, "size");
    const mode = number(block, 100, 8, "mode");
    if (type !== "0" && type !== "5") fail(`${path} is neither a plain file nor a folder`);
    if (text(block, 157, 100)) fail(`${path} is a link`);
    if (mode !== 0o644 && mode !== 0o755) fail(`${path} has mode ${mode.toString(8)}`);
    if (type === "5") {
      if (size !== 0 || !path.endsWith("/")) fail(`${path} is not a plain folder`);
      assertSafePath(path.slice(0, -1));
      continue;
    }
    assertSafePath(path);
    const start = at + BLOCK;
    if (start + size > tar.length) fail(`${path} ends early`);
    files.push({ path, executable: mode === 0o755, data: tar.subarray(start, start + size) });
    at += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (tar.length - at < 2 * BLOCK || tar.subarray(at).some((byte) => byte !== 0)) fail("the archive has something after its end");
  return files;
}

/** Fails unless the archive is what its manifest says and holds a merchant's store and nothing else. */
export function verifyStarterArtifact(archive, manifest) {
  let tar;
  try { tar = gunzipSync(archive); } catch { fail("the archive is not gzip"); }
  const files = readTar(tar);
  assertInventory(files.map(({ path }) => path));
  const commit = manifest?.sourceCommit;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/u.test(commit)) fail("the manifest names no full commit");
  const expected = manifestFor(archive, files, commit);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(expected.starterVersion ?? "")) fail("package.json has no version");
  if (!/^\d+\.\d+\.\d+$/u.test(expected.emdashVersion ?? "")) fail("package.json pins no exact emdash");
  for (const key of new Set([...Object.keys(expected), ...Object.keys(manifest)])) {
    if (manifest[key] !== expected[key]) fail(`the manifest's ${key} is ${JSON.stringify(manifest[key])}; the archive's is ${JSON.stringify(expected[key])}`);
  }
  const wrong = notTheMerchants(files);
  if (wrong.length > 0) fail(`the archive holds what is this repository's, not a merchant's:\n  ${wrong.join("\n  ")}`);
  return files;
}

/** Every module a file names, as written. The import guard reads the code properly; this looks at the archive alone. */
const SPECIFIER = /(?:\bfrom|\bimport|\bimport\(|\brequire\(|\bnew URL\()\s*["'`]([^"'`\n]+)["'`]/gu;

/** What in these files ties a store to this repository, or to anything npm doesn't have. */
export function notTheMerchants(files) {
  const found = [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const read = (path) => String(byPath.get(path)?.data ?? "");
  const pkg = JSON.parse(read("package.json"));
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, range] of Object.entries(pkg[field] ?? {})) {
      if (!PUBLISHED.test(range)) found.push(`package.json ${field}: ${name} ${range} is not a published version`);
      if (TEST_TOOLS.includes(name)) found.push(`package.json ${field}: ${name} is a tool of this repository's tests`);
      if (name === "@dinkuskit/inventory") found.push(`package.json ${field}: ${name} is only for this repository's demonstrations`);
    }
  }
  if (pkg.dependencies?.["@dinkuskit/host"] === undefined) found.push("package.json names no @dinkuskit/host");
  for (const key of ["dinkuskit", "pnpm", "workspaces", "sourcePins", "playgroundPlugins", "patchedDependencies"]) if (key in pkg) found.push(`package.json has "${key}"`);
  for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
    if (/prepare[:-]sources?|(?:^|[\s/])(?:apps|packages|\.\.)\//u.test(`${name} ${command}`)) found.push(`package.json scripts: ${name} runs this repository's tools`);
    if (/^(?:pre|post)?(?:install|prepare)$/u.test(name)) found.push(`package.json scripts: ${name} runs when a store is installed`);
  }
  for (const path of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    read(path).split("\n").forEach((line, index) => {
      if (/(?:workspace|github|file|link|git\+\w+|git):(?!\s)|codeload\.github\.com|\btarball:|^\s*directory:|patchedDependencies|^overrides:|^packages:\s*(?:$|\[)/u.test(line)
        // The lockfile's own list of packages has the name a workspace's list has.
        && !(path === "pnpm-lock.yaml" && line === "packages:")) found.push(`${path}:${index + 1}: ${line.trim()}`);
      if (path === "pnpm-lock.yaml" && TEST_TOOLS.some((name) => line.startsWith(`  ${name}@`) || line.startsWith(`  '${name}@`))) found.push(`${path}:${index + 1}: ${line.trim()}`);
    });
  }
  for (const { path, data } of files) {
    if (GOVERNANCE.test(path)) found.push(`${path} is for the people who work on this repository`);
    if (path === TAXONOMY) continue;
    if (/playground/iu.test(path)) found.push(`${path} is the playground's`);
    if (path === "pnpm-lock.yaml" || data.includes(0)) continue;
    const contents = String(data);
    contents.split("\n").forEach((line, index) => {
      const why = /playground/iu.test(line) ? "names the playground"
        : /prepare[:-]source|sourcePins|playgroundPlugins/u.test(line) ? "names this repository's source pins"
          : /packages\/host\b/u.test(line) ? "names packages/host" : null;
      if (why) found.push(`${path}:${index + 1} ${why}`);
    });
    if (!/\.(?:astro|css|mjs|ts)$/u.test(path)) continue;
    for (const [, specifier] of contents.matchAll(SPECIFIER)) {
      if (!specifier.startsWith(".")) continue;
      const target = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (target === ".." || target.startsWith("../")) found.push(`${path} reaches outside the store: ${specifier}`);
    }
  }
  return found;
}

export const manifestText = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;
