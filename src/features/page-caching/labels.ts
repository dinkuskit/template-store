/** What a storefront page may say about caching (template-store#228). There are two labels and no third. */

/**
 * The browser and Cloudflare may keep this page and show it to anyone: for a minute, then for one more while a new copy
 * is drawn. So no shopper sees a page older than two minutes, even when a purge fails. `stale-if-error=0` is part of
 * that: without it Cloudflare shows the old copy for as long as the store answers with errors.
 */
export const SHARED_FOR_SECONDS = 60;
export const REFRESHED_WITHIN_SECONDS = 60;
export const SHARED_PAGE =
  `public, max-age=${SHARED_FOR_SECONDS}, stale-while-revalidate=${REFRESHED_WITHIN_SECONDS}, stale-if-error=0`;

/** Nobody keeps this page, not even the shopper's own browser. */
export const PRIVATE_PAGE = "private, no-store";

/** Astro's label for Cloudflare alone. It beats Cache-Control there and never reaches the browser. */
const EDGE_LABEL = "Cloudflare-CDN-Cache-Control";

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
  const shared = headers.get("Cache-Control") === SHARED_PAGE && !(edge && isPrivateLabel(edge));
  // Astro's label has no stale-if-error, so a shared page's own counts at the edge too.
  if (edge) headers.set(EDGE_LABEL, shared ? SHARED_PAGE : "no-store");
  if (shared) return;
  headers.delete("CDN-Cache-Control");
  headers.delete("Cache-Tag");
}
