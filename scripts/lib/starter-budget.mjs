/**
 * How large a new store may be. A bigger archive is a slower first install and more for a merchant to look after, so a
 * store that outgrows this fails CI.
 *
 * To raise it, add a line to the end; never change one that is there. `why` says what the merchant gets for it, and the
 * pull request that adds the line needs a reviewer's comment that agrees.
 */
export const BUDGETS = Object.freeze([
  { fileCount: 200, unpackedBytes: 1_975_000, why: "The first archive of starter/ on its own, with about one percent to spare." },
  { fileCount: 200, unpackedBytes: 1_980_000, why: "Adds keyed homepage section blocks, query_card headings, and schema upgrade 010." },
  { fileCount: 200, unpackedBytes: 2_020_000, why: "Adds AcceptUI.js SAQ-A lightbox, D2-D4 frozen-offer/cancel controls, bound POST checks, and D12 409/503 error responses." },
  { fileCount: 200, unpackedBytes: 2_035_000, why: "Replaces full-catalog search scans with bounded candidate visibility checks, fail-closed filtering, and isolated sitemap enumeration." },
  { fileCount: 204, unpackedBytes: 2_053_000, why: "Preserves four public /merch/ SVGs for saved Query Cards alongside the local files EmDash requires inside the seed directory." },
  { fileCount: 212, unpackedBytes: 2_120_000, why: "Wires the Store Worker InventoryPool SQLite Durable Object, host hold adapter, and authenticated /_emdash/admin/inventory workbench." },
]);

/** What a new store was before starter/: the scaffold of commit 5dc3b45. */
export const BEFORE_THE_SPLIT = Object.freeze({ fileCount: 497, unpackedBytes: 5_136_080 });

/** The budget in force. Refuses a line without numbers or a reason. */
export function currentBudget(budgets = BUDGETS) {
  for (const { fileCount, unpackedBytes, why } of budgets) {
    if (!Number.isInteger(fileCount) || !Number.isInteger(unpackedBytes) || !(why?.trim().length >= 20)) {
      throw new Error("Every starter budget needs a fileCount, an unpackedBytes and a why that explains it.");
    }
  }
  return budgets.at(-1);
}

/** Why an archive of this size is over the budget, or nothing. */
export function overBudget({ fileCount, unpackedBytes }, budget = currentBudget()) {
  return Object.entries({ fileCount, unpackedBytes }).filter(([name, value]) => value > budget[name])
    .map(([name, value]) => `${name} is ${value}, over the budget of ${budget[name]} (scripts/lib/starter-budget.mjs)`);
}
