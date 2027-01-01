/**
 * The demo catalog on a store that runs Commerce's Registry build (template-one-build-registry-20261031):
 * pnpm dev:fresh and the proof store the browser tests use. Everything goes through the
 * installed plugin's own private routes, as the owner's product panel and the CLI do (catalog-api-20261027),
 * so the seed proves the Registry build and opens no plugin storage itself: each demo product's page first,
 * then the product created for that page, its options, its prices and stock status, and the sale the page's
 * publish would record. Create-only-if-missing, keyed by SKU; nothing here resets a product someone edited.
 */
import { applySeed, type SeedFile } from "emdash/seed";
import { sql } from "kysely";

import {
  DEMO_PRODUCTS,
  demoAvailabilityForSku,
  demoRegularMinorForSku,
  demoVariantOptionInput,
  type DemoProductSeed,
} from "./demo-seed-policy.js";
import { ensureStorefrontSearchSupport } from "../store-shell/index.js";
import { buildDemoProductEntries, demoProductKind } from "./demo-products.js";

type RouteResult = { success: boolean; data?: unknown; error?: { code?: string; message?: string } };
export interface CommerceSeedRuntime {
  handlePluginApiRoute(pluginId: string, method: string, path: string, request: Request, user?: unknown): Promise<RouteResult>;
  getPluginRouteMeta(pluginId: string, path: string): unknown;
  db?: unknown;
  storage?: NonNullable<Parameters<typeof applySeed>[2]>["storage"];
}

/** The seed's clerk, an Administrator, as EmDash hands a signed-in person to a private plugin route. */
export const DEMO_SEED_CLERK = Object.freeze({
  id: "dinkus-demo-seed",
  email: "demo-seed@dinkuskit.invalid",
  name: "Demo seed",
  role: 50,
  createdAt: "2026-10-31T00:00:00.000Z",
});

const CATALOG_ROUTE = "catalog";
const SET_ON_SALE_ROUTE = "catalog-items/set-on-sale";
/** The product panel's stock status for a demo item's storefront availability. */
const STOCK_STATUS: Record<string, string> = {
  "in-stock": "in-stock",
  "out-of-stock": "out-of-stock",
  "available-on-backorder": "on-backorder",
};

/** Cents as the product panel's dollars field takes them: "3200" is "32.00". */
export function dollars(minor: string): string {
  const cents = minor.padStart(3, "0");
  return `${cents.slice(0, -2)}.${cents.slice(-2)}`;
}

interface VariantMember { catalogItemId: string; selections: { optionId: string; valueId: string }[] }
interface VariantProduct { revision: number; members: VariantMember[] }

export class DemoSeedRefusal extends Error {
  constructor(readonly route: string, readonly code: string, message: string) {
    super(`Commerce ${route} refused: ${code} ${message}`.trim());
  }
}

/** One private Commerce route, as the seed's Administrator; a refusal throws with Commerce's reason. */
export async function callCommerceRoute<T>(runtime: CommerceSeedRuntime, pluginId: string, origin: string, path: string, body: Record<string, unknown>): Promise<T> {
  const request = new Request(new URL(`/_emdash/api/plugins/${pluginId}/${path}`, origin), {
    method: "POST",
    headers: { "content-type": "application/json", "X-EmDash-Request": "1" },
    body: JSON.stringify(body),
  });
  const result = await runtime.handlePluginApiRoute(pluginId, "POST", path, request, DEMO_SEED_CLERK);
  if (!result.success) {
    throw new DemoSeedRefusal(`${path}${typeof body.op === "string" ? ` ${body.op}` : ""}`, result.error?.code ?? "UNKNOWN", result.error?.message ?? "");
  }
  return result.data as T;
}

/**
 * The demo member a Commerce member is, by its option values. While later options are still to be added,
 * a member stands for the demo member that takes the first value of each of them (as demoVariantOptionInput
 * builds the options).
 */
function memberSku(product: DemoProductSeed, member: VariantMember): string {
  const options = product.variant?.options ?? [];
  const chosen = new Map(member.selections.map((selection) => [selection.optionId, selection.valueId]));
  const match = product.variant?.members.find((candidate) =>
    options.every((option) => candidate.selections[option.optionId] === (chosen.get(option.optionId) ?? option.values[0]?.valueId)));
  return match?.sku ?? product.sku;
}

async function createProduct(
  runtime: CommerceSeedRuntime,
  pluginId: string,
  origin: string,
  product: DemoProductSeed,
  entryId: string,
  image: string | null,
): Promise<Map<string, string>> {
  const op = <T>(body: Record<string, unknown>) => callCommerceRoute<T>(runtime, pluginId, origin, CATALOG_ROUTE, body);
  const pricePayload = (sku: string) => ({
    regular: dollars(demoRegularMinorForSku(product, sku)),
    sale: product.saleMinor === null ? "" : dollars(product.saleMinor),
    stockStatus: STOCK_STATUS[demoAvailabilityForSku(product, sku)] ?? "in-stock",
  });
  // Pass the root item's price and stock status on create so simple products need no separate prices roundtrip.
  const { catalogItemId } = await op<{ catalogItemId: string }>({
    op: "create",
    commandId: product.commandId,
    name: product.name,
    sku: product.sku,
    entryId,
    ...pricePayload(product.sku),
  });
  if (image) await op({ op: "media", catalogItemId, image, gallery: [] });
  const items = new Map<string, string>([[catalogItemId, product.sku]]);
  if (product.variant) {
    // Commerce adds one option at a time; each later option names the revision it read.
    let variant: VariantProduct | undefined;
    for (const [index] of product.variant.options.entries()) {
      const existing = new Map<string, string>();
      for (const member of variant?.members ?? []) {
        if (member.catalogItemId !== catalogItemId) existing.set(memberSku(product, member).toUpperCase(), member.catalogItemId);
      }
      const input = demoVariantOptionInput(product, index, catalogItemId, existing, index === 0 ? undefined : variant?.revision);
      variant = (await op<{ product: VariantProduct }>({ op: "option", ...input })).product;
    }
    for (const member of variant?.members ?? []) items.set(member.catalogItemId, memberSku(product, member));
    // Commerce saves each member's prices on the root product record via CAS, so member price writes stay sequential.
    for (const [itemId, sku] of items) {
      if (itemId === catalogItemId) continue;
      await op({ op: "prices", catalogItemId: itemId, ...pricePayload(sku) });
    }
  }
  // The page is published, so its product is on sale, as the store's publish check records it.
  await callCommerceRoute(runtime, pluginId, origin, SET_ON_SALE_ROUTE, { entryId, onSale: true });
  return items;
}

/** Each demo product's page slug (`demo-<kind>`), as the seed publishes it. */
export function demoPageSlug(product: Pick<DemoProductSeed, "sku" | "variant">): string {
  return `demo-${demoProductKind(product)}`;
}

/**
 * Creates the demo product pages and the Commerce products missing for them, through the installed
 * Commerce under `pluginId` (its Registry runtime id). Existing SKUs and pages are left untouched.
 */
export async function ensureDemoCatalogThroughCommerce(
  runtime: CommerceSeedRuntime,
  pluginId: string,
  origin: string,
): Promise<{ created: string[]; skus: Map<string, string> }> {
  if (!runtime.getPluginRouteMeta(pluginId, CATALOG_ROUTE)) {
    throw new Error(`Commerce ${pluginId} declares no ${CATALOG_ROUTE} route; is the Registry build installed?`);
  }
  const db = runtime.db as Parameters<typeof applySeed>[0] | undefined;
  if (!db) throw new Error("EmDash runtime has no database for the demo seed");
  // Pages first, known by their slugs; Commerce links each product to its page (template-no-commerce-box-20261029).
  const entries = buildDemoProductEntries(DEMO_PRODUCTS.map((product) => ({ sku: product.sku, catalogItemId: "pending" })));
  const [pages, listed] = await Promise.all([
    (async () => {
      // Bundle the local demo assets for EmDash's seed uploader, including on Workers.
      const files = import.meta.glob<string>("../../../public/images/products/*.svg", { query: "?raw", import: "default" });
      const mediaFiles: Record<string, string> = {};
      if (runtime.storage) {
        for (const [path, read] of Object.entries(files)) {
          mediaFiles[path.split("/").pop()!] = Buffer.from(await read()).toString("base64");
        }
      }
      await applySeed(db, { version: "1", content: { products: entries } } as SeedFile, {
        includeContent: true, onConflict: "skip", storage: runtime.storage, mediaFiles,
      });
      const rows = await sql<{ id: string; slug: string; image: string | null }>`
        select id, slug, case when json_valid(image) then json_extract(image, '$.id') end as image from ec_products
        where slug in (${sql.join(entries.map((entry) => entry.slug))}) and status = 'published' and deleted_at is null`.execute(db as never);
      return new Map(rows.rows.map((row) => [row.slug, row]));
    })(),
    callCommerceRoute<{ products: { catalogItemId: string; sku: string }[] }>(runtime, pluginId, origin, CATALOG_ROUTE, { op: "list" }),
  ]);
  const skus = new Map<string, string>();
  for (const product of listed.products) {
    if (product.sku) skus.set(product.sku.toUpperCase(), product.catalogItemId);
  }
  const missing = DEMO_PRODUCTS
    .filter((product) => !skus.has(product.sku.toUpperCase()))
    .map((product) => {
      const page = pages.get(demoPageSlug(product));
      if (!page) throw new Error(`The demo page ${demoPageSlug(product)} is not published, so ${product.sku} has no page to sell from`);
      return { product, page };
    });
  // Distinct products own disjoint pages, SKUs, and catalog records, so they can be created concurrently.
  const [createdItems] = await Promise.all([
    Promise.all(missing.map(({ product, page }) => createProduct(runtime, pluginId, origin, product, page.id, page.image))),
    ensureStorefrontSearchSupport(db as never),
  ]);
  const created: string[] = [];
  for (const [index, items] of createdItems.entries()) {
    created.push(missing[index]!.product.sku);
    for (const [itemId, sku] of items) skus.set(sku.toUpperCase(), itemId);
  }
  return { created, skus };
}
