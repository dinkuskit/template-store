import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  EmDashStorageError,
  OptionsRepository,
  handleMediaDelete,
  handleMediaGet,
  type Storage,
} from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { applySeed } from "emdash/seed";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMDASH_PLAYGROUND_DEFAULT_ASSETS,
  PLAYGROUND_DEMO_MEDIA_ASSETS,
  createPlaygroundStorage,
  type AssetsFetcher,
} from "../../apps/playground/src/features/playground/playground-storage.js";
import {
  ensurePlaygroundDemoCatalog,
  PLAYGROUND_COMMERCE_ID,
  PLAYGROUND_SEED_MARKER_OPTION,
} from "../../apps/playground/src/features/playground/demo-commerce-seed.js";
import {
  ensurePlaygroundMediaAssets,
  playgroundMediaForDemoProduct,
} from "../../apps/playground/src/features/playground/media-seed.js";
import { DEMO_PRODUCTS } from "../../starter/src/features/demo-catalog/demo-seed-policy.js";

const fromAstro = createRequire(createRequire(import.meta.url).resolve("astro/package.json"));
const sharp = fromAstro("sharp") as (input: Buffer) => {
  metadata(): Promise<{ format?: string; width?: number; height?: number }>;
};

const MAX_WEBP_BYTES = 150 * 1024;

function mockAssets(handler?: (url: string, method: string) => Response | Promise<Response>): AssetsFetcher {
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input, init);
      const method = (init?.method ?? request.method ?? "GET").toUpperCase();
      if (handler) return handler(request.url, method);
      return new Response("Not Found", { status: 404 });
    },
  };
}

describe("Playground ASSETS-backed closed-manifest StorageAdapter", () => {
  it("satisfies EmDash Storage interface and serves all 7 default JPEGs and 13 demo WebPs with manifest-enforced Content-Type", async () => {
    const fetchedUrls: string[] = [];
    const assets = mockAssets((url, method) => {
      fetchedUrls.push(`${method} ${url}`);
      const pathname = new URL(url).pathname;
      if (pathname.startsWith("/playground-media/")) {
        const key = pathname.slice("/playground-media/".length);
        const def = EMDASH_PLAYGROUND_DEFAULT_ASSETS.find((entry) => entry.storageKey === key);
        if (!def) return new Response("Missing", { status: 404 });
        const payload = new Uint8Array(def.size);
        // Intentionally spoof Content-Type to verify the adapter overrides it from the manifest.
        return new Response(method === "HEAD" ? null : payload, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (pathname.startsWith("/playground-demo-media/")) {
        const key = pathname.slice("/playground-demo-media/".length);
        const demo = PLAYGROUND_DEMO_MEDIA_ASSETS.find((entry) => entry.storageKey === key);
        if (!demo) return new Response("Missing", { status: 404 });
        const diskBytes = readFileSync(resolve("apps/playground/public", demo.assetPath.slice(1)));
        // Intentionally spoof Content-Type to verify the adapter enforces manifest MIME.
        return new Response(method === "HEAD" ? null : diskBytes, {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }
      return new Response("Forbidden", { status: 200, headers: { "content-type": "text/plain" } });
    });

    const storage: Storage = createPlaygroundStorage({ assets });

    for (const def of EMDASH_PLAYGROUND_DEFAULT_ASSETS) {
      expect(await storage.exists(def.storageKey)).toBe(true);
      expect(storage.getPublicUrl(def.storageKey)).toBe(`/_emdash/api/media/file/${def.storageKey}`);
      const downloaded = await storage.download(def.storageKey);
      expect(downloaded.contentType).toBe("image/jpeg");
      expect(downloaded.size).toBe(def.size);
      const bytes = new Uint8Array(await new Response(downloaded.body).arrayBuffer());
      expect(bytes.byteLength).toBe(def.size);
    }

    for (const demo of PLAYGROUND_DEMO_MEDIA_ASSETS) {
      expect(await storage.exists(demo.storageKey)).toBe(true);
      expect(storage.getPublicUrl(demo.storageKey)).toBe(`/_emdash/api/media/file/${demo.storageKey}`);
      const downloaded = await storage.download(demo.storageKey);
      expect(downloaded.contentType).toBe("image/webp");
      expect(downloaded.size).toBe(demo.size);
      const bytes = new Uint8Array(await new Response(downloaded.body).arrayBuffer());
      expect(bytes.byteLength).toBe(demo.size);
    }

    expect(fetchedUrls.length).toBe((EMDASH_PLAYGROUND_DEFAULT_ASSETS.length + PLAYGROUND_DEMO_MEDIA_ASSETS.length) * 2);
  });

  it("composes defaultStorage for EmDash's 7 default JPEGs while keeping DinkusKit keys strictly closed", async () => {
    const delegatedDownloads: string[] = [];
    const defaultStorage: Pick<Storage, "download" | "exists"> = {
      async download(key: string) {
        delegatedDownloads.push(key);
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.close();
            },
          }),
          contentType: "application/octet-stream",
          size: 999,
        };
      },
      async exists(key: string) {
        return EMDASH_PLAYGROUND_DEFAULT_ASSETS.some((entry) => entry.storageKey === key);
      },
    };

    const storage = createPlaygroundStorage({
      assets: mockAssets((url) => {
        const key = new URL(url).pathname.split("/").pop()!;
        const demo = PLAYGROUND_DEMO_MEDIA_ASSETS.find((entry) => entry.storageKey === key);
        if (!demo) return new Response("Not Found", { status: 404 });
        return new Response(new Uint8Array(demo.size), { status: 200 });
      }),
      defaultStorage,
    });

    const firstDefault = EMDASH_PLAYGROUND_DEFAULT_ASSETS[0]!;
    const downloadedDefault = await storage.download(firstDefault.storageKey);
    expect(delegatedDownloads).toEqual([firstDefault.storageKey]);
    expect(downloadedDefault.contentType).toBe("image/jpeg");
    expect(downloadedDefault.size).toBe(firstDefault.size);
    await downloadedDefault.body.cancel();

    const firstDemo = PLAYGROUND_DEMO_MEDIA_ASSETS[0]!;
    await (await storage.download(firstDemo.storageKey)).body.cancel();
    expect(delegatedDownloads).toEqual([firstDefault.storageKey]);
  });

  it("refuses unknown, traversal, encoded, and unapproved bundled asset keys without calling ASSETS.fetch", async () => {
    const fetchSpy = vi.fn(async () => new Response("should not leak", { status: 200 }));
    const storage = createPlaygroundStorage({ assets: { fetch: fetchSpy } });

    const forbiddenKeys = [
      "",
      "unknown.webp",
      "../dinkus-demo-shirt-v1.webp",
      "..\\dinkus-demo-shirt-v1.webp",
      "playground-demo-media/dinkus-demo-shirt-v1.webp",
      "/playground-demo-media/dinkus-demo-shirt-v1.webp",
      "dinkus-demo-shirt-v1%2Ewebp",
      "playground-media/playground-v1-building-long-term.jpg",
      "%2e%2e/playground-practice-label.pdf",
      "playground-practice-label.pdf",
      "images/products/shirt.svg",
      "shirt.svg",
      "merch/tee.svg",
      "dinkus-demo-shirt-v1.webp?download=1",
      "dinkus-demo-shirt-v1.webp#frag",
      "index.html",
    ];

    for (const key of forbiddenKeys) {
      expect(await storage.exists(key)).toBe(false);
      expect(() => storage.getPublicUrl(key)).toThrow(EmDashStorageError);
      try {
        storage.getPublicUrl(key);
      } catch (err) {
        expect((err as EmDashStorageError).code).toBe("NOT_FOUND");
      }
      await expect(storage.download(key)).rejects.toMatchObject({
        name: "EmDashStorageError",
        code: "NOT_FOUND",
      });
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects upload, delete, list, and getSignedUploadUrl with NOT_SUPPORTED", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
    const storage = createPlaygroundStorage({ assets: { fetch: fetchSpy } });

    await expect(
      storage.upload({
        key: "dinkus-demo-shirt-v1.webp",
        body: new Uint8Array([1, 2, 3]),
        contentType: "image/webp",
      }),
    ).rejects.toMatchObject({ code: "NOT_SUPPORTED" });

    await expect(storage.delete("dinkus-demo-shirt-v1.webp")).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });

    await expect(storage.list()).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });

    await expect(
      storage.getSignedUploadUrl({
        key: "new-upload.webp",
        contentType: "image/webp",
      }),
    ).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("verifies generated WebP assets under apps/playground/public match manifest metadata and stay under 150 KB", async () => {
    expect(PLAYGROUND_DEMO_MEDIA_ASSETS).toHaveLength(13);
    const defaultKeys = new Set(EMDASH_PLAYGROUND_DEFAULT_ASSETS.map((a) => a.storageKey));
    const defaultIds = new Set(EMDASH_PLAYGROUND_DEFAULT_ASSETS.map((a) => a.id));

    for (const asset of PLAYGROUND_DEMO_MEDIA_ASSETS) {
      expect(defaultKeys.has(asset.storageKey)).toBe(false);
      expect(defaultIds.has(asset.id)).toBe(false);

      const filePath = resolve("apps/playground/public", asset.assetPath.slice(1));
      expect(existsSync(filePath)).toBe(true);
      const buffer = readFileSync(filePath);
      expect(buffer.byteLength).toBeLessThan(MAX_WEBP_BYTES);
      expect(buffer.byteLength).toBe(asset.size);
      expect(createHash("sha256").update(buffer).digest("hex")).toBe(asset.sha256);

      const meta = await sharp(buffer).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.width).toBe(asset.width);
      expect(meta.height).toBe(asset.height);
    }

    for (const product of DEMO_PRODUCTS) {
      const matched = playgroundMediaForDemoProduct(product);
      expect(matched.group).toBe("demo");
    }
  });
});

describe("Playground Media Library seeding, handleMediaDelete compatibility, and visitor edit preservation", () => {
  let db: Kysely<never>;

  beforeEach(async () => {
    db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
    await runMigrations(db as never);
    const seed = JSON.parse(readFileSync(resolve("starter/seed/seed.json"), "utf8"));
    await applySeed(db as never, seed, { includeContent: false, onConflict: "skip", skipMediaDownload: true });
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("rejects seeding if EmDash media table schema misses required columns", async () => {
    const bareDb = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
    try {
      await expect(ensurePlaygroundMediaAssets(bareDb)).rejects.toThrow(/media table/i);
    } finally {
      await bareDb.destroy();
    }
  });

  it("handles handleMediaDelete gracefully without 500 when storage.delete throws NOT_SUPPORTED", async () => {
    await ensurePlaygroundMediaAssets(db);
    const target = PLAYGROUND_DEMO_MEDIA_ASSETS[0]!;
    const before = await handleMediaGet(db as never, target.id);
    expect(before.success).toBe(true);
    if (before.success) {
      expect(before.data.item.storageKey).toBe(target.storageKey);
      expect(before.data.item.mimeType).toBe("image/webp");
      expect(before.data.item.status).toBe("ready");
    }

    const storage = createPlaygroundStorage({ assets: mockAssets() });
    const deleted = await handleMediaDelete(db as never, target.id, storage);
    expect(deleted).toEqual({
      success: true,
      data: {
        deleted: true,
        storageKey: target.storageKey,
        mimeType: "image/webp",
        storageDeleted: false,
      },
    });
    const after = await handleMediaGet(db as never, target.id);
    expect(after.success).toBe(false);
  });

  it("bypasses storage.upload, recovers from interrupted op:media, and preserves visitor deletions/unlinks/reassignments", async () => {
    const uploadSpy = vi.fn(async () => {
      throw new EmDashStorageError("Uploads disabled", "NOT_SUPPORTED");
    });
    const linkedMedia = new Map<string, string | null>();
    const createdBySku = new Map<string, string>();
    let failMediaCount = 0;
    let failGetCount = 0;

    const runtime = {
      db,
      storage: {
        ...createPlaygroundStorage({ assets: mockAssets() }),
        upload: uploadSpy,
      },
      getPluginRouteMeta: () => ({ public: false }),
      async handlePluginApiRoute(_pluginId: string, _method: string, path: string, request: Request) {
        const body = (await request.json()) as Record<string, unknown>;
        if (path === "admin") {
          return { success: true, data: { blocks: [{ type: "context", text: "Connected to DinkusKit.com, store playground." }] } };
        }
        if (path === "catalog") {
          if (body.op === "list") {
            return {
              success: true,
              data: {
                products: [...createdBySku.entries()].map(([sku, catalogItemId]) => ({ catalogItemId, sku })),
              },
            };
          }
          if (body.op === "create") {
            const sku = String(body.sku);
            const catalogItemId = `item_${sku}`;
            createdBySku.set(sku.toUpperCase(), catalogItemId);
            linkedMedia.set(catalogItemId, null);
            return { success: true, data: { catalogItemId } };
          }
          if (body.op === "option") {
            return {
              success: true,
              data: {
                product: {
                  revision: Number(body.expectedRevision ?? 0) + 1,
                  members: DEMO_PRODUCTS.find((p) => p.variant)?.variant?.members.map((m) => ({
                    catalogItemId: `item_${m.sku}`,
                    selections: Object.entries(m.selections).map(([optionId, valueId]) => ({ optionId, valueId })),
                  })) ?? [],
                },
              },
            };
          }
          if (body.op === "prices") return { success: true, data: { saved: true } };
          if (body.op === "get") {
            if (failGetCount === 0) {
              failGetCount += 1;
              return { success: false, error: { code: "TRANSIENT", message: "simulated recovery read failure" } };
            }
            const id = String(body.catalogItemId);
            const imageId = linkedMedia.get(id) ?? null;
            return {
              success: true,
              data: {
                product: { id },
                media: { catalogItemId: id, image: imageId ? { mediaId: imageId } : null, gallery: [] },
              },
            };
          }
          if (body.op === "media") {
            if (failMediaCount === 0) {
              failMediaCount += 1;
              return { success: false, error: { code: "TRANSIENT", message: "simulated media link failure" } };
            }
            const id = String(body.catalogItemId);
            linkedMedia.set(id, typeof body.image === "string" ? body.image : null);
            return { success: true, data: { changed: true } };
          }
        }
        if (path === "catalog-items/set-on-sale") return { success: true, data: { changed: true } };
        return { success: false, error: { code: "NOT_FOUND", message: path } };
      },
    };

    // First attempt fails during op:"media" -> completion marker MUST NOT commit.
    await expect(
      ensurePlaygroundDemoCatalog(db as never, {
        runtime,
        origin: "https://playground.dinkuskit.com",
      }),
    ).rejects.toThrow(/simulated media link failure/);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(await new OptionsRepository(db as never).get(PLAYGROUND_SEED_MARKER_OPTION)).toBeNull();

    // Recovery attempt fails during op:"get" -> MUST propagate and NOT commit the completion marker.
    await expect(
      ensurePlaygroundDemoCatalog(db as never, {
        runtime,
        origin: "https://playground.dinkuskit.com",
      }),
    ).rejects.toThrow(/simulated recovery read failure/);
    expect(await new OptionsRepository(db as never).get(PLAYGROUND_SEED_MARKER_OPTION)).toBeNull();

    // Next retry heals all Commerce op:"media" links and commits the completion marker.
    const retried = await ensurePlaygroundDemoCatalog(db as never, {
      runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(retried.connected).toBe(true);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(await new OptionsRepository(db as never).get(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: 1,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });

    for (const product of DEMO_PRODUCTS) {
      const expectedMedia = playgroundMediaForDemoProduct(product);
      const itemId = `item_${product.sku}`;
      expect(linkedMedia.get(itemId)).toBe(expectedMedia.id);
    }

    // Visitor unlinks shirt image, reassigns cap image, and deletes mug media row.
    const shirtMedia = playgroundMediaForDemoProduct(DEMO_PRODUCTS[0]!);
    const capMedia = playgroundMediaForDemoProduct(DEMO_PRODUCTS[1]!);
    const mugMedia = playgroundMediaForDemoProduct(DEMO_PRODUCTS[2]!);
    linkedMedia.set(`item_${DEMO_PRODUCTS[0]!.sku}`, null);
    linkedMedia.set(`item_${DEMO_PRODUCTS[1]!.sku}`, shirtMedia.id);
    await handleMediaDelete(db as never, mugMedia.id, createPlaygroundStorage({ assets: mockAssets() }));

    // Re-running seeding (isolate restart / repeat request) MUST NOT restore deleted media or unlinked/reassigned links.
    await ensurePlaygroundDemoCatalog(db as never, {
      runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(linkedMedia.get(`item_${DEMO_PRODUCTS[0]!.sku}`)).toBeNull();
    expect(linkedMedia.get(`item_${DEMO_PRODUCTS[1]!.sku}`)).toBe(shirtMedia.id);
    expect((await handleMediaGet(db as never, mugMedia.id)).success).toBe(false);
    expect((await handleMediaGet(db as never, capMedia.id)).success).toBe(true);
  });
});
