import { readCommerceCatalogSnapshots } from "../commerce-catalog/index.js";
import { changeServerCart, type ServerCartContext } from "../guest-cart/server-cart.js";
import { reorderAddableLines, reorderCartLines, reorderView, REORDER_TEXT, type ReorderSnapshot, type ReorderSourceLine, type ReorderView } from "./reorder.js";

/**
 * The server half of Order it again. The lines always come from the order Commerce just returned for the
 * buyer's order number and email, never from the browser, and each one is checked against Commerce's catalog
 * before the cart is written. Commerce's cart still decides what it accepts.
 */

export type ReorderCartOutcome =
  | Readonly<{ ok: true; units: number }>
  | Readonly<{ ok: false; message: string }>;

async function readSnapshots(
  ctx: Pick<ServerCartContext, "locals" | "request">,
  source: readonly ReorderSourceLine[],
): Promise<readonly ReorderSnapshot[] | null> {
  const ids = [...new Set(source.map((line) => line.catalogItemId))];
  if (!ids.length) return [];
  try {
    return await readCommerceCatalogSnapshots(ids, { runtime: ctx.locals.emdash as never, request: ctx.request });
  } catch {
    return null;
  }
}

/** The preview the order page shows: each line beside today's price and stock. */
export async function loadReorderView(
  ctx: Pick<ServerCartContext, "locals" | "request">,
  source: readonly ReorderSourceLine[],
): Promise<ReorderView> {
  return reorderView(source, await readSnapshots(ctx, source));
}

/** Add every line that can be bought today to the shopper's cart, in one cart write. */
export async function addReorderToCart(
  ctx: ServerCartContext,
  source: readonly ReorderSourceLine[],
): Promise<ReorderCartOutcome> {
  const snapshots = await readSnapshots(ctx, source);
  const added = reorderAddableLines(source, snapshots);
  if (!added.length) return { ok: false, message: reorderView(source, snapshots).note ?? REORDER_TEXT.NOTHING };
  const result = await changeServerCart(ctx, (lines) => reorderCartLines(lines, added));
  return result.ok
    ? { ok: true, units: added.reduce((sum, line) => sum + line.quantity, 0) }
    : { ok: false, message: result.error.message };
}
