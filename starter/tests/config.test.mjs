import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const read = (file) => readFileSync(resolve(root, file), "utf8");
const pkg = JSON.parse(read("package.json"));

test("every dependency is a published version, so the store installs from npm alone", () => {
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.match(version, /^\^?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `${name}@${version}`);
  }
});

test("the seed gives a new store its pages, products and categories", () => {
  const seed = JSON.parse(read(pkg.emdash.seed));
  const slugs = seed.collections.map(({ slug }) => slug);
  for (const slug of ["pages", "products", "categories"]) assert.ok(slugs.includes(slug), slug);
  assert.ok(seed.content.pages.some(({ slug }) => slug === "home"), "a home page");
});

test("the Worker config starts at this store's Worker and holds no key", () => {
  const config = read("wrangler.jsonc");
  const main = /"main":\s*"([^"]+)"/.exec(config)?.[1];
  assert.ok(main && existsSync(resolve(root, main)), `main: ${main}`);
  assert.doesNotMatch(config, /sk_(?:live|test)_|EMDASH_ENCRYPTION_KEY"\s*:/);
});
