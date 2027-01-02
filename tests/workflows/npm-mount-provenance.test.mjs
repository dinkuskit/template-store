import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { publishedPluginDir } from "../../starter/scripts/lib/store-plugins.mjs";
import { PLUGIN_IDS } from "@dinkuskit/host";

const root = resolve(import.meta.dirname, "../..");

test("starter npm mounts use exact registry pins and expected runtime IDs", () => {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const names = ["commerce", "payments", "email", "courier", "host", "inventory"];
  for (const name of names) {
    const spec = packageJson.dependencies[`@dinkuskit/${name}`];
    assert.match(spec ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u, `@dinkuskit/${name} must be exact-pinned`);
  }
  for (const name of names) {
    assert.match(lock, new RegExp(`^  '@dinkuskit/${name}@[^:]+':$`, "mu"));
  }
  assert.doesNotMatch(lock, /@dinkuskit\/(?:commerce|payments|email|courier|host|inventory)@.*(?:file:|link:|github:|git:|workspace:)/iu);
  assert.deepEqual(
    { commerce: PLUGIN_IDS.commerce, payments: PLUGIN_IDS.payments, email: PLUGIN_IDS.email },
    { commerce: "r_gshdrqaldna3r7sn", payments: "r_3brsc2on3bu673rn", email: "r_u4r5iuhb2q7onxac" },
  );
  for (const name of ["commerce", "payments", "email"]) {
    assert.ok(publishedPluginDir(name, root), `${name} published plugin directory`);
  }
});

test("npm mount resolver fails closed when a mounted plugin is missing its companion descriptor file", () => {
  const dir = mkdtempSync(join(tmpdir(), "npm-mount-negative-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@dinkuskit/payments": "0.8.0" } }));
    const sandboxDir = join(dir, "node_modules", "@dinkuskit", "payments", "dist", "sandbox");
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(
      join(dir, "node_modules", "@dinkuskit", "payments", "package.json"),
      JSON.stringify({
        name: "@dinkuskit/payments",
        version: "0.8.0",
        exports: { "./sandbox": "./dist/sandbox/plugin.mjs" },
      }),
    );
    // plugin.mjs resolves, but its required companion descriptor index.mjs is absent.
    writeFileSync(join(sandboxDir, "plugin.mjs"), "export default {};\n");
    assert.throws(() => publishedPluginDir("payments", dir), /missing required index\.mjs or plugin\.mjs/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
