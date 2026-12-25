import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<[call: "ask" | "hold" | "release", cart: string]> = [];
let answer: unknown = null;
vi.mock("../../starter/src/features/coupons/index.js", async (original) => ({
  ...(await original<typeof import("../../starter/src/features/coupons/index.js")>()),
  askCoupons: vi.fn(async (_origin: string, { cart, hold }: { cart: string; hold: boolean }) => { calls.push([hold ? "hold" : "ask", cart]); return answer; }),
  releaseCoupons: vi.fn(async (_origin: string, cart: string) => { calls.push(["release", cart]); }),
}));
vi.mock("../../starter/src/features/coupons/lines.js", () => ({ couponLines: vi.fn(async () => [{ item: "mug", product: "mug", price: "1800", quantity: 1, sale: false, categories: [] }]) }));

const { checkCoupons } = await import("../../starter/src/features/coupons/checkout.js");

const ctx = (key: string) => ({
  locals: {}, request: new Request("https://store.example/checkout", { method: "POST" }), url: new URL("https://store.example/checkout"),
  cookies: { get: (name: string) => (name === "dk_cart" ? { value: key } : undefined) },
}) as never;
const page = (ok: boolean) => ({ result: ok ? { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } } : { ok: false, error: "NO_CART" } }) as never;

describe("the coupon box only asks for a cart Commerce accepted", () => {
  beforeEach(() => { calls.length = 0; answer = null; });

  it("never holds or releases uses for a key Commerce refused, and Pay with a code then waits", async () => {
    const key = "cap-victim." + "s".repeat(64);
    expect(await checkCoupons(ctx(key), page(false), [], undefined, true)).toMatchObject({ ok: true, answer: null });
    expect(await checkCoupons(ctx(key), page(false), ["SAVE10"], "sam@example.test", true)).toMatchObject({ ok: false, answer: null });
    expect(calls).toEqual([]);
  });

  it("asks for the cart behind an accepted key, and holds under a name no other Pay has, not even the same form's", async () => {
    const key = "cap-mine." + "s".repeat(64);
    answer = { codes: [{ code: "SAVE10", ok: true, off: "180", freeShipping: false }], answer: { from: "dinkus-coupons", ref: "h_1.c_1", codes: ["SAVE10"], lines: [] } };
    const pay = () => checkCoupons(ctx(key), page(true), ["SAVE10"], "sam@example.test", true);
    expect(await checkCoupons(ctx(key), page(true), [], undefined, true)).toMatchObject({ ok: true, held: null });
    expect(await checkCoupons(ctx(key), page(true), ["SAVE10"], undefined, false)).toMatchObject({ ok: true, held: null });
    const [first, again] = [await pay(), await pay()];
    expect(calls).toEqual([["ask", "cap-mine"], ["hold", first.held], ["hold", again.held]]);
    expect(first.held).toMatch(/^cap-mine\.[0-9a-f-]{36}$/u);
    expect(again.held).not.toBe(first.held);
  });

  it("gives its own hold back when checkout has to wait: the answer got lost, or can't be used", async () => {
    const ref = { from: "dinkus-coupons", ref: "h_1.c_1", codes: ["SAVE10"], lines: [] };
    for (answer of [null, { codes: [], answer: ref }]) {
      calls.length = 0;
      expect(await checkCoupons(ctx("cap-mine." + "s".repeat(64)), page(true), ["SAVE10"], "sam@example.test", true)).toMatchObject({ ok: false, held: null });
      expect(calls).toEqual([["hold", calls[0]![1]], ["release", calls[0]![1]]]);
    }
    // A code Coupons refused holds nothing.
    calls.length = 0;
    answer = { codes: [{ code: "SAVE10", ok: false, reason: "expired", message: "This code has expired." }], answer: null };
    expect(await checkCoupons(ctx("cap-mine." + "s".repeat(64)), page(true), ["SAVE10"], "sam@example.test", true)).toMatchObject({ ok: false, held: null });
    expect(calls.map(([call]) => call)).toEqual(["hold"]);
  });
});
