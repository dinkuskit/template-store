import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import { CONTACT, openStore, ORIGIN, outside, pinned } from "./store.mjs";

/*
 * The owner replaces the payment account while checkouts are open on the old one. Real EmDash 1.8.0, SQLite, workerd,
 * Commerce and Payments; every refusal here is a real plugin's. Every request a provider gets is kept with the account
 * whose key it carried, and searched for the old account's checkouts.
 */

type Row = Record<string, unknown>;
interface Stripe {
  sessions: Map<string, Row>; accounts: Map<string, Row>;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  pay(sessionId?: string): string;
}
interface Checkout { cartKey: string; orderId: string; attemptId: string; sessionId: string; url: string }
interface Sent { account: string; call: string; text: string }

let store: Awaited<ReturnType<typeof openStore>>, stripe: Stripe, fakes: Record<string, string> & { stripeSignature(body: string, secret: string): Promise<string>; stripeEvent(type: string, object: unknown, changes?: Row): Row; anetNotice(event: string, tx: Row): Row; anetSignature(body: string): Promise<string> };
const host = createStoreHost({ emdashScheduled: () => {} });
const urls = { successUrl: "/checkout/success", cancelUrl: "/checkout" };
const minute = () => host.scheduled({ scheduledTime: 60_000 }, {}, { waitUntil: () => {} });
const logged: string[] = [];
const sent: Sent[] = [];
const OLD_SECRET = ["whsec", "oldaccount1"].join("_"), NEW_SECRET = ["whsec", "newaccount1"].join("_");

/** Keeps each request, with whose key it carried, before the stand-in answers it. */
const recording = (provider: { fetch(url: string, init: RequestInit): Promise<Response> }, read: (headers: Headers, body: string) => { account: string; name?: string }) => ({
  async fetch(input: string | URL | Request, init?: RequestInit) {
    const request = new Request(input, init), text = await request.text(), { pathname, search } = new URL(request.url);
    const { account, name } = read(request.headers, text);
    sent.push({ account, call: name ?? `${request.method} ${pathname}`, text: `${pathname}${search}\n${text}` });
    return provider.fetch(request.url, { method: request.method, headers: request.headers, ...(text ? { body: text } : {}), redirect: "manual" });
  },
});

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const name of ["error", "warn", "log"] as const) vi.spyOn(console, name).mockImplementation((...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); });
  store = await openStore({ mounted: ["commerce", "payments"] });
  const anetFakes = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-anet.ts`);
  fakes = { ...await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`), ...anetFakes };
  stripe = (fakes as unknown as { fakeStripe(): Stripe }).fakeStripe();
  const names = new Map([[fakes.TEST_KEY, "old"], [fakes.OTHER_TEST_KEY, "new"], [fakes.LIVE_KEY, "new"]]);
  outside.stripe = recording(stripe, (headers) => ({ account: names.get(String(headers.get("authorization")).slice("Bearer ".length)) ?? "nobody" })) as never;
  // Authorize.net's calls carry the login in the body, its webhook calls in a header.
  outside.anet = recording(anetFakes.fakeAnet(), (headers, body) => {
    const basic = headers.get("authorization")?.replace("Basic ", ""), [name, call] = body ? Object.entries(JSON.parse(body) as Record<string, { merchantAuthentication?: { name: string } }>)[0]! : [];
    const login = basic ? atob(basic).split(":")[0] : call?.merchantAuthentication?.name;
    return { account: login === fakes.LOGIN ? "new" : "nobody", ...(basic ? {} : { name }) };
  }) as never;
  await store.product("mug");
  await store.shipping();
}, 300_000);
afterAll(async () => { await store?.close(); });

const useOldAccount = () => store.savePaymentKeys("save_stripe_key", { stripeKey: fakes.TEST_KEY, webhookSecret: OLD_SECRET });
/** What the owner does on Payment settings: Payments warns of open checkouts first. */
async function disconnect(provider: "stripe" | "authorize_net") {
  const warned = JSON.stringify(await store.savePaymentKeys(`disconnect_${provider}`, {}));
  if (/aren't finished/.test(warned)) await store.savePaymentKeys(`disconnect_${provider}_anyway`, {});
  return warned;
}
async function open(): Promise<Checkout> {
  const cartKey = await store.cart("mug");
  const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
  if (started.status !== "redirect") throw new Error(JSON.stringify(started));
  return { cartKey, orderId: started.orderId, attemptId: started.orderId.slice("order:".length), sessionId: started.url.split("/").at(-1)!, url: started.url };
}
/** One signed notice. Calling it again is the provider sending the very same bytes again. */
async function notice(type: string, object: unknown, secret: string, livemode = false) {
  const body = JSON.stringify(fakes.stripeEvent(type, object, { livemode })), headers = { "stripe-signature": await fakes.stripeSignature(body, secret) };
  return async () => (await host.webhook(new Request(`${ORIGIN}/webhooks/payments/stripe`, { method: "POST", body, headers })))?.status;
}
const notify = async (...one: Parameters<typeof notice>) => (await notice(...one))();
const attempts = () => store.rows("attempts", "payments"), ledger = () => store.rows("ledger", "payments");
const attempt = async ({ attemptId }: Checkout) => await attempts().get(attemptId) as Row;
/** An attempt without the schedule's own notes: when to look again and who is looking. */
const kept = async (checkout: Checkout) => {
  const { dueAt: _due, leaseUntil: _until, leaseOwner: _owner, attempts: _times, updatedAt: _at, ...rest } = await attempt(checkout);
  return rest;
};
const cartRows = async (...checkouts: Checkout[]) => (await store.saved()).rows.filter(({ collection, data }) => collection === "checkout_carts" && checkouts.some(({ attemptId }) => data.includes(attemptId)));
const ledgerRows = async (...checkouts: Checkout[]) => (await store.saved()).rows.filter(({ collection, data }) => collection === "ledger" && checkouts.some(({ attemptId }) => data.includes(attemptId)));
interface Attempt { attemptId: string; phase: string; order?: unknown; finance?: { state: string; captured: number; review: string[]; effects: Record<string, Row> } }
/** Commerce's own record of the checkout, with every payment event it has heard of. */
const attemptInCommerce = async (checkout: Checkout) =>
  (await cartRows(checkout)).flatMap(({ data }) => (JSON.parse(data) as { attempts: Attempt[] }).attempts).find(({ attemptId }) => attemptId === checkout.attemptId)!;
const orderOf = async ({ orderId }: Checkout) => (await store.orders()).filter((order) => order.paidOrder.orderId === orderId);

describe.each([
  { to: "another Stripe account", mismatch: "MERCHANT_MISMATCH", provider: "stripe", binding: () => ({ provider: "stripe", mode: "test", merchantAccountId: fakes.OTHER_ACCOUNT }),
    connect: () => store.savePaymentKeys("save_stripe_key", { stripeKey: fakes.OTHER_TEST_KEY, webhookSecret: NEW_SECRET }) },
  { to: "the same Stripe account's live key", mismatch: "MODE_MISMATCH", provider: "stripe", binding: () => ({ provider: "stripe", mode: "live", merchantAccountId: fakes.ACCOUNT }),
    connect: () => store.savePaymentKeys("save_stripe_key", { stripeKey: fakes.LIVE_KEY, webhookSecret: NEW_SECRET }) },
  { to: "an Authorize.net account", mismatch: "MERCHANT_MISMATCH", provider: "authorize_net", binding: () => ({ provider: "authorize_net", mode: "test", merchantAccountId: fakes.MERCHANT }),
    connect: () => store.savePaymentKeys("save_authorize_net", { mode: "test", merchantId: "", apiLoginId: fakes.LOGIN, transactionKey: fakes.TRANSACTION_KEY, signatureKey: fakes.SIGNATURE_KEY }) },
] as const)("the store moves from Stripe test account A to $to", ({ to, mismatch, provider, binding, connect }) => {
  let waiting: Checkout, paidLate: Checkout, owed: Checkout, forged: Checkout, all: Checkout[], ids: string[];
  let before: Awaited<ReturnType<typeof state>>;
  const trace: string[] = [];
  let lookup: Sent[] = [];
  /** What the providers were asked since `from`, and which of it names a checkout of account A. */
  const since = (from: number) => {
    const asked = sent.slice(from);
    return { asked, named: asked.filter(({ text }) => ids.some((id) => text.includes(id))) };
  };
  /** All that either plugin has on A's checkouts, to the byte. */
  const state = async () => ({ attempts: await Promise.all(all.map(attempt)), carts: await cartRows(...all), ledger: await ledgerRows(...all) });

  beforeAll(async () => {
    await useOldAccount();
    waiting = await open();
    paidLate = await open();
    forged = await open();
    owed = await open();
    all = [waiting, paidLate, forged, owed];
    // One payment A took is in Payments' ledger, and Commerce missed it.
    const owedPayment = stripe.pay(owed.sessionId);
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...call: Parameters<typeof real>) {
      return call[2] === "checkout/financial-event" ? { success: false, error: { code: "ROUTE_ERROR", message: "BUSY: Try again." } } : real.apply(store.runtime, call);
    } as typeof real;
    try { expect(await notify("checkout.session.completed", stripe.sessions.get(owed.sessionId), OLD_SECRET)).toBe(200); } finally { store.runtime.handlePluginApiRoute = real; }
    ids = all.flatMap(({ attemptId, sessionId }) => [attemptId, sessionId]).concat(owedPayment);
    // The search below finds what it looks for: under A these checkouts were asked about.
    expect(since(0).named.map(({ account }) => account)).toContain("old");

    expect(await disconnect("stripe")).toContain("aren't finished");
    await connect();
    expect(await host.health()).toMatchObject({ state: "compatible", checkoutOpen: true });
    expect(await store.options.get("plugin:r_gshdrqaldna3r7sn:settings:checkoutHost")).toMatchObject(binding());
    // Someone pays on A's page after all.
    ids.push(stripe.pay(paidLate.sessionId));
    before = await state();
    expect([before.attempts.length, before.carts.length, before.ledger.length]).toEqual([4, 4, 1]);
  });

  test("taking up, resubmitting and coming back to A's checkout are refused before any provider is asked", async () => {
    const from = sent.length;
    for (const checkout of [waiting, paidLate]) {
      const refused = { status: "pending", orderId: checkout.orderId, code: "ACCOUNT_MISMATCH" };
      expect(await host.startCheckout({ cartKey: checkout.cartKey, ...urls })).toEqual(refused);
      expect(await host.startCheckout({ cartKey: checkout.cartKey, checkout: { contact: CONTACT }, ...urls })).toEqual(refused);
      expect(await host.settleCheckout({ cartKey: checkout.cartKey })).toEqual(refused);
    }
    expect(since(from).asked).toEqual([]);
    expect(await state()).toEqual(before);
    trace.push(`resume x4, return x2: ACCOUNT_MISMATCH, provider requests ${since(from).asked.length}`);
  });

  test("A's notices, and notices the new account signed about A's checkout, are refused and replayed in vain", async () => {
    const from = sent.length, session = stripe.sessions.get(paidLate.sessionId)!;
    const intent = { object: "payment_intent", id: session.payment_intent, metadata: session.metadata };
    // At Stripe's address the new keys decide: Authorize.net's know no Stripe signature at all.
    const known = provider === "stripe" ? 503 : 400, answers: unknown[] = [], notices = [];
    for (const [type, object] of [["checkout.session.completed", session], ["payment_intent.succeeded", intent]] as const) {
      notices.push(await notice(type, object, OLD_SECRET), await notice(type, object, NEW_SECRET, binding().mode === "live"));
    }
    for (const send of [...notices, ...notices]) answers.push(await send());
    expect(answers).toEqual(Array.from({ length: 4 }, () => [400, known]).flat());
    expect(since(from).asked).toEqual([]);
    expect(await state()).toEqual(before);
    trace.push(`webhook x4 signed by A: 400; x4 signed by the new account: ${known}; provider requests ${since(from).asked.length}`);
  });

  test("a notice the new account signed about a payment it never took reads that one payment at most, and records nothing", async () => {
    const paymentId = String(stripe.sessions.get(paidLate.sessionId)!.payment_intent), live = binding().mode === "live";
    const refund = (payment: unknown) => ({ object: "refund", id: "re_demo_foreign", payment_intent: payment, amount: 2500, currency: "usd", status: "succeeded" });
    if (provider === "authorize_net") {
      const from = sent.length, body = JSON.stringify(fakes.anetNotice("authcapture.created", { transId: "69999999999", invoice: paidLate.attemptId }));
      const answer = await host.webhook(new Request(`${ORIGIN}/webhooks/payments/authorize-net`, { method: "POST", body, headers: { "x-anet-signature": await fakes.anetSignature(body) } }));
      // Authorize.net's references have at most 20 characters, so Payments drops this one and reads the transaction, which
      // isn't there. authorize-net.test.ts has the case of a reference that fits.
      expect(answer?.status).toBe(200);
      expect(since(from).asked.map(({ text }) => text.includes("getTransactionDetailsRequest") && text.includes("69999999999"))).toEqual([true]);
      expect(since(from).named).toEqual([]);
      trace.push(`Authorize.net notice carrying A's reference: 200 (not this store's), provider requests ${since(from).asked.length}, naming A's checkouts 0`);
    } else {
      // A payment Payments has on record is known to be A's, so nobody is asked.
      const from = sent.length;
      expect(await notify("refund.updated", refund(stripe.sessions.get(owed.sessionId)!.payment_intent), NEW_SECRET, live)).toBe(503);
      expect(since(from).asked).toEqual([]);
      // One it never recorded has to be read to learn whose it is. Stripe signs no such notice: the payment isn't the new account's.
      expect(await notify("refund.updated", refund(paymentId), NEW_SECRET, live)).toBe(503);
      lookup = since(from).asked;
      expect(lookup.map(({ account, call }) => [account, call])).toEqual([["new", `GET /v1/payment_intents/${paymentId}`]]);
      trace.push(`refund notice signed by the new account about A's payment: recorded one 503, requests 0; unrecorded one 503, requests 1 (a read of that payment)`);
    }
    expect(await state()).toEqual(before);
    for (const checkout of [waiting, paidLate, owed]) expect(await orderOf(checkout)).toHaveLength(0);
  });

  test("the schedule puts A's checkouts off, asks the new account only about itself, and still hands over what A took", async () => {
    const from = sent.length, untouched = async () => ({ attempts: await Promise.all([waiting, paidLate].map(kept)), carts: await cartRows(waiting, paidLate), ledger: await ledgerRows(waiting, paidLate) });
    const same = await untouched(), taken = await Promise.all([waiting, paidLate].map(async (checkout) => Number((await attempt(checkout)).attempts)));
    // Both are due, as they would be once their pages ran out.
    for (const { attemptId } of [waiting, paidLate]) await attempts().put(attemptId, { ...await attempts().get(attemptId) as Row, dueAt: new Date(Date.now() - 60_000).toISOString() });
    expect(await orderOf(owed)).toHaveLength(0);
    await ledger().put(String(await owedEvent()), { ...await ledger().get(String(await owedEvent())) as Row, dueAt: new Date(Date.now() - 60_000).toISOString() });
    await minute();
    await minute();
    for (const [index, checkout] of [waiting, paidLate].entries()) {
      const row = await attempt(checkout);
      // The schedule did take it up, saw whose it is and put it off for an hour.
      expect(row.attempts).toBe(taken[index]! + 1);
      expect(Date.parse(String(row.dueAt)) - Date.now()).toBeGreaterThan(50 * 60_000);
      expect(await orderOf(checkout)).toHaveLength(0);
    }
    expect(await untouched()).toEqual(same);
    expect(same.ledger).toEqual([]);
    const { asked, named } = since(from);
    expect(named).toEqual([]);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked.map(({ account }) => account))).toEqual(new Set(["new"]));
    // Its own events, or its own webhook and lists. Never one session, payment or transaction.
    expect([...new Set(asked.map(({ call }) => call))].toSorted()).toEqual(provider === "stripe" ? ["GET /v1/events"]
      : ["GET /rest/v1/webhooks", "getSettledBatchListRequest", "getUnsettledTransactionListRequest"]);

    // Paid on A's evidence, which names A. The new account had no part in it.
    expect(await orderOf(owed)).toHaveLength(1);
    const effects = Object.values((await attemptInCommerce(owed)).finance!.effects);
    expect(effects.map(({ operationType, provider: by, merchantAccountId, mode, review }) => [operationType, by, merchantAccountId, mode, review])).toEqual([["capture", "stripe", fakes.ACCOUNT, "test", undefined]]);
    trace.push(`schedule x2: provider requests ${asked.length} (${[...new Set(asked.map(({ call }) => call))].join(", ")}), naming A's checkouts ${named.length}; A's own recorded payment handed over once`);
  });
  const owedEvent = async () => (await ledger().query({ where: { orderId: owed.orderId }, limit: 1 })).items[0]!.id;

  test("a payment of the new account, signed for A's order, goes to review and never pays it", async () => {
    // Payments never writes this row. Written by hand, the real Payments signs it and the real Commerce judges it.
    const { id: _id, ...row } = await ledger().get(String(await owedEvent())) as Row, account = binding();
    const wrong = { ...row, ...account, orderId: forged.orderId, lockVersion: 1, providerOpId: `forged_${provider}`, ackedAt: null, leaseUntil: 0, leaseOwner: null, dueAt: new Date(Date.now() - 60_000).toISOString() };
    const id = `${account.provider}:${account.merchantAccountId}:${account.mode}:capture:${wrong.providerOpId}`;
    await ledger().put(id, { id, ...wrong });
    await minute();
    expect(await orderOf(forged)).toHaveLength(0);
    // Commerce keeps it on the checkout, uncounted, and the checkout still waits for A's payment.
    const judged = await attemptInCommerce(forged);
    expect(judged).toMatchObject({ phase: "paying", finance: { state: "pending", captured: 0, review: [mismatch] } });
    expect(judged.order).toBeUndefined();
    expect(logged.join("\n")).toContain(`payment review: ${forged.orderId} ${mismatch}`);
    expect((await ledger().get(id) as Row).ackedAt).not.toBeNull();
    trace.push(`capture naming the new account, signed for A's order: review ${mismatch}, orders 0`);
  });

  test("the new account takes new checkouts, and with A back the late payment is found and the open page goes on", async () => {
    const from = sent.length;
    const cartKey = await store.cart("mug"), started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
    expect(started.status).toBe(provider === "stripe" ? "redirect" : "form");
    expect(since(from).asked.map(({ account }) => account)).toEqual(["new"]);
    expect(since(from).named).toEqual([]);
    await disconnect(provider);

    const pages = stripe.sessions.size;
    await useOldAccount();
    await minute();
    expect(await orderOf(paidLate)).toHaveLength(1);
    expect(await host.settleCheckout({ cartKey: paidLate.cartKey })).toMatchObject({ status: "paid", orderId: paidLate.orderId });
    expect(await host.startCheckout({ cartKey: waiting.cartKey, ...urls })).toEqual({ status: "redirect", orderId: waiting.orderId, url: waiting.url });
    expect(stripe.sessions.size).toBe(pages);
    // Over the whole story, but for that one read, only A's key ever asked about A's checkouts.
    expect(new Set(since(0).named.filter((one) => !lookup.includes(one)).map(({ account }) => account))).toEqual(new Set(["old"]));
    trace.push("A back: late payment recorded once, the open checkout has its first page");
    console.info(`[account change] Stripe test A -> ${to}\n${trace.map((line) => `  ${line}`).join("\n")}`);
  });
});

test("nothing else was asked, and no key was logged", () => {
  expect(outside.elsewhere).toEqual([]);
  for (const secret of [fakes.TEST_KEY, fakes.OTHER_TEST_KEY, fakes.LIVE_KEY, fakes.TRANSACTION_KEY, fakes.SIGNATURE_KEY, OLD_SECRET, NEW_SECRET, CONTACT.email]) expect(logged.join("\n")).not.toContain(secret);
});
