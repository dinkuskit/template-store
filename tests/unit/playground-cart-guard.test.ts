/**
 * What the playground stands around each call a visitor's cart makes to Commerce (playground-checkout/cart-guard.ts): one
 * start at a time for a cart, a free order bound to whoever placed it, and nobody shown another visitor's order.
 */
import { describe, expect, it } from "vitest";
import { GUEST_CHECKOUT_PROJECTION_SCHEMA, type GuestCheckoutProjection } from "../../starter/src/features/guest-cart/checkout-protocol.js";
import type { CommerceAnswer, CommerceCall, ServerCartContext } from "../../starter/src/features/guest-cart/server-cart.js";
import { publishPlaygroundCheckoutBindings, type PlaygroundCheckoutBindingStore } from "../../apps/playground/src/features/playground-checkout/binding-auth.js";
import { PLAYGROUND_CHECKOUT } from "../../apps/playground/src/features/playground-checkout/cart-guard.js";

const SESSION = "01KD8Z0000ABCDEFGHJKMNPQRS", OTHER = "01KD8Z0000TTTTTTTTTTTTTTTT";
const LEASE = `lease cart-start:cart1 for ${SESSION}`;
const NEW: GuestCheckoutProjection = { schema: GUEST_CHECKOUT_PROJECTION_SCHEMA, state: "pending", attemptId: null, redirectUrl: null, retryAfter: null, order: null };
const order = (minor: string) => ({ orderId: "order:1", receiptId: "receipt:1", lines: [], total: { currency: "USD", minor } });
const FREE: GuestCheckoutProjection = { ...NEW, state: "paid", attemptId: "att_1", order: order("0") };
const PAID: GuestCheckoutProjection = { ...FREE, order: order("3200") };
/** A cart whose last checkout was let go of, so the next start may begin another. */
const letGo = (attemptId: string): GuestCheckoutProjection => ({ ...NEW, state: "released-retry", attemptId, retryAfter: attemptId });

interface Given {
  session?: string;
  key?: string | null;
  /** The cart's checkout before the call, and after it. */
  before?: GuestCheckoutProjection;
  after?: GuestCheckoutProjection;
  /** What Commerce answers instead of showing the cart. */
  hidden?: Extract<CommerceAnswer, { ok: false }>;
  owners?: Record<string, string>;
  /** The playground has nowhere to keep whose attempt is whose. */
  noBindings?: true;
  /** Another start holds the cart. */
  taken?: true;
  /** The lease runs out while Commerce answers. */
  lost?: true;
  /** The step that throws. */
  breaks?: string;
}

/** Makes one call behind the guard and keeps each step it took, in order. */
async function guarded(route: CommerceCall["route"], given: Given = {}) {
  const { session = SESSION, key = "cart1.secret", before = NEW, after = FREE } = given;
  const steps: string[] = [], owners = new Map(Object.entries(given.owners ?? {}));
  const step = <T>(name: string, answer: T): T => {
    steps.push(name);
    if (given.breaks && name.startsWith(given.breaks)) throw new Error(`${name} failed`);
    return answer;
  };
  const unused = async () => { throw new Error("the guard doesn't use this"); };
  const bindings = {
    put: unused, getVersioned: unused, compareAndDelete: unused,
    get: async (id: string) => step(`whose is ${id}`, owners.has(id) ? { recordKind: "playground-checkout-binding", attemptId: id, sessionId: owners.get(id), expiresAt: Number.MAX_SAFE_INTEGER } : null),
    reserve: async (id: string, visitor: string) => step(`lease ${id} for ${visitor}`, given.taken ? null : { verify: async () => step("still held", !given.lost), release: async () => step("let go", undefined) }),
    compareAndSet: async (id: string, _revision: string | null, { sessionId }: { sessionId: string }) => {
      step(`bind ${id}`, undefined);
      owners.set(id, sessionId);
      return { applied: true, revision: "1" };
    },
  } as unknown as PlaygroundCheckoutBindingStore;
  const url = new URL("https://playground.example/checkout"), locals = { __playgroundDb: {}, __playgroundEnv: {} };
  if (!given.noBindings) publishPlaygroundCheckoutBindings(locals, bindings);
  const ctx = { locals, url, request: new Request(url), cookies: { get: (name: string) => (name === "emdash_playground" && session ? { value: session } : undefined) } } as unknown as ServerCartContext;
  const answer = await PLAYGROUND_CHECKOUT.guard(ctx, {
    route, key,
    send: async () => step("Commerce", { ok: true, cart: null, checkout: after } as const),
    readCheckout: async () => step("look", given.hidden ?? { ok: true, checkout: before } as const),
  });
  return { answer, steps, owners };
}

describe("a checkout start in the playground", () => {
  it("binds the free order it made to its visitor, under a lease on the cart from the first look to the last", async () => {
    for (const route of ["start", "addons"] as const) {
      for (const before of [NEW, letGo("att_0")]) {
        const { answer, steps, owners } = await guarded(route, { before });
        expect(answer).toEqual({ ok: true, cart: null, checkout: FREE });
        expect(steps).toEqual([LEASE, "look", "Commerce", "still held", "whose is att_1", "bind att_1", "whose is att_1", "let go"]);
        expect(owners).toEqual(new Map([["att_1", SESSION]]));
      }
    }
  });

  it.each<[string, Given, string[]]>([
    ["without a visitor's session", { session: "" }, []],
    ["without a place to keep whose order is whose", { noBindings: true }, []],
    ["without a cart", { key: null }, []],
    ["with a key that names no cart", { key: "not a key" }, []],
    ["while another start holds the cart", { taken: true }, [LEASE]],
    ["when it can't tell whether another does", { breaks: "lease" }, [LEASE]],
    ["when the cart's order is another visitor's", { before: PAID, owners: { att_1: OTHER } }, [LEASE, "look", "whose is att_1", "let go"]],
    ["when nobody knows whose the cart's order is", { before: PAID }, [LEASE, "look", "whose is att_1", "let go"]],
  ])("never reaches Commerce %s", async (_when, given, steps) => {
    for (const route of ["start", "addons"] as const) expect(await guarded(route, given)).toMatchObject({ answer: { ok: false, code: "UNAVAILABLE" }, steps });
  });

  it("says what Commerce said when it won't show the cart, and starts nothing", async () => {
    const hidden = { ok: false, code: "CAPABILITY_DENIED", message: "no such cart" } as const;
    expect(await guarded("start", { hidden })).toMatchObject({ answer: hidden, steps: [LEASE, "look", "let go"] });
  });

  it.each<[string, Given]>([
    ["an order somebody pays for", { after: PAID }],
    ["an order whose checkout was already under way", { before: { ...NEW, attemptId: "att_0" } }],
    ["the order the cart had just let go of", { before: letGo("att_1") }],
    ["an order finished after the lease ran out", { lost: true }],
  ])("leaves %s unbound, so nobody is shown it", async (_which, given) => {
    const { answer, steps, owners } = await guarded("start", given);
    expect(answer).toEqual({ ok: false, code: "UNAVAILABLE", otherVisitor: true });
    expect(owners.size).toBe(0);
    expect(steps.at(-1)).toBe("let go");
  });

  it("closes when the order can't be bound, and lets go of the cart all the same", async () => {
    for (const breaks of ["still held", "bind"]) {
      const { answer, steps } = await guarded("start", { breaks });
      expect(answer).toEqual({ ok: false, code: "UNAVAILABLE" });
      expect(steps.at(-1)).toBe("let go");
    }
    // A lease that can't be let go of runs out by itself.
    expect((await guarded("start", { breaks: "let go" })).answer.ok).toBe(true);
  });
});

describe("reading or changing a cart in the playground", () => {
  it("shows a finished order to its own visitor alone, and takes no lease", async () => {
    for (const route of ["prepare", "cart"] as const) {
      expect(await guarded(route, { after: PAID, owners: { att_1: SESSION } })).toMatchObject({ answer: { ok: true, checkout: PAID }, steps: ["Commerce", "whose is att_1"] });
      for (const given of [{ owners: { att_1: OTHER } }, {}, { session: "", owners: { att_1: OTHER } }, { noBindings: true, owners: { att_1: SESSION } }] as const) {
        expect((await guarded(route, { after: PAID, ...given })).answer).toEqual({ ok: false, code: "UNAVAILABLE", otherVisitor: true });
      }
    }
  });

  it("asks nobody whose a cart without an order is", async () => {
    for (const after of [NEW, { ...NEW, attemptId: "att_1", redirectUrl: "https://checkout.stripe.com/c/pay/1" }]) {
      expect(await guarded("cart", { after })).toMatchObject({ answer: { ok: true, checkout: after }, steps: ["Commerce"] });
    }
  });
});
