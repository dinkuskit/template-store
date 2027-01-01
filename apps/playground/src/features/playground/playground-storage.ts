import { EmDashStorageError, type DownloadOptions, type DownloadResult, type Storage } from "emdash";
import rawManifest from "./media-manifest.json" with { type: "json" };

export interface AssetsFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface PlaygroundDefaultAsset {
  readonly id: string;
  readonly storageKey: string;
  readonly filename: string;
  readonly assetPath: string;
  readonly contentType: "image/jpeg";
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
}

export interface PlaygroundDemoMediaAsset {
  readonly id: string;
  readonly group: "demo" | "merch";
  readonly kind: string;
  readonly storageKey: string;
  readonly filename: string;
  readonly assetPath: string;
  readonly contentType: "image/webp";
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
  readonly source: string;
  readonly sha256: string;
}

export type PlaygroundManifestAsset = PlaygroundDefaultAsset | PlaygroundDemoMediaAsset;

/**
 * EmDash 1.8.0's built-in PlaygroundAssetsStorage assets. Listed explicitly
 * in the closed manifest because `@emdash-cms/cloudflare` does not publicly
 * export `PLAYGROUND_MEDIA_ASSETS` or `PlaygroundAssetsStorage`.
 */
export const EMDASH_PLAYGROUND_DEFAULT_ASSETS: readonly PlaygroundDefaultAsset[] = Object.freeze([
  {
    id: "01M1A5H7P30125M3W71HJ7XC2F",
    storageKey: "playground-v1-building-long-term.jpg",
    filename: "building-long-term.jpg",
    assetPath: "/playground-media/playground-v1-building-long-term.jpg",
    contentType: "image/jpeg",
    size: 153471,
    width: 1200,
    height: 800,
    alt: "Code on a monitor in a dark room",
  },
  {
    id: "01M1A5H7P5ENTD9V05G0PZX6CZ",
    storageKey: "playground-v1-case-for-static.jpg",
    filename: "case-for-static.jpg",
    assetPath: "/playground-media/playground-v1-case-for-static.jpg",
    contentType: "image/jpeg",
    size: 114942,
    width: 1200,
    height: 800,
    alt: "Laptop and coffee on a wooden table",
  },
  {
    id: "01M1A5H7P589NPKC1G1KXMWCZW",
    storageKey: "playground-v1-learning-in-public.jpg",
    filename: "learning-in-public.jpg",
    assetPath: "/playground-media/playground-v1-learning-in-public.jpg",
    contentType: "image/jpeg",
    size: 241878,
    width: 1200,
    height: 800,
    alt: "Notebook and pen on a desk",
  },
  {
    id: "01M1A5H7P56RDVDAYQBZHE98P5",
    storageKey: "playground-v1-small-tools.jpg",
    filename: "small-tools.jpg",
    assetPath: "/playground-media/playground-v1-small-tools.jpg",
    contentType: "image/jpeg",
    size: 204912,
    width: 1200,
    height: 800,
    alt: "Wrenches and hand tools hanging on a workshop wall",
  },
  {
    id: "01M1A5H7P55HBXRAMRKYJ170FS",
    storageKey: "playground-v1-designing-with-constraints.jpg",
    filename: "designing-with-constraints.jpg",
    assetPath: "/playground-media/playground-v1-designing-with-constraints.jpg",
    contentType: "image/jpeg",
    size: 55811,
    width: 1200,
    height: 800,
    alt: "Pencils and design tools on a desk",
  },
  {
    id: "01M1A5H7P573FR41Y0MGQNZTW3",
    storageKey: "playground-v1-weekend-side-project.jpg",
    filename: "weekend-side-project.jpg",
    assetPath: "/playground-media/playground-v1-weekend-side-project.jpg",
    contentType: "image/jpeg",
    size: 123495,
    width: 1200,
    height: 800,
    alt: "Code on a screen with a dark theme",
  },
  {
    id: "01M1A5H7P50MKJJ39ZGZH0K78M",
    storageKey: "playground-v1-notes-on-simplicity.jpg",
    filename: "notes-on-simplicity.jpg",
    assetPath: "/playground-media/playground-v1-notes-on-simplicity.jpg",
    contentType: "image/jpeg",
    size: 147485,
    width: 1200,
    height: 800,
    alt: "Geometric pattern carved into white paper",
  },
]);

export const PLAYGROUND_DEMO_MEDIA_ASSETS: readonly PlaygroundDemoMediaAsset[] = Object.freeze(
  rawManifest as PlaygroundDemoMediaAsset[],
);

const PLAYGROUND_ASSETS_ORIGIN = "http://localhost";
const SAFE_STORAGE_KEY = /^[A-Za-z0-9._-]+$/u;

const DEFAULT_KEYS = new Set(EMDASH_PLAYGROUND_DEFAULT_ASSETS.map((asset) => asset.storageKey));
const MANIFEST_BY_KEY = new Map<string, PlaygroundManifestAsset>();
for (const asset of [...EMDASH_PLAYGROUND_DEFAULT_ASSETS, ...PLAYGROUND_DEMO_MEDIA_ASSETS]) {
  if (!SAFE_STORAGE_KEY.test(asset.storageKey) || !asset.assetPath.startsWith("/")) {
    throw new Error(`Invalid playground manifest entry: ${asset.storageKey}`);
  }
  if (MANIFEST_BY_KEY.has(asset.storageKey)) {
    throw new Error(`Duplicate playground manifest storageKey: ${asset.storageKey}`);
  }
  MANIFEST_BY_KEY.set(asset.storageKey, asset);
}

export const PLAYGROUND_MANIFEST_KEYS: readonly string[] = Object.freeze([...MANIFEST_BY_KEY.keys()]);

function notFound(key: string): EmDashStorageError {
  return new EmDashStorageError(`File not found: ${key}`, "NOT_FOUND");
}

function unsupported(message: string): EmDashStorageError {
  return new EmDashStorageError(message, "NOT_SUPPORTED");
}

function resolveManifestAsset(key: string): PlaygroundManifestAsset | null {
  if (typeof key !== "string" || !SAFE_STORAGE_KEY.test(key)) {
    return null;
  }
  return MANIFEST_BY_KEY.get(key) ?? null;
}

export interface CreatePlaygroundStorageOptions {
  assets: AssetsFetcher;
  /** Optional EmDash PlaygroundAssetsStorage instance for delegating the 7 default JPEGs. */
  defaultStorage?: Pick<Storage, "download" | "exists">;
}

/**
 * Closed-manifest, read-only `Storage` adapter backed by Cloudflare Workers `ASSETS`.
 *
 * - Exact-match lookup only: unknown, traversal, encoded, and unapproved bundled paths return NOT_FOUND / false.
 * - Content-Type and byte size always come from the closed manifest (never inferred from input or ASSETS headers).
 * - Writes (`upload`, `delete`, `list`, `getSignedUploadUrl`) fail with `NOT_SUPPORTED`, matching EmDash 1.8.0.
 */
export function createPlaygroundStorage(options: CreatePlaygroundStorageOptions): Storage {
  const { assets, defaultStorage } = options;

  return {
    async upload() {
      throw unsupported("Uploads are not available in Playground storage. Deploy your own store to upload media to R2 or local storage.");
    },

    async download(key: string, downloadOptions?: DownloadOptions): Promise<DownloadResult> {
      const asset = resolveManifestAsset(key);
      if (!asset) throw notFound(key);

      if (DEFAULT_KEYS.has(asset.storageKey) && defaultStorage) {
        const delegated = await defaultStorage.download(asset.storageKey, downloadOptions);
        return {
          body: delegated.body,
          contentType: asset.contentType,
          size: asset.size,
          ...(delegated.range ? { range: delegated.range } : {}),
          ...(delegated.lastModified ? { lastModified: delegated.lastModified } : {}),
        };
      }

      let response: Response;
      try {
        response = await assets.fetch(new Request(`${PLAYGROUND_ASSETS_ORIGIN}${asset.assetPath}`));
      } catch (error) {
        throw new EmDashStorageError(`Failed to download file: ${key}`, "DOWNLOAD_FAILED", error);
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => void 0);
        throw notFound(key);
      }

      return {
        body: response.body,
        contentType: asset.contentType,
        size: asset.size,
      };
    },

    async delete() {
      throw unsupported("Deletes are not available in Playground storage");
    },

    async exists(key: string): Promise<boolean> {
      const asset = resolveManifestAsset(key);
      if (!asset) return false;

      if (DEFAULT_KEYS.has(asset.storageKey) && defaultStorage) {
        return defaultStorage.exists(asset.storageKey);
      }

      try {
        const response = await assets.fetch(
          new Request(`${PLAYGROUND_ASSETS_ORIGIN}${asset.assetPath}`, { method: "HEAD" }),
        );
        await response.body?.cancel().catch(() => void 0);
        return response.ok;
      } catch {
        return false;
      }
    },

    async list() {
      throw unsupported("Listing files is not available in Playground storage");
    },

    async getSignedUploadUrl() {
      throw unsupported("Signed uploads are not available in Playground storage");
    },

    getPublicUrl(key: string): string {
      const asset = resolveManifestAsset(key);
      if (!asset) throw notFound(key);
      return `/_emdash/api/media/file/${asset.storageKey}`;
    },
  } satisfies Storage;
}
