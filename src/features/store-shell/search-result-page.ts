// Keep a normal search at one ranked read. When an entire page is filtered
// out, one look-ahead avoids a false empty result for nearby matches. For a
// longer run of off-shop matches, leave EmDash's cursor available to the shopper.
type RankedPage<T> = { items: T[]; nextCursor?: string };

export async function readStorefrontSearchPage<T>(
  readRankedPage: (cursor?: string) => Promise<RankedPage<T>>,
  keepStorefrontHits: (hits: T[]) => Promise<T[]>,
  startCursor?: string,
): Promise<RankedPage<T>> {
  const read = async (cursor?: string): Promise<RankedPage<T>> => {
    const page = await readRankedPage(cursor);
    return {
      items: await keepStorefrontHits(page.items),
      nextCursor: page.nextCursor === cursor ? undefined : page.nextCursor,
    };
  };
  const first = await read(startCursor);
  return first.items.length || !first.nextCursor ? first : read(first.nextCursor);
}
