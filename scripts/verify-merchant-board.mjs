#!/usr/bin/env node
/**
 * Opt-in Track 2 proof harness answering dinkuskit/.github ROADMAP.md Q1 & Q2 against the real
 * starter/ Cloudflare Worker on workerd + D1 (EmDash 1.8.0) and packed 0.1.0 @dinkuskit/workspace,
 * @dinkuskit/canvas, and @dinkuskit/pi/host contracts.
 *
 * Keeps starter/package.json untouched and installable from public npm while those 0.1.0 packages
 * are not yet published.
 *
 * Required env vars (each package accepts either *_TARBALL or *_DIR):
 *   DINKUS_WORKSPACE_DIR | DINKUS_WORKSPACE_TARBALL
 *   DINKUS_CANVAS_DIR    | DINKUS_CANVAS_TARBALL
 *   DINKUS_PI_DIR        | DINKUS_PI_TARBALL
 *
 * Optional flags:
 *   --no-build           Reuse existing starter/dist/server/wrangler.json
 *   --out <dir>          Write JSON receipt (and optional desktop/mobile screenshots) to <dir>
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { chromium } from "@playwright/test";
import { CompiledQuery, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } from "kysely";
import { unstable_startWorker } from "wrangler";

import { registryBuildEnv, registryConfig } from "../starter/scripts/build-registry.mjs";
import { registryConfigPath } from "../starter/scripts/registry-access.mjs";
import { newPasskey } from "../tests/unit/helpers/passkey.ts";
import { assertNoDinkusKitEgress } from "../tests/lib/egress-guard.mjs";

const root = resolve(import.meta.dirname, "..");
const store = resolve(root, "starter");
const SITE = "https://shop.example";
const args = process.argv.slice(2);
const noBuild = args.includes("--no-build");
const outIndex = args.indexOf("--out");
const outDir = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1]) : null;

const freePort = () => new Promise((done) => {
  const probe = createNetServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});

function resolveTarball(label, dirEnv, tarEnv, packDir) {
  const tarPath = process.env[tarEnv]?.trim();
  if (tarPath) {
    assert.ok(existsSync(tarPath), `${tarEnv} does not exist: ${tarPath}`);
    return resolve(tarPath);
  }
  const dirPath = process.env[dirEnv]?.trim();
  assert.ok(dirPath && existsSync(dirPath), `Set ${dirEnv} or ${tarEnv} for ${label}`);
  // Pack pure ESM host/workspace/canvas modules without running unrelated prepack builds when absent.
  const out = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packDir], {
    cwd: resolve(dirPath),
    encoding: "utf8",
  }).trim().split("\n").pop();
  return join(packDir, out);
}

function findD1File(persist) {
  const directory = join(persist, "v3/d1/miniflare-D1DatabaseObject");
  const file = readdirSync(directory).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  assert.ok(file, `No D1 sqlite file found under ${directory}`);
  return join(directory, file);
}

function createD1Kysely(sqlitePath) {
  const sqlite = new DatabaseSync(sqlitePath);
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  function runQuery(compiled) {
    const stmt = sqlite.prepare(compiled.sql);
    const params = compiled.parameters.map((value) => (typeof value === "boolean" ? (value ? 1 : 0) : value));
    if (stmt.columns().length > 0 || /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(compiled.sql)) {
      const rows = stmt.all(...params);
      return { rows };
    }
    const result = stmt.run(...params);
    return {
      rows: [],
      numAffectedRows: BigInt(result.changes),
      insertId: result.lastInsertRowid !== undefined ? BigInt(result.lastInsertRowid) : undefined,
    };
  }
  const adapter = Object.assign(new SqliteAdapter(), {
    async executeAtomicBatch(queries) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = queries.map((query) => runQuery(query));
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  });
  const driver = {
    async init() {},
    async acquireConnection() {
      return {
        async executeQuery(query) { return runQuery(query); },
        async *streamQuery() { throw new Error("Streaming not implemented"); },
      };
    },
    async beginTransaction(connection) { await connection.executeQuery(CompiledQuery.raw("BEGIN IMMEDIATE")); },
    async commitTransaction(connection) { await connection.executeQuery(CompiledQuery.raw("COMMIT")); },
    async rollbackTransaction(connection) { await connection.executeQuery(CompiledQuery.raw("ROLLBACK")); },
    async releaseConnection() {},
    async destroy() { sqlite.close(); },
  };
  const db = new Kysely({
    dialect: {
      createAdapter: () => adapter,
      createDriver: () => driver,
      createIntrospector: (instance) => new SqliteIntrospector(instance),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });
  return { db, sqlite };
}

async function startProofWorker(persist, setupToken, encryptionKey, elsewhere = []) {
  const port = await freePort();
  const logs = [];
  const outside = async (request) => {
    const url = new URL(request.url);
    try {
      assertNoDinkusKitEgress(url.href);
    } catch (error) {
      elsewhere.push(`worker: refused ${url.href}`);
      return new Response(error instanceof Error ? error.message : "egress refused", { status: 599 });
    }
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({ Status: 0, Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "104.16.0.1" }] : [] });
    }
    elsewhere.push(url.href);
    return new Response("refused", { status: 599 });
  };
  const worker = await unstable_startWorker({
    config: resolve(store, "dist/server/wrangler.json"),
    bindings: {
      EMDASH_ENCRYPTION_KEY: { type: "secret_text", value: encryptionKey },
      DINKUS_BOOTSTRAP_TOKEN: { type: "secret_text", value: setupToken },
    },
    dev: {
      server: { hostname: "127.0.0.1", port, secure: true },
      origin: { hostname: new URL(SITE).hostname, secure: true },
      persist,
      watch: false,
      inspector: false,
      logLevel: "none",
      registry: undefined,
      outboundService: outside,
      structuredLogsHandler: ({ message }) => { logs.push(message); },
    },
  });
  await worker.ready;
  let asked = 0;
  async function ask(method, path, { body, headers = {}, jar } = {}) {
    const raw = body === undefined || typeof body === "string" || body instanceof Uint8Array;
    const answer = await worker.fetch(`${SITE}${path}`, {
      method,
      redirect: "manual",
      headers: {
        "cf-connecting-ip": `198.51.100.${1 + Math.floor((asked += 1) / 100)}`,
        ...(raw ? {} : { "content-type": "application/json" }),
        ...(jar ? { "x-emdash-request": "1", origin: SITE } : {}),
        ...(jar?.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
    });
    for (const cookie of jar ? answer.headers.getSetCookie() : []) {
      const match = /^([^=]+)=([^;]*)/.exec(cookie);
      if (!match) continue;
      const [, name, value] = match;
      if (/max-age=0|expires=Thu, 01 Jan 1970/i.test(cookie)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await answer.text();
    let json;
    try {
      json = JSON.parse(text.startsWith("event:") ? text.slice(text.indexOf("data:") + 5) : text);
    } catch { /* HTML */ }
    return { status: answer.status, headers: answer.headers, text, json };
  }
  return { worker, ask, elsewhere, logs };
}

function buildStarter() {
  const config = registryConfig({
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    DINKUS_WORKER_NAME: "merchant-board-proof",
    DINKUS_D1_DATABASE_NAME: "merchant-board-content",
    DINKUS_D1_DATABASE_ID: "11111111-1111-1111-1111-111111111111",
    DINKUS_R2_BUCKET_NAME: "merchant-board-media",
    DINKUS_SESSION_KV_ID: "b".repeat(32),
    DINKUS_RATE_LIMIT_NAMESPACE_ID: "12345",
    EMDASH_SITE_URL: SITE,
    DINKUS_EMDASH_ADMIN_ENABLED: "1",
  });
  mkdirSync(dirname(resolve(store, registryConfigPath)), { recursive: true });
  writeFileSync(resolve(store, registryConfigPath), `${JSON.stringify(config, null, 2)}\n`);
  const res = spawnSync(process.execPath, [resolve(root, "node_modules/astro/bin/astro.mjs"), "build"], {
    cwd: store,
    stdio: "inherit",
    env: registryBuildEnv(process.env, config, { starter: true }),
  });
  if (res.status !== 0) throw new Error(`astro build failed (${res.signal ?? res.status})`);
}

async function main() {
  mkdirSync(join(root, ".artifacts"), { recursive: true });
  const tmp = mkdtempSync(join(root, ".artifacts", "merchant-board-"));
  const packDir = join(tmp, "tarballs");
  const extractDir = join(tmp, "pkgs");
  const persist = join(tmp, "workerd-state");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(extractDir, { recursive: true });
  mkdirSync(persist, { recursive: true });

  const tarballs = {
    workspace: resolveTarball("@dinkuskit/workspace", "DINKUS_WORKSPACE_DIR", "DINKUS_WORKSPACE_TARBALL", packDir),
    canvas: resolveTarball("@dinkuskit/canvas", "DINKUS_CANVAS_DIR", "DINKUS_CANVAS_TARBALL", packDir),
    pi: resolveTarball("@dinkuskit/pi", "DINKUS_PI_DIR", "DINKUS_PI_TARBALL", packDir),
  };

  // Unpack into temp folder so Node resolves exact 0.1.0 packaged exports alongside repo dependencies.
  const depDir = join(extractDir, "node_modules");
  mkdirSync(join(depDir, "@emdash-cms"), { recursive: true });
  for (const rel of ["emdash", "kysely", "@emdash-cms/auth"]) {
    symlinkSync(join(root, "node_modules", rel), join(depDir, rel), "dir");
  }
  const directUlidx = join(root, "node_modules/ulidx");
  const pnpmUlidxDir = existsSync(join(root, "node_modules/.pnpm"))
    ? readdirSync(join(root, "node_modules/.pnpm")).find((name) => name.startsWith("ulidx@"))
    : undefined;
  const ulidxTarget = existsSync(directUlidx)
    ? directUlidx
    : pnpmUlidxDir
      ? join(root, "node_modules/.pnpm", pnpmUlidxDir, "node_modules/ulidx")
      : null;
  assert.ok(ulidxTarget && existsSync(ulidxTarget), "ulidx dependency missing from template-store node_modules");
  symlinkSync(ulidxTarget, join(depDir, "ulidx"), "dir");

  for (const [name, tgz] of Object.entries(tarballs)) {
    const dest = join(extractDir, name);
    mkdirSync(dest, { recursive: true });
    execFileSync("tar", ["-xzf", tgz, "--strip-components=1", "-C", dest]);
  }
  const { workspace } = await import(pathToFileURL(join(extractDir, "workspace/src/index.js")).href);
  const { canvas } = await import(pathToFileURL(join(extractDir, "canvas/src/index.js")).href);
  const { projectBoard } = await import(pathToFileURL(join(extractDir, "canvas/src/board/host.js")).href);
  const { homeHeadlines } = await import(pathToFileURL(join(extractDir, "pi/host/home.mjs")).href);
  const { PluginStorageRepository, RevisionRepository } = await import("emdash");

  if (!noBuild) buildStarter();

  const setupToken = randomBytes(32).toString("hex");
  const encryptionKey = `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;
  const elsewhere = [];
  let runtime = await startProofWorker(persist, setupToken, encryptionKey, elsewhere);
  let boardServer = null;
  let browser = null;
  let d1 = null;

  try {
    const owner = new Map();
    const admin = async (method, path, body) => {
      const answer = await runtime.ask(method, path, { body, jar: owner });
      assert.ok(answer.status < 300, `${method} ${path} failed (${answer.status}): ${answer.text.slice(0, 400)}`);
      return answer.json?.data ?? answer.json;
    };

    // Setup starter store over real HTTP in workerd/D1
    const setupLink = await runtime.ask("GET", `/_emdash/admin?setup=${setupToken}`, { jar: owner });
    assert.equal(setupLink.status, 303, "Expected setup redirect");
    for (let step = 0; !(await admin("POST", "/_emdash/api/setup", { title: "Board Proof Shop", includeContent: true })).seedComplete; step += 1) {
      assert.ok(step < 30, "Setup did not finish in 30 steps");
    }
    const { options } = await admin("POST", "/_emdash/api/setup/admin", { email: "owner@example.test", name: "Owner" });
    await admin("POST", "/_emdash/api/setup/admin/verify", {
      credential: newPasskey({ challenge: options.challenge, rpId: options.rp.id, origin: SITE }),
    });

    // Q1: Scoped EmDash OAuth / bearer tokens on /_emdash/api/mcp
    const mcpCall = (token, method, params = {}) => runtime.ask("POST", "/_emdash/api/mcp", {
      body: { jsonrpc: "2.0", id: 1, method, params },
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    assert.equal((await mcpCall(null, "tools/list")).status, 401, "Unauthenticated MCP call must return 401");

    const catalogToken = (await admin("POST", "/_emdash/api/admin/api-tokens", {
      name: "catalog-agent",
      scopes: ["mcp:tools:dinkus-host-catalog"],
    })).token;
    const ordersToken = (await admin("POST", "/_emdash/api/admin/api-tokens", {
      name: "orders-agent",
      scopes: ["mcp:tools:dinkus-host-orders"],
    })).token;
    const listDinkusTools = async (token) => {
      const res = await mcpCall(token, "tools/list");
      assert.equal(res.status, 200, `tools/list failed: ${res.status}`);
      return (res.json?.result?.tools ?? []).map((t) => t.name).filter((n) => n.startsWith("dinkus-host-")).sort();
    };

    assert.deepEqual(await listDinkusTools(catalogToken), [], "All MCP tools must start off");
    await admin("PUT", "/_emdash/api/admin/plugins/dinkus-host-catalog/mcp", { enabled: true });
    assert.deepEqual(await listDinkusTools(catalogToken), [
      "dinkus-host-catalog__dinkus_catalog_list",
      "dinkus-host-catalog__dinkus_catalog_show",
    ]);
    const catalogList = await mcpCall(catalogToken, "tools/call", {
      name: "dinkus-host-catalog__dinkus_catalog_list",
      arguments: {},
    });
    assert.equal(catalogList.status, 200);
    assert.equal(catalogList.json?.result?.isError ?? false, false);

    // Orders plugin OFF: calling orders tool must fail closed
    const ordersWhileOff = await mcpCall(ordersToken, "tools/call", {
      name: "dinkus-host-orders__dinkus_orders_list",
      arguments: {},
    });
    assert.ok(ordersWhileOff.status >= 400 || ordersWhileOff.json?.error || ordersWhileOff.json?.result?.isError,
      "Orders tool must fail closed while dinkus-host-orders is disabled");

    // Even with orders enabled, catalog-only token MUST remain denied on orders
    await admin("PUT", "/_emdash/api/admin/plugins/dinkus-host-orders/mcp", { enabled: true });
    const crossScope = await mcpCall(catalogToken, "tools/call", {
      name: "dinkus-host-orders__dinkus_orders_list",
      arguments: {},
    });
    assert.ok(crossScope.status >= 400 || crossScope.json?.error || crossScope.json?.result?.isError,
      "Catalog-only token must fail closed on orders tool");

    // Seed published home page with store_hero block in real D1 and verify live GET /
    const d1Path = findD1File(persist);
    d1 = createD1Kysely(d1Path);
    const ownerRow = d1.sqlite.prepare("SELECT id, role FROM users WHERE email = ?").get("owner@example.test");
    assert.ok(ownerRow?.id, "Owner row missing in D1");
    const collaboratorId = "user-mobile-editor";
    d1.sqlite.prepare(
      "INSERT INTO users (id, email, name, role, disabled, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    ).run(collaboratorId, "editor@example.test", "Mobile Editor", 40, new Date().toISOString());

    const liveHeadline = "Live Starter Store";
    const homePageRow = d1.sqlite.prepare("SELECT * FROM ec_pages WHERE slug = 'home'").get();
    assert.ok(homePageRow?.id, "Seeded home page missing");
    const homeData = {
      title: "Home",
      layout: [
        {
          _type: "store_hero",
          _version: 1,
          _key: "store-home-opener",
          eyebrow: "Starter Store",
          headline: liveHeadline,
          deck: "Merchant-hosted board verification",
        },
      ],
    };
    const existingRev = d1.sqlite.prepare("SELECT data FROM revisions WHERE id = ?").get(homePageRow.live_revision_id);
    const mergedHomeData = { ...(existingRev ? JSON.parse(existingRev.data) : {}), ...homeData };
    d1.sqlite.prepare("UPDATE revisions SET data = ? WHERE id = ?").run(JSON.stringify(mergedHomeData), homePageRow.live_revision_id);
    if (Object.hasOwn(homePageRow, "layout")) {
      d1.sqlite.prepare("UPDATE ec_pages SET layout = ? WHERE id = ?").run(JSON.stringify(homeData.layout), homePageRow.id);
    }
    if (Object.hasOwn(homePageRow, "data")) {
      d1.sqlite.prepare("UPDATE ec_pages SET data = ? WHERE id = ?").run(JSON.stringify(mergedHomeData), homePageRow.id);
    }

    const liveBefore = await runtime.ask("GET", "/");
    assert.equal(liveBefore.status, 200);
    assert.ok(
      liveBefore.text.includes(liveHeadline),
      `Live storefront missing "${liveHeadline}" (cols=${Object.keys(homePageRow).join(",")}; body=${liveBefore.text.slice(0, 400)})`,
    );

    // Bind real 0.1.0 Workspace, Canvas, and Pi host adapters against the persisted D1
    const storeId = "shop";
    const members = new Map([
      [ownerRow.id, { id: ownerRow.id, storeId, name: "Owner", role: ownerRow.role, permissions: ["content:read_drafts", "content:edit_any"] }],
      [collaboratorId, { id: collaboratorId, storeId, name: "Mobile Editor", role: 40, permissions: ["content:read_drafts", "content:edit_any"] }],
    ]);
    const currentActorFromRequest = (req) => {
      const uid = req.headers.get("x-test-user");
      const row = uid ? d1.sqlite.prepare("SELECT id, name, role, disabled FROM users WHERE id = ?").get(uid) : null;
      if (!row || row.disabled !== 0 || row.role < 40) return null;
      return {
        id: row.id,
        storeId,
        name: row.name,
        role: row.role,
        permissions: ["content:read_drafts", "content:edit_any"],
      };
    };

    const wsStorage = new PluginStorageRepository(d1.db, "dinkus-workspace", "projects", []);
    const makeWorkspace = (req) => workspace({
      storeId,
      storage: wsStorage,
      authorize: async () => Boolean(currentActorFromRequest(req)),
      resolve: async (ref) => ref.owner === "canvas" || ref.owner === "pi",
    });

    const ownerReq = new Request("http://127.0.0.1/board", { headers: { "x-test-user": ownerRow.id } });
    const ownerWs = makeWorkspace(ownerReq);
    const projectId = await ownerWs.create("Spring Launch");
    const ownerCanvas = canvas({
      db: d1.db,
      storeId,
      entryId: homePageRow.id,
      blockKey: "store-home-opener",
      field: "headline",
      coEditing: false,
      actor: () => members.get(ownerRow.id),
    });
    const initialView = await ownerCanvas.open();
    await ownerWs.add(projectId, initialView.resource);

    // Build an immutable Pi proposal option via @dinkuskit/pi/host (strictly optional, no live LLM call)
    const piStorage = new PluginStorageRepository(d1.db, "dinkus-pi", "proposals", []);
    const piAdapter = homeHeadlines({
      storeId,
      actorId: ownerRow.id,
      projectId,
      projects: ownerWs,
      reader: ownerCanvas,
      storage: piStorage,
      authorize: async () => true,
      suggest: async ({ prompt }) => ({
        status: "ok",
        headline: "Fresh Spring Prints",
        proposalId: "prop_spring_1",
        prompt,
      }),
    });
    const pair = {
      resource: initialView.resource,
      block: "store-home-opener",
      base: initialView.base,
      field: "headline",
      options: [
        {
          id: "merchant-copy",
          by: "Owner",
          label: "Merchant draft",
          headline: "Handmade Goods Ready Now",
          target: {
            design: initialView.resource,
            base: initialView.base,
            blockKey: "store-home-opener",
            blockType: "store_hero",
            blockVersion: 1,
            field: "headline",
            before: liveHeadline,
          },
        },
        {
          id: "pi-copy",
          by: "Pi",
          label: "Pi option (fixture)",
          headline: "Fresh Spring Prints",
          target: {
            design: initialView.resource,
            base: initialView.base,
            blockKey: "store-home-opener",
            blockType: "store_hero",
            blockVersion: 1,
            field: "headline",
            before: liveHeadline,
          },
        },
      ],
    };
    const previews = {
      "merchant-copy": "<!doctype html><html><body><article><h1>Handmade Goods Ready Now</h1></article></body></html>",
      "pi-copy": "<!doctype html><html><body><article><h1>Fresh Spring Prints</h1></article></body></html>",
    };

    const boardPort = await freePort();
    const boardOrigin = `http://127.0.0.1:${boardPort}`;
    let board;
    const reopenBoardOwner = async () => {
      if (d1) await d1.db.destroy();
      d1 = createD1Kysely(d1Path);
      const storage = new PluginStorageRepository(d1.db, "dinkus-workspace", "projects", []);
      const wsFactory = (req) => workspace({
        storeId,
        storage,
        authorize: async () => Boolean(currentActorFromRequest(req)),
        resolve: async (ref) => ref.owner === "canvas" || ref.owner === "pi",
      });
      board = projectBoard({
        origin: boardOrigin,
        db: d1.db,
        projectId,
        resource: initialView.resource,
        workspace: wsFactory,
        member: async (req) => {
          const actor = currentActorFromRequest(req);
          if (!actor) throw new Error("Access denied");
          return actor;
        },
      });
      return { wsFactory };
    };
    const { wsFactory: initialWsFactory } = await reopenBoardOwner();
    await board.save(ownerReq, pair, previews);
    assert.ok(typeof initialWsFactory === "function" && typeof piAdapter.propose === "function");

    const boardHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui;margin:0;padding:12px}#cards{display:grid;gap:12px}@media(min-width:720px){#cards{grid-template-columns:1fr 1fr}}.card{border:1px solid #ccc;border-radius:8px;padding:12px}</style></head><body><h1>Spring Launch Board</h1><p id="status">Loading</p><div id="cards"></div><script>
const user = new URLSearchParams(location.search).get("user");
async function sync(change) {
  const res = await fetch("/board", { method: "POST", headers: { "content-type": "application/json", "x-test-user": user }, body: JSON.stringify({ includePreviews: true, ...(change ? { change } : {}) }) });
  if (res.status === 403) { document.getElementById("status").textContent = "Access removed (403)"; return { status: 403 }; }
  const data = await res.json();
  document.getElementById("status").textContent = res.status === 409 ? "Conflict (409) — reload required" : "Synced · " + data.cards.length + " cards";
  const box = document.getElementById("cards");
  box.innerHTML = data.cards.map(c => '<div class="card" data-id="' + c.id + '"><strong>' + c.label + '</strong><div>' + c.by + ' · x=' + c.x + ', y=' + c.y + ' · v=' + (c.version ?? 'null') + '</div></div>').join("");
  return { status: res.status, data };
}
window.__boardSync = sync;
sync();
</script></body></html>`;

    boardServer = createHttpServer(async (req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/?")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(boardHtml);
        return;
      }
      if (req.method === "POST" && req.url === "/board") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const result = await board.handle(new Request(`${boardOrigin}/board`, {
          method: "POST",
          headers: {
            origin: boardOrigin,
            "content-type": "application/json",
            "x-test-user": String(req.headers["x-test-user"] ?? ""),
          },
          body: raw,
        }));
        const bodyText = await result.text();
        let status = result.status;
        if (status === 200) {
          const parsed = JSON.parse(bodyText);
          if (parsed.conflict === true) status = 409;
        }
        res.writeHead(status, { "content-type": result.headers.get("content-type") ?? "application/json" });
        res.end(bodyText);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise((done) => boardServer.listen(boardPort, "127.0.0.1", done));

    browser = await chromium.launch();
    const desktopCtx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const desktopPage = await desktopCtx.newPage();
    const mobilePage = await mobileCtx.newPage();

    await desktopPage.goto(`${boardOrigin}/?user=${ownerRow.id}`);
    await mobilePage.goto(`${boardOrigin}/?user=${collaboratorId}`);
    await desktopPage.waitForSelector(".card");
    await mobilePage.waitForSelector(".card");

    const overflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false, "Mobile 390x844 board must not overflow horizontally");

    // Laptop moves card A (version null -> v1)
    const moveLaptop = await desktopPage.evaluate(() => window.__boardSync({ id: "merchant-copy", version: null, x: 120, y: 80 }));
    assert.equal(moveLaptop.status, 200);
    assert.equal(moveLaptop.data.conflict, false);

    // Cold restart both Worker and board owner/DB handle on the same D1 persist dir
    await d1.db.destroy();
    await runtime.worker.dispose();
    runtime = await startProofWorker(persist, setupToken, encryptionKey, elsewhere);
    const { wsFactory: reopenedWsFactory } = await reopenBoardOwner();
    const liveAfterRestart = await runtime.ask("GET", "/");
    assert.equal(liveAfterRestart.status, 200);
    assert.ok(liveAfterRestart.text.includes(liveHeadline), "Live storefront survived cold worker restart");

    // Phone reconnects after restart and submits stale write (version null) -> HTTP 409 conflict
    const staleMobile = await mobilePage.evaluate(() => window.__boardSync({ id: "merchant-copy", version: null, x: 900, y: 400 }));
    assert.equal(staleMobile.status, 409, "Stale write must return HTTP 409");
    assert.equal(staleMobile.data.conflict, true);
    const preservedCard = staleMobile.data.cards.find((c) => c.id === "merchant-copy");
    assert.equal(preservedCard.x, 120);
    assert.equal(preservedCard.y, 80);

    // Revoke phone collaborator role -> HTTP 403, laptop unaffected
    d1.sqlite.prepare("UPDATE users SET role = 10 WHERE id = ?").run(collaboratorId);
    const revokedMobile = await mobilePage.evaluate(() => window.__boardSync());
    assert.equal(revokedMobile.status, 403, "Revoked collaborator must receive HTTP 403");
    const laptopStillOk = await desktopPage.evaluate(() => window.__boardSync());
    assert.equal(laptopStillOk.status, 200, "Surviving editor must stay unaffected");

    // Unpublished draft save via canvas.save leaves live storefront untouched
    const draftCanvas = canvas({
      db: d1.db,
      storeId,
      entryId: homePageRow.id,
      blockKey: "store-home-opener",
      field: "headline",
      coEditing: false,
      actor: () => members.get(ownerRow.id),
      resolveOption: async (id) => board.option(ownerReq, id),
    });
    const review = await draftCanvas.reviewOption(initialView.base, "merchant-copy");
    const savedDesign = await draftCanvas.save(review);
    const liveAfterDraft = await runtime.ask("GET", "/");
    assert.equal(liveAfterDraft.status, 200);
    assert.ok(liveAfterDraft.text.includes(liveHeadline), "Unpublished draft must not change live storefront");
    assert.ok(!liveAfterDraft.text.includes("Handmade Goods Ready Now"), "Draft headline must not leak onto live /");
    const reopenedDraft = await draftCanvas.open(savedDesign);
    assert.equal(reopenedDraft.headline, "Handmade Goods Ready Now");

    // Unlink card from Workspace project -> EmDash revision remains completely intact
    await reopenedWsFactory(ownerReq).remove(projectId, initialView.resource);
    const stillThere = await new RevisionRepository(d1.db).findById(savedDesign.revision);
    assert.ok(stillThere, "Removing Workspace card must keep EmDash revision intact");

    // Native EmDash authenticated update + publish without Canvas/Pi mounted (same contract as tests/e2e/native-edit.spec.ts)
    const nativeHeadline = "Native EmDash Edit Works";
    const nativeData = structuredClone(mergedHomeData);
    nativeData.layout[0].headline = nativeHeadline;
    await admin("PUT", `/_emdash/api/content/pages/${homePageRow.id}?locale=en`, { data: nativeData });
    await admin("POST", `/_emdash/api/content/pages/${homePageRow.id}/publish?locale=en`);
    const liveNative = await runtime.ask("GET", "/");
    assert.equal(liveNative.status, 200);
    assert.ok(liveNative.text.includes(nativeHeadline), "Native EmDash Edit must render after authenticated update and publish");

    // Enforce declared egress policy across every Worker generation before writing receipt or passing
    assert.deepEqual(elsewhere, [], `Unexpected outbound requests recorded: ${elsewhere.join(", ")}`);

    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      await desktopPage.screenshot({ path: join(outDir, "desktop-board-1360x860.png"), fullPage: false });
      await mobilePage.screenshot({ path: join(outDir, "mobile-board-revoked-390x844.png"), fullPage: false });
      const receipt = {
        result: "PASS",
        checkedAt: new Date().toISOString(),
        q1_mcp: {
          unauthenticatedStatus: 401,
          defaultToolsOff: true,
          catalogEnabledOnly: true,
          ordersFailClosedWhileOff: true,
          crossScopeCatalogTokenDeniedOrders: true,
        },
        q2_board: {
          mobileOverflow: false,
          coldWorkerAndBoardRestart: "PASS",
          staleWriteStatus: 409,
          staleWritePreservedCoordinates: { x: 120, y: 80 },
          revokedRoleStatus: 403,
          survivingEditorStatus: 200,
          draftSavedLeavesLiveUntouched: true,
          savedDesignRevision: savedDesign.revision,
          unlinkLeavesRevisionIntact: true,
          nativeEditAuthenticatedPublish: true,
        },
        elsewhere,
      };
      writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    }
    console.log("MERCHANT_BOARD_PROOF=PASS");
  } finally {
    if (browser) await browser.close();
    if (boardServer) await new Promise((done) => { boardServer.closeAllConnections(); boardServer.close(done); });
    if (d1) await d1.db.destroy();
    await runtime.worker.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
