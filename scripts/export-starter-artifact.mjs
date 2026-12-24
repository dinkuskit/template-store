#!/usr/bin/env node

/**
 * Packs starter/ as a merchant gets it: starter.tar.gz and the manifest.json dinkuskit/create reads. It takes the files
 * from the commit that is checked out, and publishes nothing.
 *
 * Usage: node scripts/export-starter-artifact.mjs [--out <folder>] [--check]
 *   --out    Where the two files go (default runs/starter-artifact)
 *   --check  Writes nothing: packs twice, compares, and checks the contents. With --out, checks the two files there
 *            against this commit as well.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ARCHIVE, MANIFEST, StarterArchiveError, buildStarterArtifact, manifestText, verifyStarterArtifact } from "./lib/starter-archive.mjs";

const root = resolve(import.meta.dirname, "..");

function main() {
  let options;
  try {
    ({ values: options } = parseArgs({ options: { out: { type: "string" }, check: { type: "boolean" } } }));
  } catch (error) {
    console.error(`${error.message}\nusage: node scripts/export-starter-artifact.mjs [--out <folder>] [--check]`);
    return 2;
  }
  const { archive, manifest } = buildStarterArtifact(root);
  const folder = resolve(options.out ?? join(root, "runs/starter-artifact"));
  if (options.check) {
    const again = buildStarterArtifact(root);
    if (!archive.equals(again.archive) || manifestText(manifest) !== manifestText(again.manifest)) throw new StarterArchiveError("packing twice gave two archives");
    if (options.out) {
      const written = readFileSync(join(folder, ARCHIVE));
      const claimed = JSON.parse(readFileSync(join(folder, MANIFEST), "utf8"));
      verifyStarterArtifact(written, claimed);
      if (!written.equals(archive) || manifestText(claimed) !== manifestText(manifest)) throw new StarterArchiveError(`${folder} is not this commit's archive`);
    }
  } else {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ARCHIVE), archive);
    writeFileSync(join(folder, MANIFEST), manifestText(manifest));
  }
  console.log(`starter archive: ${options.check ? "ok" : folder}\n${manifestText(manifest).trimEnd()}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (!(error instanceof StarterArchiveError) && error.code !== "ENOENT") throw error;
  console.error(`starter archive: ${error.message}`);
  process.exitCode = 1;
}
