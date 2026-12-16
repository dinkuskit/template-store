import {
  buildProductJsonLd,
  buildProductPreviewJsonLd,
  type ProductJsonLd,
  type ProductPreviewJsonLd,
} from "@dinkuskit/commerce/features/structured-data";
import type { PublicCommerceProduct, PublicCommerceVariant } from "../commerce-catalog/types.js";
import { normalizeCanonicalUrl, parseStructuredPriceMinor } from "./structured-data.js";

export type LinkedProductPageFacts = Readonly<{
  url: string;
  name: string;
  description?: string;
  images?: readonly string[];
}>;

function safeImageUrls(images: readonly string[] | undefined): readonly string[] | undefined {
  if (!images?.length) return undefined;
  const filtered: string[] = [];
  for (const raw of images) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        parsed.username = "";
        parsed.password = "";
        filtered.push(parsed.href);
      }
    } catch {
      // Ignore malformed image URLs rather than failing product JSON-LD emission.
    }
  }
  return filtered.length > 0 ? filtered : undefined;
}

/** Prepare selected-member facts on the server; the browser only selects a block. */
export function linkedProductJsonLd(
  product: PublicCommerceProduct,
  page: LinkedProductPageFacts,
  variant: PublicCommerceVariant | null = null,
): ProductJsonLd | ProductPreviewJsonLd {
  const canonicalPageUrl = normalizeCanonicalUrl(page.url);
  const images = safeImageUrls(page.images);
  const normalizedPage = {
    url: canonicalPageUrl,
    name: page.name,
    ...(page.description?.trim() ? { description: page.description } : {}),
    ...(images ? { images } : {}),
  };

  // Older Commerce projections have member prices/availability but no member SKU.
  // Keep page facts, not an Offer identified with a sibling/default member's SKU.
  const sku = (variant ? variant.sku : product.sku)?.trim() ?? "";
  if (!sku) return buildProductPreviewJsonLd(normalizedPage);

  const rawPriceMinor = variant
    ? variant.unitMinor
    : product.price.listable
      ? product.price.unitMinor
      : undefined;
  const priceMinor = parseStructuredPriceMinor(rawPriceMinor);

  return buildProductJsonLd({
    product: {
      id: variant?.id ?? product.id,
      name: normalizedPage.name,
      sku,
      ...(priceMinor !== null ? { price: { currency: "USD" as const, minor: priceMinor } } : {}),
      availability: variant
        ? { ...variant.availability, listable: true as const }
        : product.availability,
      // GTIN/MPN are not projected per member either. Never borrow them.
      ...(!variant && product.gtin?.trim() ? { gtin: product.gtin.trim() } : {}),
      ...(!variant && product.mpn?.trim() ? { mpn: product.mpn.trim() } : {}),
      ...(product.brand?.trim() ? { brand: product.brand.trim() } : {}),
    },
    page: normalizedPage,
    // Store policies remain EmDash content; structured shipping/return terms are deferred.
  });
}
