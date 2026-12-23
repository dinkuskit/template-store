import { describe, expect, test } from "vitest";
import { createPlugin } from "../../src/mcp.ts";
import { fakeStore, refuse, type Answers } from "./fake.ts";

/* The tools' own part. EmDash's part (tokens, grants, consent) is proven on a real store in ../integration. */

const EDITOR = { id: "u1", role: 40, email: "editor@example.test", name: "Private Editor" };
const call = (area: "catalog" | "orders", route: string, input: unknown, answers: Answers, user: unknown = EDITOR) => {
  const store = fakeStore(answers), plugin = createPlugin({ area }, store.run);
  return { store, answer: Promise.resolve().then(() => plugin.routes[route]!.handler({ input, user } as never)) };
};
const money = { currency: "USD", minor: "2500" };
const order = {
  orderId: "order:1", number: 1001, version: 2, status: "completed", test: false, paidAt: "2026-12-22T10:00:00.000Z", total: money,
  completed: { at: "2026-12-22T11:00:00.000Z", carrier: "left with Private Neighbour", tracking: "9400-private" }, email: "private@example.test", phone: "+15550001111",
  shipTo: { name: "Private Shopper" }, billTo: { line1: "1 Hidden Way" }, billToMatchesShipTo: false, choices: [], paymentId: "private-payment",
  lines: [{ catalogItemId: "mug", name: "Mug", quantity: 2, unitPrice: { ...money, note: "private note" }, engraving: "private words" }],
};

test("each tool is one private, read-only route of its own area", () => {
  for (const area of ["catalog", "orders"] as const) {
    const plugin = createPlugin({ area }, async () => { throw new Error("not run"); });
    expect(Object.keys(plugin.mcp!.tools)).toEqual([`dinkus_${area}_list`, `dinkus_${area}_show`]);
    expect(Object.values(plugin.routes).map(({ public: open, permission, methods }) => [open, permission, methods])).toEqual([[false, "content:edit_any", ["POST"]], [false, "content:edit_any", ["POST"]]]);
    expect(Object.values(plugin.mcp!.tools).every(({ destructive }) => destructive === false)).toBe(true);
    expect([plugin.capabilities, plugin.allowedHosts, Object.keys(plugin.hooks)]).toEqual([[], [], []]);
  }
});

test("without a person, or with one below Editor, Commerce is asked nothing", async () => {
  for (const [area, route, input] of [["catalog", "list", {}], ["catalog", "show", { id: "mug" }], ["orders", "list", {}], ["orders", "show", { id: "order:1" }]] as const) {
    for (const [user, code] of [[null, "UNAUTHORIZED"], [{ id: "", role: 50 }, "UNAUTHORIZED"], [{ id: "u2", role: 30 }, "FORBIDDEN"], [{ id: "u2", role: undefined }, "FORBIDDEN"], [{ id: "u2", role: "x" }, "FORBIDDEN"]] as const) {
      const { store, answer } = call(area, route, input, {}, user);
      await expect(answer, `${area} ${route}`).rejects.toMatchObject({ code });
      expect(store.sent).toEqual([]);
    }
  }
});

describe("answers", () => {
  test("an order is rebuilt from named fields only", async () => {
    const { store, answer } = call("orders", "show", { id: "order:1" }, { "commerce orders": () => ({ order }) });
    expect(await answer).toEqual({
      id: "order:1", number: 1001, version: 2, status: "completed", test: false, paidAt: order.paidAt, total: money, completedAt: order.completed.at,
      lines: [{ itemId: "mug", name: "Mug", quantity: 2, unitPrice: money }],
    });
    // Commerce hears who asks by id and role alone.
    expect(store.sent[0]!.user).toEqual({ id: "u1", role: 40, email: "", name: null, createdAt: new Date(0) });
  });

  test("a product sold in choices has each choice's price, and none of its own", async () => {
    const availability = { status: "in-stock", sellable: true, listable: true };
    const { answer } = call("catalog", "show", { id: "tee" }, { "commerce catalog/public/item": () => ({
      id: "tee", name: "Tee", sku: "TEE", availability: { ...availability, sellable: false }, image: null, gallery: [],
      variants: { members: [{ catalogItemId: "tee-m", sku: "TEE-M", selections: [{ optionId: "o", optionLabel: "Size", valueId: "m", valueLabel: "M" }], price: money, onSale: true, availability, fulfillment: "physical" }] },
    }) });
    expect(await answer).toEqual({
      id: "tee", name: "Tee", sku: "TEE", price: null, onSale: false, availability: "in-stock", sellable: false,
      choices: [{ id: "tee-m", sku: "TEE-M", options: [{ option: "Size", value: "M" }], price: money, onSale: true, availability: "in-stock", sellable: true, fulfillment: "physical" }],
    });
  });

  test("pages go by Commerce's own cursor", async () => {
    const orders = call("orders", "list", { cursor: "ord1_abc" }, { "commerce orders": () => ({ orders: [order], total: 51, nextCursor: "ord1_def" }) });
    expect(await orders.answer).toMatchObject({ orders: [{ id: "order:1" }], nextCursor: "ord1_def" });
    expect(orders.store.sent[0]!.body).toEqual({ action: "list", order: "newest", cursor: "ord1_abc" });
    const products = call("catalog", "list", { cursor: "0.x&y" }, { "commerce catalog/public": () => ({ products: [], cursor: "16." }) });
    expect(await products.answer).toEqual({ products: [], nextCursor: "16." });
    expect(products.store.sent[0]!.body).toBe("?cursor=0.x%26y");
  });

  test("missing is said plainly, and a failure is never made up into an answer or quoted", async () => {
    await expect(call("orders", "show", { id: "x" }, { "commerce orders": () => ({ order: null }) }).answer).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call("catalog", "show", { id: "x" }, { "commerce catalog/public/item": () => null }).answer).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const odd of [() => refuse("private@example.test"), () => null, () => ({}), () => ({ order: { ...order, status: "private words" } }), () => ({ order: { ...order, total: null } })]) {
      const failure = await call("orders", "show", { id: "order:1" }, { "commerce orders": odd }).answer.then(() => null, (error: Error & { code: string; details?: unknown }) => error);
      expect(failure).toMatchObject({ code: "COMMERCE_UNAVAILABLE" });
      expect(`${failure!.message} ${JSON.stringify(failure!.details)}`).not.toMatch(/private/);
    }
  });
});
