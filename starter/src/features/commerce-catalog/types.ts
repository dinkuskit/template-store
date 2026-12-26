import type { StorefrontAvailabilityResult } from "@dinkuskit/commerce";
import type { PublicPriceView } from "../store-shell/price.js";
import type { PublicCommerceImage } from "./media.js";

export const PUBLIC_FEED_CHANNELS = ["google-merchant", "meta-catalog"] as const;
export type PublicFeedChannel = (typeof PUBLIC_FEED_CHANNELS)[number];

type PublicCommerceAvailability = Pick<StorefrontAvailabilityResult, "status" | "sellable"> & {
  /** Optional expected ship date supplied by Commerce for a backorder. */
  shipBy?: string;
};

export interface PublicCommerceProduct {
  id: string;
  name: string;
  sku: string;
  gtin?: string;
  mpn?: string;
  brand?: string;
  /**
   * Present only when the public catalog payload included `feedChannels`.
   * Absence is not the same as an empty opt-in list.
   */
  feedChannels?: readonly PublicFeedChannel[];
  fulfillment?: "physical" | "digital";
  price: PublicPriceView;
  availability: PublicCommerceAvailability & Pick<StorefrontAvailabilityResult, "listable">;
  image: PublicCommerceImage | null;
  gallery: readonly PublicCommerceImage[];
  /** Server-projected variant members (e.g. sizes/colors); absent for simple items. */
  variants?: readonly PublicCommerceVariant[];
  /**
   * The entry id of the product page that sells it, which Commerce keeps
   * (template-no-commerce-box-20261029); absent before a publish check records one.
   */
  page?: string;
}

export interface PublicCommerceVariant {
  id: string;
  /** The member's own public Commerce SKU; older projections omit it. */
  sku?: string;
  /** Option label to value label, e.g. [["Size", "Small"]]. */
  selections: readonly (readonly [string, string])[];
  /** Original public identities for feeds. Older projections carry only the picker labels. */
  publicSelections?: readonly { optionId: string; optionLabel: string; valueId: string; valueLabel: string }[];
  unitMinor: string;
  priceText: string;
  /** Commerce says this member's price is its Sale price (commerce-sale-flag-20261124). */
  onSale?: true;
  availability: PublicCommerceAvailability;
  /** The member's own fulfillment as Commerce projects it; absent when Commerce sends none or an unknown value. */
  fulfillment?: "physical" | "digital";
}
