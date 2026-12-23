import type { APIRoute } from "astro";
import { storeHost } from "./index.js";

export const prerender = false;
const ADMINISTRATOR = 50;

/**
 * GET /_emdash/api/dinkus/health (mounted by astro.config.mjs, so not in the playground): whether the store can take
 * payments and what its owner should fix. It sits among EmDash's own API routes, so EmDash signs the person in, by
 * passkey, Cloudflare Access or token, before this runs. Holds no key, account or shopper detail.
 */
export const GET: APIRoute = async ({ locals }) => {
  const role = Number((locals as { user?: { role?: unknown } }).user?.role);
  const allowed = role >= ADMINISTRATOR;
  return Response.json(allowed ? await storeHost.health() : { error: "Only an Administrator can see this." },
    { status: allowed ? 200 : 403, headers: { "Cache-Control": "no-store" } });
};
