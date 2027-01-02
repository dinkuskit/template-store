import type { APIRoute } from "astro";
import { storeHost } from "./index.js";
import { resolveWorkerEnv, warmStoreInventoryAuthority } from "./inventory.js";

export const prerender = false;
const ADMINISTRATOR = 50;

/**
 * GET /_emdash/api/dinkus/health (mounted by astro.config.mjs): whether the store can take
 * payments and what its owner should fix. It sits among EmDash's own API routes, so EmDash signs the person in, by
 * passkey, Cloudflare Access or token, before this runs. Holds no key, account or shopper detail.
 */
export const GET: APIRoute = async ({ locals }) => {
  const role = Number((locals as { user?: { role?: unknown } }).user?.role);
  const allowed = role >= ADMINISTRATOR;
  if (!allowed) {
    return Response.json({ error: "Only an Administrator can see this." },
      { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const runtimeEnv = resolveWorkerEnv(locals);
  if (runtimeEnv) await warmStoreInventoryAuthority(runtimeEnv).catch(() => null);
  return Response.json(await storeHost.health(runtimeEnv ? { env: runtimeEnv } : undefined),
    { status: 200, headers: { "Cache-Control": "no-store" } });
};
