/**
 * Edge page caching (template-store#228). On Cloudflare a shared page is kept at the edge and handed to the next shopper
 * without running the store, through Astro's route cache and EmDash's own purges. It takes two to share a page: the
 * page, which says everything on it was read, and the middleware, which finds nothing of one visitor in the request or
 * the answer. Every other answer is `private, no-store`, so a new page is private until it says otherwise.
 *
 * There are no `routeRules` in astro.config.mjs: a rule goes by address alone, so it would also share a signed-in
 * person's page, or one that says the catalog is unavailable.
 */
import { readTrustedReturnOrigin } from "@dinkuskit/host";
import type { APIContext } from "astro";
import { OptionsRepository, after, hashString } from "emdash";

import { readInstalledCommerceCatalog, type InstalledCatalogContext } from "../commerce-catalog/installed.js";
import { siteIsStaging } from "../site-visibility/index.js";
import { storeServices } from "../store-host/services.js";
import { isProofStorefrontProfile } from "../store-shell/profile.js";
import { FOOTER_POLICIES_MENU_NAME, FOOTER_SHOP_MENU_NAME, MAIN_MENU_NAME } from "../store-shell/store-menu.js";
import { PRIVATE_PAGE, REFRESHED_WITHIN_SECONDS, SHARED_BROWSER_PAGE, SHARED_FOR_SECONDS, isPrivateLabel } from "./labels.js";

/** How a visitor is told from the next one: a cart, a sign-in, a theme. One of these and the page is theirs alone. */
const VISITOR_HEADERS = ["Cookie", "Authorization", "Cf-Access-Jwt-Assertion"] as const;

/** On every shared page, so one purge clears them all. EmDash's guide to route caching gives it this name. */
const EVERY_PAGE = "all";
/**
 * What EmDash clears when it is published or saved. Every page carries them all, because its header, footer and blocks
 * may show each of them and their own hints come too late to count. The last menu is in the footer's widgets.
 */
const PAGE_TAGS = [
  EVERY_PAGE, "products", "categories", "pages", "emdash:settings", "emdash:widget-area:footer",
  ...[MAIN_MENU_NAME, FOOTER_SHOP_MENU_NAME, FOOTER_POLICIES_MENU_NAME, "footer_account"].map((name) => `emdash:menu:${name}`),
];

type PageLocals = { __sharedPage?: boolean };

/** A page says here that everything on it was read, so whoever gets this copy misses nothing. */
export function offerSharedPage(locals: object): void {
  (locals as PageLocals).__sharedPage = true;
}

/** Whether this answer is the one every shopper gets who has no cart and is not signed in. */
function sameForEveryone({ request, url, locals, cookies }: APIContext, { status, headers }: Response, staging: boolean): boolean {
  return (locals as PageLocals).__sharedPage === true && status === 200 && isHtml(headers) &&
    (request.method === "GET" || request.method === "HEAD") &&
    !VISITOR_HEADERS.some((name) => request.headers.has(name)) &&
    // A question mark can carry a preview token, a chosen variant or an ad's click id.
    url.search === "" &&
    // The page names its own address, and Cloudflare keeps one copy for every address of the store.
    url.origin === readTrustedReturnOrigin() &&
    // An owner still setting up sees each change at once, and Go live leaves no copy that turns search engines away.
    !staging && !storeServices.resolve(locals).isDemoStore && !isProofStorefrontProfile() &&
    !headers.has("Cache-Control") && !headers.has("Set-Cookie") && cookies.headers().next().done === true;
}

const isHtml = (headers: Headers) => headers.get("Content-Type")?.includes("text/html") ?? false;

/** Labels a storefront answer. A page is shared only from here; feeds, images and robots.txt keep what they say. */
export function labelPageCaching(context: APIContext, response: Response, staging: boolean): void {
  const { headers } = response;
  const said = headers.get("Cache-Control");
  if (sameForEveryone(context, response, staging)) {
    headers.set("Cache-Control", SHARED_BROWSER_PAGE);
    headers.append("Vary", ["Host", ...VISITOR_HEADERS].join(", "));
    if (context.cache?.enabled) context.cache.set({ maxAge: SHARED_FOR_SECONDS, swr: REFRESHED_WITHIN_SECONDS, tags: PAGE_TAGS });
    return;
  }
  if (!said || (isHtml(headers) && !isPrivateLabel(said))) headers.set("Cache-Control", PRIVATE_PAGE);
  if (context.cache?.enabled && isPrivateLabel(headers.get("Cache-Control") ?? "")) context.cache.set(false);
}

/** The catalog as shoppers last saw it, in a few letters. */
export const CATALOG_SHOWN_OPTION = "dinkus:catalog-shown";
/** Where a signed-in person or their agent can change a price, stock or what is on sale. */
const CATALOG_WRITE_PATH = /^\/_emdash\/api\/(?:plugins|mcp|(?:visual-editing\/)?content\/products)(?:\/|$)/u;

/**
 * Clears the shared pages after a change in Commerce. EmDash does that for its own content, but Commerce tells no one
 * that a price, stock or a variant changed, and its admin screens read with POST as well. So after such a request the
 * store reads the public catalog and compares it with the last one. A request that changed nothing asks for no purge:
 * Cloudflare allows an account five a minute and drops the rest without saying so.
 */
export function clearPagesWhenCatalogChanged({ request, url, locals, cache }: APIContext, response: Response): void {
  const { user, emdash } = locals as { user?: unknown; emdash?: { db?: unknown } };
  if (!cache?.enabled || !user || !emdash?.db || !response.ok) return;
  if (request.method === "GET" || request.method === "HEAD" || !CATALOG_WRITE_PATH.test(url.pathname)) return;
  after(async () => {
    // Nothing is shared yet, and a store is filled with products now, one request after another.
    if (await siteIsStaging()) return;
    const catalog = await readInstalledCommerceCatalog({ runtime: emdash as InstalledCatalogContext["runtime"], request });
    const shown = await hashString(JSON.stringify(catalog));
    const options = new OptionsRepository(emdash.db as never);
    if (await options.get(CATALOG_SHOWN_OPTION) === shown) return;
    // Cloudflare does not say whether it took a purge, so the store's log says when it asked for one.
    console.log("[page-caching] the catalog changed; clearing the shared pages");
    await cache.invalidate({ tags: [EVERY_PAGE] });
    // Saved last, so a purge that failed is asked for again by the next request.
    await options.set(CATALOG_SHOWN_OPTION, shown);
  });
}
