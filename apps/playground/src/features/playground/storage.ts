// @ts-expect-error Cloudflare supplies this module in the Worker build.
import { env } from "cloudflare:workers";
import { createStorage as createEmdashPlaygroundStorage } from "@emdash-cms/cloudflare/db/playground";
import { EmDashStorageError, type Storage } from "emdash";
import { createPlaygroundStorage, type AssetsFetcher } from "./playground-storage.js";

/**
 * Runtime storage entrypoint for `apps/playground/astro.playground.config.mjs`.
 * Composes EmDash 1.8.0's built-in PlaygroundAssetsStorage for its 7 default
 * JPEGs with DinkusKit's closed-manifest raster WebP demo product assets.
 */
export function createStorage(config: Record<string, unknown> = {}): Storage {
  const assets = (env as { ASSETS?: AssetsFetcher }).ASSETS;
  if (!assets) {
    throw new EmDashStorageError("Playground ASSETS binding not found", "BINDING_NOT_FOUND");
  }
  const defaultStorage = createEmdashPlaygroundStorage(config);
  return createPlaygroundStorage({ assets, defaultStorage });
}
