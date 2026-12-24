// The README's services, kept here so that the type checks compile them. They are not run.
import { createStoreServices, readTrustedReturnOrigin, type StoreServices } from "@dinkuskit/host";
import type { D1Database } from "@cloudflare/workers-types";
import type { APIContext, AstroGlobal } from "astro";

/** As `wrangler types` writes it: an interface, which no index signature takes. */
interface Env {
  DB: D1Database;
  EMDASH_SITE_URL: string;
}
declare const env: Env;
declare const Astro: AstroGlobal;
declare const context: APIContext;
declare const visitorDatabase: D1Database;

interface ShopServices extends StoreServices {
  banner: string | null;
}
// Once for the storefront: the merchant's own services.
export const shop = createStoreServices<ShopServices>({ database: env.DB, env, banner: null });

// In a page:
export const { database, isDemoStore, banner } = shop.resolve(Astro.locals);

// In a demo's middleware, and nowhere else:
shop.provide(context.locals, { isDemoStore: true, database: visitorDatabase, banner: "Nothing here is for sale." });

export const origin: string | null = readTrustedReturnOrigin(env);
