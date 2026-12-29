// Keep a normal search at one ranked read. When an entire page is filtered
// out, one look-ahead avoids a false empty result for nearby matches when
// enabled. For a longer run of off-shop matches (or when look-ahead is disabled),
// leave EmDash's cursor available to the shopper.
type RankedPage<T> = { items: T[]; nextCursor?: string };

export async function readStorefrontSearchPage<T>(
  readRankedPage: (cursor?: string) => Promise<RankedPage<T>>,
  keepStorefrontHits: (hits: T[]) => Promise<T[]>,
  startCursor?: string,
  options?: Readonly<{ lookAhead?: boolean }>,
): Promise<RankedPage<T>> {
  const read = async (cursor?: string): Promise<RankedPage<T>> => {
    const page = await readRankedPage(cursor);
    return {
      items: await keepStorefrontHits(page.items),
      nextCursor: page.nextCursor === cursor ? undefined : page.nextCursor,
    };
  };
  const first = await read(startCursor);
  if (options?.lookAhead === false) return first;
  return first.items.length || !first.nextCursor ? first : read(first.nextCursor);
}
