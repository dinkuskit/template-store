import { OptionsRepository } from "emdash";
import { callPlugin, hasDoors, within, type HostRuntime, type RunWithRuntime } from "./call.ts";
import { isRecord, MAX_SYNC } from "./contract.ts";
import { ensureHostReady, noteRun, siteOrigin } from "./handshake.ts";
import { courierSenders } from "./senders.ts";
import { deliverEvents, isEnding, isReleased, readAttempt, reportSession, settleAttempt, type Attempt } from "./settle.ts";

/*
 * The store's minute. Money first, then Ship, then the courier's news, one after the other and each cut off from the
 * others' failures. Nothing here is the only copy of anything: every step can stop anywhere, overlap the next minute
 * and be repeated.
 */

/** Payments' share of a minute, so a slow provider holds up neither labels nor emails. */
const SETTLE_DEADLINE_MS = 15_000;
/** Ship's plugin gives hosted Ship 20 seconds. */
const SHIP_DEADLINE_MS = 25_000;
/** Payments hands out up to 4 events a tick. */
const MAX_TICKS = 4;
/** Without an order to send, labels bought meanwhile are asked for this often. */
const POLL_EVERY_MINUTES = 5;

/** A plugin the store doesn't have, or hasn't connected yet, isn't worth a line every minute. */
const NO_NEWS = new Set(["PLUGIN_MISSING", "PAYMENTS_NOT_CONNECTED", "not_connected"]);

export interface SettlementRun { ticks: number; recorded: number; ended: number; code: string | null }

/** Finds and records what no webhook and no returning shopper told. */
export async function reconcilePayments(runtime: HostRuntime, { deadlineMs = SETTLE_DEADLINE_MS, now = Date.now }: { deadlineMs?: number; now?: () => number } = {}): Promise<SettlementRun> {
  const until = now() + deadlineMs;
  const run: SettlementRun = { ticks: 0, recorded: 0, ended: 0, code: null }, heard: Ending[] = [];
  // Only what settling needs: a version that can't open a new checkout may still have payments to record.
  if (!hasDoors(runtime, "payments", ["settlement/reconcile", "settlement/ack"]) || !hasDoors(runtime, "commerce", ["checkout/financial-event"])) return { ...run, code: "PLUGIN_MISSING" };
  // It gives both plugins the proof key and binds the account. Payments already taken are settled whatever it says.
  const { code } = await ensureHostReady(runtime);
  run.code = code;
  while (run.ticks < MAX_TICKS && now() < until) {
    const answer = await callPlugin(runtime, "payments", "settlement/reconcile");
    if (!answer.ok || !isRecord(answer.data)) {
      run.code = answer.ok ? "UNEXPECTED_ANSWER" : answer.code;
      break;
    }
    run.ticks += 1;
    const { proofs, more, summary } = answer.data;
    const ended = readEndings(isRecord(summary) ? summary.ended : null, now());
    heard.push(...ended);
    if (ended.length > 0) await keepEndings(runtime, (kept) => [...kept, ...ended]);
    run.recorded += (await deliverEvents(runtime, proofs)).recorded;
    if (more !== true) break;
  }
  const settled = new Set<string>();
  for (const ending of await keepEndings(runtime, (kept) => [...kept, ...heard])) {
    if (now() >= until) break;
    const result = ending.keptUntil < now() ? "dropped" : await reportEnding(runtime, ending);
    if (result !== "again") settled.add(ending.attemptId);
    run.ended += Number(result === "released");
  }
  if (settled.size > 0) await keepEndings(runtime, (kept) => kept.filter(({ attemptId }) => !settled.has(attemptId)));
  return run;
}

type Ending = Pick<Attempt, "attemptId" | "orderId" | "lockVersion" | "outcome"> & { keptUntil: number };
const ENDINGS_OPTION = "dinkuskit:host:endings";
const KEEP_MS = 24 * 60 * 60_000;
const MAX_KEPT = 500;
const readEndings = (value: unknown, now: number): Ending[] => (Array.isArray(value) ? value : []).flatMap((item: unknown) => {
  const attempt = readAttempt(item);
  if (!attempt || !isEnding(attempt)) return [];
  const { attemptId, orderId, lockVersion, outcome } = attempt, { keptUntil } = item as { keptUntil?: unknown };
  return [{ attemptId, orderId, lockVersion, outcome, keptUntil: typeof keptUntil === "number" ? keptUntil : now + KEEP_MS }];
});

/**
 * Payments says once that a checkout ended unpaid, and Commerce never frees a cart by itself. So what it said is kept
 * until Commerce has heard it, for a day at most; after that the shopper's next visit finds out (checkout-start.ts).
 * Overlapping minutes both keep what they heard. Answers the whole list, saved or not, so this minute works through it
 * either way.
 */
async function keepEndings(runtime: HostRuntime, change: (kept: Ending[]) => Ending[]): Promise<Ending[]> {
  const options = new OptionsRepository(runtime.db);
  for (let tries = 0; ; tries += 1) {
    const saved = await options.getVersioned<unknown>(ENDINGS_OPTION), kept = readEndings(saved?.value, 0);
    const next = [...new Map(change(kept).map((ending) => [ending.attemptId, ending])).values()].slice(-MAX_KEPT);
    if (JSON.stringify(next) === JSON.stringify(kept)) return kept;
    if ((await options.compareAndSet(ENDINGS_OPTION, saved?.revision ?? null, next)).applied) return next;
    if (tries === 9) {
      console.warn("[dinkus-host] ended checkouts could not be noted down");
      return next;
    }
  }
}

/** Frees the cart of a checkout that ended unpaid. `again` when nobody can say yet. */
async function reportEnding(runtime: HostRuntime, ending: Ending): Promise<"released" | "over" | "again"> {
  let attempt: Attempt = { ...ending, reason: null, session: null, more: false, events: [] };
  if (ending.outcome === "expired-unpaid") {
    // Commerce wants to see the page that ran out, which only `verify` shows.
    const checked = await settleAttempt(runtime, ending.attemptId);
    if (!checked.attempt) return checked.code === "UNKNOWN_ATTEMPT" ? "over" : "again";
    attempt = checked.attempt;
  }
  if (!isEnding(attempt)) return attempt.outcome === "unknown" ? "again" : "over";
  const told = await reportSession(runtime, attempt, await siteOrigin(runtime));
  return isReleased(told) ? "released" : "refused" in told && !told.final ? "again" : "over";
}

export interface ShipRun { offered: number; taken: number; labels: number; done: number; code: string | null }

/** Takes paid orders to Ship and bought labels back (Ship's docs/contracts/ship-sync-v1.md). */
export async function syncShip(runtime: HostRuntime, { poll = false }: { poll?: boolean } = {}): Promise<ShipRun> {
  const run: ShipRun = { offered: 0, taken: 0, labels: 0, done: 0, code: null };
  if (!hasDoors(runtime, "ship", ["sync"]) || !hasDoors(runtime, "commerce", ["fulfillment"])) return { ...run, code: "PLUGIN_MISSING" };
  const list = (value: unknown, field: string): unknown[] => (isRecord(value) && Array.isArray(value[field]) ? value[field] : []);

  const waiting = await callPlugin(runtime, "commerce", "fulfillment", { body: { op: "pending" } });
  if (!waiting.ok) run.code = waiting.code;
  const orders = waiting.ok ? list(waiting.data, "orders").slice(0, MAX_SYNC) : [];
  run.offered = orders.length;
  if (orders.length === 0 && !poll) return run;

  const synced = await callPlugin(runtime, "ship", "sync", { body: { orders, ...(poll ? { poll: true } : {}) } });
  if (!synced.ok) return { ...run, code: synced.code };
  // What went through counts whatever `status` says. The rest is offered again.
  const taken = list(synced.data, "taken"), labels = list(synced.data, "labels");
  run.taken = taken.length;
  run.labels = labels.length;
  const status = isRecord(synced.data) ? synced.data.status : null;
  if (status !== "ok") run.code = typeof status === "string" && /^[a-z_]{1,32}$/.test(status) ? status : "UNEXPECTED_ANSWER";
  if (taken.length === 0 && labels.length === 0) return run;

  const settled = await callPlugin(runtime, "commerce", "fulfillment", { body: { op: "settle", labels, taken } });
  if (!settled.ok) return { ...run, code: settled.code };
  const done = list(settled.data, "done");
  run.done = done.length;
  for (let start = 0; start < done.length; start += MAX_SYNC) {
    const acknowledged = await callPlugin(runtime, "ship", "sync", { body: { done: done.slice(start, start + MAX_SYNC) } });
    if (!acknowledged.ok) return { ...run, code: acknowledged.code };
  }
  return run;
}

/** The courier logs a failed run's own words, and those can quote anything. */
const quietly = (run: RunWithRuntime): RunWithRuntime => async (work) => {
  try { return await run(work); } catch { throw new Error("the store could not finish it"); }
};

export interface Minute { waitUntil(promise: Promise<unknown>): void }
export type Scheduled<R = unknown> = (controller: unknown, env: unknown, ctx: Minute) => R;
/** Any Worker `scheduled()` handler, whatever it calls its controller, environment and context. */
export type EmDashScheduled = (controller: never, env: never, ctx: never) => unknown;
export interface MinuteOptions {
  run: RunWithRuntime;
  /** EmDash's own scheduled handler. It starts first and is never waited for. */
  emdashScheduled: EmDashScheduled;
  courierScheduled: (options: { senders: Readonly<Record<string, string>>; withEmDashRuntime: RunWithRuntime }) => Scheduled<Promise<unknown>>;
  settleDeadlineMs?: number;
  shipDeadlineMs?: number;
}

/** The Worker's `scheduled()`. The promise is the whole minute, for a caller that wants to wait. */
export function createMinute({ run, emdashScheduled, courierScheduled, settleDeadlineMs = SETTLE_DEADLINE_MS, shipDeadlineMs = SHIP_DEADLINE_MS }: MinuteOptions): Scheduled<Promise<void>> {
  return (controller, env, ctx) => {
    try {
      void Promise.resolve(emdashScheduled(controller as never, env as never, ctx as never)).catch(() => console.error("[dinkus-host] EmDash's own schedule failed"));
    } catch {
      console.error("[dinkus-host] EmDash's own schedule failed");
    }
    const at = isRecord(controller) && typeof controller.scheduledTime === "number" ? controller.scheduledTime : Date.now();
    const stage = async (name: string, ms: number, work: (runtime: HostRuntime) => Promise<unknown>) => {
      try {
        if (await within(ms, run(work).then(() => true), false) === false) console.warn(`[dinkus-host] ${name} ran out of time; the next minute goes on`);
      } catch {
        console.error(`[dinkus-host] ${name} failed; the next minute tries again`);
      }
    };
    const report = (name: string, { code }: { code: string | null }) => {
      if (code && !NO_NEWS.has(code)) console.warn(`[dinkus-host] ${name}: ${code}`);
    };
    const minute = (async () => {
      await stage("payments", settleDeadlineMs, async (runtime) => {
        await noteRun(runtime).catch(() => {});
        report("payments", await reconcilePayments(runtime, { deadlineMs: settleDeadlineMs }));
      });
      await stage("ship", shipDeadlineMs, async (runtime) => {
        report("ship", await syncShip(runtime, { poll: Math.floor(at / 60_000) % POLL_EVERY_MINUTES === 0 }));
      });
      try {
        await courierScheduled({ senders: courierSenders(), withEmDashRuntime: quietly(run) })(controller, env, ctx);
      } catch {
        console.error("[dinkus-host] the courier failed; the next minute tries again");
      }
    })();
    ctx.waitUntil(minute);
    return minute;
  };
}
