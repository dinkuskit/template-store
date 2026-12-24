import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { checkImportBoundaries } from "../../scripts/check-import-boundaries.mjs";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/check-import-boundaries.mjs");
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

/** A small store with a playground beside it, whose merchant files import nothing they may not. */
const STORE = {
  "tsconfig.json": `{ "extends": "./tsconfig.base.json", "compilerOptions": { "baseUrl": ".", "paths": { "@store/*": ["./src/*"], "@installed": ["./node_modules/installed/index.ts"] } } }`,
  "tsconfig.base.json": `{ "compilerOptions": { "strict": true } }`,
  "astro.config.mjs": `import { fileURLToPath } from "node:url";
import { plugins } from "./scripts/lib/plugins.mjs";
const source = fileURLToPath(new URL("./src", import.meta.url));
export default { ...(source ? {} : {}), vite: { resolve: { alias: { "@source": source, "@shell": new URL("./src/features/store-shell", import.meta.url).pathname } } } };`,
  "packages/host/README.md": "---\ntitle: not a layout\n---\n# Host",
  "packages/host/LICENSE": "MIT",
  "packages/host/dist/index.js": `import "../../../scripts/seed.ts";`,
  "packages/host/src/index.ts": `export { a } from "./a.ts";`,
  "packages/host/src/a.ts": "export const a = 1;",
  "packages/host/tests/integration/plugins.mjs": "import { resolve } from \"node:path\";\nconst root = resolve(import.meta.dirname, \"../../../..\");\nexport const load = (dir) => import(`${root}/${dir}/fake.ts`);",
  "src/worker.ts": `import { shell } from "./features/store-shell/index.js";\nexport default shell;`,
  "src/middleware.ts": `import { demo } from "./features/playground/contract.js";\nexport const onRequest = demo;`,
  "src/playground-middleware.ts": `import "./features/playground/contract.js";\nimport "../scripts/seed.ts";`,
  "src/features/store-shell/index.ts": `import "@installed";\nimport { a } from "@dinkuskit/host";\nimport "./global.css";\nimport copy from "./copy.json" with { type: "json" };\nimport type { Rate } from "./rates";\nexport const rates = import.meta.glob(["./rates/*.ts", "!./rates/old.ts"]);\nexport const shell = { a, copy, one: 1 as Rate };`,
  "src/features/store-shell/global.css": `/* @import "../playground/a.css"; */\n@import "tokens.css";\n@import url("https://fonts.example/a.css");\nbody{background:url(/images/paper.svg);animation:a}\n@keyframes a{from{opacity:0}to{opacity:1}}`,
  "src/features/store-shell/tokens.css": ":root{}",
  "src/features/store-shell/copy.json": "{}",
  "src/features/store-shell/rates.d.ts": "export type Rate = number;",
  "src/features/store-shell/rates/us.ts": "export default 1;",
  "src/features/store-shell/Header.astro": `---\nimport { shell } from "@store/features/store-shell/index.js";\n// import "../playground/contract.js" is only talked about here.\n---\n<!-- <script>import "../playground/contract.ts";</script> -->\n<p>Start an import (CSV), or write import("../playground/contract.js") {shell.a}</p>\n<script src="https://cdn.example/x.js" is:inline></script>\n<style>p{color:red}</style>`,
  "src/features/playground/contract.ts": "export type Demo = string;\nexport const demo = 1;",
  "src/features/playground/Guide.astro": "<p>guide</p>",
  "src/features/playground/a.css": "p{}",
  "src/pages/index.astro": `---\nimport Header from "../features/store-shell/Header.astro";\n---\n<Header />`,
  "src/pages/about.md": "---\ntitle: About\n---\n# About",
  "src/pages/playground-tour.astro": `---\nimport { demo } from "../features/playground/contract.js";\n---\n{demo}`,
  "src/pages/api/playground/reset.ts": `export { demo } from "../../../features/playground/contract.js";`,
  "scripts/seed.ts": "export const seed = 1;",
  "scripts/lib/plugins.mjs": `import { seed } from "../seed.ts";\nexport const plugins = (name) => import(name);`,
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

test("the merchant's store imports nothing of the playground, the scripts or the tests", () => {
  const { status, stdout, stderr } = run();
  assert.equal(status, 0, stderr);
  assert.ok(Number(/^import boundaries: ok \((\d+) merchant files\)$/mu.exec(stdout)?.[1]) > 150, stdout);
});

test("a store may use its own modules, packages, styles and globs, and the playground may use the store", (t) => {
  assert.deepEqual(failuresOf(t), []);
});

const CONTRACT = "src/features/playground/contract.ts", GUIDE = "src/features/playground/Guide.astro";
const TAX = "src/features/tax/index.ts", CART = "src/pages/cart.astro";
/** Each way to write an import: [what it is, the merchant's file, its text, the line, what is imported]. */
const WAYS = [
  ["a relative path", TAX, `export {};\nimport { demo } from "../playground/contract.js";`, 2, CONTRACT],
  ["a path without an extension", TAX, `import "../playground/contract";`, 1, CONTRACT],
  ["a TypeScript path", TAX, `import "../playground/contract.ts";`, 1, CONTRACT],
  ["a type alone", TAX, `import type { Demo } from "../playground/contract.js";`, 1, CONTRACT],
  ["a type in place", TAX, `export type D = import("../playground/contract.js").Demo;`, 1, CONTRACT],
  ["a re-export", TAX, `export * from "../playground/contract.js";`, 1, CONTRACT],
  ["an import as it runs", TAX, `export const load = () => import("../playground/contract.js");`, 1, CONTRACT],
  ["a template without values", TAX, "export const load = () => import(`../playground/contract.js`);", 1, CONTRACT],
  ["an import split over lines", "src/pages/api/a.ts", `export const load = async () => {\n  await import(\n    "../../features/playground/contract.js"\n  );\n};`, 2, CONTRACT],
  ["require", "src/features/tax/a.cjs", `const { demo } = require("../playground/contract.ts");`, 1, CONTRACT],
  ["import equals", TAX, `import demo = require("../playground/contract.js");`, 1, CONTRACT],
  ["a reference", TAX, `/// <reference path="../playground/contract.ts" />\nexport {};`, 1, CONTRACT],
  ["a query", TAX, `import text from "../playground/contract.ts?raw";`, 1, CONTRACT],
  ["a glob", TAX, `export const all = import.meta.glob("../*/contract.ts");`, 1, CONTRACT],
  ["a glob behind a cast", TAX, `type Globbing = { glob(pattern: string): Record<string, unknown> };\nexport const all = (import.meta as unknown as Globbing).glob("../playground/*.ts");`, 2, CONTRACT],
  ["a glob said to be there", TAX, `export const all = import.meta.glob!("../playground/*.ts");`, 1, CONTRACT],
  ["one of several globs", TAX, `export const all = import.meta.glob(["./*.ts", "../playground/*.astro"]);`, 1, GUIDE],
  ["a tsconfig alias", TAX, `import "@store/features/playground/contract.js";`, 1, CONTRACT],
  ["a glob by a tsconfig alias", TAX, `export const all = import.meta.glob("@store/features/playground/*.ts");`, 1, CONTRACT],
  ["tsconfig's baseUrl", TAX, `import "src/features/playground/contract.js";`, 1, CONTRACT],
  ["a glob by tsconfig's baseUrl", TAX, `export const all = import.meta.glob("src/features/playground/*.ts");`, 1, CONTRACT],
  ["an Astro alias", TAX, `import "@source/features/playground/contract.js";`, 1, CONTRACT],
  ["an Astro alias and a way back up", TAX, `import "@shell/../playground/contract.js";`, 1, CONTRACT],
  ["the project's own root", TAX, `import "/src/features/playground/contract.ts";`, 1, CONTRACT],
  ["a page's frontmatter", CART, `---\nimport Header from "../features/store-shell/Header.astro";\nimport Guide from "../features/playground/Guide.astro";\n---\n<Guide />`, 3, GUIDE],
  ["frontmatter after a row of dashes", CART, `---\n/*\n-----\n Cart\n-----\n*/\nimport Guide from "../features/playground/Guide.astro";\n---\n<Guide />`, 7, GUIDE],
  ["frontmatter closed on its last line", CART, `---\nimport Guide from "../features/playground/Guide.astro"; ---\n<Guide />`, 2, GUIDE],
  ["a page's markup", CART, `---\nconst a = 1;\n---\n<p>\n{(await import("../features/playground/contract.js")).demo}</p>`, 5, CONTRACT],
  ["a glob in a page's markup", CART, `<p>1</p>\n{Object.values(import.meta.glob("../features/playground/*.astro", { eager: true })).map((m) => <m.default />)}`, 2, GUIDE],
  ["a page's script, after a tag that closes itself", CART, `---\nconst json = "{}", a = 2;\n---\n{a > 1 && <script type="application/json" data-a set:html={a > 1 ? json : ""} />}\n<p>it's</p>\n<script>\n  import { demo } from "../features/playground/contract.ts";\n</script>`, 7, CONTRACT],
  ["a script tag's address", CART, `<h1>Cart</h1>\n<script src="../features/playground/contract.ts"></script>`, 2, CONTRACT],
  ["a script tag's alias", CART, `<script src="@store/features/playground/contract.ts"></script>`, 1, CONTRACT],
  ["a page's styles", CART, `<p>1</p>\n<style>\n@import "../features/playground/a.css";\n</style>`, 3, "src/features/playground/a.css"],
  ["a stylesheet", "src/styles/theme.css", `a{}\n@import url(../features/playground/a.css) layer(base);`, 2, "src/features/playground/a.css"],
  ["a stylesheet without a space", "src/styles/theme.css", `@import"../features/playground/a.css";`, 1, "src/features/playground/a.css"],
  ["a class of a playground's", "src/features/tax/a.module.css", `.a{color:red}\n.b{composes:c from "../playground/a.css"}`, 2, "src/features/playground/a.css"],
  ["a Markdown page's layout", "src/pages/terms.md", `---\ntitle: Terms\nlayout: "../features/playground/Guide.astro"\n---\n# Terms`, 3, GUIDE],
  ["the playground's middleware", TAX, `import "../../playground-middleware.js";`, 1, "src/playground-middleware.ts"],
  ["a playground page", CART, `---\nimport Tour from "./playground-tour.astro";\n---\n<Tour />`, 2, "src/pages/playground-tour.astro"],
  ["a playground route", "src/pages/api/a.ts", `export * from "./playground/reset.js";`, 1, "src/pages/api/playground/reset.ts"],
  ["a repository script", TAX, `import "../../../scripts/seed.js";`, 1, "scripts/seed.ts"],
  ["a repository test", "packages/host/tests/unit/a.test.ts", `import "../../../../tests/fake.ts";`, 1, "tests/fake.ts"],
  ["a build artifact", TAX, `import "../../../.artifacts/source-deps/a.ts";`, 1, ".artifacts/source-deps/a.ts"],
  ["the host package", "packages/host/src/index.ts", `import "../../../src/features/playground/contract.ts";`, 1, CONTRACT],
  ["the host package's tests", "packages/host/tests/integration/plugins.mjs", `import "../../../../scripts/seed.ts";`, 1, "scripts/seed.ts"],
  ["another package of the store's", "packages/demo/src/index.ts", `export * from "../../../src/features/playground/contract.ts";`, 1, CONTRACT],
  ["the merchant's Worker", "src/worker.ts", `import "./features/playground/contract.js";`, 1, CONTRACT],
  ["the content config", "src/live.config.ts", `import "./features/playground/contract.js";`, 1, CONTRACT],
  ["a new folder", "src/lib/a.ts", `import "../features/playground/contract.js";`, 1, CONTRACT],
  ["a page folder named dist", "src/pages/dist/index.astro", `---\nimport Guide from "../../features/playground/Guide.astro";\n---\n<Guide />`, 2, GUIDE],
];
for (const [what, file, text, line, target] of WAYS) {
  test(`is caught by ${what}`, (t) => {
    const failures = failuresOf(t, { [file]: text });
    assert.equal(failures.length, 1, failures.join("\n"));
    assert.ok(failures[0].startsWith(`${file}:${line}: imports ${target}, which `), failures[0]);
  });
}

/** Each way to name a file for something else to load: [what it is, the file, its text, the line, the string]. */
const PLUGIN = "src/features/tax/plugin.mjs", UP = "../playground/contract.ts";
const NAMES = [
  ["a URL", PLUGIN, `export const entry = new URL("${UP}", import.meta.url);`, 1, UP],
  ["a path from the file's own folder", PLUGIN, `import { resolve } from "node:path";\nexport const entry = resolve(import.meta.dirname, "${UP}");`, 2, UP],
  ["a path put together", PLUGIN, `import { join } from "node:path";\nexport const entry = join(import.meta.dirname, "..", "playground", "contract.ts");`, 2, "playground"],
  ["a helper that makes paths", PLUGIN, `const here = (path) => new URL(path, import.meta.url);\nexport const entry = here("${UP}");`, 2, UP],
  ["a path from the project's root", PLUGIN, `export const plugin = { id: "tax", entrypoint: "./src/features/playground/contract.ts" };`, 1, "./src/features/playground/contract.ts"],
  ["the start of a path", PLUGIN, "export const entry = (name) => `../playground/${name}.ts`;", 1, "../playground/"],
  ["a page's markup", CART, `<p>1</p>\n<Fragment set:html={read("src/features/playground/Guide.astro")} />`, 2, GUIDE],
  ["a style's picture", "src/styles/theme.css", `a{}\nb{background:url(../features/playground/a.svg)}`, 2, "../features/playground/a.svg"],
  ["the merchant's config", "astro.config.mjs", `export default { integrations: [emdash({ middleware: "./src/playground-middleware.ts" })] };`, 1, "./src/playground-middleware.ts"],
  ["an alias in the merchant's config", "astro.config.mjs", `export default { vite: { resolve: { alias: { "@demo": new URL("./src/features/playground", import.meta.url).pathname } } } };`, 1, "./src/features/playground"],
];
for (const [what, file, text, line, named] of NAMES) {
  test(`a name is caught in ${what}`, (t) => {
    assert.deepEqual(failuresOf(t, { [file]: text }), [`${file}:${line}: names ${named}, which belongs to the playground`]);
  });
}

test("what the merchant's config imports may use the scripts, and no more of the playground than the config may", (t) => {
  const reached = "which belongs to the playground (reached from astro.config.mjs -> scripts/lib/plugins.mjs)";
  assert.deepEqual(failuresOf(t, { "scripts/lib/plugins.mjs": `export { tour as plugins } from "../tour.mjs";`, "scripts/tour.mjs": `import "../src/features/playground/contract.ts";\nexport const tour = new URL("../src/features/playground/Guide.astro", import.meta.url);` }),
    [`scripts/tour.mjs:1: imports ${CONTRACT}, ${reached}`, `scripts/tour.mjs:2: names ../src/features/playground/Guide.astro, ${reached}`]);
});

test("is caught through a file in between, and says how it was reached", (t) => {
  // The shared middleware is where a demo is wired in, so a page that imports it has the playground too.
  assert.deepEqual(failuresOf(t, { "src/pages/a.ts": `export { more } from "../more.js";`, "src/more.ts": `export { onRequest as more } from "./middleware.js";` }),
    [`src/middleware.ts:1: imports ${CONTRACT}, which belongs to the playground (reached from src/more.ts)`]);
  assert.deepEqual(failuresOf(t, { "src/pages/a.ts": `import "../../lib/a.js";`, "lib/a.ts": `import "./b.js";`, "lib/b.ts": `import "../src/features/playground/contract.js";` }),
    [`lib/b.ts:1: imports ${CONTRACT}, which belongs to the playground (reached from src/pages/a.ts -> lib/a.ts)`]);
});

test("is caught by an alias a base tsconfig.json gives", (t) => {
  assert.deepEqual(failuresOf(t, {
    "tsconfig.json": `{ "extends": "./tsconfig.base.json" }`, "tsconfig.base.json": `{ "compilerOptions": { "paths": { "@demo/*": ["./src/features/playground/*"], "@store/*": ["./src/*"] } } }`,
    [TAX]: `import "@demo/contract.js";`,
  }), [`${TAX}:1: imports ${CONTRACT}, which belongs to the playground`]);
});

test("is caught behind a link, and before the file is there", (t) => {
  const root = store(t, { [TAX]: `import "../store-shell/demo.js";` });
  symlinkSync(join(root, CONTRACT), join(root, "src/features/store-shell/demo.ts"));
  symlinkSync(join(root, "src/features/playground"), join(root, "src/pages/shop"));
  symlinkSync(join(root, "src/features/store-shell"), join(root, "src/features/store-shell/again"));
  assert.deepEqual(checkImportBoundaries(root).failures.sort(), [
    "src/features/store-shell/demo.ts: is a link to src/features/playground/contract.ts, which belongs to the playground",
    "src/features/tax/index.ts:1: imports src/features/store-shell/demo.ts, which belongs to the playground",
    "src/pages/shop/Guide.astro: is a link to src/features/playground/Guide.astro, which belongs to the playground",
    "src/pages/shop/a.css: is a link to src/features/playground/a.css, which belongs to the playground",
    "src/pages/shop/contract.ts: is a link to src/features/playground/contract.ts, which belongs to the playground",
  ]);
  assert.deepEqual(failuresOf(t, { [TAX]: `import "../playground/not-yet.js";` }), [`${TAX}:1: imports src/features/playground/not-yet.js, which belongs to the playground`]);
});

test("what can't be followed is a failure, not a pass", (t) => {
  const only = (extra) => { const failures = failuresOf(t, extra); assert.equal(failures.length, 1, failures.join("\n")); return failures[0]; };
  assert.match(only({ [TAX]: "export const load = (name) => import(`../${name}/contract.js`);" }), /^src\/features\/tax\/index\.ts:1: an import is worked out as it runs, so it can't be checked$/u);
  assert.match(only({ [CART]: `<p>1</p>\n{(await import("../features/" + name)).demo}` }), /^src\/pages\/cart\.astro:2: an import is worked out as it runs/u);
  assert.match(only({ "packages/host/src/index.ts": "export const load = (name) => import(name);" }), /worked out as it runs/u);
  assert.match(only({ [TAX]: `export const all = import.meta.glob("./*.ts", { base: "../store-shell" });` }), /worked out as it runs/u);
  assert.match(only({ [TAX]: `import "./missing.js";` }), /imports "\.\/missing\.js", which can't be found, so it can't be checked$/u);
  assert.match(only({ [TAX]: `import "#demo/contract.js";` }), /imports "#demo\/contract\.js", which can't be found/u);
  assert.match(only({ [TAX]: `import "@store/features/missing.js";` }), /can't be found/u);
  assert.match(only({ [TAX]: `import "../../../../${basename(store(t))}/scripts/seed.js";` }), /imports "\S+", which is outside this repository$/u);
  // A folder's own package.json can lead its import anywhere.
  assert.match(only({ "src/features/tax/package.json": `{"main":"../playground/contract.ts"}`, [TAX]: "", "src/pages/a.ts": `import "../features/tax";` }), /imports "\.\.\/features\/tax", which can't be found/u);
  assert.match(only({ "src/pages/a.mdx": `import Guide from "../features/playground/Guide.astro";` }), /^src\/pages\/a\.mdx: can't be read, so its imports can't be checked$/u);
  assert.match(only({ [CART]: `---\nimport Guide from "../features/playground/Guide.astro";\n<p>never closed` }), /^src\/pages\/cart\.astro: can't be read/u);
  assert.match(only({ [TAX]: `import { from "../playground/contract.js";` }), /^src\/features\/tax\/index\.ts: can't be read/u);
  for (const vite of [`{ resolve: { alias: { "@demo": process.env.DEMO } } }`, "{ resolve: { alias: { ...demos } } }", `{ resolve: { alias: [{ find: "@demo", replacement: "./src" }] } }`, "{ resolve: { alias: demos() } }", "{ ...shared }", "shared()"]) {
    assert.match(only({ "astro.config.mjs": `export default { vite: ${vite} };` }), /^astro\.config\.mjs:1: this `(?:vite|alias)` can't be read, so an alias in it can't be checked$/u);
  }
  assert.ok(failuresOf(t, { "tsconfig.json": "{ nonsense" }).includes("tsconfig.json can't be read, so its aliases can't be checked"));
  assert.ok(failuresOf(t, { "tsconfig.json": `{ "extends": "not-installed/tsconfig.json" }` }).includes("tsconfig.json can't be read, so its aliases can't be checked"));
});

test("an alias is read whichever way the config spells it", (t) => {
  for (const config of [
    `const alias = { "@demo": "./src" };\nexport default { vite: { resolve: { alias } } };`,
    `const vite = { "resolve": { "alias": { "@demo": new URL("./src", import.meta.url).href } } };\nexport default { vite };`,
  ]) assert.deepEqual(failuresOf(t, { "astro.config.mjs": config, [TAX]: `import "@demo/features/playground/contract.js";` }), [`${TAX}:1: imports ${CONTRACT}, which belongs to the playground`]);
});

test("the command names every import and exits 1", (t) => {
  const root = store(t, { [TAX]: `import "../playground/contract.js";`, "src/pages/a.ts": `import "../../scripts/seed.js";` });
  const { status, stdout, stderr } = run(root);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.deepEqual(stderr.trim().split("\n"), [
    `import boundaries: ${TAX}:1: imports ${CONTRACT}, which belongs to the playground`,
    "import boundaries: src/pages/a.ts:1: imports scripts/seed.ts, which is a repository script",
  ]);
});
