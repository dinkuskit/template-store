import { handleMediaGet } from "emdash";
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
import { canonicalProductPath, commercePageLinks, readProductEntries } from "../store-shell/product-routes.js";
import { canonicalUrl } from "../store-shell/structured-data.js";
import type { AgentProductFeedFacts } from "./agent-feeds.js";

const MEDIA_FETCH_CONCURRENCY = 8;

export interface CommerceFeedContext extends InstalledCatalogContext {
  /** Same `Astro.site` value the product page uses for its canonical link. */
  site?: URL | null;
}

export interface CommerceFeedFactsOptions {
  /** Optional feed channel filter so channel feeds skip media lookups for ineligible products. */
  channel?: PublicFeedChannel;
}

async function publishedLinks(links: ReadonlyMap<string, string>) {
  const productsCollection = await import("emdash").then(({ getEmDashCollection }) =>
    getEmDashCollection<"products", Record<string, unknown>>("products", { status: "published" }));
  const categories = await import("emdash").then(({ getEmDashCollection }) =>
    getEmDashCollection<"categories", Record<string, unknown>>("categories", { status: "published" }));
  return readProductEntries(productsCollection.entries, categories.entries, links).products;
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

async function fetchOneMedia(
  db: Awaited<ReturnType<typeof getDb>>,
  id: string,
): Promise<CommerceMediaFile | null> {
  try {
    const result = await handleMediaGet(db, id);
    const item = result.success ? result.data?.item : null;
    if (!item?.storageKey || !item.mimeType) return null;
    return { mimeType: item.mimeType, storageKey: item.storageKey, status: item.status };
  } catch {
    return null;
  }
}

/** Resolve unique media IDs once per request in bounded parallel workers. */
async function fetchMediaByIds(ids: readonly string[]): Promise<Map<string, CommerceMediaFile | null>> {
  const mediaById = new Map<string, CommerceMediaFile | null>();
  if (!ids.length) return mediaById;
  let db: Awaited<ReturnType<typeof getDb>>;
  try {
    db = await getDb();
  } catch {
    return mediaById;
  }
  let nextIndex = 0;
  const workerCount = Math.min(MEDIA_FETCH_CONCURRENCY, ids.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < ids.length) {
        const id = ids[nextIndex++]!;
        mediaById.set(id, await fetchOneMedia(db, id));
      }
    }),
  );
  return mediaById;
}

async function publicImageUrls(
  product: PublicCommerceProduct,
  origin: string,
  getPublicMediaUrl: ((storageKey: string) => string) | undefined,
  mediaById: ReadonlyMap<string, CommerceMediaFile | null>,
): Promise<string[]> {
  const resolved = await Promise.all(
    [product.image, ...product.gallery].map((image) =>
      resolveCommerceImage(image, {
        origin,
        getPublicMediaUrl,
        async getMedia(id) {
          return mediaById.get(id) ?? null;
        },
      }),
    ),
  );
  return [...new Set(resolved.flatMap((image) => (image ? [new URL(image.src, origin).href] : [])))];
}

export async function buildInstalledCommerceFeedFacts(
  context: CommerceFeedContext,
  options?: CommerceFeedFactsOptions,
): Promise<AgentProductFeedFacts[]> {
  const products = await readInstalledCommerceCatalog(context);
  // Commerce keeps which page sells each product (template-no-commerce-box-20261029).
  const links = await publishedLinks(commercePageLinks(products));
  const byCommerceId = new Map(links.map((entry) => [entry.commerceItemId, entry]));
  const included: {
    product: PublicCommerceProduct;
    entry: (typeof links)[number];
    eligibility: readonly PublicFeedChannel[];
  }[] = [];
  const mediaIds = new Set<string>();
  for (const product of products) {
    const entry = byCommerceId.get(product.id);
    // A catalog item with no published CMS page has no canonical storefront URL.
    if (!entry) continue;
    // Commerce's public catalog carries each product's approved channels; none means no feed.
    const eligibility = product.feedChannels ?? [];
    if (options?.channel && !eligibility.includes(options.channel)) continue;
    included.push({ product, entry, eligibility });
    if (product.image) mediaIds.add(product.image.id);
    for (const image of product.gallery) {
      mediaIds.add(image.id);
    }
  }
  if (!included.length) return [];

  const origin = context.site?.origin ?? new URL(context.request.url).origin;
  const runtime = context.runtime as { getPublicMediaUrl?: (storageKey: string) => string } | null | undefined;
  const mediaById = await fetchMediaByIds([...mediaIds]);

  return Promise.all(
    included.map(async ({ product, entry, eligibility }) => {
      const imageUrls = await publicImageUrls(product, origin, runtime?.getPublicMediaUrl, mediaById);
      const productUrl = canonicalUrl(canonicalProductPath(entry.slug), context.site, context.request.url);
      return {
        product: catalogProduct(product),
        content: {
          canonicalUrl: productUrl,
          // The template owns its selection query; Commerce may consume these optional
          // member landings without inventing host routes or changing family canonicals.
          ...(product.variants?.length ? { variantUrls: Object.fromEntries(product.variants.map(member => {
            const url = new URL(productUrl);
            url.searchParams.set("variant", member.id);
            return [member.id, url.href];
          })) } : {}),
          title: product.name,
          ...(entry.description ? { description: entry.description } : {}),
          ...(imageUrls.length ? { imageUrls } : {}),
        },
        eligibility,
      };
    }),
  );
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
