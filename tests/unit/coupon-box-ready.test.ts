import { describe, expect, it, vi } from "vitest";

let answer: unknown = null;
vi.mock("../../starter/src/features/coupons/index.js", async (original) => ({
  ...(await original<typeof import("../../starter/src/features/coupons/index.js")>()),
  askCoupons: vi.fn(async () => answer),
  releaseCoupons: vi.fn(async () => {}),
}));
vi.mock("../../starter/src/features/coupons/lines.js", () => ({ couponLines: vi.fn(async () => [{ item: "mug", product: "mug", price: "1800", quantity: 1, sale: false, categories: [] }]) }));

const { checkCoupons, couponSavings } = await import("../../starter/src/features/coupons/checkout.js");

const ctx = {
  locals: {}, request: new Request("https://store.example/checkout", { method: "POST" }), url: new URL("https://store.example/checkout"),
  cookies: { get: (name: string) => (name === "dk_cart" ? { value: "cap-mine." + "s".repeat(64) } : undefined) },
} as never;
const page = { result: { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } } } as never;
const spring = { code: "SPRING25", ok: true, off: "450", freeShipping: false };
const priced = { from: "dinkus-coupons", ref: "h_1.c_2", codes: ["SPRING25"], lines: [{ item: "mug", price: "1800", qty: 1, off: "450" }] };

describe("Pay starts with codes only when Coupons answered every one", () => {
  it("starts when every code applies and the answer for Commerce came with them", async () => {
    answer = { codes: [spring], answer: priced };
    expect(await checkCoupons(ctx, page, ["SPRING25"], "sam@example.test", true)).toMatchObject({ ok: true, answer: priced });
  });

  it("keeps a code that rounds to zero removable without claiming savings or starting Pay", async () => {
    const small = { ...spring, code: "SMALL", off: "0" };
    answer = { codes: [small], answer: null };
    for (const hold of [false, true]) {
      const checked = await checkCoupons(ctx, page, [small.code], undefined, hold);
      expect(checked).toMatchObject({ ok: false, held: null, answer: null, box: { codes: [small.code] } });
      expect(checked.box.message).toMatch(/remove/i);
      expect(couponSavings(checked.box.results)).toEqual({ kept: [small], refused: [], applied: [], discounted: [] });
    }
  });

  it("keeps displaced codes for Remove but credits only savings, including free shipping", async () => {
    const displaced = { ...spring, code: "SPRING10", off: "0" };
    const ship = { ...displaced, code: "SHIP", freeShipping: true };
    const codes = [displaced.code, spring.code, ship.code];
    const winning = { ...priced, codes: [spring.code, ship.code], ship: "free" };
    answer = { codes: [displaced, spring, ship], answer: winning };
    const checked = await checkCoupons(ctx, page, codes, undefined, true);
    expect(checked).toMatchObject({ ok: true, answer: winning, box: { codes, message: null, freeShipping: true, discountMinor: "450" } });
    expect(couponSavings(checked.box.results)).toEqual({
      kept: [displaced, spring, ship], refused: [], applied: [spring.code, ship.code], discounted: [spring.code],
    });
  });

  it("keeps a refusal separate from an accepted code with no savings", async () => {
    const small = { ...spring, code: "SMALL", off: "00" };
    const invalid = { code: "OLD", ok: false, reason: "expired", message: "This discount has expired." };
    answer = { codes: [small, invalid], answer: null };
    const checked = await checkCoupons(ctx, page, [small.code, invalid.code], undefined, true);
    expect(checked).toMatchObject({ ok: false, box: { codes: [small.code], message: null } });
    expect(couponSavings(checked.box.results)).toEqual({ kept: [small], refused: [invalid], applied: [], discounted: [] });
  });

  it("waits when Coupons answered no result for a code, so checkout never starts at full price", async () => {
    answer = { codes: [], answer: null };
    expect((await checkCoupons(ctx, page, ["SPRING25"], "sam@example.test", true)).ok).toBe(false);
  });

  it("waits when a code applies but no answer for Commerce came with it", async () => {
    answer = { codes: [spring], answer: null };
    expect((await checkCoupons(ctx, page, ["SPRING25"], "sam@example.test", true)).ok).toBe(false);
  });

  it("waits when one of two codes has no result", async () => {
    answer = { codes: [spring], answer: priced };
    expect((await checkCoupons(ctx, page, ["SPRING25", "FREESHIP"], "sam@example.test", true)).ok).toBe(false);
  });
});
