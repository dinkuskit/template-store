import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PAIRED_COMMERCE_DIR_ENV,
  hasRegistryBuild,
  pairedCommerceDescriptor,
  pairedCommerceRuntimeId,
  resolvePairedCommerceDir,
} from "../../starter/scripts/lib/paired-commerce.mjs";
import { pairedCommerceDefaultDir, pairedCommercePin, pairedCommerceProfile, playgroundCommercePin } from "../../scripts/lib/playground-commerce.mjs";
import { pairedHostPlugins } from "../../starter/scripts/lib/paired-host-plugins.mjs";
import { PLUGIN_IDS } from "../../starter/scripts/lib/store-plugins.mjs";
import { courierSenders } from "../../packages/host/src/senders.ts";

const PIN = { repository: "https://github.com/dinkuskit/commerce.git", tag: "v0.7.0-beta.4", commit: "b3494cbcb932680c16dda0bebc6a6ffd68456a4d" };

function project(pin = PIN) {
  const root = mkdtempSync(join(tmpdir(), "paired-commerce-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", dinkuskit: { sourcePins: { commerce: pin } } }));
  return root;
}
function build(dir) {
  mkdirSync(join(dir, "dist/sandbox"), { recursive: true });
  writeFileSync(join(dir, "dist/sandbox/plugin.mjs"), "export default {};\n");
  writeFileSync(join(dir, "dist/sandbox/index.mjs"), "export default {};\n");
}

test("the pin is package.json's exact Commerce commit, and its tag names the Registry package", () => {
  const root = project();
  try {
    assert.deepEqual(pairedCommercePin(root), PIN);
    assert.equal(pairedCommerceProfile(PIN), "beta");
    assert.equal(pairedCommerceProfile({ ...PIN, tag: "v0.7.0" }), "stable");
    // The store may pin a commit no release has yet. The playground runs releases only.
    const { tag, ...unreleased } = PIN, untagged = project(unreleased);
    writeFileSync(join(untagged, "package.json"), JSON.stringify({ dinkuskit: { sourcePins: { commerce: unreleased }, playgroundPlugins: { commerce: unreleased } } }));
    try {
      assert.deepEqual(pairedCommercePin(untagged), unreleased);
      assert.equal(pairedCommerceProfile(unreleased), "stable");
      assert.throws(() => playgroundCommercePin(untagged), /playgroundPlugins\.commerce/);
    } finally {
      rmSync(untagged, { recursive: true, force: true });
    }
    assert.equal(pairedCommerceDefaultDir(PIN, root), join(root, ".artifacts/paired-commerce", PIN.commit));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  for (const bad of [{ ...PIN, repository: "https://example.invalid/commerce.git" }, { ...PIN, commit: "b3494cb" }, { ...PIN, tag: "main" }]) {
    const broken = project(bad);
    try {
      assert.throws(() => pairedCommercePin(broken), /sourcePins\.commerce/);
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  }
});

test("the mounted Commerce is the developer's checkout, else the npm release, else none", () => {
  const root = project();
  try {
    // A store whose packages were never installed says so instead of running without Commerce.
    assert.throws(() => resolvePairedCommerceDir({}, root), /@dinkuskit\/commerce is not installed\. Run `pnpm install`/);
    const installed = join(root, "node_modules/@dinkuskit/commerce");
    build(installed);
    const install = (version) => writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "@dinkuskit/commerce", version, exports: { "./sandbox": "./dist/sandbox/plugin.mjs" } }));
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { "@dinkuskit/commerce": "1.2.3" } }));
    install("1.2.3");
    assert.equal(resolvePairedCommerceDir({}, root), realpathSync(installed));
    // A stale install, or a linked checkout, never runs under the pinned release's name.
    install("1.2.2");
    assert.throws(() => resolvePairedCommerceDir({}, root), /pins @dinkuskit\/commerce 1\.2\.3, but 1\.2\.2 is installed/);
    // Set empty, the env means none (a Registry store build).
    assert.equal(resolvePairedCommerceDir({ [PAIRED_COMMERCE_DIR_ENV]: "" }, root), null);
    // A developer's checkout is used as built, never rebuilt; an unbuilt one is refused with the fix.
    const own = join(root, "my-commerce");
    assert.throws(() => resolvePairedCommerceDir({ [PAIRED_COMMERCE_DIR_ENV]: own }, root), /npm run build/);
    build(own);
    assert.equal(hasRegistryBuild(own), true);
    assert.equal(resolvePairedCommerceDir({ [PAIRED_COMMERCE_DIR_ENV]: own }, root), own);
    assert.equal(resolvePairedCommerceDir({ [PAIRED_COMMERCE_DIR_ENV]: "my-commerce" }, root), own);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a store mounts the exact npm releases package.json pins, under the ids the host and the courier call them by", async () => {
  const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
  const commerce = await pairedCommerceDescriptor(resolvePairedCommerceDir({}), pairedCommerceRuntimeId({}));
  const mounted = [commerce, ...await pairedHostPlugins({})];
  assert.deepEqual(mounted.map(({ id, version }) => [id, version]), [
    [PLUGIN_IDS.commerce, dependencies["@dinkuskit/commerce"]],
    [PLUGIN_IDS.payments, dependencies["@dinkuskit/payments"]],
    [PLUGIN_IDS.email, dependencies["@dinkuskit/email"]],
  ]);
  // The ids the Registry gives them, where a store's data already is.
  assert.deepEqual(mounted.map(({ id }) => id), ["r_gshdrqaldna3r7sn", "r_3brsc2on3bu673rn", "r_u4r5iuhb2q7onxac"]);
  assert.ok(mounted.every(({ entrypoint }) => entrypoint.includes("/node_modules/@dinkuskit/") && entrypoint.endsWith("/plugin.mjs")));
  // Email hears of orders only if Commerce's name leads to the id it is mounted under.
  assert.deepEqual({ ...courierSenders() }, { "dinkus-commerce": commerce.id });
});

test("a developer can swap Payments' build, leave it out, and add Ship", async () => {
  const root = mkdtempSync(join(tmpdir(), "paired-host-"));
  try {
    for (const name of ["index.mjs", "plugin.mjs"]) writeFileSync(join(root, name), 'export default { id: "x", version: "9.9.9" };\n');
    const ids = async (env) => (await pairedHostPlugins(env)).map(({ id, version }) => `${id} ${version === "9.9.9" ? "own" : "npm"}`);
    const { payments, email, ship } = PLUGIN_IDS;
    assert.deepEqual(await ids({ DINKUS_PAIRED_PAYMENTS_DIR: root }), [`${payments} own`, `${email} npm`]);
    assert.deepEqual(await ids({ DINKUS_PAIRED_PAYMENTS_DIR: "" }), [`${email} npm`]);
    assert.deepEqual(await ids({ DINKUS_PAIRED_SHIP_DIR: root }), [`${payments} npm`, `${email} npm`, `${ship} own`]);
    await assert.rejects(pairedHostPlugins({ DINKUS_PAIRED_SHIP_DIR: join(root, "nothing") }), /has no built plugin/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
