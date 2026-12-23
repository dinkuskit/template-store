import { OptionsRepository } from "emdash";
import { callPlugin, type HostRuntime } from "./call.ts";
import { isRecord, isText, MAX_ACKS, PAY_PAGE_PATH } from "./contract.ts";

/*
 * One payment event: Payments signs it, Commerce checks and records it, and only then Payments hears that it may
 * forget it. The return page, the webhook and the schedule all come through here, so a lost step in one of them is
 * finished by another, and a repeat changes nothing.
 */

/** How often one caller reads on when Payments says there is `more`. The schedule does the rest. */
const MAX_READS = 4;

export interface Review { orderId: string; codes: string[] }
export interface Delivery {
  /** Events Commerce recorded. */
  recorded: number;
  /** Events it did not, by refusal code. Payments hands each out again. */
  refused: string[];
  /** Payments that need a person. For one that never became an order, this is the only place that says so. */
  reviews: Review[];
}

interface SignedEvent { ledgerId: string; orderId: string; evidence: Record<string, unknown>; proof: Record<string, unknown> }
function readEvents(value: unknown): SignedEvent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) =>
    isRecord(item) && item.acknowledged !== true && isText(item.ledgerId) && isRecord(item.evidence) && isRecord(item.proof) &&
      isText(item.evidence.orderId)
      ? [{ ledgerId: item.ledgerId, orderId: item.evidence.orderId, evidence: item.evidence, proof: item.proof }] : []);
}

/** Commerce's three ways of saying "recorded". A `review` is kept too, and is acknowledged like the others. */
const RECORDED = new Set<unknown>(["applied", "duplicate", "review"]);

/** Gives Commerce each event, then tells Payments which ones it recorded. A refused one is never acknowledged. */
export async function deliverEvents(runtime: HostRuntime, events: unknown): Promise<Delivery> {
  const delivery: Delivery = { recorded: 0, refused: [], reviews: [] };
  const recorded: string[] = [];
  for (const { ledgerId, orderId, evidence, proof } of readEvents(events)) {
    const answer = await callPlugin(runtime, "commerce", "checkout/financial-event", { body: { evidence, proof } });
    if (!answer.ok) {
      delivery.refused.push(answer.code);
      continue;
    }
    if (!isRecord(answer.data) || answer.data.orderId !== orderId || !RECORDED.has(answer.data.result)) {
      delivery.refused.push("UNEXPECTED_ANSWER");
      continue;
    }
    recorded.push(ledgerId);
    const codes = Array.isArray(answer.data.review) ? answer.data.review.filter((code): code is string => typeof code === "string") : [];
    if (codes.length === 0) continue;
    delivery.reviews.push({ orderId, codes });
    // Said before the event is acknowledged: after that nobody is told again. Order ids and codes only.
    console.error(`[dinkus-host] payment review: ${orderId} ${codes.join(" ")}`);
  }
  delivery.recorded = recorded.length;
  // An acknowledgment that gets lost only brings the event back, and Commerce answers `duplicate`.
  for (let start = 0; start < recorded.length; start += MAX_ACKS) {
    await callPlugin(runtime, "payments", "settlement/ack", { body: { ledgerIds: recorded.slice(start, start + MAX_ACKS) } });
  }
  if (delivery.refused.length > 0) console.warn(`[dinkus-host] payment events not recorded yet: ${[...new Set(delivery.refused)].join(" ")}`);
  return delivery;
}

export type Outcome = "open" | "paid" | "expired-unpaid" | "not-created" | "review" | "unknown";
const OUTCOMES = new Set<unknown>(["open", "paid", "expired-unpaid", "not-created", "review", "unknown"] satisfies Outcome[]);

export interface Attempt {
  attemptId: string;
  orderId: string;
  lockVersion: number;
  outcome: Outcome;
  /** Payments' word for why, when it has one. */
  reason: string | null;
  session: Record<string, unknown> | null;
  more: boolean;
  events: unknown;
}

/** What `settlement/start`, `verify` and a handled webhook answer about one checkout. Null when it isn't readable. */
export function readAttempt(value: unknown): Attempt | null {
  if (!isRecord(value) || !isText(value.attemptId) || !isText(value.orderId) || !Number.isSafeInteger(value.lockVersion) || !OUTCOMES.has(value.outcome)) return null;
  const { attemptId, orderId, lockVersion, outcome, reason, session, more, events } = value;
  return { attemptId, orderId, lockVersion: lockVersion as number, outcome: outcome as Outcome, reason: isText(reason) ? reason : null, session: isRecord(session) ? session : null, more: more === true, events };
}

/** Over and unpaid. `unknown` and `review` never are. */
export const isEnding = ({ outcome }: Pick<Attempt, "outcome">) => outcome === "expired-unpaid" || outcome === "not-created";

/** `final`: the same message would be refused again. */
export type Told = { phase: string; redirectUrl: string | null } | { refused: string; final: boolean };
const REFUSED_FOR_GOOD = new Set(["SESSION_REFUSED", "LOCK_NOT_FOUND", "BAD_SESSION"]);
/** The cart is free again. */
export const isReleased = (told: Told) => "phase" in told && told.phase === "released";

/**
 * Tells Commerce that a checkout's payment page is open, or that it ended unpaid, which frees the cart. `origin` is the
 * store's address: Authorize.net's form is posted from the store's own pay page, so that page is the session's address.
 * Answers what the checkout is now, which can be paid already, or why Commerce did not take the message.
 */
export async function reportSession(runtime: HostRuntime, { orderId, lockVersion, outcome, session }: Attempt, origin: string | null): Promise<Told> {
  const body = { orderId, lockVersion, outcome };
  if (outcome === "open" || outcome === "expired-unpaid") {
    if (!session) return { refused: "NO_SESSION", final: false };
    const { sessionId, createdAt, expiresAt } = session;
    if (!session.redirectUrl && !origin) return { refused: "NO_SESSION", final: false };
    const pages = session.redirectUrl ? [session.redirectUrl] : (await payPages(runtime, origin!, outcome === "open"));
    let told: Told = { refused: "NO_SESSION", final: false };
    for (const redirectUrl of pages) {
      told = await tell(runtime, { ...body, session: { sessionId, redirectUrl, createdAt, expiresAt } });
      if (!("refused" in told) || told.refused !== "SESSION_REFUSED") break;
    }
    return told;
  }
  if (outcome !== "not-created") throw new Error(`NOT_A_SESSION: ${outcome} is nothing to tell Commerce.`);
  return tell(runtime, body);
}

const PAY_ORIGINS_OPTION = "dinkuskit:host:pay_origins";
/**
 * The store's pay page as Commerce may know it. A checkout keeps the address it opened with, so after the store moves to
 * another one, an ending is told with the earlier ones as well. A checkout that opens only ever has today's.
 */
async function payPages(runtime: HostRuntime, origin: string, opening: boolean): Promise<string[]> {
  const options = new OptionsRepository(runtime.db), saved = await options.get<unknown>(PAY_ORIGINS_OPTION);
  const known = [...new Set([origin, ...(Array.isArray(saved) ? saved.filter((one): one is string => isText(one) && URL.canParse(one)) : [])])].slice(0, 4);
  if (opening && known[0] !== (Array.isArray(saved) ? saved[0] : null)) await options.set(PAY_ORIGINS_OPTION, known);
  return (opening ? [origin] : known).map((one) => new URL(PAY_PAGE_PATH, one).href);
}

async function tell(runtime: HostRuntime, body: Record<string, unknown>): Promise<Told> {
  const send = () => callPlugin(runtime, "commerce", "checkout/session", { body });
  let answer = await send();
  // The same message again changes nothing, and most failures are one busy moment.
  if (!answer.ok && !REFUSED_FOR_GOOD.has(answer.code)) answer = await send();
  if (!answer.ok) return { refused: answer.code, final: REFUSED_FOR_GOOD.has(answer.code) };
  if (!isRecord(answer.data) || answer.data.orderId !== body.orderId || !isText(answer.data.phase)) return { refused: "UNEXPECTED_ANSWER", final: false };
  return { phase: answer.data.phase, redirectUrl: isText(answer.data.redirectUrl, 4096) ? answer.data.redirectUrl : null };
}

export interface Settled extends Delivery { attempt: Attempt | null; code: string | null }

/** Asks Payments what happened to one checkout, gives Commerce every event of it, and reads on while there is more. */
export async function settleAttempt(runtime: HostRuntime, attemptId: string): Promise<Settled> {
  const total: Settled = { recorded: 0, refused: [], reviews: [], attempt: null, code: null };
  for (let reads = 0; reads < MAX_READS; reads += 1) {
    const answer = await callPlugin(runtime, "payments", "settlement/verify", { body: { attemptId } });
    if (!answer.ok) return { ...total, code: answer.code };
    const attempt = readAttempt(answer.data);
    if (!attempt) return { ...total, code: "UNEXPECTED_ANSWER" };
    const { recorded, refused, reviews } = await deliverEvents(runtime, attempt.events);
    total.attempt = attempt;
    total.recorded += recorded;
    total.refused = refused;
    total.reviews.push(...reviews);
    // `unknown` always says `more`, and asking again at once would get the same answer.
    if (!attempt.more || attempt.outcome === "unknown") break;
  }
  return total;
}
