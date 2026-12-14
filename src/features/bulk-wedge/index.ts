/**
 * Bulk and repeat-order storefront pieces: the volume pricing ladder, the lot's certificate of analysis beside
 * the Buy button, the cart's free-shipping progress bar, and Order it again on the order lookup page. This entry
 * is pure and browser-safe; the Astro components are in `ui.ts` and the cart write in `reorder-server.ts`.
 */
export { readBulkWedgeConfig } from "./config.js";
export type { BulkWedgeConfig } from "./config.js";
export { COA_MAX_RECORDS, coaBadgeView, coaEntryIndexFor, readCoaRecords } from "./coa.js";
export type { CoaBadgeEntry, CoaBadgeView, CoaRecord } from "./coa.js";
export { freeShippingProgressView } from "./free-shipping.js";
export type { FreeShippingProgressView } from "./free-shipping.js";
export { isPdfLink, safeStoreLink } from "./links.js";
export { REORDER_TEXT, reorderAddableLines, reorderCartLines, reorderView } from "./reorder.js";
export type { ReorderLineView, ReorderSnapshot, ReorderSourceLine, ReorderView } from "./reorder.js";
export { VOLUME_LADDER_MAX_TIERS, parseMeasureLabel, volumeLadderView, wholesaleQuoteView } from "./volume-ladder.js";
export type { ParsedMeasure, VolumeLadderMember, VolumeLadderTier, VolumeLadderView, WholesaleQuoteView } from "./volume-ladder.js";
