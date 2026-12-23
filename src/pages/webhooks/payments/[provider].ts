import type { APIRoute } from "astro";
import { isPlayground } from "../../../features/guest-cart/server-cart.js";
import { storeHost } from "../../../features/store-host/index.js";

export const prerender = false;

/**
 * Stripe's and Authorize.net's notices on a Node server and in `astro dev`. On Cloudflare the Worker answers them before
 * Astro (src/worker.ts). The playground takes none: its payments go through the hosted service.
 */
export const ALL: APIRoute = async ({ request, locals }) =>
  (isPlayground(locals) ? null : await storeHost.webhook(request)) ?? new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
