import { expect, it, vi } from "vitest";

const readReferences = vi.hoisted(() => vi.fn());
vi.mock("emdash", () => ({ getEmDashReferences: readReferences }));

import { hydrateProductCollectionMembership } from "../../src/features/store-shell/product-routes.js";

it("follows a reference cursor even when no public categories resolved on the first page", async () => {
  const product = { id: "camp-mug", data: { title: "Camp mug" } };
  readReferences.mockReset()
    .mockResolvedValueOnce({ entries: [], nextCursor: "next" })
    .mockResolvedValueOnce({ entries: [{ id: "camp-kitchen" }] });

  expect(await hydrateProductCollectionMembership([product])).toEqual([
    { ...product, data: { ...product.data, categories: ["camp-kitchen"] } },
  ]);
  expect(readReferences.mock.calls).toEqual([
    ["products", "camp-mug", "categories", { cursor: undefined }],
    ["products", "camp-mug", "categories", { cursor: "next" }],
  ]);
});

it("does not repeat a category or follow the same cursor twice", async () => {
  readReferences.mockReset()
    .mockResolvedValueOnce({ entries: [{ id: "camp-kitchen" }], nextCursor: "next" })
    .mockResolvedValueOnce({ entries: [{ id: "camp-kitchen" }], nextCursor: "next" });

  const [product] = await hydrateProductCollectionMembership([{ id: "camp-mug", data: {} }]);
  expect(product?.data).toEqual({ categories: ["camp-kitchen"] });
  expect(readReferences).toHaveBeenCalledTimes(2);
});
