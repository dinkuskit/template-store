import { OptionsRepository, type PluginStorageRepository } from "emdash";
import { commerceProfile } from "../../../../../starter/src/features/commerce-profile/profiles.mjs";
import { PLAYGROUND_INSTALLED_PLUGIN_IDS } from "../playground-plugins/registry-plugins.mjs";
import { CLEAR_PLAYGROUND_COOKIE } from "./contract.js";
import { PLAYGROUND_BINDINGS_COLLECTION } from "../playground-checkout/binding-store.js";

type Db = ConstructorParameters<typeof PluginStorageRepository>[0];

/** The plugin id the playground's native Commerce kept its data under, before the Registry build. */
const NATIVE_COMMERCE_PLUGIN_ID = "dinkus-commerce";
const REGISTRY_COMMERCE_PLUGIN_IDS = [
  commerceProfile("stable").runtimeId,
  commerceProfile("beta").runtimeId,
] as const;

/**
 * Whether this visitor store was made by the playground under a different Commerce plugin id: either the retired
 * native build (playground-commerce-in-store-20261031) or the other Registry package (for example the beta package
 * when the playground promotes to the stable release). Its Commerce data and encrypted settings (whose AES-GCM AAD
 * binds the plugin id) sit under that other id, which the active Registry build cannot read, so its edits, orders,
 * sign-ins and checkout would vanish behind an empty or fresh demo shop. Such a store starts over instead, as if its
 * hour had run out (Ronald, 1 Nov 2026). Only the playground's checkout bindings are written under the native id now.
 */
export async function madeBeforeRegistryCommerce(
  db: Db,
  activeCommerceId: string = PLAYGROUND_INSTALLED_PLUGIN_IDS.commerce,
): Promise<boolean> {
  const inactiveRegistryIds = REGISTRY_COMMERCE_PLUGIN_IDS.filter((id) => id !== activeCommerceId);
  const queryDb = db as unknown as {
    selectFrom(table: "_plugin_storage" | "_plugin_indexes"): {
      select(column: "id" | "index_name"): {
        where(column: "plugin_id", op: "=" | "in", value: string | readonly string[]): {
          limit(count: number): { executeTakeFirst(): Promise<unknown> };
          where(column: "collection", op: "!=", value: string): {
            limit(count: number): { executeTakeFirst(): Promise<unknown> };
          };
        };
      };
    };
  };
  const optionsRepo = new OptionsRepository(db);
  const [nativeRow, otherStorageRow, otherIndexRow, ...otherSettingsRows] = await Promise.all([
    queryDb.selectFrom("_plugin_storage").select("id").where("plugin_id", "=", NATIVE_COMMERCE_PLUGIN_ID)
      // The playground's own checkout bindings sit under the same id (binding-store.ts); they are not old Commerce data,
      // and counting them started every paid visitor over once a new isolate served them.
      .where("collection", "!=", PLAYGROUND_BINDINGS_COLLECTION).limit(1).executeTakeFirst(),
    inactiveRegistryIds.length > 0
      ? queryDb.selectFrom("_plugin_storage").select("id").where("plugin_id", "in", inactiveRegistryIds).limit(1).executeTakeFirst()
      : Promise.resolve(undefined),
    inactiveRegistryIds.length > 0
      ? queryDb.selectFrom("_plugin_indexes").select("index_name").where("plugin_id", "in", inactiveRegistryIds).limit(1).executeTakeFirst()
      : Promise.resolve(undefined),
    ...inactiveRegistryIds.map((id) => optionsRepo.getByPrefix(`plugin:${id}:settings:`, { limit: 1 })),
  ]);
  return (
    nativeRow !== undefined ||
    otherStorageRow !== undefined ||
    otherIndexRow !== undefined ||
    otherSettingsRows.some((entries) => entries.size > 0)
  );
}

/**
 * Starts a visitor over on a fresh store: a page load goes back to /playground without the old session, which mints
 * a new store; every other request is told to reload. Either way the old session cookie is cleared.
 */
export function restartPlaygroundStore(request: Request): Response {
  const headers = { "Set-Cookie": CLEAR_PLAYGROUND_COOKIE, "Cache-Control": "no-store" };
  if (request.method === "GET" || request.method === "HEAD") {
    return new Response(null, { status: 302, headers: { ...headers, Location: "/playground" } });
  }
  return Response.json(
    { success: false, error: { code: "PLAYGROUND_RESTARTED", message: "The playground has been updated. Reload the page to start a fresh store." } },
    { status: 409, headers },
  );
}
