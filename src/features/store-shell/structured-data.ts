import { formatMinorUnitsAsDecimal } from "@dinkuskit/commerce/features/structured-data";

export type CanonicalUrlOptions = Readonly<{
  /** Optional base origin (such as `Astro.site` or the request URL) for relative paths. */
  base?: URL | string | null;
  /**
   * Optional allowlist of query parameter keys to keep on the canonical URL.
   * When omitted or empty, every query parameter is stripped.
   */
  allowedQueryParams?: readonly string[];
}>;

export type BreadcrumbInputItem = Readonly<{
  name: string;
  /** Relative path or absolute URL for this crumb. Omit for a label-only terminal crumb. */
  url?: string | URL | null;
}>;

export type BreadcrumbListItemJsonLd = Readonly<{
  "@type": "ListItem";
  position: number;
  name: string;
  item?: string;
}>;

export type BreadcrumbListJsonLd = Readonly<{
  "@context": "https://schema.org";
  "@type": "BreadcrumbList";
  itemListElement: readonly BreadcrumbListItemJsonLd[];
}>;

export type BreadcrumbListOptions = Readonly<{
  /** Optional site origin (such as `Astro.site`) for resolving relative crumb paths. */
  site?: URL | null;
  /** Optional fallback request URL when `site` is unset. */
  requestUrl?: URL | string;
}>;

const HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const PROTOCOL_RELATIVE_PREFIX = /^[/\\]{2}/u;
const MINOR_INTEGER = /^(0|[1-9][0-9]*)$/u;
const JSON_LD_ESCAPE_RE = /[<>&\u2028\u2029]/gu;
const JSON_LD_ESCAPES: Readonly<Record<string, string>> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

function assertHttpProtocol(url: URL, label: string): void {
  if (!HTTP_PROTOCOLS.has(url.protocol)) {
    throw new Error(`${label} must use http or https`);
  }
}

function normalizePathname(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/gu, "/");
  if (collapsed.length > 1 && collapsed.endsWith("/")) {
    return collapsed.slice(0, -1);
  }
  return collapsed || "/";
}

/**
 * Normalize a storefront URL into its canonical form:
 * - enforces `http:` / `https:` and rejects protocol-relative host switches (`//...`)
 * - removes embedded credentials and hash fragments
 * - collapses duplicate slashes and strips non-root trailing slashes
 * - strips every query parameter by default, or keeps only an explicit allowlist in sorted order
 */
export function normalizeCanonicalUrl(
  input: URL | string,
  options: CanonicalUrlOptions = {},
): string {
  let resolved: URL;
  if (input instanceof URL) {
    resolved = new URL(input.href);
  } else {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error("Canonical URL input must be non-empty");
    }
    if (PROTOCOL_RELATIVE_PREFIX.test(trimmed)) {
      throw new Error("Protocol-relative canonical URLs are not allowed");
    }
    if (options.base !== undefined && options.base !== null) {
      const baseUrl = options.base instanceof URL ? options.base : new URL(options.base);
      assertHttpProtocol(baseUrl, "Canonical base URL");
      resolved = new URL(trimmed, baseUrl);
    } else {
      resolved = new URL(trimmed);
    }
  }

  assertHttpProtocol(resolved, "Canonical URL");
  resolved.username = "";
  resolved.password = "";
  resolved.hash = "";
  resolved.pathname = normalizePathname(resolved.pathname);

  const allowed = options.allowedQueryParams?.length
    ? new Set(options.allowedQueryParams.map((key) => key.trim()).filter(Boolean))
    : null;

  if (!allowed || allowed.size === 0) {
    resolved.search = "";
  } else {
    const kept = [...resolved.searchParams.entries()]
      .filter(([key]) => allowed.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const nextParams = new URLSearchParams();
    for (const [key, value] of kept) {
      nextParams.append(key, value);
    }
    const serialized = nextParams.toString();
    resolved.search = serialized ? `?${serialized}` : "";
  }

  return resolved.href;
}

/**
 * Canonical URL using the same origin the product page uses for `link rel=canonical`.
 * Enforces same-origin resolution, strips query params/fragments, and normalizes slashless paths.
 */
export function canonicalUrl(
  path: string,
  site: URL | undefined | null,
  requestUrl: URL | string,
): string {
  const originBase = site instanceof URL
    ? new URL(site.href)
    : requestUrl instanceof URL
      ? new URL(requestUrl.href)
      : new URL(requestUrl);
  assertHttpProtocol(originBase, "Canonical origin");

  const trimmed = path.trim();
  if (PROTOCOL_RELATIVE_PREFIX.test(trimmed)) {
    throw new Error("Protocol-relative canonical paths are not allowed");
  }
  const resolved = new URL(trimmed, originBase);
  assertHttpProtocol(resolved, "Canonical URL");
  if (resolved.origin !== originBase.origin) {
    throw new Error("Canonical path must remain on the store origin");
  }
  return normalizeCanonicalUrl(resolved);
}

/** Error and redirect pages must not describe a product as a successful page. */
export function allowsProductJsonLd(responseStatus: number): boolean {
  return Number.isInteger(responseStatus) && responseStatus >= 200 && responseStatus < 300;
}

/**
 * JSON-LD embedded with `set:html` must not be able to close or break out of the script tag.
 * Escaping `<`, `>`, `&`, and Unicode line/paragraph separators prevents `</script>`, `<!--`,
 * `-->`, and inline script line-terminator hazards while staying valid JSON.
 */
export function jsonLdScript(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("JSON-LD value must be JSON-serializable");
  }
  return serialized.replace(JSON_LD_ESCAPE_RE, (char) => JSON_LD_ESCAPES[char] ?? char);
}

/** Validate a non-negative integer minor-unit price string without throwing. */
export function parseStructuredPriceMinor(minor: string | null | undefined): string | null {
  if (typeof minor !== "string") return null;
  const trimmed = minor.trim();
  return MINOR_INTEGER.test(trimmed) ? trimmed : null;
}

/** Format integer minor units as an exact schema.org decimal string using Commerce's rule. */
export function formatStructuredPriceDecimal(
  minor: string,
  currency: "USD" = "USD",
): string {
  return formatMinorUnitsAsDecimal({ currency, minor });
}

/**
 * Pure schema.org `BreadcrumbList` JSON-LD builder.
 * Normalizes crumb URLs to canonical form, omits blank labels, and returns `null` when empty.
 */
export function buildBreadcrumbListJsonLd(
  items: readonly BreadcrumbInputItem[],
  options: BreadcrumbListOptions = {},
): BreadcrumbListJsonLd | null {
  const hasOriginContext = Boolean(options.site || options.requestUrl);
  const listItems: BreadcrumbListItemJsonLd[] = [];

  for (const entry of items) {
    const name = entry.name.trim();
    if (!name) continue;

    let normalizedItemUrl: string | undefined;
    if (entry.url !== undefined && entry.url !== null) {
      const rawUrl = entry.url instanceof URL ? entry.url.href : entry.url.trim();
      if (rawUrl) {
        normalizedItemUrl = hasOriginContext
          ? canonicalUrl(rawUrl, options.site, options.requestUrl ?? options.site!)
          : normalizeCanonicalUrl(rawUrl);
      }
    }

    listItems.push({
      "@type": "ListItem",
      position: listItems.length + 1,
      name,
      ...(normalizedItemUrl ? { item: normalizedItemUrl } : {}),
    });
  }

  if (listItems.length === 0) return null;

  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: listItems,
  };
}

/** Storefront category breadcrumb JSON-LD matching the visible `Catalog / Category` trail. */
export function buildCategoryBreadcrumbJsonLd(input: {
  categoryName: string;
  categoryPath: string;
  site?: URL | null;
  requestUrl: URL | string;
  catalogLabel?: string;
}): BreadcrumbListJsonLd | null {
  const categoryName = input.categoryName.trim();
  if (!categoryName) return null;
  return buildBreadcrumbListJsonLd(
    [
      { name: input.catalogLabel ?? "Catalog", url: "/" },
      { name: categoryName, url: input.categoryPath },
    ],
    { site: input.site, requestUrl: input.requestUrl },
  );
}

/** Storefront product breadcrumb JSON-LD matching the visible `Catalog / [Category /] Product` trail. */
export function buildProductBreadcrumbJsonLd(input: {
  productName: string;
  productPath: string;
  category?: Readonly<{ name: string; path: string }> | null;
  site?: URL | null;
  requestUrl: URL | string;
  catalogLabel?: string;
}): BreadcrumbListJsonLd | null {
  const productName = input.productName.trim();
  if (!productName) return null;
  const crumbs: BreadcrumbInputItem[] = [
    { name: input.catalogLabel ?? "Catalog", url: "/" },
  ];
  if (input.category?.name.trim() && input.category.path.trim()) {
    crumbs.push({ name: input.category.name, url: input.category.path });
  }
  crumbs.push({ name: productName, url: input.productPath });
  return buildBreadcrumbListJsonLd(crumbs, { site: input.site, requestUrl: input.requestUrl });
}

/**
 * The store-wide return policy a published returns page names, by link only (GrillTrack
 * policy-pages-content-20261031): an OnlineStore whose MerchantReturnPolicy is that page. The page's own text is
 * the policy, so no terms are restated; Google reads a store-wide return policy from `merchantReturnLink` alone,
 * and a merchant's Search Console or Merchant Center settings take precedence over markup.
 */
export function storeReturnPolicyJsonLd(input: { storeName: string; storeUrl: string; returnsUrl: string }) {
  return {
    "@context": "https://schema.org",
    "@type": "OnlineStore",
    name: input.storeName.trim(),
    url: normalizeCanonicalUrl(input.storeUrl),
    hasMerchantReturnPolicy: {
      "@type": "MerchantReturnPolicy",
      merchantReturnLink: normalizeCanonicalUrl(input.returnsUrl),
    },
  };
}
