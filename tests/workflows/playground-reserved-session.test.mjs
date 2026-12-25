/**
 * Which stores does a playground request open? The playground's own Worker entry and middleware run in front of EmDash's
 * real playground middleware and Astro's real cookies, so an EmDash upgrade that reads the session from another cookie
 * fails here. Only the Durable Object namespace is a stand-in: it records each store EmDash opens for a visitor, which
 * always starts by setting that store's one-hour wipe, and runs no SQL.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";

const opened = [];
const PLAYGROUND_DB = {
  idFromName: (name) => name,
  get: (name) => ({
    async setTtlAlarm() { opened.push(name); },
    async query() { throw new Error("the stand-in runs no SQL"); },
    async batch() { throw new Error("the stand-in runs no SQL"); },
  }),
};
Object.assign(globalThis, { __reservedSessionProof: { env: { PLAYGROUND_DB } } });

const modules = {
  "astro:middleware": "export const defineMiddleware = (handler) => handler;",
  "cloudflare:workers": "export const env = globalThis.__reservedSessionProof.env;",
  "virtual:emdash/config": "export default { database: { config: { binding: 'PLAYGROUND_DB' } } };",
  "@astrojs/cloudflare/entrypoints/server": "export default { fetch: (request) => globalThis.__reservedSessionProof.serve(request) };",
  "@emdash-cms/cloudflare/db/playground": "export class EmDashPreviewDB {}",
  "@emdash-cms/cloudflare/worker": "export class PluginBridge {}",
};
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(modules, specifier)) return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true };
    // Our TypeScript names its neighbors with .js endings.
    if (/^\.\.?\/.*\.js$/u.test(specifier) && context.parentURL?.includes("/src/")) {
      try { return next(specifier, context); } catch { return next(`${specifier.slice(0, -3)}.ts`, context); }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.includes("/src/") || !url.endsWith(".ts")) return next(url, context);
    const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024 };
    return { format: "module", source: ts.transpileModule(readFileSync(new URL(url), "utf8"), { compilerOptions }).outputText, shortCircuit: true };
  },
});

const { AstroCookies } = await import(new URL("../../node_modules/astro/dist/core/cookies/index.js", import.meta.url).href);
const { onRequest } = await import("../../apps/playground/src/playground-middleware.ts");
const { default: worker } = await import("../../apps/playground/src/playground-worker.ts");
const { SHARED_CHECKOUT_DO_NAME } = await import("../../apps/playground/src/features/playground-checkout/binding-store.ts");

/** A session as EmDash mints it: a ULID made at `ms`. */
function sessionAt(ms) {
  let time = "";
  for (let left = ms; time.length < 10; left = Math.floor(left / 32)) time = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[left % 32] + time;
  return `${time}0000000000000000`;
}

globalThis.__reservedSessionProof.serve = async (request) => {
  const cookies = new AstroCookies(request);
  const context = {
    request, cookies, url: new URL(request.url), locals: {},
    redirect: (location) => new Response(null, { status: 302, headers: { location } }),
  };
  return onRequest(context, async () => new Response("page"));
};

test("only a fresh session of EmDash's own opens a store, over https and plain http", async (t) => {
  t.mock.method(console, "error", () => {});
  const own = sessionAt(Date.now()), expired = sessionAt(Date.now() - 3_700_000), reserved = encodeURIComponent(SHARED_CHECKOUT_DO_NAME);
  const wrong = [];
  for (const origin of ["https://play.example", "http://play.example"]) {
    const check = async (cookie, expected) => {
      opened.length = 0;
      await worker.fetch(new Request(`${origin}/`, { headers: { cookie } }), globalThis.__reservedSessionProof.env, { waitUntil() {}, passThroughOnException() {} });
      if (opened.join() !== expected.join()) wrong.push(`${origin} with ${cookie} opened ${opened.join() || "nothing"}`);
    };
    await check(`emdash_playground=${own}`, [own]);
    await check(`__Host-emdash_playground=${own}; emdash_playground=${expired}`, [own]);
    for (const name of [reserved, "__dinkus_other", "made-up", expired]) {
      await check(`emdash_playground=${name}`, []);
      await check(`__Host-emdash_playground=${name}`, []);
      await check(`__Host-emdash_playground=${name}; emdash_playground=${own}`, []);
      await check(`emdash_playground=${own}; __Host-emdash_playground=${name}`, []);
      // The Worker's own look at the header misses these names; Astro, and so EmDash, takes the first of them.
      await check(`__Host-emdash_playground =${name}; emdash_playground=${own}`, []);
      await check(`__Host-emdash_playground=${name}\u00a0; emdash_playground=${own}`, []);
      await check(`__Host-emdash_playground=; emdash_playground=${name}`, []);
    }
  }
  assert.deepEqual(wrong, []);
});
