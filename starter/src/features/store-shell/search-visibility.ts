import { getEmDashEntry, getEmDashReferences } from "emdash";
import {
  isInstalledCommerceItemRouteAvailable,
  readInstalledCommerceProductByPage,
  type InstalledCatalogContext,
} from "../commerce-catalog/installed.js";
import { PRIVATE_PAGE } from "../page-caching/labels.js";
import { readDemonstrations } from "./demonstrations.js";
import { leftCommerceCatalog } from "./merch-catalog.js";
import {
  SEEDED_PAGE_PRODUCTS,
  validProductSlug,
  validateCategoryEntry,
  validateProductEntry,
  type ProductEntry,
} from "./product-routes.js";
import { readStorefrontProfile, type StorefrontProfile } from "./profile.js";

export type HighlightedSnippetPart = Readonly<{ text: string; highlighted: boolean }>;

const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

const cleanSnippet = (s: string): string =>
  s
    .replace(/<[^>]*>/gu, "")
    .replace(/&(?:amp|lt|gt|quot|#39|apos);/giu, (m) => ENTITIES[m.toLowerCase()] ?? m);

/** Splits an EmDash `<mark>` snippet into plain-text segments without `set:html`. */
export function renderHighlightedSnippetParts(
  snippet: string | null | undefined,
): HighlightedSnippetPart[] {
  if (!snippet) return [];
  const parts: HighlightedSnippetPart[] = [];
  const pattern = /<mark>([\s\S]*?)<\/mark>/giu;
  let lastIndex = 0;
  for (let m = pattern.exec(snippet); m; m = pattern.exec(snippet)) {
    if (m.index > lastIndex) {
      const text = cleanSnippet(snippet.slice(lastIndex, m.index));
      if (text) parts.push({ text, highlighted: false });
    }
    const text = cleanSnippet(m[1] ?? "");
    if (text) parts.push({ text, highlighted: true });
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < snippet.length) {
    const tail = cleanSnippet(snippet.slice(lastIndex));
    if (tail) parts.push({ text: tail, highlighted: false });
  }
  return parts;
}

export interface SearchProductVisibilityOptions {
  profile: StorefrontProfile;
  catalogAvailable: boolean;
  activeCommerceIds: ReadonlySet<string>;
  managedListable: boolean;
  unmanagedListable: boolean;
}

export function isSearchProductVisibleOnStorefront(
  product: Pick<ProductEntry, "id" | "slug" | "commerceItemId">,
  options: SearchProductVisibilityOptions,
): boolean {
  const inCatalog = options.catalogAvailable && options.activeCommerceIds.has(product.commerceItemId);
  if (product.commerceItemId === "dinkus-template-managed-product") {
    return options.profile === "shipping" ? inCatalog : options.managedListable;
  }
  if (product.commerceItemId === "dinkus-template-unmanaged-product") {
    return options.profile === "shipping" ? inCatalog : options.unmanagedListable;
  }
  const enforce =
    options.profile === "shipping" || (options.catalogAvailable && options.activeCommerceIds.size > 0);
  return !(enforce && leftCommerceCatalog(product.commerceItemId, inCatalog));
}

const STOREFRONT_COLLECTIONS = new Set(["products", "categories", "pages"]);

export function filterStorefrontSearchHits<
  T extends { collection?: unknown; id?: unknown; slug?: unknown },
>(hits: readonly T[], visibleProductSlugs: ReadonlySet<string>): T[] {
  return hits.filter((hit) => {
    if (typeof hit.collection === "string" && !STOREFRONT_COLLECTIONS.has(hit.collection)) return false;
    if (hit.collection !== "products") return true;
    const key = str(hit.slug) || str(hit.id);
    return key.length > 0 && visibleProductSlugs.has(key);
  });
}

export const INTERIM_SEARCH_LIMIT = 10;
export const INTERIM_SUGGEST_LIMIT = 5;
export const OPTION_A_CONCURRENCY = 4;
export const OPTION_A_CALL_TIMEOUT_MS = 1500;
export const OPTION_A_BATCH_TIMEOUT_MS = 3000;

export function clampPublicSearchLimit(searchParams: URLSearchParams, maxLimit: number): number {
  const raw = searchParams.getAll("limit").at(-1)?.trim() ?? "";
  const clamped = /^[1-9]\d{0,4}$/u.test(raw) ? Math.min(Number(raw), maxLimit) : maxLimit;
  searchParams.set("limit", String(clamped));
  return clamped;
}

export type CommercePageVerification =
  | Readonly<{ status: "visible"; itemId: string }>
  | Readonly<{ status: "hidden" }>
  | Readonly<{ status: "error"; reason: string }>;

export interface CommerceVisibilityVerifier {
  readonly kind: "option-a" | "option-c";
  verifyPages(
    pageIds: readonly string[],
    context: InstalledCatalogContext,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<ReadonlyMap<string, CommercePageVerification>>;
}

export interface SearchHitCandidate {
  collection?: unknown;
  id?: unknown;
  slug?: unknown;
  locale?: unknown;
}

export interface SearchVisibilityDiagnostics {
  hidden: number;
  validationRejected: number;
  unavailable: number;
  budgetDropped: number;
}

type CmsRef = Readonly<{ id: string; data: object }>;
type CmsEntry = Readonly<{
  id: string;
  data: object;
  references?: Readonly<{ categories?: Readonly<{ entries: readonly CmsRef[]; nextCursor?: string }> }>;
}>;
type CmsEntryResult = Readonly<{ entry: CmsEntry | null; error?: Error; isPreview?: boolean }>;

export type SearchCandidateLoaders = Readonly<{
  loadProductEntry?: (key: string, locale?: string) => Promise<CmsEntryResult>;
  loadCategoryEntry?: (slug: string, locale?: string) => Promise<CmsEntryResult>;
  loadProductCategoriesPage?: (
    entryId: string,
    cursor: string,
    locale?: string,
  ) => Promise<Readonly<{ entries: readonly CmsRef[]; nextCursor?: string; error?: Error }>>;
}>;

export interface OptionAVerifierOptions {
  concurrency?: number;
  callTimeoutMs?: number;
  batchTimeoutMs?: number;
  lookupByPage?: (pageId: string, context: InstalledCatalogContext) => Promise<{ id: string; page?: string } | null>;
}

export interface FilterSearchCandidatesOptions {
  env?: NodeJS.ProcessEnv;
  verifier?: CommerceVisibilityVerifier;
  loaders?: SearchCandidateLoaders;
  maxProductCandidates?: number;
  cmsConcurrency?: number;
  onDiagnostics?: (diagnostics: SearchVisibilityDiagnostics) => void;
}

export interface FilterPublicSearchApiOptions extends FilterSearchCandidatesOptions {}

const str = (v: unknown): string => (typeof v === "string" && v.length > 0 ? v : "");
const asRecord = (v: object): Record<string, unknown> => v as Record<string, unknown>;
const isPublished = (entry: { data: object }, isPreview?: boolean): boolean =>
  !isPreview && (typeof asRecord(entry.data).status !== "string" || asRecord(entry.data).status === "published");

class TimeoutError extends Error {}

async function withTimeout<T>(op: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  op.catch(() => {});
  if (signal?.aborted) throw new TimeoutError("aborted");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError("timeout")), ms);
        if (signal) {
          onAbort = () => reject(new TimeoutError("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function mapPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let i = 0;
  const run = async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, run));
  return out;
}

const isUsablePageId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 128 && !/[\s/?#&]/u.test(v);

/** Stateless per-request Option A verifier (`catalog/public/item?pageId=...`). */
export function createOptionACommerceVerifier(options: OptionAVerifierOptions = {}): CommerceVisibilityVerifier {
  const concurrency = options.concurrency ?? OPTION_A_CONCURRENCY;
  const callTimeoutMs = options.callTimeoutMs ?? OPTION_A_CALL_TIMEOUT_MS;
  const batchTimeoutMs = options.batchTimeoutMs ?? OPTION_A_BATCH_TIMEOUT_MS;
  const lookupByPage = options.lookupByPage ?? readInstalledCommerceProductByPage;

  return {
    kind: "option-a",
    async verifyPages(pageIds, context, callOptions) {
      const uniqueIds = [...new Set(pageIds)];
      const outcomes = new Map<string, CommercePageVerification>();
      if (uniqueIds.length === 0) return outcomes;
      if (!options.lookupByPage && !isInstalledCommerceItemRouteAvailable(context.runtime)) {
        for (const id of uniqueIds) outcomes.set(id, { status: "error", reason: "route_unavailable" });
        return outcomes;
      }
      const batch = new AbortController();
      const batchTimer = setTimeout(() => batch.abort(), batchTimeoutMs);
      const onAbort = () => batch.abort();
      if (callOptions?.signal) {
        if (callOptions.signal.aborted) batch.abort();
        else callOptions.signal.addEventListener("abort", onAbort, { once: true });
      }
      let nextIndex = 0;
      try {
        await Promise.all(
          Array.from({ length: Math.max(1, Math.min(concurrency, uniqueIds.length)) }, async () => {
            while (nextIndex < uniqueIds.length) {
              if (batch.signal.aborted) return;
              const pageId = uniqueIds[nextIndex++]!;
              if (!isUsablePageId(pageId)) {
                outcomes.set(pageId, { status: "error", reason: "invalid_page_id" });
                continue;
              }
              try {
                const product = await withTimeout(lookupByPage(pageId, context), callTimeoutMs, batch.signal);
                if (product === null) outcomes.set(pageId, { status: "hidden" });
                else if (!str(product.id) || (product.page !== undefined && product.page !== pageId)) {
                  outcomes.set(pageId, { status: "error", reason: "linkage_mismatch" });
                } else outcomes.set(pageId, { status: "visible", itemId: product.id });
              } catch (error) {
                const timedOut = error instanceof TimeoutError;
                outcomes.set(pageId, {
                  status: "error",
                  reason: timedOut ? (batch.signal.aborted ? "batch_timeout" : "timeout") : "lookup_error",
                });
                if (timedOut) return;
              }
            }
          }),
        );
      } finally {
        clearTimeout(batchTimer);
        callOptions?.signal?.removeEventListener("abort", onAbort);
      }
      const fallbackReason = batch.signal.aborted ? "batch_timeout" : "unverified";
      for (const id of uniqueIds) {
        if (!outcomes.has(id)) outcomes.set(id, { status: "error", reason: fallbackReason });
      }
      return outcomes;
    },
  };
}

const DEFAULT_OPTION_A_VERIFIER = createOptionACommerceVerifier();
const defaultLoaders: Required<SearchCandidateLoaders> = {
  loadProductEntry: (key, locale) =>
    getEmDashEntry<"products", Record<string, unknown>, { categories: { limit: number } }>("products", key, {
      ...(locale ? { locale } : {}),
      references: { categories: { limit: 100 } },
    }),
  loadCategoryEntry: (slug, locale) =>
    getEmDashEntry<"categories", Record<string, unknown>>("categories", slug, locale ? { locale } : undefined),
  loadProductCategoriesPage: (entryId, cursor, locale) =>
    getEmDashReferences<Record<string, unknown>>("products", entryId, "categories", {
      cursor,
      limit: 100,
      ...(locale ? { locale } : {}),
    }),
};
const DEMONSTRATION_IDS = new Set(["dinkus-template-managed-product", "dinkus-template-unmanaged-product"]);

/** Candidate-only ordered storefront search resolver (`D7`). */
export async function filterStorefrontSearchCandidates<T extends SearchHitCandidate>(
  hits: readonly T[],
  context: InstalledCatalogContext,
  options: FilterSearchCandidatesOptions = {},
): Promise<T[]> {
  const diagnostics: SearchVisibilityDiagnostics = { hidden: 0, validationRejected: 0, unavailable: 0, budgetDropped: 0 };
  const env = options.env ?? process.env;
  const verifier = options.verifier ?? DEFAULT_OPTION_A_VERIFIER;
  const loaders = { ...defaultLoaders, ...options.loaders };
  const cmsConcurrency = options.cmsConcurrency ?? OPTION_A_CONCURRENCY;
  const maxProducts = options.maxProductCandidates;

  const productHits: Array<{ hitIndex: number; hit: T; cacheKey: string; lookupKey: string; locale?: string }> = [];
  const uniqueKeys = new Map<string, { lookupKey: string; locale?: string }>();
  for (let hitIndex = 0; hitIndex < hits.length; hitIndex++) {
    const hit = hits[hitIndex];
    if (!hit || typeof hit !== "object" || hit.collection !== "products") continue;
    if (maxProducts !== undefined && productHits.length >= maxProducts) {
      diagnostics.budgetDropped += 1;
      continue;
    }
    const lookupKey = str(hit.id) || str(hit.slug);
    if (!lookupKey) {
      diagnostics.validationRejected += 1;
      continue;
    }
    const locale = str(hit.locale) || undefined;
    const cacheKey = JSON.stringify([locale ?? "", lookupKey]);
    productHits.push({ hitIndex, hit, cacheKey, lookupKey, locale });
    if (!uniqueKeys.has(cacheKey)) uniqueKeys.set(cacheKey, { lookupKey, locale });
  }

  if (productHits.length === 0) {
    options.onDiagnostics?.(diagnostics);
    return hits.filter(
      (h): h is T =>
        Boolean(h) &&
        typeof h === "object" &&
        h.collection !== "products" &&
        (typeof h.collection !== "string" || STOREFRONT_COLLECTIONS.has(h.collection)),
    );
  }

  const productResults = new Map<string, CmsEntryResult>();
  await mapPool([...uniqueKeys.entries()], cmsConcurrency, async ([cacheKey, { lookupKey, locale }]) => {
    productResults.set(
      cacheKey,
      await loaders.loadProductEntry(lookupKey, locale).catch((err: unknown) => ({
        entry: null,
        error: err instanceof Error ? err : new Error("Product lookup failed"),
      })),
    );
  });

  const categoryCache = new Map<string, Promise<CmsRef | null>>();
  const loadCategory = (slug: string, locale?: string): Promise<CmsRef | null> => {
    const k = JSON.stringify([locale ?? "", slug]);
    let p = categoryCache.get(k);
    if (!p) {
      p = loaders
        .loadCategoryEntry(slug, locale)
        .then((res) => (res.error || !res.entry || !isPublished(res.entry, res.isPreview) ? null : res.entry))
        .catch(() => null);
      categoryCache.set(k, p);
    }
    return p;
  };

  const profile = readStorefrontProfile(env);
  const candidates: Array<{
    hitIndex: number;
    entryKey: string;
    id: string;
    slug: string;
    pageId: string;
    commerceItemId: string;
    needsCommerce: boolean;
    verifiedVisible: boolean;
  }> = [];

  for (const item of productHits) {
    const result = productResults.get(item.cacheKey)!;
    if (result.error) {
      diagnostics.unavailable += 1;
      continue;
    }
    const entry = result.entry;
    const hitId = str(item.hit.id);
    const hitSlug = str(item.hit.slug);
    const identityOk =
      entry &&
      (!hitId || hitId === str(asRecord(entry.data).id) || hitId === entry.id) &&
      (!hitSlug || hitSlug === entry.id);
    if (!entry || !identityOk || !isPublished(entry, result.isPreview)) {
      diagnostics.validationRejected += 1;
      continue;
    }

    let categoryRefs: CmsRef[] = [];
    let categoryError = false;
    const refPage = entry.references?.categories;
    if (refPage !== undefined) {
      categoryRefs = [...refPage.entries];
      let nextCursor = refPage.nextCursor;
      const seen = new Set<string>();
      while (nextCursor && !seen.has(nextCursor)) {
        seen.add(nextCursor);
        const page = await loaders
          .loadProductCategoriesPage(entry.id, nextCursor, item.locale)
          .catch((err: unknown) => ({
            entries: [] as readonly CmsRef[],
            nextCursor: undefined,
            error: err instanceof Error ? err : new Error("Category reference lookup failed"),
          }));
        if (page.error) {
          categoryError = true;
          break;
        }
        categoryRefs.push(...page.entries);
        nextCursor = page.nextCursor;
      }
    } else if (Array.isArray(asRecord(entry.data).categories)) {
      const slugs = [...new Set((asRecord(entry.data).categories as unknown[]).filter(validProductSlug))];
      categoryRefs = (await mapPool(slugs, cmsConcurrency, (s) => loadCategory(s, item.locale))).filter(
        (cat): cat is CmsRef => cat !== null,
      );
    }
    if (categoryError) {
      diagnostics.unavailable += 1;
      continue;
    }

    const categoryMap = new Map<string, { title: string; description?: string }>();
    const refSlugs: string[] = [];
    for (const cat of categoryRefs) {
      if (!isPublished(cat) || !validProductSlug(cat.id)) continue;
      if (refPage !== undefined) refSlugs.push(cat.id);
      const validCat = validateCategoryEntry({ id: cat.id, data: asRecord(cat.data) });
      if (validCat) categoryMap.set(validCat.id, { title: validCat.title, description: validCat.description });
    }
    const rawCats =
      refPage === undefined && Array.isArray(asRecord(entry.data).categories)
        ? (asRecord(entry.data).categories as unknown[]).filter(validProductSlug)
        : refSlugs;

    const validated = validateProductEntry(
      { id: entry.id, data: { ...asRecord(entry.data), categories: rawCats } },
      categoryMap,
    );
    if (!validated) {
      diagnostics.validationRejected += 1;
      continue;
    }

    const seededItemId = SEEDED_PAGE_PRODUCTS[validated.id] ?? "";
    const needsCommerce =
      !seededItemId.startsWith("dinkus-template-preview-") &&
      !(profile === "proof" && DEMONSTRATION_IDS.has(seededItemId));
    if (needsCommerce && !validated.pageId) {
      diagnostics.hidden += 1;
      continue;
    }
    candidates.push({
      hitIndex: item.hitIndex,
      entryKey: validated.pageId || validated.id,
      id: validated.id,
      slug: validated.slug,
      pageId: validated.pageId,
      commerceItemId: seededItemId,
      needsCommerce,
      verifiedVisible: false,
    });
  }

  const demos = candidates.some((c) => profile === "proof" && DEMONSTRATION_IDS.has(c.commerceItemId))
    ? await readDemonstrations(env).catch(() => null)
    : null;
  const pageIds = candidates.filter((c) => c.needsCommerce).map((c) => c.pageId);
  const verifications =
    pageIds.length > 0
      ? await verifier.verifyPages(pageIds, context).catch(() => new Map<string, CommercePageVerification>())
      : new Map<string, CommercePageVerification>();

  const verifiedCandidates: typeof candidates = [];
  const claimsByItem = new Map<string, Set<string>>();
  for (const c of candidates) {
    if (c.needsCommerce) {
      const v = verifications.get(c.pageId);
      if (!v || v.status === "error") {
        diagnostics.unavailable += 1;
        continue;
      }
      if (v.status === "hidden") {
        diagnostics.hidden += 1;
        continue;
      }
      c.commerceItemId = v.itemId;
      c.verifiedVisible = true;
    }
    if (c.commerceItemId) {
      let claims = claimsByItem.get(c.commerceItemId);
      if (!claims) claimsByItem.set(c.commerceItemId, (claims = new Set()));
      claims.add(c.entryKey);
    }
    verifiedCandidates.push(c);
  }

  const visibleIndices = new Set<number>();
  for (const c of verifiedCandidates) {
    if ((claimsByItem.get(c.commerceItemId)?.size ?? 0) > 1) {
      diagnostics.validationRejected += 1;
      continue;
    }
    const visible = isSearchProductVisibleOnStorefront(
      { id: c.id, slug: c.slug, commerceItemId: c.commerceItemId },
      {
        profile,
        catalogAvailable: c.verifiedVisible,
        activeCommerceIds: c.verifiedVisible ? new Set([c.commerceItemId]) : new Set(),
        managedListable: demos?.managed.price.listable === true,
        unmanagedListable: demos?.unmanaged.price.listable === true,
      },
    );
    if (visible) visibleIndices.add(c.hitIndex);
    else diagnostics.hidden += 1;
  }

  options.onDiagnostics?.(diagnostics);
  return hits.filter((hit, idx): hit is T => {
    if (!hit || typeof hit !== "object") return false;
    if (typeof hit.collection === "string" && !STOREFRONT_COLLECTIONS.has(hit.collection)) return false;
    return hit.collection !== "products" || visibleIndices.has(idx);
  });
}

type LegacySlugResolver = (context: InstalledCatalogContext) => Promise<ReadonlySet<string>>;

export async function filterPublicSearchApiResponse(
  response: Response,
  context: InstalledCatalogContext,
  resolverOrOptions?: LegacySlugResolver | FilterPublicSearchApiOptions,
): Promise<Response> {
  if (!response.ok || !(response.headers.get("content-type") ?? "").includes("application/json")) return response;
  let body: {
    data?: {
      items?: SearchHitCandidate[];
      total?: unknown;
      nextCursor?: unknown;
      hasMore?: unknown;
      facets?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  try {
    body = (await response.clone().json()) as typeof body;
  } catch {
    return response;
  }
  const items = body?.data?.items;
  if (!Array.isArray(items)) return response;

  const objectItems = items.filter((item): item is SearchHitCandidate => item !== null && typeof item === "object");
  const filteredItems =
    typeof resolverOrOptions === "function"
      ? filterStorefrontSearchHits(
          objectItems,
          objectItems.some((item) => item.collection === "products")
            ? await resolverOrOptions(context).catch(() => new Set<string>())
            : new Set<string>(),
        )
      : await filterStorefrontSearchCandidates(objectItems, context, resolverOrOptions).catch(() =>
          filterStorefrontSearchHits(objectItems, new Set<string>()),
        );

  const hasTotal = typeof body.data?.total === "number";
  const hasFacets = Object.hasOwn(body.data ?? {}, "facets");
  const removed = items.length - filteredItems.length;
  const stripTotal =
    hasTotal &&
    (Boolean(str(body.data?.nextCursor)) || body.data?.hasMore === true || (body.data?.total as number) > items.length);

  if (removed === 0 && !stripTotal && !hasFacets && response.headers.get("cache-control") === PRIVATE_PAGE) {
    return response;
  }

  const nextData: Record<string, unknown> = { ...body.data, items: filteredItems };
  if (hasFacets) delete nextData.facets;
  if (stripTotal) delete nextData.total;
  else if (hasTotal) nextData.total = Math.max(0, (body.data!.total as number) - removed);

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("cache-control", PRIVATE_PAGE);
  return Response.json({ ...body, data: nextData }, { status: response.status, headers });
}
