import type { APIRoute } from "astro";
import { isPlayground } from "../../../features/guest-cart/server-cart.js";
import { storedUser, type OnSaleRuntime } from "../../../features/product-on-sale/index.js";
import { storeHost } from "../../../features/store-host/index.js";

export const prerender = false;
const ADMINISTRATOR = 50;

/**
 * Whether the store can take payments and what its owner should fix, for a signed-in Administrator. Holds no key,
 * account or shopper detail. Not in the playground, where every visitor is an Administrator.
 */
export const GET: APIRoute = async ({ locals }) => {
  if (isPlayground(locals)) return new Response(null, { status: 404 });
  const { emdash, user } = locals as { emdash?: unknown; user?: unknown };
  const person = user && emdash ? await storedUser(emdash as OnSaleRuntime, user).catch(() => null) : null;
  const allowed = Number((person as { role?: unknown } | null)?.role) >= ADMINISTRATOR;
  return Response.json(allowed ? await storeHost.health() : { error: "Sign in as an Administrator to see this." },
    { status: allowed ? 200 : person ? 403 : 401, headers: { "Cache-Control": "no-store" } });
};
