import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { headOf, PIN_STAMP, stripNestedGit, writePinStamp } from "../../scripts/lib/pinned-build.mjs";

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
