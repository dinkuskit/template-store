import { storeServices } from "../store-host/services.js";

/**
 * Shopper-facing checkout wording. Every storefront page reads the same
 * installed checkout admission the cart uses, so the banner, homepage copy and
 * product notices never claim checkout is off when the cart can check out.
 */
export interface StoreDemoNoticeInput {
  profile: string;
  isDemoStore: boolean;
  isDemo?: boolean;
  proofMode?: boolean;
  testMode?: boolean;
}

/**
 * True only in demo, proof, or explicit test-mode storefronts.
 * Ordinary merchant shipping storefronts stay white-label and omit demo and
 * test-checkout banners.
 */
export function showsDemoStoreNotice({
  profile,
  isDemoStore,
  isDemo = false,
  proofMode = false,
  testMode = false,
}: StoreDemoNoticeInput): boolean {
  return isDemoStore || profile === "proof" || isDemo || proofMode || testMode;
}

export function isDemoStoreNoticeEnabled(
  profile: string,
  locals: unknown,
  env: Record<string, unknown> = process.env,
): boolean {
  const { isDemoStore } = storeServices.resolve(locals);
  const proofMode = env.DINKUS_PROOF_MODE === "1" || env.DINKUS_LOCAL_PROOF === "1";
  const isDemo = env.DINKUS_STOREFRONT_PROFILE === "proof";
  const testMode = env.DINKUS_TEST_MODE === "1";
  return showsDemoStoreNotice({ profile, isDemoStore, isDemo, proofMode, testMode });
}

export function storeBannerText(checkoutAvailable: boolean): string {
  return checkoutAvailable
    ? "Test checkout is available. No live purchases."
    : "Demo / Test Store — Purchases and checkout are unavailable.";
}

export type CatalogGuidanceState = "unavailable" | "empty" | "ready";

export function catalogGuidanceCopy(
  state: CatalogGuidanceState,
  checkoutAvailable: boolean,
  demoNotice = false,
): { heading: string; detail: string } {
  if (state === "unavailable") {
    return {
      heading: "The catalog is unavailable right now.",
      detail: "Products are not shown until the connected store can be reached.",
    };
  }
  if (state === "empty") {
    return {
      heading: "No products are listed yet.",
      detail: "Products appear here after they are published with a Regular price.",
    };
  }
  return {
    heading: "Browse the current catalog.",
    detail: checkoutAvailable
      ? demoNotice
        ? "Eligible products can be added to your cart and checked out with test payments."
        : "Eligible products can be added to your cart and checked out."
      : "Eligible products can be added to your cart. Checkout is unavailable, so no purchase will be completed.",
  };
}

/** The catalog footnote, or null when checkout works and nothing needs saying. */
export function catalogNoticeText(input: {
  unavailable: boolean;
  productCount: number;
  checkoutAvailable: boolean;
}): string | null {
  if (input.checkoutAvailable) return null;
  return input.unavailable || input.productCount === 0
    ? "Checkout is unavailable."
    : "Product browsing is available. Checkout is not available yet.";
}

/** Variant stock is shown by the picker and Add button, not a static product notice. */
export function linkedProductPurchaseNotice(input: {
  offersCart: boolean;
  checkoutAvailable: boolean;
  hasVariants: boolean;
  sellable: boolean;
}): string | null {
  if (!input.checkoutAvailable) return "Checkout is unavailable right now, so this product can't be bought.";
  if (input.offersCart && (input.hasVariants || input.sellable)) return null;
  return "This product can't be bought right now.";
}
