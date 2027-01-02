import { dinkusMcp, MCP_PLUGINS } from "@dinkuskit/host/mcp";
import { createPlugin } from "@dinkuskit/host/mcp-plugin";
import { describe, expect, it } from "vitest";

import { evaluatePublicBoundary } from "../../starter/src/features/security/public-boundary.js";

describe("merchant-hosted board and MCP access boundary", () => {
  it("fails closed on /_emdash/api/mcp unless admin access is enabled for literal paths", () => {
    const off = evaluatePublicBoundary("POST", "/_emdash/api/mcp", "", "https://shop.example/_emdash/api/mcp", {});
    expect(off.allowed).toBe(false);
    expect([403, 405]).toContain(off.status);

    const on = evaluatePublicBoundary("POST", "/_emdash/api/mcp", "", "https://shop.example/_emdash/api/mcp", {
      DINKUS_EMDASH_ADMIN_ENABLED: "1",
    });
    expect(on).toEqual({ allowed: true, status: 200 });

    const encoded = evaluatePublicBoundary("POST", "/%5femdash/api/mcp", "", "https://shop.example/%5femdash/api/mcp", {
      DINKUS_EMDASH_ADMIN_ENABLED: "1",
    });
    expect(encoded.allowed).toBe(false);
    expect([403, 405]).toContain(encoded.status);

    const encodedGet = evaluatePublicBoundary("GET", "/%5femdash/api/mcp", "", "https://shop.example/%5femdash/api/mcp", {
      DINKUS_EMDASH_ADMIN_ENABLED: "1",
    });
    expect(encodedGet.allowed).toBe(false);
    expect([403, 404]).toContain(encodedGet.status);

    const traversal = evaluatePublicBoundary("POST", "/_emdash/api/mcp/../auth/token", "", "https://shop.example/_emdash/api/mcp/../auth/token", {
      DINKUS_EMDASH_ADMIN_ENABLED: "1",
    });
    expect(traversal.allowed).toBe(false);
    expect(traversal.status).toBe(403);
  });

  it("exposes catalog and orders as separate non-destructive MCP plugins requiring content:edit_any", () => {
    const declared = dinkusMcp();
    expect(declared.map((entry) => entry.id)).toEqual([MCP_PLUGINS.catalog.id, MCP_PLUGINS.orders.id]);
    expect(declared.every((entry) => entry.format === "native" && entry.version === "0.2.0")).toBe(true);

    const stubRun = (data: unknown) =>
      (async () => ({ ok: true, data })) as unknown as NonNullable<Parameters<typeof createPlugin>[1]>;
    const catalog = createPlugin({ area: "catalog" }, stubRun({ products: [], cursor: null }));
    const orders = createPlugin({ area: "orders" }, stubRun({ orders: [], nextCursor: null }));

    for (const [plugin, expectedTools] of [
      [catalog, ["dinkus_catalog_list", "dinkus_catalog_show"]],
      [orders, ["dinkus_orders_list", "dinkus_orders_show"]],
    ] as const) {
      expect(Object.keys(plugin.mcp?.tools ?? {})).toEqual([...expectedTools]);
      for (const tool of Object.values(plugin.mcp?.tools ?? {})) {
        expect(tool.destructive).toBe(false);
      }
      for (const route of Object.values(plugin.routes ?? {})) {
        expect(route.public).toBe(false);
        expect(route.permission).toBe("content:edit_any");
      }
    }
  });

  it("rejects unauthenticated and non-editor callers and strips order PII", async () => {
    const ordersPlugin = createPlugin(
      { area: "orders" },
      (async () => ({
        ok: true,
        data: {
          orders: [
            {
              orderId: "ord_1",
              number: 1001,
              status: "processing",
              test: true,
              paidAt: "2026-12-27T12:00:00.000Z",
              total: { currency: "USD", minor: "2500" },
              customerEmail: "hidden@example.test",
              shippingAddress: { name: "Private Shopper", line1: "123 Hidden Way" },
            },
          ],
          nextCursor: null,
        },
      })) as unknown as NonNullable<Parameters<typeof createPlugin>[1]>,
    );

    const handler = ordersPlugin.routes!.list!.handler as (ctx: {
      input: unknown;
      user?: { id: string; role: number };
    }) => Promise<unknown>;

    await expect(handler({ input: {} })).rejects.toMatchObject({ status: 401 });
    await expect(handler({ input: {}, user: { id: "viewer-1", role: 10 } })).rejects.toMatchObject({ status: 403 });

    const allowed = await handler({ input: {}, user: { id: "editor-1", role: 40 } });
    const serialized = JSON.stringify(allowed);
    expect(serialized).toContain("ord_1");
    expect(serialized).not.toContain("hidden@example.test");
    expect(serialized).not.toContain("Private Shopper");
    expect(serialized).not.toContain("123 Hidden Way");
  });
});
