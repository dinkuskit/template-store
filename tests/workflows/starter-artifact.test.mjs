import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { REQUIRED_FILES, buildStarterArtifact, isAllowed, notTheMerchants, packTar, readTar, verifyStarterArtifact } from "../../scripts/lib/starter-archive.mjs";

const repository = resolve(import.meta.dirname, "../..");
/** Written this way so that no guard takes these samples for this repository's own ties. */
const HOST_PATH = ["packages", "host"].join("/");
const PACKAGE = {
  name: "store", version: "1.2.3", packageManager: "pnpm@11.9.0", scripts: { dev: "astro dev" },
  dependencies: { "@dinkuskit/host": "^0.1.0", emdash: "1.8.0" }, devDependencies: { wrangler: "4.145.0" },
};
const STORE = {
  ".gitignore": "node_modules/\n", ".nvmrc": "24.22.0\n", "package.json": JSON.stringify(PACKAGE), "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\npackages:\n\n  emdash@1.8.0: {}\n",
  "src/pages/index.astro": "---\nimport { shop } from \"../shop.js\";\n---\n", "src/shop.ts": "export const shop = 1;\n", "scripts/dev-fresh.sh": "#!/bin/sh\n",
};
const asFiles = (store) => Object.entries(store).map(([path, data]) => ({ path, data: Buffer.from(data), executable: path.endsWith(".sh") }));

/** A committed repository whose starter/ holds these files. */
function checkout(t, store = STORE, { after = () => {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "starter-artifact-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const done = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git("init", "--quiet");
  for (const { path, data, executable } of asFiles(store)) {
    mkdirSync(dirname(join(root, "starter", path)), { recursive: true });
    writeFileSync(join(root, "starter", path), data);
    if (executable) chmodSync(join(root, "starter", path), 0o755);
  }
  writeFileSync(join(root, "outside.txt"), "not a merchant's\n");
  after(root);
  git("add", "--all", "--force");
  git("commit", "--quiet", "--message", "store");
  return { root, git };
}

test("the same commit gives the same bytes, wherever and however it was checked out", (t) => {
  const { root, git } = checkout(t);
  const first = buildStarterArtifact(root);
  // Another checkout, with other line endings, permissions and times on disk.
  const copy = mkdtempSync(join(tmpdir(), "starter-artifact-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["clone", "--quiet", "--config", "core.autocrlf=true", root, copy]).status, 0);
  assert.match(readFileSync(join(copy, "starter/.nvmrc"), "utf8"), /\r\n$/u);
  const second = buildStarterArtifact(copy);
  assert.ok(first.archive.equals(second.archive));
  assert.deepEqual(second.manifest, first.manifest);
  assert.equal(first.archive[9], 255, "the gzip header names no system");
  assert.equal(first.archive.readUInt32LE(4), 0, "and no time");

  const { sha256, ...rest } = first.manifest;
  assert.equal(sha256, createHash("sha256").update(first.archive).digest("hex"));
  assert.deepEqual(Object.keys(first.manifest), ["sourceRepository", "sourceCommit", "starterVersion", "sha256", "fileCount", "unpackedBytes", "expectedPnpm", "emdashVersion"]);
  assert.deepEqual(rest, {
    sourceRepository: "dinkuskit/template-store", sourceCommit: git("rev-parse", "HEAD"), starterVersion: "1.2.3", fileCount: Object.keys(STORE).length,
    unpackedBytes: Object.values(STORE).reduce((sum, data) => sum + Buffer.byteLength(data), 0), expectedPnpm: "11.9.0", emdashVersion: "1.8.0",
  });
});

test("the archive has the store at its root, with plain files, folders and two modes, and tar reads it", (t) => {
  const { root } = checkout(t);
  const { archive } = buildStarterArtifact(root);
  const files = readTar(gunzipSync(archive));
  assert.deepEqual(files.map(({ path }) => path), Object.keys(STORE).sort());
  for (const { path, data, executable } of files) {
    assert.equal(String(data), STORE[path]);
    assert.equal(executable, path === "scripts/dev-fresh.sh");
  }
  const listed = spawnSync("tar", ["-tzf", "-"], { input: archive, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trim().split("\n"), [...Object.keys(STORE), "scripts/", "src/", "src/pages/"].sort());
});

test("a path too long for one field is kept whole", () => {
  const path = `src/${"folder-with-a-long-name/".repeat(6)}page.ts`;
  assert.ok(path.length > 100);
  assert.ok(readTar(packTar(asFiles({ ...STORE, [path]: "" }))).some((file) => file.path === path));
});

test("the export takes the commit, and refuses to guess about anything beside it", (t) => {
  const { root } = checkout(t);
  writeFileSync(join(root, "starter/src/shop.ts"), "export const shop = 2;\n");
  assert.throws(() => buildStarterArtifact(root), /changes that no commit holds[\s\S]*src\/shop\.ts/u);
  writeFileSync(join(root, "starter/src/shop.ts"), STORE["src/shop.ts"]);
  writeFileSync(join(root, "starter/src/new.ts"), "");
  assert.throws(() => buildStarterArtifact(root), /new\.ts/u);
});

test("the export stops on a missing file, one nobody listed, a link and names that are one on some computers", (t) => {
  for (const name of REQUIRED_FILES) {
    const { [name]: gone, ...rest } = STORE;
    assert.ok(gone);
    assert.throws(() => buildStarterArtifact(checkout(t, rest).root), new RegExp(`missing: ${name.replaceAll(".", "\\.")}`, "u"));
  }
  for (const path of ["AGENTS.md", "notes.txt", ".env", ".npmrc", "src/key.pem", "bin/run", "tests/helper.mjs", "docs/deep/page.md"]) {
    assert.throws(() => buildStarterArtifact(checkout(t, { ...STORE, [path]: "" }).root), /not on the list of files a merchant gets/u, path);
  }
  const linked = checkout(t, STORE, { after: (root) => symlinkSync("../outside.txt", join(root, "starter/README.md")) });
  assert.throws(() => buildStarterArtifact(linked.root), /README\.md is a link/u);
  for (const pair of [["src/Shop.ts", "src/shop.ts"], ["src/Features/a.ts", "src/features/b.ts"]]) {
    assert.throws(() => packTar(asFiles({ ...STORE, ...Object.fromEntries(pair.map((path) => [path, ""])) })), /one path on some computers/u, pair.join());
  }
  assert.throws(() => packTar(asFiles({ ...STORE, "src/../../outside.ts": "" })), /unsafe path/u);
});

/** Changes the header of one entry and signs it again. */
function tamper(path, change) {
  const tar = Buffer.from(packTar(asFiles(STORE)));
  let at = 0;
  while (tar.toString("latin1", at, at + 100).replace(/\0.*$/su, "") !== path) at += 512;
  const block = tar.subarray(at, at + 512);
  change(block);
  block.fill(" ", 148, 156);
  block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return tar;
}
const rename = (name) => (block) => { block.fill(0, 0, 100); block.write(name, 0, "utf8"); };

test("reading refuses links, devices, unsafe paths and anything but POSIX ustar", () => {
  const refused = (change, why) => assert.throws(() => readTar(tamper(".nvmrc", change)), why);
  for (const type of ["1", "2", "3", "4", "6", "g", "x", "L"]) refused((block) => block.write(type, 156), /neither a plain file nor a folder/u);
  refused((block) => block.write("target", 157), /is a link/u);
  refused((block) => block.write("ustar  \0", 257, "latin1"), /not POSIX ustar/u);
  refused((block) => block.write("0004755", 100), /has mode 4755/u);
  for (const name of ["/etc/passwd", "../up", "a/../../up", "a\\b", "./a", "a//b", "C:evil"]) refused(rename(name), /unsafe path/u);
  const tar = packTar(asFiles(STORE));
  assert.throws(() => readTar(tar.subarray(0, 1024)), /ends early/u);
  assert.throws(() => readTar(Buffer.concat([tar, Buffer.from("more".padEnd(512, "."))])), /after its end/u);
  const broken = Buffer.from(tar);
  broken[0] ^= 1;
  assert.throws(() => readTar(broken), /checksum/u);
});

test("an archive has to be what its manifest says, no more and no less", (t) => {
  const { archive, manifest } = buildStarterArtifact(checkout(t).root);
  assert.ok(verifyStarterArtifact(archive, manifest));
  const wrong = {
    sourceRepository: "someone/else", sourceCommit: "main", starterVersion: "9.9.9", sha256: "0".repeat(64), fileCount: manifest.fileCount + 1,
    unpackedBytes: 0, expectedPnpm: "10.0.0", emdashVersion: "1.7.1", extra: true,
  };
  for (const [key, value] of Object.entries(wrong)) assert.throws(() => verifyStarterArtifact(archive, { ...manifest, [key]: value }), new RegExp(key === "sourceCommit" ? "commit" : key, "u"), key);
  const { sha256, ...without } = manifest;
  assert.ok(sha256);
  assert.throws(() => verifyStarterArtifact(archive, without), /sha256/u);
  assert.throws(() => verifyStarterArtifact(gzipSync(gunzipSync(archive), { level: 1 }), manifest), /sha256/u);
  assert.throws(() => verifyStarterArtifact(Buffer.from("no"), manifest), /not gzip/u);
});

test("nothing that ties a store to this repository gets in", () => {
  const withPackage = (change) => ({ ...STORE, "package.json": JSON.stringify({ ...PACKAGE, ...change }) });
  const refused = [
    ...["workspace:*", "github:dinkuskit/inventory#1", "file:../host.tgz", "link:../host", "git+https://example.test/a.git", "latest", "*", ">=1.0.0"].map((range) =>
      [withPackage({ dependencies: { ...PACKAGE.dependencies, extra: range } }), /is not a published version/u]),
    ...["@playwright/test", "better-sqlite3"].map((name) => [withPackage({ devDependencies: { [name]: "1.0.0" } }), /this repository's tests/u]),
    [withPackage({ dependencies: { ...PACKAGE.dependencies, "@dinkuskit/inventory": "1.0.0" } }), /demonstrations/u],
    [withPackage({ dependencies: { emdash: "1.8.0" } }), /names no @dinkuskit\/host/u],
    [withPackage({ dinkuskit: { sourcePins: {} } }), /has "dinkuskit"/u],
    [withPackage({ patchedDependencies: { emdash: "patches/emdash.patch" } }), /has "patchedDependencies"/u],
    [withPackage({ scripts: { "prepare:sources": "node scripts/x.mjs" } }), /this repository's tools/u],
    [withPackage({ scripts: { dev: "astro dev --config apps/demo.mjs" } }), /this repository's tools/u],
    [withPackage({ scripts: { postinstall: "node scripts/x.mjs" } }), /when a store is installed/u],
    [{ ...STORE, "pnpm-lock.yaml": "importers:\n\n  .:\n    dependencies:\n      a:\n        specifier: workspace:*\n" }, /pnpm-lock\.yaml:6/u],
    [{ ...STORE, "pnpm-lock.yaml": "packages:\n\n  a@file:../a.tgz:\n    resolution: {tarball: file:../a.tgz}\n" }, /pnpm-lock\.yaml:3/u],
    [{ ...STORE, "pnpm-lock.yaml": "packages:\n\n  better-sqlite3@12.0.0:\n" }, /better-sqlite3/u],
    [{ ...STORE, "pnpm-workspace.yaml": "overrides:\n  emdash: 1.7.1\n" }, /overrides/u],
    [{ ...STORE, "pnpm-workspace.yaml": "packages:\n  - packages/*\n" }, /pnpm-workspace\.yaml:1/u],
    [{ ...STORE, "src/pages/playground/index.astro": "" }, /is the playground's/u],
    [{ ...STORE, "src/shop.ts": "// as the playground does\n" }, /names the playground/u],
    [{ ...STORE, "src/shop.ts": `import "../${HOST_PATH}/src/index.ts";\n` }, /names packages\/host/u],
    [{ ...STORE, "src/shop.ts": "import x from \"../../scripts/x.mjs\";\n" }, /reaches outside the store/u],
    [{ ...STORE, "src/shop.ts": "export * from '../../tests/x.mjs';\n" }, /reaches outside the store/u],
    [{ ...STORE, "src/shop.ts": "const x = await import(\"../../bin/x.mjs\");\n" }, /reaches outside the store/u],
    [{ ...STORE, "AGENTS.md": "" }, /people who work on this repository/u],
    [{ ...STORE, ".github/workflows/ci.yml": "" }, /people who work on this repository/u],
  ];
  assert.deepEqual(notTheMerchants(asFiles(STORE)), []);
  for (const [store, why] of refused) assert.match(notTheMerchants(asFiles(store)).join("\n"), why);
});

test("this repository's starter holds only files on the list, all it needs, and nothing of the repository's", () => {
  const listed = spawnSync("git", ["ls-files", "-z", "--", "starter"], { cwd: repository, encoding: "utf8" }).stdout.split("\0").filter(Boolean).map((path) => path.slice("starter/".length));
  assert.deepEqual(listed.filter((path) => !isAllowed(path)), []);
  for (const path of [...REQUIRED_FILES, "README.md", "LICENSE", "astro.config.mjs", "wrangler.jsonc", "tsconfig.json", "emdash-env.d.ts", "seed/seed.json"]) assert.ok(listed.includes(path), path);
  assert.deepEqual(notTheMerchants(listed.map((path) => ({ path, data: readFileSync(join(repository, "starter", path)) }))), []);
});

test("--check writes nothing, and holds a folder to this commit", (t) => {
  const { root, git } = checkout(t);
  for (const file of ["scripts/export-starter-artifact.mjs", "scripts/lib/starter-archive.mjs"]) cpSync(join(repository, file), join(root, file), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, "scripts/export-starter-artifact.mjs"), ...args], { cwd: root, encoding: "utf8" });
  const out = join(root, "out");
  assert.equal(run("--check").status, 0);
  assert.throws(() => readFileSync(join(root, "runs/starter-artifact/manifest.json")), /ENOENT/u);
  assert.equal(run("--check", "--out", out).status, 1, "nothing is there yet");
  assert.equal(run("--out", out).status, 0);
  assert.equal(run("--check", "--out", out).status, 0);
  writeFileSync(join(root, "starter/src/shop.ts"), "export const shop = 2;\n");
  git("commit", "--quiet", "--all", "--message", "change");
  const stale = run("--check", "--out", out);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /is not this commit's archive/u);
  assert.equal(run("--check", "--tag", "v1.2.3").status, 0);
  const wrongTag = run("--check", "--tag", "v9.9.9");
  assert.equal(wrongTag.status, 1);
  assert.match(wrongTag.stderr, /does not match release tag v9\.9\.9/u);
  const badTag = run("--check", "--tag", "1.2.3");
  assert.equal(badTag.status, 1);
  assert.match(badTag.stderr, /release tag must look like/u);
  assert.equal(run("--publish").status, 2);
});
