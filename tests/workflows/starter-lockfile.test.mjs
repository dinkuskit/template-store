import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { HOST, readPublishedHost, updateStarterLockfile } from "../../scripts/update-starter-lockfile.mjs";

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveListen({
        registry: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("readPublishedHost fails closed on a registry 404", async () => {
  const registry = await listen((_req, res) => {
    res.writeHead(404);
    res.end("missing");
  });
  try {
    await assert.rejects(() => readPublishedHost(fetch, registry.registry), /npm answered 404/);
  } finally {
    await registry.close();
  }
});

test("readPublishedHost fails closed when metadata omits versions", async () => {
  const registry = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: HOST }));
  });
  try {
    await assert.rejects(() => readPublishedHost(fetch, registry.registry), /omitted expected versions/);
  } finally {
    await registry.close();
  }
});

test("starter:lock leaves the existing lockfile unchanged when the host package is missing", async () => {
  const folder = mkdtempSync(join(tmpdir(), "starter-lock-test-"));
  const starter = join(folder, "starter");
  mkdirSync(starter);
  const lockfile = join(starter, "pnpm-lock.yaml");
  writeFileSync(lockfile, "lockfileVersion: '9.0'\nkept: true\n");
  writeFileSync(join(starter, "package.json"), JSON.stringify({ name: "store", dependencies: { [HOST]: "^0.1.0" } }));
  writeFileSync(join(starter, "pnpm-workspace.yaml"), "packages: []\n");
  const rootLockfile = join(folder, "pnpm-lock.yaml");
  copyFileSync(lockfile, rootLockfile);
  const registry = await listen((_req, res) => {
    res.writeHead(404);
    res.end("missing");
  });
  try {
    await assert.rejects(
      () => updateStarterLockfile({ registry: registry.registry, starter, rootLockfile }),
      /left unchanged/,
    );
    assert.equal(readFileSync(lockfile, "utf8"), "lockfileVersion: '9.0'\nkept: true\n");
  } finally {
    await registry.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
