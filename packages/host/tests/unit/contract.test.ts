import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { callPlugin, hasDoors, readCatalog, readOrders, refusalCode } from "../../src/call.ts";
import { PLUGIN_IDS, READ_ROUTES, STORE_ROUTES } from "../../src/contract.ts";
import { dinkusMcp } from "../../src/mcp-plugins.ts";
import { deriveHostProofKey } from "../../src/proof-key.ts";
import { courierSenders } from "../../src/senders.ts";
import { fakeStore, refuse } from "./fake.ts";

/** The vector Commerce, Payments and the host share (d10-hmac-contract, version d10-v1). Synthetic. */
const VECTOR = {
  key: "a32ec8a77da49a86ff859c87e03caeed85972b74ee04fdd2fd816a7388f63b3e",
  signature: "4c7b9324ee6755d9a950a0e8160b4a521a85150f7ae4cbc66b8874b785135690",
  fields: {
    amountMinor: 2500, currency: "USD", lockVersion: 1, merchantAccountId: "acct_demo_001", mode: "test", operationType: "capture",
    orderId: "ord_demo_1001", provider: "stripe", providerOpId: "pi_demo_001", storeId: "store_demo_001",
  },
};

test("the proof key is the shared contract's, byte for byte, and signs its event the same", async () => {
  const key = await deriveHostProofKey(new Uint8Array(32).fill(0x42));
  expect(key).toBe(VECTOR.key);
  expect(createHmac("sha256", Buffer.from(key, "hex")).update(`dinkuskit.financial_event.v1\n${JSON.stringify(VECTOR.fields)}`).digest("hex")).toBe(VECTOR.signature);
  expect(await deriveHostProofKey(new Uint8Array(32).fill(0x42), "v2")).not.toBe(VECTOR.key);
  expect(await deriveHostProofKey(new Uint8Array(32).fill(0x43))).not.toBe(VECTOR.key);
});

describe("calling plugins", () => {
  test("only listed routes of the three plugins can be called, and nothing is sent for another", async () => {
    const { runtime, sent } = fakeStore({});
    const attempts: Array<[string, string]> = [
      ["commerce", "catalog"], ["commerce", "orders"], ["commerce", "checkout/host/"], ["commerce", "../payments/settlement/reverse"], ["commerce", "settlement/start"],
      ["payments", "admin"], ["payments", "checkout/host"], ["ship", "admin"], ["tax", "answer"], ["__proto__", "sync"], ["constructor", "name"],
    ];
    for (const [plugin, route] of attempts) await expect(callPlugin(runtime, plugin as never, route as never), `${plugin} ${route}`).rejects.toThrow(/^ROUTE_NOT_ALLOWED/);
    expect(sent).toEqual([]);
    expect(STORE_ROUTES).toEqual({
      commerce: ["checkout/host", "checkout/addons/start", "checkout/session", "checkout/financial-event", "fulfillment"],
      payments: ["settlement/start", "settlement/verify", "settlement/webhook", "settlement/reverse", "settlement/reconcile", "settlement/ack"],
      ship: ["sync"],
    });
    for (const list of [STORE_ROUTES, STORE_ROUTES.commerce, STORE_ROUTES.payments, PLUGIN_IDS, READ_ROUTES]) expect(Object.isFrozen(list)).toBe(true);
  });

  test("the store's own calls carry nobody", async () => {
    const { runtime, sent } = fakeStore({ "ship sync": () => ({ status: "ok" }) });
    expect(await callPlugin(runtime, "ship", "sync", { body: { orders: [] } })).toEqual({ ok: true, data: { status: "ok" } });
    expect(sent).toMatchObject([{ plugin: "ship", route: "sync", method: "POST", user: undefined }]);
  });

  test("a refusal's code is found inside EmDash's ROUTE_ERROR message, and its words go no further", async () => {
    const { runtime } = fakeStore({
      "commerce checkout/host": () => refuse("BAD_HOST_BINDING: Name provider, mode, merchantAccountId and storeId."),
      "commerce checkout/session": () => refuse("STORE_ONLY: Only the store's own code may use this door."),
      "commerce fulfillment": () => refuse("Private Shopper, 1 Hidden Way"),
      "payments settlement/start": () => { throw new Error("connection lost to private-shopper@example.test"); },
    });
    expect(await callPlugin(runtime, "commerce", "checkout/host")).toEqual({ ok: false, code: "BAD_HOST_BINDING" });
    expect(await callPlugin(runtime, "commerce", "checkout/session")).toEqual({ ok: false, code: "STORE_ONLY" });
    expect(await callPlugin(runtime, "commerce", "fulfillment")).toEqual({ ok: false, code: "CALL_FAILED" });
    expect(await callPlugin(runtime, "payments", "settlement/start")).toEqual({ ok: false, code: "CALL_FAILED" });
    expect(refusalCode({ code: "METHOD_NOT_ALLOWED", message: "Method not allowed" })).toBe("METHOD_NOT_ALLOWED");
    expect(refusalCode({ code: "ROUTE_ERROR", message: "BUSYBODY" })).toBe("CALL_FAILED");
    expect(refusalCode(undefined)).toBe("CALL_FAILED");
  });

  test("a plugin from before these doors is told apart from one that has them", () => {
    const { runtime } = fakeStore({}, { mounted: ["commerce"] });
    expect(hasDoors(runtime, "commerce", STORE_ROUTES.commerce)).toBe(true);
    expect(hasDoors(runtime, "payments", ["settlement/ack"])).toBe(false);
    const older = { getPluginRouteMeta: () => ({ public: false }) } as unknown as Parameters<typeof hasDoors>[0];
    expect(hasDoors(older, "payments", ["settlement/start"])).toBe(false);
  });

  test("the reads behind the agents' tools can't be turned into anything else", async () => {
    const { runtime, sent } = fakeStore({ "commerce catalog/public": () => null, "commerce catalog/public/item": () => null, "commerce orders": () => null });
    await readCatalog(runtime, { itemId: "mug&pageId=1#x" });
    await readCatalog(runtime, {});
    await readOrders(runtime, { id: "u1", role: 40 }, { orderId: "order:1", action: "complete", version: 1 } as never);
    expect(sent.map(({ method, route, body }) => [method, route, body])).toEqual([
      ["GET", "catalog/public/item", "?itemId=mug%26pageId%3D1%23x"], ["GET", "catalog/public", ""], ["POST", "orders", { action: "show", orderId: "order:1" }],
    ]);
    expect(sent.map(({ user }) => user)).toEqual([undefined, undefined, { id: "u1", role: 40, email: "", name: null, createdAt: new Date(0) }]);
  });
});

test("astro.config.mjs lists two agent plugins, one for each grant, at the package's own version", async () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../../package.json"), "utf8")) as { version: string; exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
  const plugins = dinkusMcp();
  expect(plugins.map(({ id, version, entrypoint, options, format }) => [id, version, entrypoint, options, format])).toEqual([
    ["dinkus-host-catalog", manifest.version, "@dinkuskit/host/mcp-plugin", { area: "catalog" }, "native"],
    ["dinkus-host-orders", manifest.version, "@dinkuskit/host/mcp-plugin", { area: "orders" }, "native"],
  ]);
  expect(Object.keys(manifest.publishConfig.exports)).toEqual(Object.keys(manifest.exports));
});

test("the courier's map names Commerce by its Registry id", () => {
  expect(courierSenders()).toEqual({ "dinkus-commerce": "r_gshdrqaldna3r7sn" });
});

test("the README shows the Worker that the type checks compile", () => {
  const read = (file: string) => readFileSync(join(import.meta.dirname, "..", file), "utf8");
  const example = read("worker-example.ts").split("\n").slice(1).join("\n");
  expect(read("../README.md")).toContain(example);
});

test("nothing in the package names the company's hosts", () => {
  const root = join(import.meta.dirname, "../..");
  const files = ["package.json", "README.md", ...["src", "tests"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((name) => /\.(?:ts|mjs)$/.test(name)).map((name) => join(dir, name)))];
  expect(files.length).toBeGreaterThan(15);
  const host = new RegExp(["dinkuskit", "com"].join("\\."), "i");
  for (const file of files) expect(readFileSync(join(root, file), "utf8"), file).not.toMatch(host);
});
