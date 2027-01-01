// Use a disposable store and stay on loopback, even if a route redirects.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const astro = join(dirname(createRequire(import.meta.url).resolve("astro/package.json")), "bin/astro.mjs");
const data = mkdtempSync(join(tmpdir(), "store-smoke-"));
const PRODUCT = "/products/demo-mug";

let origin, server, tail = "";

// Server output can contain private data. Only report recognized causes.
function diagnose(reason) {
  const issue = tail.includes("DINKUS_CATALOG_PROFILE=native-development is retired")
    ? "Unset DINKUS_CATALOG_PROFILE. Native development is retired. Commerce uses its Registry build."
    : tail.match(/\b(EADDRINUSE|EACCES|ENOSPC|ERR_MODULE_NOT_FOUND|SQLITE_BUSY|SyntaxError)\b/)?.[0] ?? "Check pnpm dev locally.";
  return reason + " " + issue;
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

const request = (path, init) => fetch(origin + path, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });
const cookies = response => response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");

async function page(path, cookie) {
  const response = await request(path, cookie && { headers: { cookie } });
  assert.equal(response.status, 200, `Could not open ${path} (HTTP ${response.status})`);
  return response.text();
}

// Allow time for first-run setup and demo products.
async function until(path, ready, reason) {
  const deadline = Date.now() + 90_000;
  let last;
  while (Date.now() < deadline) {
    if (server.exitCode != null || server.signalCode) assert.fail(diagnose("Local store stopped during setup."));
    try {
      const body = await page(path);
      if (ready(body)) return body;
      last = "page loaded";
    } catch (error) {
      last = error.message;
    }
    await sleep(500);
  }
  assert.fail(diagnose(`${path} — ${reason} (${last})`));
}

before(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [astro, "dev", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: resolve(import.meta.dirname, ".."),
    env: {
      ...process.env,
      ASTRO_DEV_BACKGROUND: "0",
      ASTRO_TELEMETRY_DISABLED: "1",
      DINKUS_STOREFRONT_PROFILE: "proof",
      DINKUS_TEMPLATE_DB_URL: `file:${join(data, "content.db")}`,
      DINKUS_TEMPLATE_UPLOADS_DIR: join(data, "uploads"),
      EMDASH_SITE_URL: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { tail = (tail + chunk).slice(-4096); });
  await until("/", () => true, "local store did not start");
  const signIn = await request("/_emdash/api/setup/dev-bypass");
  assert.equal(signIn.status, 200, "Local demo sign-in failed");
  await request("/_emdash/admin", { headers: { cookie: cookies(signIn) } });
});

after(async () => {
  if (server && server.exitCode === null) {
    const stopped = new Promise((done) => server.once("exit", done));
    server.kill("SIGTERM");
    await Promise.race([stopped, sleep(5_000, null, { ref: false }).then(() => server.kill("SIGKILL"))]);
  }
  rmSync(data, { recursive: true, force: true });
});

test("home links to the demo mug", async () => {
  await until("/", html => html.includes(`href="${PRODUCT}"`), "missing link to the demo mug");
});

test("two mugs reach checkout and another shopper's cart stays empty", async () => {
  const product = await until(PRODUCT, html => html.includes('action="/cart/add"'), "missing add-to-cart form");
  assert.ok(/<h1[^>]*>[^<]*Mug/.test(product), "The mug page needs a product heading");
  assert.match(product, /<img [^>]*src="\/_emdash\/api\/media\/file\/[^" ]+"[^>]*data-placeholder="false"/);
  const id = /name="id" value="([^"]+)"/.exec(product)?.[1];
  assert.ok(id, "The form needs a product ID");

  const added = await request("/cart/add", {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id, quantity: "2" }),
  });
  assert.equal(added.status, 303, `Adding two mugs failed (HTTP ${added.status})`);
  const cart = cookies(added);
  assert.ok(cart.includes("dk_cart="), "Adding a product must start a cart");
  const contents = await page("/cart", cart);
  assert.ok(contents.includes("Ceramic Mug") && contents.includes('data-cart-count="2"'), "Expected two mugs in the cart");
  const other = await page("/cart");
  assert.ok(!other.includes("Ceramic Mug") && other.includes("data-guest-cart-empty"), "A new shopper needs an empty cart");

  const checkout = await page("/checkout", cart);
  assert.ok(checkout.includes("Ceramic Mug") && checkout.includes("Quantity 2"), "Checkout must show both mugs");
  assert.ok(checkout.includes('data-guest-checkout-admitted="false"'), "Checkout must stay closed without payment settings");
});
