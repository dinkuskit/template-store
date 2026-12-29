import { getEmDashEntry, getEmDashReferences } from "emdash";
import {
  isInstalledCommerceItemRouteAvailable,
  readInstalledCommerceProductByPage,
  type InstalledCatalogContext,
} from "../commerce-catalog/installed.js";
import { PRIVATE_PAGE } from "../page-caching/labels.js";
import { leftCommerceCatalog } from "./merch-catalog.js";
import {
  SEEDED_PAGE_PRODUCTS,
  validProductSlug,
  validateCategoryEntry,
  validateProductEntry,
  type ProductEntry,
} from "./product-routes.js";
import { readStorefrontProfile, type StorefrontProfile } from "./profile.js";
import { readDemonstrations } from "./demonstrations.js";

export type HighlightedSnippetPart = Readonly<{
  text: string;
  highlighted: boolean;
}>;

const BASIC_ENTITY_MAP: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

function decodeBasicEntities(input: string): string {
  return input.replace(/&(?:amp|lt|gt|quot|#39|apos);/giu, (match) => {
    return BASIC_ENTITY_MAP[match.toLowerCase()] ?? match;
  });
}

function stripOtherHtmlTags(input: string): string {
  return decodeBasicEntities(input.replace(/<[^>]*>/gu, ""));
}

/**
 * Splits an EmDash FTS5 snippet containing `<mark>...</mark>` wrappers into
 * safe plain-text segments so Astro templates can render `<mark>` elements
 * without `set:html`. Other raw HTML tags in indexed text are stripped.
 */
export function renderHighlightedSnippetParts(
  snippet: string | null | undefined,
): HighlightedSnippetPart[] {
  if (!snippet) return [];
  const parts: HighlightedSnippetPart[] = [];
  const pattern = /<mark>([\s\S]*?)<\/mark>/giu;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(snippet)) !== null) {
    if (match.index > lastIndex) {
      const text = stripOtherHtmlTags(snippet.slice(lastIndex, match.index));
      if (text) parts.push({ text, highlighted: false });
    }
    const highlightedText = stripOtherHtmlTags(match[1] ?? "");
    if (highlightedText) {
      parts.push({ text: highlightedText, highlighted: true });
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < snippet.length) {
    const trailing = stripOtherHtmlTags(snippet.slice(lastIndex));
    if (trailing) parts.push({ text: trailing, highlighted: false });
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

/**
 * Determines whether a validated EmDash `products` entry should appear in
 * public storefront search/suggest results under the current storefront
 * profile and Commerce catalog state.
 */
export function isSearchProductVisibleOnStorefront(
  product: Pick<ProductEntry, "id" | "slug" | "commerceItemId">,
  options: SearchProductVisibilityOptions,
): boolean {
  if (product.commerceItemId === "dinkus-template-managed-product") {
    if (options.profile === "shipping") {
      return options.catalogAvailable && options.activeCommerceIds.has(product.commerceItemId);
    }
    return options.managedListable;
  }
  if (product.commerceItemId === "dinkus-template-unmanaged-product") {
    if (options.profile === "shipping") {
      return options.catalogAvailable && options.activeCommerceIds.has(product.commerceItemId);
    }
    return options.unmanagedListable;
  }

  const shouldEnforceCommerceCatalog =
    options.profile === "shipping" ||
    (options.catalogAvailable && options.activeCommerceIds.size > 0);

  if (
    shouldEnforceCommerceCatalog &&
    leftCommerceCatalog(
      product.commerceItemId,
      options.catalogAvailable && options.activeCommerceIds.has(product.commerceItemId),
    )
  ) {
    return false;
  }

  return true;
}

const STOREFRONT_COLLECTION_SLUGS = new Set(["products", "categories", "pages"]);

export function filterStorefrontSearchHits<
  T extends { collection?: unknown; id?: unknown; slug?: unknown },
>(hits: readonly T[], visibleProductSlugs: ReadonlySet<string>): T[] {
  return hits.filter((hit) => {
    if (typeof hit.collection === "string" && !STOREFRONT_COLLECTION_SLUGS.has(hit.collection)) {
      return false;
    }
    if (hit.collection !== "products") return true;
    const candidate =
      typeof hit.slug === "string" && hit.slug.length > 0
        ? hit.slug
        : typeof hit.id === "string"
          ? hit.id
          : "";
    return candidate.length > 0 && visibleProductSlugs.has(candidate);
  });
}

export const INTERIM_SEARCH_LIMIT = 10;
export const INTERIM_SUGGEST_LIMIT = 5;
export const OPTION_A_CONCURRENCY = 4;
export const OPTION_A_CALL_TIMEOUT_MS = 1500;
export const OPTION_A_BATCH_TIMEOUT_MS = 3000;

const POSITIVE_INT_PARAM = /^[1-9]\d{0,4}$/u;

/**
 * Clamps the `limit` query parameter pre-EmDash so repeated, missing, or
 * malformed values never trigger unbounded FTS scans or candidate lookups.
 */
export function clampPublicSearchLimit(searchParams: URLSearchParams, maxLimit: number): number {
  const rawLimits = searchParams.getAll("limit");
  let clamped = maxLimit;
  if (rawLimits.length > 0) {
    // EmDash's query parser uses last-wins over repeated parameters.
    const candidate = rawLimits.at(-1)?.trim() ?? "";
    if (POSITIVE_INT_PARAM.test(candidate)) {
      clamped = Math.min(Number(candidate), maxLimit);
    }
  }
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

type CmsCategoryRefEntry = Readonly<{ id: string; data: object }>;

type CmsEntryRecord = Readonly<{
  id: string;
  data: object;
  references?: Readonly<{
    categories?: Readonly<{ entries: readonly CmsCategoryRefEntry[]; nextCursor?: string }>;
  }>;
}>;

function asDataRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

export type SearchCandidateLoaders = Readonly<{
  loadProductEntry?: (
    key: string,
    locale?: string,
  ) => Promise<Readonly<{ entry: CmsEntryRecord | null; error?: Error; isPreview?: boolean }>>;
  loadCategoryEntry?: (
    slug: string,
    locale?: string,
  ) => Promise<Readonly<{ entry: CmsEntryRecord | null; error?: Error; isPreview?: boolean }>>;
  loadProductCategoriesPage?: (
    entryId: string,
    cursor: string,
    locale?: string,
  ) => Promise<Readonly<{ entries: readonly CmsCategoryRefEntry[]; nextCursor?: string; error?: Error }>>;
}>;

export interface OptionAVerifierOptions {
  concurrency?: number;
  callTimeoutMs?: number;
  batchTimeoutMs?: number;
  lookupByPage?: (
    pageId: string,
    context: InstalledCatalogContext,
  ) => Promise<{ id: string; page?: string } | null>;
}

export interface FilterSearchCandidatesOptions {
  env?: NodeJS.ProcessEnv;
  verifier?: CommerceVisibilityVerifier;
  loaders?: SearchCandidateLoaders;
  maxProductCandidates?: number;
  cmsConcurrency?: number;
  onDiagnostics?: (diagnostics: SearchVisibilityDiagnostics) => void;
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

async function withTimeout<T>(
  operation: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    operation.catch(() => {});
    throw new TimeoutError("Verification aborted");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError("Verification timed out")), ms);
        if (signal) {
          onAbort = () => reject(new TimeoutError("Verification aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function isUsablePageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !/[\s/?#&]/u.test(value)
  );
}

/**
 * Interim Option A verifier (`catalog/public/item?pageId=...`) behind the
 * pluggable verifier boundary (`D7`/`D13`). Stateless per request: unexpected
 * payload versions or transient errors fail closed for that candidate without
 * latching the isolate into an unsupported state.
 */
export function createOptionACommerceVerifier(
  options: OptionAVerifierOptions = {},
): CommerceVisibilityVerifier {
  const concurrency = options.concurrency ?? OPTION_A_CONCURRENCY;
  const callTimeoutMs = options.callTimeoutMs ?? OPTION_A_CALL_TIMEOUT_MS;
  const batchTimeoutMs = options.batchTimeoutMs ?? OPTION_A_BATCH_TIMEOUT_MS;
  const lookupByPage = options.lookupByPage ?? readInstalledCommerceProductByPage;

  return {
    kind: "option-a",
    async verifyPages(pageIds, context, callOptions) {
      const uniquePageIds = [...new Set(pageIds)];
      const outcomes = new Map<string, CommercePageVerification>();
      if (uniquePageIds.length === 0) return outcomes;

      if (!options.lookupByPage && !isInstalledCommerceItemRouteAvailable(context.runtime)) {
        for (const pageId of uniquePageIds) {
          outcomes.set(pageId, { status: "error", reason: "route_unavailable" });
        }
        return outcomes;
      }

      const batchController = new AbortController();
      const batchTimer = setTimeout(() => batchController.abort(), batchTimeoutMs);
      let externalAbortHandler: (() => void) | undefined;
      if (callOptions?.signal) {
        if (callOptions.signal.aborted) {
          batchController.abort();
        } else {
          externalAbortHandler = () => batchController.abort();
          callOptions.signal.addEventListener("abort", externalAbortHandler, { once: true });
        }
      }

      try {
        await mapWithConcurrency(uniquePageIds, concurrency, async (pageId) => {
          if (!isUsablePageId(pageId)) {
            outcomes.set(pageId, { status: "error", reason: "invalid_page_id" });
            return;
          }
          if (batchController.signal.aborted) {
            outcomes.set(pageId, { status: "error", reason: "batch_timeout" });
            return;
          }
          try {
            const product = await withTimeout(
              lookupByPage(pageId, context),
              callTimeoutMs,
              batchController.signal,
            );
            if (product === null) {
              outcomes.set(pageId, { status: "hidden" });
              return;
            }
            if (
              typeof product.id !== "string" ||
              product.id.length === 0 ||
              (product.page !== undefined && product.page !== pageId)
            ) {
              outcomes.set(pageId, { status: "error", reason: "linkage_mismatch" });
              return;
            }
            outcomes.set(pageId, { status: "visible", itemId: product.id });
          } catch (error) {
            const reason = error instanceof TimeoutError ? "timeout" : "lookup_error";
            outcomes.set(pageId, { status: "error", reason });
          }
        });
      } finally {
        clearTimeout(batchTimer);
        if (callOptions?.signal && externalAbortHandler) {
          callOptions.signal.removeEventListener("abort", externalAbortHandler);
        }
      }

      for (const pageId of uniquePageIds) {
        if (!outcomes.has(pageId)) {
          outcomes.set(pageId, { status: "error", reason: "unverified" });
        }
      }
      return outcomes;
    },
  };
}

const DEFAULT_OPTION_A_VERIFIER = createOptionACommerceVerifier();

const defaultLoaders: Required<SearchCandidateLoaders> = {
  loadProductEntry: (key, locale) =>
    getEmDashEntry<"products", Record<string, unknown>, { categories: { limit: number } }>(
      "products",
      key,
      {
        ...(locale ? { locale } : {}),
        references: { categories: { limit: 100 } },
      },
    ),
  loadCategoryEntry: (slug, locale) =>
    getEmDashEntry<"categories", Record<string, unknown>>(
      "categories",
      slug,
      locale ? { locale } : undefined,
    ),
  loadProductCategoriesPage: (entryId, cursor, locale) =>
    getEmDashReferences<Record<string, unknown>>("products", entryId, "categories", {
      cursor,
      limit: 100,
      ...(locale ? { locale } : {}),
    }),
};

function isPublishedEntry(entry: { data: object }, isPreview?: boolean): boolean {
  if (isPreview) return false;
  const status = asDataRecord(entry.data).status;
  return typeof status !== "string" || status === "published";
}

function hitMatchesEntryIdentity(hit: SearchHitCandidate, entry: CmsEntryRecord): boolean {
  if (typeof hit.id === "string" && hit.id.length > 0) {
    const dbId = typeof asDataRecord(entry.data).id === "string" ? asDataRecord(entry.data).id : "";
    if (hit.id !== dbId && hit.id !== entry.id) return false;
  }
  if (typeof hit.slug === "string" && hit.slug.length > 0 && hit.slug !== entry.id) {
    return false;
  }
  return true;
}

const EDITORIAL_PREVIEW_PREFIX = "dinkus-template-preview-";
const DEMONSTRATION_IDS = new Set([
  "dinkus-template-managed-product",
  "dinkus-template-unmanaged-product",
]);

/**
 * Candidate-only ordered storefront search resolver (`D7`).
 * Eliminates full-catalog pagination and full-collection scans on search/suggest.
 */
export async function filterStorefrontSearchCandidates<T extends SearchHitCandidate>(
  hits: readonly T[],
  context: InstalledCatalogContext,
  options: FilterSearchCandidatesOptions = {},
): Promise<T[]> {
  const diagnostics: SearchVisibilityDiagnostics = {
    hidden: 0,
    validationRejected: 0,
    unavailable: 0,
    budgetDropped: 0,
  };
  const env = options.env ?? process.env;
  const verifier = options.verifier ?? DEFAULT_OPTION_A_VERIFIER;
  const loaders = {
    loadProductEntry: options.loaders?.loadProductEntry ?? defaultLoaders.loadProductEntry,
    loadCategoryEntry: options.loaders?.loadCategoryEntry ?? defaultLoaders.loadCategoryEntry,
    loadProductCategoriesPage:
      options.loaders?.loadProductCategoriesPage ?? defaultLoaders.loadProductCategoriesPage,
  };
  const cmsConcurrency = options.cmsConcurrency ?? OPTION_A_CONCURRENCY;
  const maxProductCandidates = options.maxProductCandidates;

  const productHitEntries: Array<{ hitIndex: number; hit: T; lookupKey: string; locale?: string }> = [];
  for (let hitIndex = 0; hitIndex < hits.length; hitIndex++) {
    const hit = hits[hitIndex];
    if (hit === null || typeof hit !== "object") continue;
    if (hit.collection !== "products") continue;
    if (
      maxProductCandidates !== undefined &&
      productHitEntries.length >= maxProductCandidates
    ) {
      diagnostics.budgetDropped += 1;
      continue;
    }
    const lookupKey =
      typeof hit.id === "string" && hit.id.length > 0
        ? hit.id
        : typeof hit.slug === "string"
          ? hit.slug
          : "";
    if (!lookupKey) {
      diagnostics.validationRejected += 1;
      continue;
    }
    const locale = typeof hit.locale === "string" && hit.locale.length > 0 ? hit.locale : undefined;
    productHitEntries.push({ hitIndex, hit, lookupKey, locale });
  }

  if (productHitEntries.length === 0) {
    options.onDiagnostics?.(diagnostics);
    return hits.filter(
      (hit) =>
        hit !== null &&
        typeof hit === "object" &&
        hit.collection !== "products" &&
        (typeof hit.collection !== "string" || STOREFRONT_COLLECTION_SLUGS.has(hit.collection)),
    );
  }

  // Request-scoped memoization only (D12): deduplicate candidate lookups by (key, locale).
  const productEntryCache = new Map<
    string,
    Promise<Readonly<{ entry: CmsEntryRecord | null; error?: Error; isPreview?: boolean }>>
  >();
  const loadProductCached = (key: string, locale?: string) => {
    const cacheKey = JSON.stringify([locale ?? "", key]);
    let pending = productEntryCache.get(cacheKey);
    if (!pending) {
      pending = loaders.loadProductEntry(key, locale).catch((error: unknown) => ({
        entry: null,
        error: error instanceof Error ? error : new Error("Product lookup failed"),
      }));
      productEntryCache.set(cacheKey, pending);
    }
    return pending;
  };

  const categoryEntryCache = new Map<
    string,
    Promise<Readonly<{ id: string; title: string } | null>>
  >();
  const loadCategoryCached = (slug: string, locale?: string) => {
    const cacheKey = JSON.stringify([locale ?? "", slug]);
    let pending = categoryEntryCache.get(cacheKey);
    if (!pending) {
      pending = loaders
        .loadCategoryEntry(slug, locale)
        .then((result) => {
          if (result.error || !result.entry || !isPublishedEntry(result.entry, result.isPreview)) {
            return null;
          }
          const valid = validateCategoryEntry({ id: result.entry.id, data: asDataRecord(result.entry.data) });
          return valid ? { id: valid.id, title: valid.title } : null;
        })
        .catch(() => null);
      categoryEntryCache.set(cacheKey, pending);
    }
    return pending;
  };

  const uniqueCmsKeys = new Map<string, { lookupKey: string; locale?: string }>();
  for (const item of productHitEntries) {
    const cacheKey = JSON.stringify([item.locale ?? "", item.lookupKey]);
    if (!uniqueCmsKeys.has(cacheKey)) {
      uniqueCmsKeys.set(cacheKey, { lookupKey: item.lookupKey, locale: item.locale });
    }
  }
  await mapWithConcurrency([...uniqueCmsKeys.values()], cmsConcurrency, ({ lookupKey, locale }) =>
    loadProductCached(lookupKey, locale),
  );

  type ValidatedCandidate = {
    hitIndex: number;
    lookupKey: string;
    locale?: string;
    entry: CmsEntryRecord;
    id: string;
    slug: string;
    pageId: string;
    seededItemId: string;
    needsCommerce: boolean;
  };

  const validatedCandidates: ValidatedCandidate[] = [];
  const profile = readStorefrontProfile(env);

  for (const item of productHitEntries) {
    const result = await loadProductCached(item.lookupKey, item.locale);
    if (result.error) {
      diagnostics.unavailable += 1;
      continue;
    }
    if (!result.entry || !isPublishedEntry(result.entry, result.isPreview)) {
      diagnostics.validationRejected += 1;
      continue;
    }
    const entry = result.entry;
    if (!hitMatchesEntryIdentity(item.hit, entry)) {
      diagnostics.validationRejected += 1;
      continue;
    }

    const categoryMap = new Map<string, { title: string; description?: string }>();
    let categorySlugs: string[] = [];
    let categoryLoadFailed = false;

    const refPage = entry.references?.categories;
    if (refPage !== undefined) {
      const refEntries: CmsCategoryRefEntry[] = [...refPage.entries];
      let nextCursor = refPage.nextCursor;
      const seenCursors = new Set<string>();
      while (nextCursor && !seenCursors.has(nextCursor)) {
        seenCursors.add(nextCursor);
        const page = await loaders
          .loadProductCategoriesPage(entry.id, nextCursor, item.locale)
          .catch((error: unknown) => ({
            entries: [] as readonly CmsCategoryRefEntry[],
            nextCursor: undefined,
            error: error instanceof Error ? error : new Error("Category reference lookup failed"),
          }));
        if (page.error) {
          categoryLoadFailed = true;
          break;
        }
        refEntries.push(...page.entries);
        nextCursor = page.nextCursor;
      }

      if (!categoryLoadFailed) {
        for (const cat of refEntries) {
          if (!isPublishedEntry(cat)) continue;
          if (!validProductSlug(cat.id)) continue;
          categorySlugs.push(cat.id);
          const validatedCat = validateCategoryEntry({ id: cat.id, data: asDataRecord(cat.data) });
          if (validatedCat) {
            categoryMap.set(validatedCat.id, {
              title: validatedCat.title,
              description: validatedCat.description,
            });
          }
        }
      }
    } else if (Array.isArray(asDataRecord(entry.data).categories)) {
      categorySlugs = (asDataRecord(entry.data).categories as unknown[]).filter(validProductSlug);
      const uniqueSlugs = [...new Set(categorySlugs)];
      const loadedCats = await mapWithConcurrency(uniqueSlugs, cmsConcurrency, (slug) =>
        loadCategoryCached(slug, item.locale),
      );
      for (const cat of loadedCats) {
        if (cat) categoryMap.set(cat.id, { title: cat.title });
      }
    }

    if (categoryLoadFailed) {
      diagnostics.unavailable += 1;
      continue;
    }

    const normalizedEntry = {
      id: entry.id,
      data: {
        ...asDataRecord(entry.data),
        categories: categorySlugs,
      },
    };
    const validated = validateProductEntry(normalizedEntry, categoryMap);
    if (!validated) {
      diagnostics.validationRejected += 1;
      continue;
    }

    const seededItemId = SEEDED_PAGE_PRODUCTS[validated.id] ?? "";
    const isEditorialPreview = seededItemId.startsWith(EDITORIAL_PREVIEW_PREFIX);
    const isProofDemo = profile === "proof" && DEMONSTRATION_IDS.has(seededItemId);
    const needsCommerce = !isEditorialPreview && !isProofDemo;

    if (needsCommerce && !validated.pageId) {
      diagnostics.hidden += 1;
      continue;
    }

    validatedCandidates.push({
      hitIndex: item.hitIndex,
      lookupKey: item.lookupKey,
      locale: item.locale,
      entry,
      id: validated.id,
      slug: validated.slug,
      pageId: validated.pageId,
      seededItemId,
      needsCommerce,
    });
  }

  const needsDemonstrations = validatedCandidates.some(
    (candidate) => profile === "proof" && DEMONSTRATION_IDS.has(candidate.seededItemId),
  );
  const demonstrations = needsDemonstrations ? await readDemonstrations(env).catch(() => null) : null;

  const pageIdsToVerify = validatedCandidates
    .filter((candidate) => candidate.needsCommerce)
    .map((candidate) => candidate.pageId);

  const verifications =
    pageIdsToVerify.length > 0
      ? await verifier
          .verifyPages(pageIdsToVerify, context)
          .catch(() => new Map<string, CommercePageVerification>())
      : new Map<string, CommercePageVerification>();

  type ResolvedCandidate = {
    hitIndex: number;
    entryKey: string;
    id: string;
    slug: string;
    commerceItemId: string;
    verifiedVisible: boolean;
  };

  const resolvedCandidates: ResolvedCandidate[] = [];
  for (const candidate of validatedCandidates) {
    if (!candidate.needsCommerce) {
      resolvedCandidates.push({
        hitIndex: candidate.hitIndex,
        entryKey: candidate.pageId || candidate.id,
        id: candidate.id,
        slug: candidate.slug,
        commerceItemId: candidate.seededItemId,
        verifiedVisible: false,
      });
      continue;
    }

    const verification = verifications.get(candidate.pageId);
    if (!verification || verification.status === "error") {
      diagnostics.unavailable += 1;
      continue;
    }
    if (verification.status === "hidden") {
      diagnostics.hidden += 1;
      continue;
    }

    resolvedCandidates.push({
      hitIndex: candidate.hitIndex,
      entryKey: candidate.pageId || candidate.id,
      id: candidate.id,
      slug: candidate.slug,
      commerceItemId: verification.itemId,
      verifiedVisible: true,
    });
  }

  // Duplicate Commerce itemId guard (D8): exclude all CMS entries claiming the same itemId.
  const entriesByCommerceItem = new Map<string, Set<string>>();
  for (const candidate of resolvedCandidates) {
    if (!candidate.commerceItemId) continue;
    let claims = entriesByCommerceItem.get(candidate.commerceItemId);
    if (!claims) {
      claims = new Set<string>();
      entriesByCommerceItem.set(candidate.commerceItemId, claims);
    }
    claims.add(candidate.entryKey);
  }

  const visibleHitIndices = new Set<number>();
  for (const candidate of resolvedCandidates) {
    const claims = entriesByCommerceItem.get(candidate.commerceItemId);
    if (claims && claims.size > 1) {
      diagnostics.validationRejected += 1;
      continue;
    }
    const activeCommerceIds = candidate.verifiedVisible
      ? new Set([candidate.commerceItemId])
      : new Set<string>();
    const visible = isSearchProductVisibleOnStorefront(
      {
        id: candidate.id,
        slug: candidate.slug,
        commerceItemId: candidate.commerceItemId,
      },
      {
        profile,
        catalogAvailable: candidate.verifiedVisible,
        activeCommerceIds,
        managedListable: demonstrations?.managed.price.listable === true,
        unmanagedListable: demonstrations?.unmanaged.price.listable === true,
      },
    );
    if (visible) {
      visibleHitIndices.add(candidate.hitIndex);
    } else {
      diagnostics.hidden += 1;
    }
  }

  options.onDiagnostics?.(diagnostics);

  const output: T[] = [];
  for (let index = 0; index < hits.length; index++) {
    const hit = hits[index];
    if (hit === null || typeof hit !== "object") continue;
    if (typeof hit.collection === "string" && !STOREFRONT_COLLECTION_SLUGS.has(hit.collection)) {
      continue;
    }
    if (hit.collection !== "products" || visibleHitIndices.has(index)) {
      output.push(hit);
    }
  }
  return output;
}

type LegacySlugResolver = (context: InstalledCatalogContext) => Promise<ReadonlySet<string>>;

export interface FilterPublicSearchApiOptions extends FilterSearchCandidatesOptions {}

export async function filterPublicSearchApiResponse(
  response: Response,
  context: InstalledCatalogContext,
  resolverOrOptions?: LegacySlugResolver | FilterPublicSearchApiOptions,
): Promise<Response> {
  if (!response.ok) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;
  let body: {
    success?: unknown;
    data?: {
      items?: Array<SearchHitCandidate>;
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
  if (!Array.isArray(items)) {
    return response;
  }

  const objectItems = items.filter(
    (item): item is SearchHitCandidate => item !== null && typeof item === "object",
  );
  const legacyResolver = typeof resolverOrOptions === "function" ? resolverOrOptions : undefined;
  const options = typeof resolverOrOptions === "object" && resolverOrOptions !== null
    ? resolverOrOptions
    : undefined;

  let filteredItems: SearchHitCandidate[];
  if (legacyResolver) {
    const hasProducts = objectItems.some((item) => item.collection === "products");
    const visibleSlugs = hasProducts
      ? await legacyResolver(context).catch(() => new Set<string>())
      : new Set<string>();
    filteredItems = filterStorefrontSearchHits(objectItems, visibleSlugs);
  } else {
    filteredItems = await filterStorefrontSearchCandidates(objectItems, context, options)
      .catch(() => filterStorefrontSearchHits(objectItems, new Set<string>()));
  }

  const hasNextCursor = typeof body.data?.nextCursor === "string" && body.data.nextCursor.length > 0;
  const hasTotal = typeof body.data?.total === "number";
  const hasFacets = Object.hasOwn(body.data ?? {}, "facets");
  const removedCount = items.length - filteredItems.length;
  const shouldStripTotal =
    hasTotal && (hasNextCursor || body.data?.hasMore === true || (body.data?.total as number) > items.length);

  if (
    removedCount === 0 &&
    !shouldStripTotal &&
    !hasFacets &&
    response.headers.get("cache-control") === PRIVATE_PAGE
  ) {
    return response;
  }

  const nextData: Record<string, unknown> = {
    ...body.data,
    items: filteredItems,
  };
  if (hasFacets) {
    delete nextData.facets;
  }
  if (shouldStripTotal) {
    delete nextData.total;
  } else if (hasTotal) {
    nextData.total = Math.max(0, (body.data!.total as number) - removedCount);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("cache-control", PRIVATE_PAGE);
  return Response.json(
    {
      ...body,
      data: nextData,
    },
    {
      status: response.status,
      headers,
    },
  );
}
