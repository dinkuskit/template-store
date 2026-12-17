import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  exportPinnedSourceSnapshot,
  readPinnedSourceCommit,
  readSourcePinMetadata,
} from "./lib/source-snapshot.mjs";

const root = resolve(import.meta.dirname, "..");
const sourceRoot = resolve(root, ".artifacts/source-deps");
const commerceRoot = resolve(sourceRoot, "commerce");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const pin = manifest.dinkuskit?.sourcePins?.commerce;
const repository = pin?.repository;
const commit = pin?.commit;
const tag = pin?.tag ?? null;
if (
  repository !== "https://github.com/dinkuskit/commerce.git" ||
  !/^[0-9a-f]{40}$/u.test(commit)
) {
  throw new Error("package.json Commerce source pin must be the public git repository and a full commit.");
}

const meta = readSourcePinMetadata(commerceRoot);
if (
  !existsSync(resolve(commerceRoot, ".git")) &&
  existsSync(resolve(commerceRoot, "package.json")) &&
  meta?.commit === commit &&
  meta?.repository === repository
) {
  console.log(`source prep: commerce ${commit.slice(0, 12)} ready`);
  process.exit(0);
}

if (!commerceRoot.startsWith(`${sourceRoot}/`)) {
  throw new Error("Refusing to replace a source dependency outside .artifacts/source-deps.");
}
exportPinnedSourceSnapshot({ repository, commit, tag, destDir: commerceRoot });
if (existsSync(resolve(commerceRoot, ".git")) || readPinnedSourceCommit(commerceRoot) !== commit) {
  throw new Error("Prepared Commerce source did not resolve to the exact pinned commit.");
}
console.log(`source prep: commerce ${commit.slice(0, 12)} ready`);
