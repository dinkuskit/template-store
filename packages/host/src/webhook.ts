import { callPlugin, type RunWithRuntime } from "./call.ts";
import { isRecord, WEBHOOK_MAX_BYTES, WEBHOOK_PATHS } from "./contract.ts";
import { siteOrigin } from "./handshake.ts";
import { syncHostProofKey } from "./proof-key.ts";
import { deliverEvents, isEnding, readAttempt, reportSession } from "./settle.ts";

/** Payments can never take these bytes, so the provider need not send them again. Every other failure may pass. */
const NEVER = new Set(["BAD_SIGNATURE", "BAD_REQUEST"]);

/** The body, or null once it is longer than `limit`, whatever Content-Length said. */
async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > limit) return null;
  if (!request.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(read.value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

const reply = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { "cache-control": "no-store", ...headers } });

/**
 * A provider's notice, at the address Payments registered for it. Answers null for any other address, so the site goes
 * on. Payments gets the exact bytes and checks the signature; 200 means it saved what the notice was about. Commerce
 * hears of it after that, and if it doesn't, the schedule tells it.
 */
export function handleWebhook(run: RunWithRuntime, request: Request, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (!Object.hasOwn(WEBHOOK_PATHS, pathname)) return null;
  const signatures: readonly string[] = WEBHOOK_PATHS[pathname as keyof typeof WEBHOOK_PATHS];
  return receive(run, request, signatures, ctx).catch(() => reply(503));
}

async function receive(run: RunWithRuntime, request: Request, signatures: readonly string[], ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
  if (request.method !== "POST") return reply(405, { allow: "POST" });
  const bytes = await readBody(request, WEBHOOK_MAX_BYTES);
  if (!bytes) return reply(413);
  const headers = Object.fromEntries(signatures.flatMap((name) => {
    const value = request.headers.get(name);
    return value === null ? [] : [[name, value]];
  }));
  const answer = await run(async (runtime) => {
    // Payments records nothing without the key, since it could never prove the payment.
    await syncHostProofKey(runtime).catch(() => null);
    return callPlugin(runtime, "payments", "settlement/webhook", { bytes, headers });
  });
  if (!answer.ok) return reply(NEVER.has(answer.code) ? 400 : 503);
  if (!isRecord(answer.data)) return reply(503);
  // An event about something else on the same account.
  if (answer.data.handled !== true) return reply(answer.data.handled === false ? 200 : 503);
  const attempt = readAttempt(answer.data.result);
  if (!attempt) return reply(503);

  if (isEnding(attempt)) {
    // A page that ran out frees the shopper's cart. Payments tells nobody else of an ending this notice brought, so
    // until Commerce has it, the provider has to send the notice again.
    const told = await run(async (runtime) => reportSession(runtime, attempt, await siteOrigin(runtime)));
    return reply("refused" in told && !told.final ? 503 : 200);
  }
  const delivery = run((runtime) => deliverEvents(runtime, attempt.events)).catch(() => {});
  if (ctx) ctx.waitUntil(delivery);
  else await delivery;
  // `more`: Payments has not saved everything the notice was about, and only the notice says what that is.
  return reply(attempt.more ? 503 : 200);
}
