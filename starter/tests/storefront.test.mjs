// Starts the store the way `pnpm dev:fresh` does, on a database of its own, and shops in it over HTTP.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const root = resolve(import.meta.dirname, "..");
const astro = join(dirname(createRequire(import.meta.url).resolve("astro/package.json")), "bin/astro.mjs");
const data = mkdtempSync(join(tmpdir(), "store-smoke-"));
const PRODUCT = "/products/demo-mug";

let origin;
let server;
let log = "";

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/** Asks until `ready` says yes: the first request also sets the store up. */
async function until(path, ready) {
  const deadline = Date.now() + 90_000;
  let last = "no answer";
  while (Date.now() < deadline) {
    assert.equal(server.exitCode, null, `the dev server stopped\n${log}`);
    try {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(30_000) });
      const body = await response.text();
      if (response.ok && ready(body)) return body;
      last = `${response.status}`;
    } catch (error) {
      last = String(error);
    }
    await sleep(500);
  }
  assert.fail(`${path}: ${last}\n${log}`);
}

before(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [astro, "dev", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      // Astro moves the server to the background when a coding agent runs it; this test stops the one it started.
      ASTRO_DEV_BACKGROUND: "0",
      ASTRO_TELEMETRY_DISABLED: "1",
      DINKUS_STOREFRONT_PROFILE: "proof",
      DINKUS_TEMPLATE_DB_URL: `file:${join(data, "content.db")}`,
      DINKUS_TEMPLATE_UPLOADS_DIR: join(data, "uploads"),
      EMDASH_SITE_URL: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { log += chunk; });
  await until("/", () => true);
  // The demo catalog fills on the first signed-in request.
  const signIn = await fetch(`${origin}/_emdash/api/setup/dev-bypass`);
  assert.equal(signIn.status, 200, "sign in on a local store");
  const session = signIn.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
  await fetch(`${origin}/_emdash/admin`, { headers: { cookie: session } });
});

after(async () => {
  if (server && server.exitCode === null) {
    const stopped = new Promise((done) => server.once("exit", done));
    server.kill("SIGTERM");
    await Promise.race([stopped, sleep(5_000).then(() => server.kill("SIGKILL"))]);
  }
  rmSync(data, { recursive: true, force: true });
});

test("the home page lists the products", async () => {
  await until("/", (html) => html.includes(`href="${PRODUCT}"`));
});

test("a product page sells the product, and the cart keeps it", async () => {
  const page = await until(PRODUCT, (html) => html.includes('action="/cart/add"'));
  assert.match(page, /<h1[^>]*>[^<]*Mug/);
  const id = /name="id" value="([^"]+)"/.exec(page)?.[1];
  assert.ok(id, "the form names the product");

  const added = await fetch(`${origin}/cart/add`, {
    method: "POST",
    redirect: "manual",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id, quantity: "2" }),
  });
  assert.equal(added.status, 303, await added.text());
  const cookie = added.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  assert.match(cookie, /dk_cart=/);

  const cart = await (await fetch(`${origin}/cart`, { headers: { cookie } })).text();
  assert.match(cart, /Ceramic Mug/);
  const other = await (await fetch(`${origin}/cart`)).text();
  assert.doesNotMatch(other, /Ceramic Mug/, "another shopper's cart stays empty");
});
