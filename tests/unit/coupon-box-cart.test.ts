import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<[cart: string, hold: boolean]> = [];
vi.mock("../../src/features/coupons/index.js", async (original) => ({
  ...(await original<typeof import("../../src/features/coupons/index.js")>()),
  askCoupons: vi.fn(async (_origin: string, { cart, hold }: { cart: string; hold: boolean }) => { calls.push([cart, hold]); return null; }),
}));
vi.mock("../../src/features/coupons/lines.js", () => ({ couponLines: vi.fn(async () => [{ item: "mug", product: "mug", price: "1800", quantity: 1, sale: false, categories: [] }]) }));

const { checkCoupons } = await import("../../src/features/coupons/checkout.js");
const { holdName } = await import("../../src/features/coupons/index.js");

const ctx = (key: string) => ({
  locals: {}, request: new Request("https://store.example/checkout", { method: "POST" }), url: new URL("https://store.example/checkout"),
  cookies: { get: (name: string) => (name === "dk_cart" ? { value: key } : undefined) },
}) as never;
const page = (ok: boolean) => ({ result: ok ? { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } } : { ok: false, error: "NO_CART" } }) as never;

describe("the coupon box only asks for a cart Commerce accepted", () => {
  beforeEach(() => { calls.length = 0; });

  it("never holds uses for a key Commerce refused, and Pay with a code then waits", async () => {
    const key = "cap-victim." + "s".repeat(64);
    expect(await checkCoupons(ctx(key), page(false), [], undefined, false)).toMatchObject({ ok: true, answer: null });
    expect(await checkCoupons(ctx(key), page(false), ["SAVE10"], "sam@example.test", "cap-victim.pay")).toMatchObject({ ok: false, answer: null });
    expect(calls).toEqual([]);
  });

  it("asks for the cart behind an accepted key, and holds under this Pay's own name", async () => {
    const key = "cap-mine." + "s".repeat(64);
    await checkCoupons(ctx(key), page(true), [], undefined, false);
    await checkCoupons(ctx(key), page(true), ["SAVE10"], undefined, false);
    await checkCoupons(ctx(key), page(true), ["SAVE10"], undefined, "cap-mine.pay");
    expect(calls).toEqual([["cap-mine", false], ["cap-mine.pay", true]]);
  });

  it("names a Pay by everything the shopper sent, so only the same form is the same Pay", async () => {
    const pay = ["review:1", { email: "sam@example.test", billing: { country: "US" } }, ["SAVE10"]];
    const name = await holdName("cap-mine", pay);
    expect(name).toMatch(/^cap-mine\.[0-9a-f]{32}$/u);
    expect(await holdName("cap-mine", structuredClone(pay))).toBe(name);
    for (const other of [["review:2", pay[1], pay[2]], [pay[0], { email: "sam@example.test", billing: { country: "CA" } }, pay[2]], [pay[0], pay[1], ["SAVE20"]]]) {
      expect(await holdName("cap-mine", other)).not.toBe(name);
    }
    expect(await holdName("cap-other", pay)).not.toBe(name);
  });
});
