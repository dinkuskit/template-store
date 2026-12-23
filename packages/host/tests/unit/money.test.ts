import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { courierScheduled } from "@dinkuskit/courier/store";
import { reconcilePayments, syncShip, createMinute } from "../../src/reconcile.ts";
import { deliverEvents, settleAttempt } from "../../src/settle.ts";
import { handleWebhook } from "../../src/webhook.ts";
import { event, fakeStore, options, recorded, refuse, type Answers } from "./fake.ts";

// Setting up is proven on a real store (../integration); here it is taken as done, so only the messages are looked at.
const ready = vi.hoisted(() => ({ value: { state: "compatible", checkoutOpen: true, code: null as string | null } }));
vi.mock("../../src/handshake.ts", () => ({ ensureHostReady: async () => ready.value, noteRun: async () => {}, siteOrigin: async () => "https://shop.example" }));
vi.mock("../../src/proof-key.ts", () => ({ syncHostProofKey: async () => ({ ready: true, kid: "v1", writes: 0 }) }));

vi.mock("emdash", async () => ({ OptionsRepository: (await import("./fake.ts")).FakeOptions }));
const kept = () => ((options.value("endings") ?? []) as Array<{ attemptId: string }>).map(({ attemptId }) => attemptId);

const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  options.reset();
  ready.value = { state: "compatible", checkoutOpen: true, code: null };
  for (const name of ["error", "warn"] as const) vi.spyOn(console, name).mockImplementation((...parts) => { logged.push(parts.join(" ")); });
});
afterEach(() => { vi.restoreAllMocks(); });

const attempt = (extra: Record<string, unknown> = {}) => ({ attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "paid", session: null, reason: null, more: false, events: [], ...extra });
const acked = (sent: ReturnType<typeof fakeStore>["sent"]) => sent.filter(({ route }) => route === "settlement/ack").map(({ body }) => (body as { ledgerIds: string[] }).ledgerIds);

describe("settling", () => {
  test("acknowledges every recorded event, at most 8 at a time, and none Commerce refused", async () => {
    const results = ["applied", "duplicate", "review"];
    const { runtime, sent } = fakeStore({
      "commerce checkout/financial-event": (body: { evidence: { orderId: string } }) => {
        const n = Number(body.evidence.orderId.slice(6));
        if (n === 4) return refuse("BAD_PROOF: This event is not proven.");
        if (n === 5) return refuse("BUSY: Try again.");
        if (n === 6) return { orderId: "order:other", result: "applied" };
        if (n === 7) return { orderId: "order:7", result: "paid" };
        return recorded(body, { result: results[n % 3], review: n === 2 ? ["AMOUNT_MISMATCH"] : [] });
      },
      "payments settlement/ack": ({ ledgerIds }: { ledgerIds: string[] }) => ({ acknowledged: ledgerIds, waiting: [] }),
    });
    const events = Array.from({ length: 22 }, (_, n) => event(n));
    const delivery = await deliverEvents(runtime, [...events, event(90, { acknowledged: true }), { ledgerId: "broken" }]);
    expect(delivery).toEqual({ recorded: 18, refused: ["BAD_PROOF", "BUSY", "UNEXPECTED_ANSWER", "UNEXPECTED_ANSWER"], reviews: [{ orderId: "order:2", codes: ["AMOUNT_MISMATCH"] }] });
    expect(acked(sent).map((ids) => ids.length)).toEqual([8, 8, 2]);
    expect(acked(sent).flat()).toEqual(events.map(({ ledgerId }) => ledgerId).filter((id) => !["ledger-4", "ledger-5", "ledger-6", "ledger-7"].includes(id)));
    // Commerce gets exactly the two fields it takes, and the one already acknowledged isn't sent again.
    const told = sent.filter(({ route }) => route === "checkout/financial-event").map(({ body }) => Object.keys(body as object));
    expect(told).toHaveLength(22);
    expect(new Set(told.map((keys) => keys.join()))).toEqual(new Set(["evidence,proof"]));
    expect(logged).toEqual(["[dinkus-host] payment review: order:2 AMOUNT_MISMATCH", "[dinkus-host] payment events not recorded yet: BAD_PROOF BUSY UNEXPECTED_ANSWER"]);
  });

  test("a payment for review is told before it is acknowledged, so a crash in between can't hide it", async () => {
    const { runtime } = fakeStore({
      "commerce checkout/financial-event": (body: never) => recorded(body, { result: "review", review: ["AMOUNT_MISMATCH"] }),
      "payments settlement/ack": () => { expect(logged).toEqual(["[dinkus-host] payment review: order:1 AMOUNT_MISMATCH"]); return {}; },
    });
    await deliverEvents(runtime, [event(1)]);
    expect.assertions(1);
  });

  test("reads on while Payments has more, but not for ever, and not at all while it can't say", async () => {
    let asked = 0;
    const answers = (outcome: string): Answers => ({ "payments settlement/verify": () => { asked += 1; return attempt({ outcome, more: true }); } });
    await settleAttempt(fakeStore(answers("paid")).runtime, "a1");
    expect(asked).toBe(4);
    asked = 0;
    expect((await settleAttempt(fakeStore(answers("unknown")).runtime, "a1")).attempt?.outcome).toBe("unknown");
    expect(asked).toBe(1);
  });
});

describe("webhooks", () => {
  const post = (body: BodyInit | null, { path = "/webhooks/payments/stripe", method = "POST", headers = {} }: { path?: string; method?: string; headers?: Record<string, string> } = {}) =>
    new Request(`https://shop.example${path}`, { method, headers, ...(body === null ? {} : { body, duplex: "half" }) } as RequestInit);
  const handled = (extra: Record<string, unknown> = {}) => ({ eventId: "evt", type: "demo", handled: true, result: attempt(extra) });

  test("answers only the two addresses Payments registers, and only POST", async () => {
    const { run, sent } = fakeStore({});
    for (const path of ["/", "/webhooks/payments", "/webhooks/payments/authorize_net", "/webhooks/payments/stripe/", "/webhooks/payments/paypal", "/webhooks/payments/__proto__"]) expect(handleWebhook(run, post("x", { path })), path).toBeNull();
    for (const method of ["GET", "PUT", "DELETE"]) {
      const answer = await handleWebhook(run, post(null, { method }));
      expect([answer?.status, answer?.headers.get("allow")]).toEqual([405, "POST"]);
    }
    expect(sent).toEqual([]);
  });

  test("passes the exact bytes and only that provider's signature headers", async () => {
    const { run, sent } = fakeStore({ "payments settlement/webhook": () => ({ handled: false, result: null }) });
    const bytes = new Uint8Array([0, 255, 13, 10, 123, 226, 130, 172]);
    const headers = { "stripe-signature": "t=1", "x-anet-signature": "sha512=AA", "x-anet-notification-id": "n1", cookie: "private", authorization: "private", "content-type": "application/octet-stream" };
    expect((await handleWebhook(run, post(bytes, { headers })))?.status).toBe(200);
    expect((await handleWebhook(run, post(bytes, { headers, path: "/webhooks/payments/authorize-net" })))?.status).toBe(200);
    expect(sent.map(({ body }) => body)).toEqual([bytes, bytes]);
    expect(sent.map(({ headers: passed }) => passed)).toEqual([{ "stripe-signature": "t=1" }, { "x-anet-signature": "sha512=AA", "x-anet-notification-id": "n1" }]);
    expect(sent.every(({ user }) => user === undefined)).toBe(true);
  });

  test("takes 256 KiB and not one byte more, whatever Content-Length says", async () => {
    const { run, sent } = fakeStore({ "payments settlement/webhook": () => ({ handled: false, result: null }) });
    expect((await handleWebhook(run, post(new Uint8Array(256 * 1024))))?.status).toBe(200);
    expect((await handleWebhook(run, post(new Uint8Array(256 * 1024 + 1))))?.status).toBe(413);
    let pulled = 0;
    const endless = new ReadableStream({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(64 * 1024)); } });
    expect((await handleWebhook(run, post(endless)))?.status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect((await handleWebhook(run, post("small", { headers: { "content-length": "999999" } })))?.status).toBe(413);
    expect(sent).toHaveLength(1);
  });

  test("400 only for what can never be taken; 503 whenever nothing is sure to be saved", async () => {
    for (const [message, status] of [
      ["BAD_SIGNATURE: x", 400], ["BAD_REQUEST: x", 400], ["WEBHOOK_NOT_SET_UP: x", 503], ["NOT_CONNECTED: x", 503], ["HOST_KEY_MISSING: x", 503],
      ["STRIPE_UNAVAILABLE: x", 503], ["SETTLEMENT_UNAVAILABLE: x", 503], ["workerd is not running", 503],
    ] as const) {
      const { run } = fakeStore({ "payments settlement/webhook": () => refuse(message) });
      expect((await handleWebhook(run, post("{}")))?.status, message).toBe(status);
    }
    for (const odd of [null, {}, { handled: true, result: null }, { handled: true, result: { outcome: "paid" } }]) {
      expect((await handleWebhook(fakeStore({ "payments settlement/webhook": () => odd }).run, post("{}")))?.status).toBe(503);
    }
    expect((await handleWebhook(async () => { throw new Error("no database"); }, post("{}")))?.status).toBe(503);
  });

  test("once saved it is 200, before Commerce is told and whatever Commerce says", async () => {
    let finish = () => {};
    const { run, sent } = fakeStore({
      "payments settlement/webhook": () => handled({ events: [event(1)] }),
      "commerce checkout/financial-event": async () => { await new Promise<void>((resolve) => { finish = resolve; }); return refuse("BUSY: Try again."); },
    });
    const jobs: Array<Promise<unknown>> = [];
    expect((await handleWebhook(run, post("{}"), { waitUntil: (job) => { jobs.push(job); } }))?.status).toBe(200);
    expect(jobs).toHaveLength(1);
    await vi.waitFor(() => expect(sent.at(-1)?.route).toBe("checkout/financial-event"));
    finish();
    await jobs[0];
    expect(acked(sent)).toEqual([]);
  });

  test("a page that ran out is 200 only once Commerce has heard it: nobody else is told", async () => {
    const session = { sessionId: "page-1", redirectUrl: "https://checkout.example/1", createdAt: 1, expiresAt: 1846 };
    for (const [answer, status] of [
      [() => ({ orderId: "order:1", phase: "released", redirectUrl: null }), 200], [() => ({ orderId: "order:1", phase: "paid", redirectUrl: null }), 200],
      [() => refuse("SESSION_REFUSED: Payment session changed"), 200], [() => refuse("no database"), 503],
    ] as const) {
      const { run, sent } = fakeStore({ "payments settlement/webhook": () => handled({ outcome: "expired-unpaid", session }), "commerce checkout/session": answer });
      const jobs: Array<Promise<unknown>> = [];
      expect((await handleWebhook(run, post("{}"), { waitUntil: (job) => { jobs.push(job); } }))?.status).toBe(status);
      expect(jobs).toEqual([]);
      expect(sent.at(-1)!.body).toEqual({ orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid", session });
    }
  });

  test("while Payments has more to save, what it has is delivered and the provider is asked to send the notice again", async () => {
    const { run, sent, routes } = fakeStore({
      "payments settlement/webhook": () => handled({ events: [event(1)], more: true }), "commerce checkout/financial-event": (body: never) => recorded(body), "payments settlement/ack": () => ({}),
    });
    expect((await handleWebhook(run, post("{}")))?.status).toBe(503);
    expect(acked(sent)).toEqual([["ledger-1"]]);
    // A general look could finish without ever seeing the refund this notice was about.
    expect(routes()).not.toContain("payments settlement/verify");
  });
});

describe("the minute's payments", () => {
  test("keeps going while there is more, up to 4 ticks, and settles even while new checkouts are closed", async () => {
    ready.value = { state: "kid_mismatch", checkoutOpen: false, code: "PROOF_KEY_MISMATCH" };
    let tick = 0;
    const { runtime, sent } = fakeStore({
      "payments settlement/reconcile": () => { tick += 1; return { status: "not_connected", proofs: [event(tick)], more: true, summary: { ended: [] } }; },
      "commerce checkout/financial-event": (body: never) => recorded(body), "payments settlement/ack": () => ({}),
    });
    expect(await reconcilePayments(runtime)).toEqual({ ticks: 4, recorded: 4, ended: 0, code: "PROOF_KEY_MISMATCH" });
    expect(acked(sent)).toEqual([["ledger-1"], ["ledger-2"], ["ledger-3"], ["ledger-4"]]);
  });

  test("a version that can't open new checkouts still has its payments recorded and its orders sent", async () => {
    const { runtime, sent } = fakeStore({
      "payments settlement/reconcile": () => ({ proofs: [event(1)], more: false, summary: { ended: [] } }), "commerce checkout/financial-event": (body: never) => recorded(body), "payments settlement/ack": () => ({}),
      "commerce fulfillment": () => ({ orders: [] }), "ship sync": () => ({ status: "ok", taken: [], labels: [], done: [] }),
    });
    const all = runtime.getPluginRouteMeta;
    runtime.getPluginRouteMeta = (id, route) => (["checkout/addons/start", "settlement/start"].includes(route) ? { public: false } : all(id, route));
    expect(await reconcilePayments(runtime)).toMatchObject({ ticks: 1, recorded: 1 });
    expect(await syncShip(runtime, { poll: true })).toMatchObject({ code: null });
    expect(acked(sent)).toEqual([["ledger-1"]]);
  });

  test("starts nothing new once its time is up, and keeps what it heard for the next minute", async () => {
    let clock = 0, first = true;
    const ended = [{ attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }];
    const { runtime, routes } = fakeStore({
      "payments settlement/reconcile": () => { clock += 9_000; const more = first; if (clock > 10_000) first = false; return { proofs: [], more, summary: { ended: clock < 10_000 ? ended : [] } }; },
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "released", redirectUrl: null }),
    });
    expect(await reconcilePayments(runtime, { now: () => clock })).toMatchObject({ ticks: 2, ended: 0 });
    expect(routes()).toEqual(["payments settlement/reconcile", "payments settlement/reconcile"]);
    expect(kept()).toEqual(["a1"]);
    expect(await reconcilePayments(runtime, { now: () => clock })).toMatchObject({ ticks: 1, ended: 1 });
    expect(kept()).toEqual([]);
  });

  test("an ending Payments tells once is kept until Commerce has heard it, and no longer than a day", async () => {
    let told = false, answer: () => unknown = () => refuse("no database"), clock = 1_000_000;
    const { runtime, routes } = fakeStore({
      "payments settlement/reconcile": () => { const ended = told ? [] : [1, 2].map((n) => ({ attemptId: `a${n}`, orderId: "order:1", lockVersion: 1, outcome: "not-created" })); told = true; return { proofs: [], more: false, summary: { ended } }; },
      "commerce checkout/session": () => answer(),
    });
    const minute = () => reconcilePayments(runtime, { now: () => clock });
    expect(await minute()).toMatchObject({ ended: 0 });
    expect(kept()).toEqual(["a1", "a2"]);
    answer = () => ({ orderId: "order:1", phase: "released", redirectUrl: null });
    expect(await minute()).toMatchObject({ ended: 2 });
    expect(kept()).toEqual([]);
    // Refused for good is over too.
    told = false;
    answer = () => refuse("LOCK_NOT_FOUND: No locked order has this ID.");
    expect(await minute()).toMatchObject({ ended: 0 });
    expect(kept()).toEqual([]);
    told = false;
    answer = () => refuse("no database");
    await minute();
    clock += 25 * 60 * 60_000;
    const asked = routes().length;
    await minute();
    expect(kept()).toEqual([]);
    expect(routes()).toHaveLength(asked + 1);
  });

  test("an ending is told with the pay page the checkout opened with, also after the store moved", async () => {
    options.rows.set("dinkuskit:host:pay_origins", { value: ["https://old.example", "https://older.example", 7], revision: "1" });
    const session = { sessionId: "inv-1", redirectUrl: null, createdAt: 1, expiresAt: 1846 };
    const { runtime, sent } = fakeStore({
      "payments settlement/reconcile": () => ({ proofs: [], more: false, summary: { ended: [{ attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid" }] } }),
      "payments settlement/verify": () => attempt({ outcome: "expired-unpaid", session }),
      "commerce checkout/session": (body: { session: { redirectUrl: string } }) =>
        (body.session.redirectUrl === "https://old.example/checkout/pay" ? { orderId: "order:1", phase: "released", redirectUrl: null } : refuse("SESSION_REFUSED: Payment session changed")),
    });
    expect(await reconcilePayments(runtime)).toMatchObject({ ended: 1 });
    expect(sent.filter(({ route }) => route === "checkout/session").map(({ body }) => (body as { session: { redirectUrl: string } }).session.redirectUrl)).toEqual(["https://shop.example/checkout/pay", "https://old.example/checkout/pay"]);
  });

  test("an ending heard just before Payments fails is still told", async () => {
    let ticks = 0;
    const { runtime } = fakeStore({
      "payments settlement/reconcile": () => (++ticks > 1 ? refuse("STRIPE_UNAVAILABLE: x") : { proofs: [], more: true, summary: { ended: [{ attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }] } }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "released", redirectUrl: null }),
    });
    expect(await reconcilePayments(runtime)).toEqual({ ticks: 1, recorded: 0, ended: 1, code: "STRIPE_UNAVAILABLE" });
  });

  test("an ending that can't be noted down is still told this minute", async () => {
    const answers: Answers = {
      "payments settlement/reconcile": () => ({ proofs: [], more: false, summary: { ended: [{ attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "not-created" }] } }),
      "commerce checkout/session": () => ({ orderId: "order:1", phase: "released", redirectUrl: null }),
    };
    options.contention = 7;
    expect(await reconcilePayments(fakeStore(answers).runtime)).toMatchObject({ ended: 1 });
    expect(logged).toEqual([]);
    options.contention = Infinity;
    expect(await reconcilePayments(fakeStore(answers).runtime)).toMatchObject({ ended: 1 });
    expect(logged).toContain("[dinkus-host] ended checkouts could not be noted down");
  });

  test("frees the carts of checkouts that ended, with the page that ran out", async () => {
    const session = { sessionId: "inv-1", redirectUrl: null, createdAt: 1, expiresAt: 1846 };
    const { runtime, sent, routes } = fakeStore({
      "payments settlement/reconcile": () => ({ proofs: [], more: false, summary: { ended: [
        { attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid" }, { attemptId: "a2", orderId: "order:2", lockVersion: 3, outcome: "not-created" },
        { attemptId: "a3", orderId: "order:3", lockVersion: 1, outcome: "paid" }, null,
      ] } }),
      "payments settlement/verify": () => attempt({ outcome: "expired-unpaid", session }),
      "commerce checkout/session": ({ orderId }: { orderId: string }) => ({ orderId, phase: "released", redirectUrl: null }),
    });
    expect(await reconcilePayments(runtime)).toMatchObject({ ended: 2 });
    expect(sent.filter(({ route }) => route === "checkout/session").map(({ body }) => body)).toEqual([
      // Authorize.net's form has no address of its own: it is the store's pay page, as when the checkout opened.
      { orderId: "order:1", lockVersion: 1, outcome: "expired-unpaid", session: { ...session, redirectUrl: "https://shop.example/checkout/pay" } },
      { orderId: "order:2", lockVersion: 3, outcome: "not-created" },
    ]);
    expect(routes().filter((route) => route === "payments settlement/verify")).toHaveLength(1);
  });
});

describe("the minute's labels", () => {
  const order = (n: number) => ({ orderId: `order:${n}`, version: n });
  const label = { eventId: "label.1", orderId: "order:9", version: 2, carrier: "USPS", tracking: "demo" };

  test("uses what Ship took and bought whatever its status says, and gives back what Commerce settled", async () => {
    for (const status of ["ok", "unavailable", "reconnect"]) {
      const { runtime, sent } = fakeStore({
        "commerce fulfillment": ({ op }: { op: string }) => (op === "pending" ? { orders: [order(1), order(2)] } : { done: ["label.1"] }),
        "ship sync": ({ done }: { done?: string[] }) => (done ? { status: "ok", taken: [], labels: [], done } : { status, taken: [order(1)], labels: [label], done: [] }),
      });
      expect(await syncShip(runtime)).toEqual({ offered: 2, taken: 1, labels: 1, done: 1, code: status === "ok" ? null : status });
      expect(sent.map(({ plugin, body }) => [plugin, body])).toEqual([
        ["commerce", { op: "pending" }], ["ship", { orders: [order(1), order(2)] }], ["commerce", { op: "settle", labels: [label], taken: [order(1)] }], ["ship", { done: ["label.1"] }],
      ]);
    }
  });

  test("asks Ship nothing without an order, except for labels when it is time", async () => {
    const answers: Answers = { "commerce fulfillment": () => ({ orders: [] }), "ship sync": () => ({ status: "ok", taken: [], labels: [], done: [] }) };
    const idle = fakeStore(answers), poll = fakeStore(answers);
    await syncShip(idle.runtime);
    await syncShip(poll.runtime, { poll: true });
    expect(idle.routes()).toEqual(["commerce fulfillment"]);
    expect(poll.sent.at(-1)?.body).toEqual({ orders: [], poll: true });
  });

  test("a store without Ship, or with one from before the handoff, asks nobody", async () => {
    const without = fakeStore({}, { mounted: ["commerce", "payments"] });
    expect(await syncShip(without.runtime, { poll: true })).toMatchObject({ code: "PLUGIN_MISSING" });
    expect(without.sent).toEqual([]);
  });

  test("Commerce failing to list orders doesn't keep bought labels waiting", async () => {
    const { runtime } = fakeStore({
      "commerce fulfillment": ({ op }: { op: string }) => (op === "pending" ? refuse("no database") : { done: ["label.1"] }),
      "ship sync": () => ({ status: "ok", taken: [], labels: [label], done: [] }),
    });
    expect(await syncShip(runtime, { poll: true })).toMatchObject({ labels: 1, done: 1, code: "CALL_FAILED" });
  });
});

describe("the whole minute", () => {
  const answers: Answers = {
    "payments settlement/reconcile": () => ({ proofs: [event(1)], more: false, summary: { ended: [] } }), "commerce checkout/financial-event": (body: never) => recorded(body),
    "payments settlement/ack": () => ({}), "commerce fulfillment": () => ({ orders: [] }), "ship sync": () => ({ status: "ok", taken: [], labels: [], done: [] }),
  };
  const at = (minute: number) => ({ scheduledTime: minute * 60_000 });
  function minuteOf(store: ReturnType<typeof fakeStore>, options: Partial<Parameters<typeof createMinute>[0]> = {}) {
    const order: string[] = [], jobs: Array<Promise<unknown>> = [];
    const scheduled = createMinute({
      run: store.run, emdashScheduled: () => { order.push("emdash"); },
      courierScheduled: ({ senders }) => async () => { order.push(`courier after ${store.sent.length}`); expect(senders).toEqual({ "dinkus-commerce": "r_gshdrqaldna3r7sn" }); },
      ...options,
    });
    return { order, jobs, tick: (minute = 1) => scheduled(at(minute), {}, { waitUntil: (job) => { jobs.push(job); } }) };
  }

  test("goes EmDash, payments, Ship, courier, and is kept alive by one waitUntil", async () => {
    const store = fakeStore(answers), { order, jobs, tick } = minuteOf(store);
    const done = tick();
    expect(order).toEqual(["emdash"]);
    expect(jobs).toHaveLength(1);
    await done;
    expect(store.routes()).toEqual(["payments settlement/reconcile", "commerce checkout/financial-event", "payments settlement/ack", "commerce fulfillment"]);
    expect(order).toEqual(["emdash", "courier after 4"]);
  });

  test("asks for labels every fifth minute", async () => {
    const polled = [];
    for (let minute = 0; minute < 11; minute += 1) {
      const store = fakeStore(answers);
      await minuteOf(store).tick(minute);
      if (store.routes().includes("ship sync")) polled.push(minute);
    }
    expect(polled).toEqual([0, 5, 10]);
  });

  test("payments and Ship are done when the courier or EmDash's own schedule throws", async () => {
    for (const options of [
      { courierScheduled: () => () => { throw new Error("broken"); } }, { courierScheduled: () => async () => { throw new Error("broken"); } },
      { emdashScheduled: () => { throw new Error("broken"); } }, { emdashScheduled: async () => { throw new Error("broken"); } },
    ] as Array<Partial<Parameters<typeof createMinute>[0]>>) {
      const store = fakeStore(answers);
      await minuteOf(store, options).tick(5);
      expect(store.routes()).toEqual(["payments settlement/reconcile", "commerce checkout/financial-event", "payments settlement/ack", "commerce fulfillment", "ship sync"]);
    }
  });

  test("a provider that never answers is cut off, and Ship and the courier still run", async () => {
    const store = fakeStore({ ...answers, "payments settlement/reconcile": () => new Promise(() => {}) }), { order, tick } = minuteOf(store, { settleDeadlineMs: 20 });
    await tick(5);
    expect(store.routes()).toEqual(["payments settlement/reconcile", "commerce fulfillment", "ship sync"]);
    expect(order).toEqual(["emdash", "courier after 3"]);
    const slow = fakeStore({ ...answers, "ship sync": () => new Promise(() => {}) }), second = minuteOf(slow, { shipDeadlineMs: 20 });
    await second.tick(5);
    expect(second.order.at(-1)).toBe("courier after 5");
  });

  test("says what needs a look, and stays quiet about what a store simply doesn't have", async () => {
    ready.value = { state: "kid_mismatch", checkoutOpen: false, code: "PROOF_KEY_MISMATCH" };
    await minuteOf(fakeStore({ ...answers, "ship sync": () => ({ status: "unavailable", taken: [], labels: [], done: [] }) })).tick(5);
    expect(logged).toEqual(["[dinkus-host] payments: PROOF_KEY_MISMATCH", "[dinkus-host] ship: unavailable"]);
    logged.length = 0;
    ready.value = { state: "missing", checkoutOpen: false, code: "PAYMENTS_NOT_CONNECTED" };
    await minuteOf(fakeStore(answers, { mounted: ["commerce", "payments"] })).tick(5);
    expect(logged).toEqual([]);
  });

  test("no failure's own words reach the log, not even through the real courier", async () => {
    const failing = async () => { throw new Error("private-shopper@example.test"); };
    await minuteOf(fakeStore(answers), { run: failing, courierScheduled }).tick();
    expect(logged).toContain("[courier] the run failed: the store could not finish it");
    await minuteOf(fakeStore(answers), { run: failing, courierScheduled: () => failing }).tick();
    expect(logged.length).toBeGreaterThan(5);
    expect(logged.join()).not.toContain("private-shopper");
  });
});
