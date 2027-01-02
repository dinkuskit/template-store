import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { checkImportBoundaries } from "../../scripts/check-import-boundaries.mjs";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/check-import-boundaries.mjs");
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

/** A small store with a playground on top of it, whose merchant files import nothing they may not. */
const STORE = {
  "starter/tsconfig.json": `{ "extends": "./tsconfig.base.json", "compilerOptions": { "baseUrl": ".", "paths": { "@store/*": ["./src/*"], "@apps/*": ["../apps/*"], "@installed": ["./node_modules/installed/index.ts"] } } }`,
  "starter/tsconfig.base.json": `{ "compilerOptions": { "strict": true } }`,
  "starter/astro.config.mjs": `import { fileURLToPath } from "node:url";
import { plugins } from "./scripts/lib/plugins.mjs";
const source = fileURLToPath(new URL("./src", import.meta.url));
export default { ...(source ? {} : {}), vite: { resolve: { alias: { "@source": source, "@shell": new URL("./src/features/store-shell", import.meta.url).pathname } } } };`,
  "starter/scripts/lib/plugins.mjs": `import { seed } from "../seed.ts";\nexport const plugins = (name) => import(name);`,
  "starter/scripts/seed.ts": "export const seed = 1;",
  "starter/tests/smoke.test.mjs": `import "../scripts/seed.ts";\nimport "../src/worker.ts";`,
  "starter/pnpm-lock.yaml": "lockfileVersion: '9.0'",
  "starter/dist/server/entry.mjs": `import "../../../scripts/seed.ts";`,
  "packages/host/README.md": "---\ntitle: not a layout\n---\n# Host",
  "packages/host/LICENSE": "MIT",
  "packages/host/dist/index.js": `import "../../../scripts/seed.ts";`,
  "packages/host/src/index.ts": `export { a } from "./a.ts";`,
  "packages/host/src/a.ts": "export const a = 1;",
  "packages/host/tests/integration/plugins.mjs": "import { resolve } from \"node:path\";\nconst root = resolve(import.meta.dirname, \"../../../..\");\nexport const load = (dir) => import(`${root}/${dir}/fake.ts`);",
  "starter/src/worker.ts": `import { shell } from "./features/store-shell/index.js";\nexport default shell;`,
  "starter/src/middleware.ts": `import { shell } from "./features/store-shell/index.js";\nexport const onRequest = shell;`,
  "starter/src/features/store-shell/index.ts": `import "@installed";\nimport { a } from "@dinkuskit/host";\nimport "./global.css";\nimport copy from "./copy.json" with { type: "json" };\nimport type { Rate } from "./rates";\nexport const rates = import.meta.glob(["./rates/*.ts", "!./rates/old.ts"]);\nexport const shell = { a, copy, one: 1 as Rate };`,
  "starter/src/features/store-shell/global.css": `/* @import "../../../../apps/playground/src/a.css"; */\n@import "tokens.css";\n@import url("https://fonts.example/a.css");\nbody{background:url(/images/paper.svg);animation:a}\n@keyframes a{from{opacity:0}to{opacity:1}}`,
  "starter/src/features/store-shell/tokens.css": ":root{}",
  "starter/src/features/store-shell/copy.json": "{}",
  "starter/src/features/store-shell/rates.d.ts": "export type Rate = number;",
  "starter/src/features/store-shell/rates/us.ts": "export default 1;",
  "starter/src/features/store-shell/DemoGuide.astro": "",
  "starter/src/features/store-shell/Header.astro": `---\nimport { shell } from "@store/features/store-shell/index.js";\nimport DemoGuide from "./DemoGuide.astro";\n// import "../../../../apps/playground/src/contract.js" is only talked about here.\n---\n<!-- <script>import "../../../../apps/playground/src/contract.ts";</script> -->\n<p>Start an import (CSV), or write import("../../../../apps/playground/src/contract.js") {shell.a}</p>\n<DemoGuide />\n<script src="https://cdn.example/x.js" is:inline></script>\n<style>p{color:red}</style>`,
  "starter/src/pages/index.astro": `---\nimport Header from "../features/store-shell/Header.astro";\n---\n<Header />`,
  "starter/src/pages/about.md": "---\ntitle: About\n---\n# About",
  "starter/public/images/paper.svg": "<svg/>",
  "apps/playground/astro.config.mjs": `export default { integrations: [emdash({ plugins: [] }), storeOverlay({ name: "p", dir: ".", middleware: "src/middleware.ts", slots: { "src/features/store-shell/DemoGuide.astro": "src/Guide.astro" } })], vite: { resolve: { alias: { "@dinkuskit/commerce": source("index.ts") } } } };`,
  "apps/playground/src/middleware.ts": `import "../../../starter/src/features/store-shell/index.js";\nimport "../../../scripts/seed.ts";`,
  "apps/playground/src/contract.ts": "export type Demo = string;\nexport const demo = 1;",
  "apps/playground/src/Guide.astro": "<p>guide</p>",
  "apps/playground/src/a.css": "p{}",
  "apps/playground/src/pages/tour.astro": `---\nimport { demo } from "../contract.js";\n---\n{demo}`,
  "apps/playground/public/label.pdf": "%PDF",
  "apps/proof/src/stock.ts": "export const stock = 1;",
  "scripts/seed.ts": "export const seed = 1;",
  "tests/fake.ts": "export const fake = 1;",
};

function store(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "import-boundaries-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({ ...STORE, ...extra })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const failuresOf = (t, extra) => checkImportBoundaries(store(t, extra)).failures;

test("the merchant's store imports nothing outside it, and the overlays replace nothing in it", () => {
  const { status, stdout, stderr } = run();
  assert.equal(status, 0, stderr);
  assert.ok(Number(/^import boundaries: ok \((\d+) merchant files, 2 overlays\)$/mu.exec(stdout)?.[1]) > 150, stdout);
});

test("a store may use its own modules, packages, styles and globs, and the playground may use the store", (t) => {
  assert.deepEqual(failuresOf(t), []);
});

const CONTRACT = "apps/playground/src/contract.ts", GUIDE = "apps/playground/src/Guide.astro", SHEET = "apps/playground/src/a.css";
const TAX = "starter/src/features/tax/index.ts", CART = "starter/src/pages/cart.astro";
/** Each way to write an import: [what it is, the merchant's file, its text, the line, what is imported]. */
const WAYS = [
  ["a relative path", TAX, `export {};\nimport { demo } from "../../../../apps/playground/src/contract.js";`, 2, CONTRACT],
  ["a path without an extension", TAX, `import "../../../../apps/playground/src/contract";`, 1, CONTRACT],
  ["a TypeScript path", TAX, `import "../../../../apps/playground/src/contract.ts";`, 1, CONTRACT],
  ["a type alone", TAX, `import type { Demo } from "../../../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["a type in place", TAX, `export type D = import("../../../../apps/playground/src/contract.js").Demo;`, 1, CONTRACT],
  ["a re-export", TAX, `export * from "../../../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["an import as it runs", TAX, `export const load = () => import("../../../../apps/playground/src/contract.js");`, 1, CONTRACT],
  ["a template without values", TAX, "export const load = () => import(`../../../../apps/playground/src/contract.js`);", 1, CONTRACT],
  ["an import split over lines", "starter/src/pages/api/a.ts", `export const load = async () => {\n  await import(\n    "../../../../apps/playground/src/contract.js"\n  );\n};`, 2, CONTRACT],
  ["require", "starter/src/features/tax/a.cjs", `const { demo } = require("../../../../apps/playground/src/contract.ts");`, 1, CONTRACT],
  ["import equals", TAX, `import demo = require("../../../../apps/playground/src/contract.js");`, 1, CONTRACT],
  ["a reference", TAX, `/// <reference path="../../../../apps/playground/src/contract.ts" />\nexport {};`, 1, CONTRACT],
  ["a query", TAX, `import text from "../../../../apps/playground/src/contract.ts?raw";`, 1, CONTRACT],
  ["a glob", TAX, `export const all = import.meta.glob("../../../../apps/*/src/contract.ts");`, 1, CONTRACT],
  ["a glob behind a cast", TAX, `type Globbing = { glob(pattern: string): Record<string, unknown> };\nexport const all = (import.meta as unknown as Globbing).glob("../../../../apps/playground/src/con*.ts");`, 2, CONTRACT],
  ["a glob said to be there", TAX, `export const all = import.meta.glob!("../../../../apps/playground/src/con*.ts");`, 1, CONTRACT],
  ["one of several globs", TAX, `export const all = import.meta.glob(["./*.ts", "../../../../apps/playground/src/*.astro"]);`, 1, GUIDE],
  ["a tsconfig alias", TAX, `import "@apps/playground/src/contract.js";`, 1, CONTRACT],
  ["a glob by a tsconfig alias", TAX, `export const all = import.meta.glob("@apps/playground/src/con*.ts");`, 1, CONTRACT],
  ["tsconfig's baseUrl", TAX, `import "scripts/seed.js";`, 1, "starter/scripts/seed.ts"],
  ["a glob by tsconfig's baseUrl", TAX, `export const all = import.meta.glob("scripts/*.ts");`, 1, "starter/scripts/seed.ts"],
  ["an Astro alias", TAX, `import "@source/../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["an Astro alias and a way back up", TAX, `import "@shell/../../../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["the project's own root", TAX, `import "/scripts/seed.ts";`, 1, "starter/scripts/seed.ts"],
  ["a page's frontmatter", CART, `---\nimport Header from "../features/store-shell/Header.astro";\nimport Guide from "../../../apps/playground/src/Guide.astro";\n---\n<Guide />`, 3, GUIDE],
  ["frontmatter after a row of dashes", CART, `---\n/*\n-----\n Cart\n-----\n*/\nimport Guide from "../../../apps/playground/src/Guide.astro";\n---\n<Guide />`, 7, GUIDE],
  ["frontmatter closed on its last line", CART, `---\nimport Guide from "../../../apps/playground/src/Guide.astro"; ---\n<Guide />`, 2, GUIDE],
  ["a page's markup", CART, `---\nconst a = 1;\n---\n<p>\n{(await import("../../../apps/playground/src/contract.js")).demo}</p>`, 5, CONTRACT],
  ["a glob in a page's markup", CART, `<p>1</p>\n{Object.values(import.meta.glob("../../../apps/playground/src/*.astro", { eager: true })).map((m) => <m.default />)}`, 2, GUIDE],
  ["a page's script, after a tag that closes itself", CART, `---\nconst json = "{}", a = 2;\n---\n{a > 1 && <script type="application/json" data-a set:html={a > 1 ? json : ""} />}\n<p>it's</p>\n<script>\n  import { demo } from "../../../apps/playground/src/contract.ts";\n</script>`, 7, CONTRACT],
  ["a script tag's address", CART, `<h1>Cart</h1>\n<script src="../../../apps/playground/src/contract.ts"></script>`, 2, CONTRACT],
  ["a script tag's alias", CART, `<script src="@apps/playground/src/contract.ts"></script>`, 1, CONTRACT],
  ["a page's styles", CART, `<p>1</p>\n<style>\n@import "../../../apps/playground/src/a.css";\n</style>`, 3, SHEET],
  ["a stylesheet", "starter/src/styles/theme.css", `a{}\n@import url(../../../apps/playground/src/a.css) layer(base);`, 2, SHEET],
  ["a stylesheet without a space", "starter/src/styles/theme.css", `@import"../../../apps/playground/src/a.css";`, 1, SHEET],
  ["a class of a playground's", "starter/src/features/tax/a.module.css", `.a{color:red}\n.b{composes:c from "../../../../apps/playground/src/a.css"}`, 2, SHEET],
  ["a Markdown page's layout", "starter/src/pages/terms.md", `---\ntitle: Terms\nlayout: "../../../apps/playground/src/Guide.astro"\n---\n# Terms`, 3, GUIDE],
  ["the playground's middleware", TAX, `import "../../../../apps/playground/src/middleware.js";`, 1, "apps/playground/src/middleware.ts"],
  ["a playground page", CART, `---\nimport Tour from "../../../apps/playground/src/pages/tour.astro";\n---\n<Tour />`, 2, "apps/playground/src/pages/tour.astro"],
  ["another app of this repository", TAX, `export * from "../../../../apps/proof/src/stock.js";`, 1, "apps/proof/src/stock.ts"],
  ["a repository script", TAX, `import "../../../../scripts/seed.js";`, 1, "scripts/seed.ts"],
  ["the store's own script", TAX, `import "../../../scripts/seed.js";`, 1, "starter/scripts/seed.ts"],
  ["the host package by its path", TAX, `import "../../../../packages/host/src/index.js";`, 1, "packages/host/src/index.ts"],
  ["a file beside the store", TAX, `import "../../../../lib/a.js";`, 1, "lib/a.js"],
  ["a script of the store's", "starter/scripts/deploy.mjs", `import "../../scripts/seed.ts";`, 1, "scripts/seed.ts"],
  ["a test of the store's", "starter/tests/cart.test.mjs", `import "../../tests/fake.ts";`, 1, "tests/fake.ts"],
  ["the store, from the host package", "packages/host/src/index.ts", `import "../../../starter/src/worker.ts";`, 1, "starter/src/worker.ts"],
  ["a repository test", "packages/host/tests/unit/a.test.ts", `import "../../../../tests/fake.ts";`, 1, "tests/fake.ts"],
  ["a build artifact", TAX, `import "../../../../.artifacts/source-deps/a.ts";`, 1, ".artifacts/source-deps/a.ts"],
  ["the host package", "packages/host/src/index.ts", `import "../../../apps/playground/src/contract.ts";`, 1, CONTRACT],
  ["the host package's tests", "packages/host/tests/integration/plugins.mjs", `import "../../../../scripts/seed.ts";`, 1, "scripts/seed.ts"],
  ["another package of the store's", "packages/demo/src/index.ts", `export * from "../../../apps/playground/src/contract.ts";`, 1, CONTRACT],
  ["the merchant's Worker", "starter/src/worker.ts", `import "../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["the content config", "starter/src/live.config.ts", `import "../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["a new folder", "starter/src/lib/a.ts", `import "../../../apps/playground/src/contract.js";`, 1, CONTRACT],
  ["a page folder named dist", "starter/src/pages/dist/index.astro", `---\nimport Guide from "../../../../apps/playground/src/Guide.astro";\n---\n<Guide />`, 2, GUIDE],
];
for (const [what, file, text, line, target] of WAYS) {
  test(`is caught by ${what}`, (t) => {
    const failures = failuresOf(t, { [file]: text });
    assert.equal(failures.length, 1, failures.join("\n"));
    assert.ok(failures[0].startsWith(`${file}:${line}: imports ${target}, which `), failures[0]);
  });
}

/** Each way to name a file for something else to load: [what it is, the file, its text, the line, the string]. */
const PLUGIN = "starter/src/features/tax/plugin.mjs", UP = "../../../../apps/playground/src/contract.ts";
const NAMES = [
  ["a URL", PLUGIN, `export const entry = new URL("${UP}", import.meta.url);`, 1, UP],
  ["a path from the file's own folder", PLUGIN, `import { resolve } from "node:path";\nexport const entry = resolve(import.meta.dirname, "${UP}");`, 2, UP],
  ["a path put together", PLUGIN, `import { join } from "node:path";\nexport const entry = join(import.meta.dirname, "..", "playground", "contract.ts");`, 2, "playground"],
  ["a helper that makes paths", PLUGIN, `const here = (path) => new URL(path, import.meta.url);\nexport const entry = here("${UP}");`, 2, UP],
  ["a path from the project's root", PLUGIN, `export const plugin = { id: "tax", entrypoint: "./src/features/playground/contract.ts" };`, 1, "./src/features/playground/contract.ts"],
  ["the start of a path", PLUGIN, "export const entry = (name) => `../../../../apps/playground/src/${name}.ts`;", 1, "../../../../apps/playground/src/"],
  ["a page's markup", CART, `<p>1</p>\n<Fragment set:html={read("apps/playground/src/Guide.astro")} />`, 2, GUIDE],
  ["a style's picture", "starter/src/styles/theme.css", `a{}\nb{background:url(../../../apps/playground/src/a.svg)}`, 2, "../../../apps/playground/src/a.svg"],
  ["the merchant's config", "starter/astro.config.mjs", `export default { integrations: [emdash({ middleware: "./src/playground-middleware.ts" })] };`, 1, "./src/playground-middleware.ts"],
  ["an alias in the merchant's config", "starter/astro.config.mjs", `export default { vite: { resolve: { alias: { "@demo": new URL("./src/features/playground", import.meta.url).pathname } } } };`, 1, "./src/features/playground"],
];
for (const [what, file, text, line, named] of NAMES) {
  test(`a name is caught in ${what}`, (t) => {
    assert.deepEqual(failuresOf(t, { [file]: text }), [`${file}:${line}: names ${named}, which belongs to the playground`]);
  });
}

test("the store's scripts may use one another, and no more of the playground than its pages may", (t) => {
  assert.deepEqual(failuresOf(t, { "starter/scripts/lib/plugins.mjs": `export { tour as plugins } from "../tour.mjs";`, "starter/scripts/tour.mjs": `import "../../apps/playground/src/contract.ts";\nexport const tour = new URL("../../apps/playground/src/Guide.astro", import.meta.url);` }),
    [`starter/scripts/tour.mjs:1: imports ${CONTRACT}, which belongs to the playground`, "starter/scripts/tour.mjs:2: names ../../apps/playground/src/Guide.astro, which belongs to the playground"]);
});

test("is caught through a file in between, and says how it was reached", (t) => {
  assert.deepEqual(failuresOf(t, { "packages/host/src/index.ts": `import "../../../lib/a.js";`, "lib/a.ts": `import "./b.js";`, "lib/b.ts": `import "../apps/playground/src/contract.js";` }),
    [`lib/b.ts:1: imports ${CONTRACT}, which belongs to the playground (reached from packages/host/src/index.ts -> lib/a.ts)`]);
});

test("is caught by an alias a base tsconfig.json gives", (t) => {
  assert.deepEqual(failuresOf(t, {
    "starter/tsconfig.json": `{ "extends": "./tsconfig.base.json" }`, "starter/tsconfig.base.json": `{ "compilerOptions": { "paths": { "@demo/*": ["../apps/playground/src/*"], "@store/*": ["./src/*"], "@installed": ["./node_modules/installed/index.ts"] } } }`,
    [TAX]: `import "@demo/contract.js";`,
  }), [`${TAX}:1: imports ${CONTRACT}, which belongs to the playground`]);
});

test("is caught behind a link, and before the file is there", (t) => {
  const root = store(t, { [TAX]: `import "../store-shell/demo.js";` });
  symlinkSync(join(root, CONTRACT), join(root, "starter/src/features/store-shell/demo.ts"));
  symlinkSync(join(root, "apps/proof/src"), join(root, "starter/src/pages/shop"));
  symlinkSync(join(root, "starter/src/features/store-shell"), join(root, "starter/src/features/store-shell/again"));
  assert.deepEqual(checkImportBoundaries(root).failures.sort(), [
    "starter/src/features/store-shell/demo.ts: is a link to apps/playground/src/contract.ts, which belongs to the playground",
    `${TAX}:1: imports starter/src/features/store-shell/demo.ts, which belongs to the playground`,
    "starter/src/pages/shop/stock.ts: is a link to apps/proof/src/stock.ts, which belongs to an app of this repository",
  ]);
  assert.deepEqual(failuresOf(t, { [TAX]: `import "../../../../apps/playground/src/not-yet.js";` }), [`${TAX}:1: imports apps/playground/src/not-yet.js, which belongs to the playground`]);
});

test("a playground file left behind in the store is a failure by its name alone", (t) => {
  assert.deepEqual(failuresOf(t, { "starter/src/features/playground/a.ts": "export {};", "starter/public/playground-label.svg": "<svg/>" }).sort(),
    ["starter/public/playground-label.svg: belongs to the playground", "starter/src/features/playground/a.ts: belongs to the playground"]);
});

test("an app adds to the store and replaces only what the store leaves open", (t) => {
  const CONFIG = "apps/playground/astro.config.mjs";
  const only = (extra) => { const failures = failuresOf(t, extra); assert.equal(failures.length, 1, failures.join("\n")); return failures[0]; };
  const overlay = (slots) => `export default { integrations: [storeOverlay({ slots: ${slots} })] };`;
  assert.equal(only({ "apps/playground/src/pages/index.ts": "" }), "apps/playground: apps/playground/src/pages/index.ts would replace the store's page starter/src/pages/index.astro.");
  assert.equal(only({ "apps/playground/src/pages/About/index.astro": "" }), "apps/playground: apps/playground/src/pages/About/index.astro would replace the store's page starter/src/pages/about.md.");
  assert.equal(only({ "apps/playground/public/images/Paper.svg": "" }), "apps/playground: apps/playground/public/images/Paper.svg would replace the store's file starter/public/images/Paper.svg.");
  assert.match(only({ [CONFIG]: overlay(`{ "src/features/store-shell/Header.astro": "src/Guide.astro" }`) }).split("\n")[0], /^apps\/playground\/astro\.config\.mjs:1: replaces starter\/src\/features\/store-shell\/Header\.astro, which is the store's own; an overlay may replace only src\/features\/store-shell\/DemoGuide\.astro$/u);
  assert.match(only({ [CONFIG]: overlay(`{ "src/features/store-shell/DemoGuide.astro": "src/gone.astro" }`) }), /needs apps\/playground\/src\/gone\.astro, which is missing/u);
  assert.match(only({ [CONFIG]: overlay(`{ "src/features/store-shell/DemoGuide.astro": "../proof/src/stock.ts" }`) }), /takes a file of apps\/playground/u);
  assert.match(only({ [CONFIG]: overlay("mine") }), /this `slots` can't be read/u);
  for (const alias of [`{ "./Header.astro": "./src/Guide.astro" }`, `{ "../features/store-shell/index.js": "./src/a.ts" }`, `{ "/src/middleware.ts": "./src/a.ts" }`, `{ "@dinkuskit/host": "./src/host.ts" }`]) {
    assert.match(only({ [CONFIG]: `export default { vite: { resolve: { alias: ${alias} } } };` }), /^apps\/playground\/astro\.config\.mjs:1: the alias \S+ could replace the store's files$/u);
  }
  assert.match(only({ [CONFIG]: "export default { vite: { resolve: { alias: { ...mine } } } };" }), /this `alias` can't be read/u);
  for (const own of [`srcDir: "./src"`, `publicDir: "./public"`, `root: "."`, "vite: { plugins: [swap()] }", `integrations: [{ name: "x", hooks: { "astro:config:setup": ({ injectRoute }) => 1 } }]`]) {
    assert.match(only({ [CONFIG]: `export default { ${own} };` }), /^apps\/playground\/astro\.config\.mjs:1: sets `\w+`, which could replace the store's files; storeOverlay in apps\/overlay\.mjs is the way/u);
  }
});

test("what can't be followed is a failure, not a pass", (t) => {
  const only = (extra) => { const failures = failuresOf(t, extra); assert.equal(failures.length, 1, failures.join("\n")); return failures[0]; };
  assert.match(only({ [TAX]: "export const load = (name) => import(`../${name}/contract.js`);" }), /^starter\/src\/features\/tax\/index\.ts:1: an import is worked out as it runs, so it can't be checked$/u);
  assert.match(only({ [CART]: `<p>1</p>\n{(await import("../features/" + name)).demo}` }), /^starter\/src\/pages\/cart\.astro:2: an import is worked out as it runs/u);
  assert.match(only({ "packages/host/src/index.ts": "export const load = (name) => import(name);" }), /worked out as it runs/u);
  assert.match(only({ [TAX]: `export const all = import.meta.glob("./*.ts", { base: "../store-shell" });` }), /worked out as it runs/u);
  assert.match(only({ [TAX]: `import "./missing.js";` }), /imports "\.\/missing\.js", which can't be found, so it can't be checked$/u);
  assert.match(only({ [TAX]: `import "#demo/contract.js";` }), /imports "#demo\/contract\.js", which can't be found/u);
  assert.match(only({ [TAX]: `import "@store/features/missing.js";` }), /can't be found/u);
  assert.match(only({ [TAX]: `import "../../../../../${basename(store(t))}/scripts/seed.js";` }), /imports "\S+", which is outside this repository$/u);
  // A folder's own package.json can lead its import anywhere.
  assert.match(only({ "starter/src/features/tax/package.json": `{"main":"../../../../apps/playground/src/contract.ts"}`, [TAX]: "", "starter/src/pages/a.ts": `import "../features/tax";` }), /imports "\.\.\/features\/tax", which can't be found/u);
  assert.match(only({ "starter/src/pages/a.mdx": `import Guide from "../../../apps/playground/src/Guide.astro";` }), /^starter\/src\/pages\/a\.mdx: can't be read, so its imports can't be checked$/u);
  assert.match(only({ [CART]: `---\nimport Guide from "../../../apps/playground/src/Guide.astro";\n<p>never closed` }), /^starter\/src\/pages\/cart\.astro: can't be read/u);
  assert.match(only({ [TAX]: `import { from "../../../../apps/playground/src/contract.js";` }), /^starter\/src\/features\/tax\/index\.ts: can't be read/u);
  for (const vite of [`{ resolve: { alias: { "@demo": process.env.DEMO } } }`, "{ resolve: { alias: { ...demos } } }", `{ resolve: { alias: [{ find: "@demo", replacement: "./src" }] } }`, "{ resolve: { alias: demos() } }", "{ ...shared }", "shared()"]) {
    assert.match(only({ "starter/astro.config.mjs": `export default { vite: ${vite} };` }), /^starter\/astro\.config\.mjs:1: this `(?:vite|alias)` can't be read, so an alias in it can't be checked$/u);
  }
  assert.ok(failuresOf(t, { "starter/tsconfig.json": "{ nonsense" }).includes("starter/tsconfig.json can't be read, so its aliases can't be checked"));
  assert.ok(failuresOf(t, { "starter/tsconfig.json": `{ "extends": "not-installed/tsconfig.json" }` }).includes("starter/tsconfig.json can't be read, so its aliases can't be checked"));
});

test("an alias is read whichever way the config spells it", (t) => {
  for (const config of [
    `const alias = { "@demo": "./src" };\nexport default { vite: { resolve: { alias } } };`,
    `const vite = { "resolve": { "alias": { "@demo": new URL("./src", import.meta.url).href } } };\nexport default { vite };`,
  ]) assert.deepEqual(failuresOf(t, { "starter/astro.config.mjs": config, [TAX]: `import "@demo/../../apps/playground/src/contract.js";` }), [`${TAX}:1: imports ${CONTRACT}, which belongs to the playground`]);
});

const NOT_FOR_SHOPPERS = "which the storefront may not use; React and Kumo stay in EmDash's admin";
/** Each way React or Kumo could reach a shopper's page: [what it is, the file, its text, the failure]. */
const UI = [
  ["React", TAX, `import { useState } from "react";`, `${TAX}:1: imports react, ${NOT_FOR_SHOPPERS}`],
  ["React DOM", TAX, `export {};\nimport { createRoot } from "react-dom/client";`, `${TAX}:2: imports react-dom/client, ${NOT_FOR_SHOPPERS}`],
  ["React's JSX runtime", TAX, `import { jsx } from "react/jsx-runtime";`, `${TAX}:1: imports react/jsx-runtime, ${NOT_FOR_SHOPPERS}`],
  ["React's JSX dev runtime", TAX, `import { jsxDEV } from "react/jsx-dev-runtime";`, `${TAX}:1: imports react/jsx-dev-runtime, ${NOT_FOR_SHOPPERS}`],
  ["Kumo", TAX, `import { Button } from "@cloudflare/kumo";`, `${TAX}:1: imports @cloudflare/kumo, ${NOT_FOR_SHOPPERS}`],
  ["Inventory admin UI", TAX, `import { InventoryAdminApp } from "@dinkuskit/inventory/admin-ui";`, `${TAX}:1: imports @dinkuskit/inventory/admin-ui, ${NOT_FOR_SHOPPERS}`],
  ["a type from React", TAX, `import type { FC } from "react";\nexport type C = FC;`, `${TAX}:1: imports react, ${NOT_FOR_SHOPPERS}`],
  ["React loaded as it runs", TAX, `export const load = () => import("react-dom");`, `${TAX}:1: imports react-dom, ${NOT_FOR_SHOPPERS}`],
  ["a page's frontmatter", CART, `---\nimport { Button } from "@cloudflare/kumo/components/button";\n---\n<Button />`, `${CART}:2: imports @cloudflare/kumo/components/button, ${NOT_FOR_SHOPPERS}`],
  ["a page's script", CART, `<h1>Cart</h1>\n<script>\n  import { createRoot } from "react-dom/client";\n</script>`, `${CART}:3: imports react-dom/client, ${NOT_FOR_SHOPPERS}`],
  ["a .tsx file", "starter/src/components/Cart.tsx", "export const Cart = () => <p>Cart</p>;", "starter/src/components/Cart.tsx: is a JSX file, which the storefront may not have; it is Astro, CSS and plain scripts"],
  ["a .jsx file", "starter/src/components/Cart.jsx", "export const Cart = () => <p>Cart</p>;", "starter/src/components/Cart.jsx: is a JSX file, which the storefront may not have; it is Astro, CSS and plain scripts"],
];
for (const [what, file, text, failure] of UI) {
  test(`the storefront refuses ${what}`, (t) => {
    assert.deepEqual(failuresOf(t, { [file]: text }), [failure]);
  });
}

test("the storefront refuses React through a file of the store's in between, and says how it was reached", (t) => {
  assert.deepEqual(failuresOf(t, { [TAX]: `import "../../../lib/ui.js";`, "starter/lib/ui.ts": `import "./widget.js";`, "starter/lib/widget.tsx": `import { jsx } from "react/jsx-runtime";\nexport const w = jsx;` }), [
    `starter/lib/widget.tsx: is a JSX file, which the storefront may not have; it is Astro, CSS and plain scripts (reached from ${TAX} -> starter/lib/ui.ts)`,
    `starter/lib/widget.tsx:1: imports react/jsx-runtime, ${NOT_FOR_SHOPPERS} (reached from ${TAX} -> starter/lib/ui.ts)`,
  ]);
});

test("React stays allowed where shoppers never get it: the store's build, authenticated admin workbench, and packages named like React", (t) => {
  assert.deepEqual(failuresOf(t, {
    "starter/scripts/admin-preview.mjs": `import { createElement } from "react";\nexport const preview = createElement;`,
    "starter/src/admin/inventory/InventoryWorkbench.tsx": `import { Button } from "@cloudflare/kumo";\nimport { InventoryAdminApp } from "@dinkuskit/inventory/admin-ui";\nexport const View = () => <Button>{String(Boolean(InventoryAdminApp))}</Button>;`,
    "starter/lib/unused.tsx": "export const unused = () => <p />;",
    [TAX]: `import "react-helmet-async";\nexport const label = "react";`,
  }), []);
});

test("the storefront cannot import from starter/src/admin/ even indirectly", (t) => {
  const failures = failuresOf(t, {
    "starter/src/admin/inventory/InventoryWorkbench.tsx": `import { Button } from "@cloudflare/kumo";\nexport const View = () => <Button />;`,
    [TAX]: `import "../../admin/inventory/InventoryWorkbench.tsx";`,
  });
  assert.ok(failures.some((line) => line.includes("belongs to the admin workbench, which the storefront may not import")), failures.join("\n"));
  assert.ok(failures.some((line) => line.includes("is a JSX file, which the storefront may not have")), failures.join("\n"));
  assert.ok(failures.some((line) => line.includes("imports @cloudflare/kumo")), failures.join("\n"));
});

test("the command names every import and exits 1", (t) => {
  const root = store(t, { [TAX]: `import "../../../../apps/playground/src/contract.js";`, "starter/src/pages/a.ts": `import "../../../scripts/seed.js";` });
  const { status, stdout, stderr } = run(root);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.deepEqual(stderr.trim().split("\n"), [
    `import boundaries: ${TAX}:1: imports ${CONTRACT}, which belongs to the playground`,
    "import boundaries: starter/src/pages/a.ts:1: imports scripts/seed.ts, which is a repository script",
  ]);
});
