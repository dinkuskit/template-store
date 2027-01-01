import { getEmDashCollection, handleMediaGet } from "emdash";
import { getDb } from "emdash/runtime";
import {
  buildGoogleMerchantFeed,
  buildMetaCatalogFeed,
} from "@dinkuskit/commerce/features/feeds";
import {
  readInstalledCommerceCatalog,
  type InstalledCatalogContext,
} from "../commerce-catalog/installed.js";
import type { PublicCommerceProduct, PublicCommerceVariant, PublicFeedChannel } from "../commerce-catalog/index.js";
import { resolveCommerceImage, type CommerceMediaFile } from "../commerce-catalog/media.js";
import { standardCategory } from "../product-category/index.js";
import { canonicalProductPath, commercePageLinks, readProductEntries } from "../store-shell/product-routes.js";
import { canonicalUrl } from "../store-shell/structured-data.js";
import type { AgentProductFeedFacts } from "./agent-feeds.js";

const MEDIA_FETCH_CONCURRENCY = 8;

export interface CommerceFeedContext extends InstalledCatalogContext {
  /** Same `Astro.site` value the product page uses for its canonical link. */
  site?: URL | null;
}

export interface CommerceFeedFactsOptions {
  channel?: PublicFeedChannel;
}

async function publishedLinks(links: ReadonlyMap<string, string>) {
  const published = (name: "products" | "categories") =>
    getEmDashCollection<typeof name, Record<string, unknown>>(name, { status: "published" });
  const products = await published("products");
  const categories = await published("categories");
  return readProductEntries(products.entries, categories.entries, links).products;
}

/** List only options and values represented by priced, listable members, once per Commerce ID. */
function feedOptions(members: readonly PublicCommerceVariant[]) {
  const options = new Map<string, { optionId: string; label: string; values: { valueId: string; label: string }[] }>();
  for (const member of members) {
    // Label-only projections have no authoritative option definitions.
    if (!member.publicSelections) return [];
    for (const { optionId, optionLabel, valueId, valueLabel } of member.publicSelections) {
      let option = options.get(optionId);
      if (!option) {
        option = { optionId, label: optionLabel, values: [] };
        options.set(optionId, option);
      }
      if (!option.values.some(value => value.valueId === valueId)) option.values.push({ valueId, label: valueLabel });
    }
  }
  return [...options.values()];
}

/** Adapt the installed public projection without opening Commerce's storage. */
function catalogProduct(product: PublicCommerceProduct): AgentProductFeedFacts["product"] {
  const variants = product.variants?.length
    ? {
        schema: "dinkuskit.commerce.product-variants/v1" as const,
        productId: product.id,
        options: feedOptions(product.variants),
        members: product.variants.map((member) => ({
          catalogItemId: member.id,
          selections: member.publicSelections ?? member.selections.map(([optionLabel, valueLabel], index) => ({
            optionId: optionLabel.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || `opt-${index}`,
            optionLabel,
            valueId: valueLabel.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || `val-${index}`,
            valueLabel,
          })),
          price: { currency: "USD" as const, minor: member.unitMinor },
          availability: { ...member.availability, listable: true },
          fulfillment: member.fulfillment ?? "physical",
        })),
      }
    : undefined;
  return {
    id: product.id,
    name: product.name,
    sku: product.sku,
    availability: product.availability,
    image: product.image,
    gallery: [...product.gallery],
    ...(product.price.unitMinor
      ? { price: { currency: "USD" as const, minor: product.price.unitMinor } }
      : {}),
    // Simple items have no picker; their fulfillment came from the concrete default member.
    // A family must still infer fulfillment from its listable members, not the simple-item fallback.
    ...(variants ? { variants } : product.fulfillment ? { fulfillment: product.fulfillment } : {}),
    ...(product.gtin ? { gtin: product.gtin } : {}),
    ...(product.mpn ? { mpn: product.mpn } : {}),
    ...(product.brand ? { brand: product.brand } : {}),
  };
}

async function fetchMediaByIds(ids: readonly string[]) {
  const map = new Map<string, CommerceMediaFile | null>();
  if (!ids.length) return map;
  let db: Awaited<ReturnType<typeof getDb>>;
  try { db = await getDb(); } catch { return map; }
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(MEDIA_FETCH_CONCURRENCY, ids.length) }, async () => {
    while (i < ids.length) {
      const id = ids[i++]!;
      try {
        const res = await handleMediaGet(db, id);
        const item = res.success ? res.data?.item : null;
        map.set(id, item?.storageKey && item.mimeType ? { mimeType: item.mimeType, storageKey: item.storageKey, status: item.status } : null);
      } catch {
        map.set(id, null);
      }
    }
  }));
  return map;
}

async function publicImageUrls(
  product: PublicCommerceProduct,
  origin: string,
  getPublicMediaUrl: ((k: string) => string) | undefined,
  mediaById: ReadonlyMap<string, CommerceMediaFile | null>,
): Promise<string[]> {
  const getMedia = async (id: string) => mediaById.get(id) ?? null;
  const resolved = await Promise.all([product.image, ...product.gallery].map((img) =>
    resolveCommerceImage(img, { origin, getPublicMediaUrl, getMedia })));
  return [...new Set(resolved.flatMap((img) => img ? [new URL(img.src, origin).href] : []))];
}

export async function buildInstalledCommerceFeedFacts(
  context: CommerceFeedContext,
  options?: CommerceFeedFactsOptions,
): Promise<AgentProductFeedFacts[]> {
  const products = await readInstalledCommerceCatalog(context);
  const links = await publishedLinks(commercePageLinks(products));
  const byId = new Map(links.map((entry) => [entry.commerceItemId, entry]));
  const included: { product: PublicCommerceProduct; entry: (typeof links)[number]; eligibility: readonly PublicFeedChannel[] }[] = [];
  const mediaIds = new Set<string>();
  for (const product of products) {
    const entry = byId.get(product.id);
    if (!entry) continue;
    const eligibility = product.feedChannels ?? [];
    if (options?.channel && !eligibility.includes(options.channel)) continue;
    included.push({ product, entry, eligibility });
    if (product.image) mediaIds.add(product.image.id);
    for (const img of product.gallery) mediaIds.add(img.id);
  }
  if (!included.length) return [];

  const origin = context.site?.origin ?? new URL(context.request.url).origin;
  const runtime = context.runtime as { getPublicMediaUrl?: (k: string) => string } | null | undefined;
  const mediaById = await fetchMediaByIds([...mediaIds]);

  return Promise.all(included.map(async ({ product, entry, eligibility }) => {
    const imageUrls = await publicImageUrls(product, origin, runtime?.getPublicMediaUrl, mediaById);
    const category = await standardCategory(entry.standardCategoryId);
    const productUrl = canonicalUrl(canonicalProductPath(entry.slug), context.site, context.request.url);
    return {
      product: catalogProduct(product),
      content: {
        canonicalUrl: productUrl,
        ...(product.variants?.length ? { variantUrls: Object.fromEntries(product.variants.map(m => {
          const u = new URL(productUrl);
          u.searchParams.set("variant", m.id);
          return [m.id, u.href];
        })) } : {}),
        title: product.name,
        ...(category ? { standardCategory: category } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        ...(imageUrls.length ? { imageUrls } : {}),
      },
      eligibility,
    };
  }));
}

export { buildGoogleMerchantFeed, buildMetaCatalogFeed };
export { readGoogleMerchantChannel } from "./google-merchant-channel.js";
export {
  buildAgentCatalogFeed,
  buildInstalledAgentCatalogFeed,
  buildInstalledStorefrontAgentFeedOptions,
  buildStorefrontAgentsMd,
  buildStorefrontLlmsFullTxt,
  buildStorefrontLlmsTxt,
  type AgentCatalogFeed,
  type AgentCatalogProductEntry,
  type AgentProductFeedFacts,
  type ProductAiProjection,
  type StorefrontAgentFeedOptions,
  type StorefrontPolicySummary,
  type StorefrontShippingQuoteInput,
} from "./agent-feeds.js";
