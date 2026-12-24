/** What a storefront page may say about caching (template-store#228). There are two labels and no third. */

/**
 * How long Cloudflare's edge may keep a shared HTML page and serve it while refreshing: a minute fresh,
 * then one more minute stale-while-revalidate. No edge copy is older than two minutes even if a purge fails.
 */
export const SHARED_FOR_SECONDS = 60;
export const REFRESHED_WITHIN_SECONDS = 60;

/**
 * What browsers receive on a shared HTML page: revalidate every time so a Cloudflare edge purge
 * or a newly acquired cart/session cookie takes effect immediately (including on Back navigation).
 */
export const SHARED_BROWSER_PAGE = "public, max-age=0, must-revalidate";

/** What Astro's Cloudflare cache provider emits from context.cache.set({ maxAge, swr }) before settleEdgeCaching runs. */
const ASTRO_SHARED_EDGE =
  `public, max-age=${SHARED_FOR_SECONDS}, stale-while-revalidate=${REFRESHED_WITHIN_SECONDS}`;

/**
 * What Cloudflare's edge receives on a shared HTML page via Cloudflare-CDN-Cache-Control (edge-only;
 * Cloudflare strips it before delivering the response to the browser). `stale-if-error=0` prevents
 * Cloudflare from serving an old copy while the store answers with errors.
 */
export const SHARED_EDGE_PAGE = `${ASTRO_SHARED_EDGE}, stale-if-error=0`;

/** Nobody keeps this page, not even the shopper's own browser. */
export const PRIVATE_PAGE = "private, no-store";

/** Astro's label for Cloudflare alone. It beats Cache-Control there and never reaches the browser. */
export const EDGE_LABEL = "Cloudflare-CDN-Cache-Control";

/** Whether a Cache-Control value keeps an answer out of every shared cache. */
export function isPrivateLabel(label: string): boolean {
  return label.split(",").some((directive) => /^(?:private|no-store)$/iu.test(directive.trim()));
}

/**
 * The Worker's last word on caching: of what Astro labels for the edge, only a shared page stays there. Astro writes that
 * label after all middleware has run, from hints the page's header and footer may still be adding, so a private answer
 * could leave with a public one. EmDash would also keep images for a year and count on a purge when one is replaced or
 * deleted, but Cloudflare can refuse a purge without saying so. An answer that says nothing is private: Cloudflare would
 * keep a 200 for two hours.
 */
export function settleEdgeCaching(headers: Headers): void {
  const said = headers.get("Cache-Control");
  if (!said || (headers.has("Set-Cookie") && !isPrivateLabel(said))) headers.set("Cache-Control", PRIVATE_PAGE);
  const edge = headers.get(EDGE_LABEL);
  const shared =
    headers.get("Cache-Control") === SHARED_BROWSER_PAGE &&
    (edge === ASTRO_SHARED_EDGE || edge === SHARED_EDGE_PAGE);
  // Astro's label has no stale-if-error, so a shared page gets stale-if-error=0 strictly on Cloudflare-CDN-Cache-Control.
  if (edge !== null) headers.set(EDGE_LABEL, shared ? SHARED_EDGE_PAGE : "no-store");
  if (shared) return;
  headers.delete("CDN-Cache-Control");
  headers.delete("Cache-Tag");
}
