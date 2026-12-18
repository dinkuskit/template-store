import type { APIRoute } from "astro";
import {
  buildGoogleMerchantFeed,
  buildInstalledCommerceFeedFacts,
  readInstalledGoogleMerchantChannel,
} from "../../features/commerce-feeds/index.js";

export const GET: APIRoute = async ({ locals, request, site }) => {
  try {
    const context = {
      runtime: locals.emdash,
      request,
      site,
    };
    const [facts, channel] = await Promise.all([
      buildInstalledCommerceFeedFacts(context),
      readInstalledGoogleMerchantChannel(context),
    ]);
    return new Response(buildGoogleMerchantFeed(facts, { channel }), {
      headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "no-store" },
    });
  } catch {
    return new Response("Feed unavailable until the installed Commerce public catalog is available.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
};
