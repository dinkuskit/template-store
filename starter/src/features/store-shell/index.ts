export const STORE_TITLE = "DinkusKit Store Starter";
export const STORE_DESCRIPTION =
  "A neutral storefront for EmDash and Commerce.";
export function resolveStoreBrandTitle(
  siteSettings?: { title?: string | null } | null,
): string {
  return siteSettings?.title?.trim() || STORE_TITLE;
}
/** The store name from EmDash Site Settings, or the starter fallback when none is set. */
export async function loadStoreSiteTitle(): Promise<string> {
  const { getSiteSettings } = await import("emdash");
  return resolveStoreBrandTitle(await getSiteSettings().catch(() => null));
}
export {
  formatUsdMinor,
  presentStorefrontPrice,
  storefrontPriceSemantics,
  type PublicPriceView,
  type StorefrontPriceSemantics,
} from "./price.js";
export {
  STOREFRONT_PROFILE_PROOF,
  STOREFRONT_PROFILE_SHIPPING,
  isProofStorefrontProfile,
  readStorefrontProfile,
  type StorefrontProfile,
} from "./profile.js";
export {
  demonstrationsPath,
  isDemonstrationsPath,
  provideDemonstrations,
  readDemonstrations,
  type StoreDemonstrations,
} from "./demonstrations.js";
export {
  loadStorefrontRouteContext,
  type StorefrontRouteContext,
} from "./storefront-route.js";
export {
  buildMerchCollections,
  publicMerchCollections,
  categoryAnchor,
  categoryPath,
  collectionPath,
  productPath,
  type MerchCollection,
  type MerchRecord,
} from "./merch-catalog.js";
export {
  MAIN_MENU_NAME,
  FOOTER_SHOP_MENU_NAME,
  FOOTER_POLICIES_MENU_NAME,
  THEME_COOKIE_NAME,
  PRESET_COOKIE_NAME,
  STORE_THEMES,
  STORE_PRESETS,
  POLICY_SUPPORT_SECTION_SLUG,
  FALLBACK_FOOTER_SHOP_LINKS,
  FALLBACK_FOOTER_POLICIES_LINKS,
  isStoreThemeMode,
  isStorePresetName,
  isCurrentMenuItem,
  type StoreMenuItem,
  type StoreThemeMode,
  type StorePresetName,
} from "./store-menu.js";
export {
  STOREFRONT_SEARCHABLE_COLLECTIONS,
  ensureStorefrontSearchSupport,
} from "./search-upgrade.js";
export { ensureStorefrontCategoryProducts, ensureStorefrontPageAddresses, ensureStorefrontProductFields, removeStorefrontCommerceBox } from "./product-schema-upgrade.js";
export {
  INTERIM_SEARCH_LIMIT,
  INTERIM_SUGGEST_LIMIT,
  OPTION_A_BATCH_TIMEOUT_MS,
  OPTION_A_CALL_TIMEOUT_MS,
  OPTION_A_CONCURRENCY,
  clampPublicSearchLimit,
  createOptionACommerceVerifier,
  filterPublicSearchApiResponse,
  filterStorefrontSearchCandidates,
  filterStorefrontSearchHits,
  isSearchProductVisibleOnStorefront,
  renderHighlightedSnippetParts,
  type CommercePageVerification,
  type CommerceVisibilityVerifier,
  type FilterPublicSearchApiOptions,
  type FilterSearchCandidatesOptions,
  type HighlightedSnippetPart,
  type OptionAVerifierOptions,
  type SearchCandidateLoaders,
  type SearchHitCandidate,
  type SearchProductVisibilityOptions,
  type SearchVisibilityDiagnostics,
} from "./search-visibility.js";
export { filterPublicSitemapResponse, isProductSitemapPath } from "./sitemap-visibility.js";
