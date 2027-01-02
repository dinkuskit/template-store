import { AsyncLocalStorage } from "node:async_hooks";
import type {
  InventoryAvailabilityInput,
  InventoryAvailabilityItem,
  InventoryAvailabilityResult,
  InventoryCapabilitiesResult,
  InventoryConsumeInput,
  InventoryConsumeResult,
  InventoryHoldEngine,
  InventoryPinInput,
  InventoryPinResult,
  InventoryReleaseInput,
  InventoryReleaseResult,
} from "@dinkuskit/host";
import type {
  CommandPrincipal,
  DelegationReceipt,
  FrozenHandoffPart,
  StockRequest,
  StoreAuthority,
  StoreBinding,
  StoreWorkerPort,
} from "@dinkuskit/inventory/store-worker";

/** Option row in EmDash's database holding the active Store Worker delegation receipt. */
export const INVENTORY_AUTHORITY_OPTION = "dinkus:inventory:authority";
/** Authenticated merchant inventory workbench path (matches DelegationReceipt.workbench). */
export const INVENTORY_WORKBENCH_PATH = "/_emdash/admin/inventory";
/** Authenticated merchant inventory API prefix mounted beside EmDash's admin APIs. */
export const INVENTORY_API_PREFIX = "/_emdash/api/dinkus/inventory";
/** Maximum distinct basket lines enforced by the Store Worker inventory engine. */
export const INVENTORY_MAX_BASKET_LINES = 16;

const CHECKOUT_HOLD_PROTOCOL_VERSION = 1 as const;
const CHECKOUT_HOLD_REF_VERSION = 1 as const;

function parseDeterministicHoldRef(holdRef: string): { kind: "stock"; generation: number; orderId: string } | null {
  const match = /^dkh1:(stock):([1-9]\d*):(.+)$/u.exec(holdRef);
  if (!match) return null;
  const generation = Number(match[2]);
  if (!Number.isSafeInteger(generation) || generation < 1) return null;
  try {
    const orderId = decodeURIComponent(match[3]!);
    return orderId.length > 0 ? { kind: "stock", generation, orderId } : null;
  } catch {
    return null;
  }
}

const CHECKOUT_PRINCIPAL: CommandPrincipal = Object.freeze({
  kind: "system",
  id: "store-worker-checkout",
  surface: "store",
});

export interface InventoryPoolNamespace {
  getByName(name: string): StoreWorkerPort;
}

interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

interface D1LikeDatabase {
  prepare(sql: string): D1Statement;
}

interface KyselyLikeDatabase {
  selectFrom(table: string): {
    select(column: string): {
      where(column: string, op: string, value: string): {
        executeTakeFirst(): Promise<Record<string, unknown> | undefined>;
      };
    };
  };
  insertInto(table: string): {
    values(row: Record<string, unknown>): {
      onConflict(fn: (oc: { column(name: string): { doUpdateSet(row: Record<string, unknown>): unknown } }) => unknown): {
        execute(): Promise<unknown>;
      };
    };
  };
}

export interface StoreInventoryEnv {
  INVENTORY_POOL?: unknown;
  INVENTORY_STORE?: unknown;
  INVENTORY_AUTHORITY?: unknown;
  DINKUS_INVENTORY_ENGINE_REQUIRED?: unknown;
  DB?: unknown;
  [key: string]: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTrimmedText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.trim();

const isOrigin = (value: unknown): value is string => {
  if (!isTrimmedText(value) || !/^https?:\/\//.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
};

function parseJsonOrValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** Validates trusted `INVENTORY_STORE` binding configuration from Worker env vars. */
export function parseStoreBinding(value: unknown): StoreBinding | null {
  const raw = parseJsonOrValue(value);
  if (!isRecord(raw)) return null;
  const { storeId, poolId, siteId, locationId, returnsId } = raw;
  if (
    !isOrigin(storeId) ||
    !isTrimmedText(poolId) ||
    !isTrimmedText(siteId) ||
    !isTrimmedText(locationId) ||
    !isTrimmedText(returnsId) ||
    locationId === returnsId
  ) {
    return null;
  }
  return { storeId, poolId, siteId, locationId, returnsId };
}

/** Validates a persisted `DelegationReceipt` used as the Store Worker `StoreAuthority`. */
export function parseStoreAuthority(value: unknown): DelegationReceipt | null {
  const raw = parseJsonOrValue(value);
  if (!isRecord(raw)) return null;
  const { storeId, datasetId, bundleId, delegatedAt, workbench, epoch, generation } = raw;
  if (
    !isOrigin(storeId) ||
    !isTrimmedText(datasetId) ||
    !isTrimmedText(bundleId) ||
    !isTrimmedText(delegatedAt) ||
    workbench !== INVENTORY_WORKBENCH_PATH ||
    typeof epoch !== "number" ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1 ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    return null;
  }
  return { storeId, datasetId, bundleId, delegatedAt, workbench, epoch, generation };
}

function isPoolNamespace(value: unknown): value is InventoryPoolNamespace {
  return isRecord(value) && typeof value.getByName === "function";
}

function isD1Database(value: unknown): value is D1LikeDatabase {
  return isRecord(value) && typeof value.prepare === "function";
}

function isKyselyDatabase(value: unknown): value is KyselyLikeDatabase {
  return isRecord(value) && typeof value.selectFrom === "function" && typeof value.insertInto === "function";
}

/** Resolves the bound `InventoryPool` Durable Object stub and trusted `StoreBinding`, or null when unbound. */
export function readInventoryPoolStub(
  env: unknown,
): { pool: StoreWorkerPort; binding: StoreBinding } | null {
  if (!isRecord(env)) return null;
  const binding = parseStoreBinding(env.INVENTORY_STORE);
  if (!binding || !isPoolNamespace(env.INVENTORY_POOL)) return null;
  return { pool: env.INVENTORY_POOL.getByName(binding.poolId), binding };
}

const workerEnvStore = new AsyncLocalStorage<unknown>();

/** Runs request/scheduled work with the Cloudflare Worker `env` bound in AsyncLocalStorage. */
export function runWithWorkerEnv<T>(env: unknown, work: () => T): T {
  return workerEnvStore.run(env, work);
}

/** Reads Worker `env` from AsyncLocalStorage (Cloudflare Workers) or safely from test `locals.runtime.env`. */
export function resolveWorkerEnv(locals?: unknown): unknown {
  const fromAls = workerEnvStore.getStore();
  if (fromAls !== undefined) return fromAls;
  if (!isRecord(locals)) return undefined;
  try {
    const runtime = locals.runtime;
    return isRecord(runtime) ? runtime.env : undefined;
  } catch {
    return undefined;
  }
}

export type StoreAuthorityLookup =
  | Readonly<{ kind: "active"; receipt: DelegationReceipt }>
  | Readonly<{ kind: "unmanaged" }>
  | Readonly<{ kind: "error"; code: "INVENTORY_AUTHORITY_READ_FAILED" | "INVENTORY_AUTHORITY_CORRUPT" }>;

type DbOptionLookup =
  | Readonly<{ kind: "value"; value: unknown }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "error" }>;

const DEFAULT_CACHE_KEY = "__default__";
const authorityCache = new Map<string, StoreAuthorityLookup>();

function cacheKeyOf(env: unknown): string {
  const binding = isRecord(env) ? parseStoreBinding(env.INVENTORY_STORE) : null;
  return binding ? `${binding.storeId}|${binding.siteId}|${binding.poolId}` : DEFAULT_CACHE_KEY;
}

export function forgetStoreInventoryCacheForTest(): void {
  authorityCache.clear();
}

function isMissingOptionsTable(error: unknown): boolean {
  return /no such table:\s*["'`]?options["'`]?/i.test(errorMessage(error));
}

async function readOptionFromDb(env: unknown, key: string): Promise<DbOptionLookup> {
  if (isRecord(env)) {
    if (!isD1Database(env.DB)) return { kind: "absent" };
    try {
      const row = await env.DB.prepare("SELECT value FROM options WHERE name = ?1 LIMIT 1").bind(key).first();
      return row && row.value !== undefined && row.value !== null
        ? { kind: "value", value: row.value }
        : { kind: "absent" };
    } catch (error) {
      return isMissingOptionsTable(error) ? { kind: "absent" } : { kind: "error" };
    }
  }
  try {
    const db = (await import("emdash/runtime")).getDb() as unknown;
    if (isKyselyDatabase(db)) {
      const row = await db.selectFrom("options").select("value").where("name", "=", key).executeTakeFirst();
      return row && row.value !== undefined && row.value !== null
        ? { kind: "value", value: row.value }
        : { kind: "absent" };
    }
    return { kind: "absent" };
  } catch (error) {
    return isMissingOptionsTable(error) ? { kind: "absent" } : { kind: "error" };
  }
}

async function writeOptionToDb(env: unknown, key: string, value: string): Promise<void> {
  if (isRecord(env) && isD1Database(env.DB)) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS options (name TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
    await env.DB.prepare(
      "INSERT INTO options (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
    ).bind(key, value).run();
    return;
  }
  const db = (await import("emdash/runtime")).getDb() as unknown;
  if (isKyselyDatabase(db)) {
    await db.insertInto("options")
      .values({ name: key, value })
      .onConflict((oc) => oc.column("name").doUpdateSet({ value }))
      .execute();
    return;
  }
  throw new Error("STORE_DATABASE_UNAVAILABLE");
}

/**
 * Tri-state lookup of the persisted Store Worker delegation receipt:
 * - `active`: valid receipt present in env or store database
 * - `unmanaged`: query succeeded with no row (or fresh database without `options` table yet)
 * - `error`: database read failed or stored authority value is corrupt (must fail closed, never unmanaged)
 */
export async function lookupStoreAuthority(env: unknown): Promise<StoreAuthorityLookup> {
  if (
    isRecord(env) &&
    env.INVENTORY_AUTHORITY !== undefined &&
    env.INVENTORY_AUTHORITY !== null &&
    env.INVENTORY_AUTHORITY !== ""
  ) {
    const fromEnv = parseStoreAuthority(env.INVENTORY_AUTHORITY);
    return fromEnv ? { kind: "active", receipt: fromEnv } : { kind: "error", code: "INVENTORY_AUTHORITY_CORRUPT" };
  }
  const option = await readOptionFromDb(env, INVENTORY_AUTHORITY_OPTION);
  if (option.kind === "absent") return { kind: "unmanaged" };
  if (option.kind === "error") return { kind: "error", code: "INVENTORY_AUTHORITY_READ_FAILED" };
  const parsed = parseStoreAuthority(option.value);
  return parsed ? { kind: "active", receipt: parsed } : { kind: "error", code: "INVENTORY_AUTHORITY_CORRUPT" };
}

/** Reads the persisted Store Worker delegation receipt from env or the store database, throwing on read/parse error. */
export async function readStoreAuthority(env: unknown): Promise<DelegationReceipt | null> {
  const lookup = await lookupStoreAuthority(env);
  if (lookup.kind === "active") return lookup.receipt;
  if (lookup.kind === "unmanaged") return null;
  throw new Error(lookup.code);
}

/** Persists a newly activated delegation receipt and updates the isolate cache. */
export async function saveStoreAuthority(env: unknown, receipt: DelegationReceipt): Promise<void> {
  const validated = parseStoreAuthority(receipt);
  if (!validated) throw new Error("INVALID_DELEGATION_RECEIPT");
  await writeOptionToDb(env, INVENTORY_AUTHORITY_OPTION, JSON.stringify(validated));
  authorityCache.set(cacheKeyOf(env), { kind: "active", receipt: validated });
}

/** Warms the isolate authority cache from the store database for synchronous host resolution. */
export async function warmStoreInventoryAuthority(env: unknown): Promise<DelegationReceipt | null> {
  const key = cacheKeyOf(env);
  const lookup = await lookupStoreAuthority(env);
  authorityCache.set(key, lookup);
  return lookup.kind === "active" ? lookup.receipt : null;
}

/** Imports frozen Standalone Stock Tracker handoff parts into the bound `InventoryPool` DO and saves the receipt. */
export async function importStoreInventoryHandoff(
  env: unknown,
  parts: readonly FrozenHandoffPart[],
): Promise<DelegationReceipt> {
  const stub = readInventoryPoolStub(env);
  if (!stub) throw new Error("INVENTORY_ENGINE_UNBOUND");
  const receipt = await stub.pool.importHandoff(parts);
  await saveStoreAuthority(env, receipt);
  return receipt;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeCode(code: unknown, fallback: string): string {
  return typeof code === "string" && /^[A-Za-z0-9_:-]{1,64}$/.test(code) ? code : fallback;
}

export interface StoreWorkerInventoryEngineOptions {
  authority?: StoreAuthority | null;
  loadAuthority?: () => Promise<StoreAuthority | null>;
}

function createUnhealthyInventoryEngine(): InventoryHoldEngine {
  return {
    async capabilities(): Promise<InventoryCapabilitiesResult> {
      return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" };
    },
    async pin(): Promise<InventoryPinResult> {
      return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", retryable: true };
    },
    async release(): Promise<InventoryReleaseResult> {
      return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", retryable: true };
    },
    async consume(): Promise<InventoryConsumeResult> {
      return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", retryable: true };
    },
    async availability(): Promise<InventoryAvailabilityResult> {
      return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", retryable: true };
    },
  };
}

/**
 * Adapts the bound Store Worker `InventoryPool` SQLite Durable Object to `@dinkuskit/host`'s `InventoryHoldEngine`.
 * Returns null when the DO binding or `INVENTORY_STORE` config is missing so the host fails closed (`INVENTORY_ENGINE_UNBOUND`).
 */
export function createStoreWorkerInventoryEngine(
  env: unknown,
  options: StoreWorkerInventoryEngineOptions = {},
): InventoryHoldEngine | null {
  const stub = readInventoryPoolStub(env);
  if (!stub) return null;
  const { pool, binding } = stub;

  const resolveAuthority = async (): Promise<
    | Readonly<{ kind: "active"; authority: StoreAuthority }>
    | Readonly<{ kind: "unmanaged" }>
    | Readonly<{ kind: "error" }>
  > => {
    if (options.authority !== undefined) {
      return options.authority ? { kind: "active", authority: options.authority } : { kind: "unmanaged" };
    }
    if (options.loadAuthority) {
      try {
        const loaded = await options.loadAuthority();
        return loaded ? { kind: "active", authority: loaded } : { kind: "unmanaged" };
      } catch {
        return { kind: "error" };
      }
    }
    const lookup = await lookupStoreAuthority(env);
    if (lookup.kind === "active") return { kind: "active", authority: lookup.receipt };
    if (lookup.kind === "unmanaged") return { kind: "unmanaged" };
    return { kind: "error" };
  };

  return {
    async capabilities(): Promise<InventoryCapabilitiesResult> {
      const resolved = await resolveAuthority();
      if (resolved.kind === "error") return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" };
      if (resolved.kind === "unmanaged") return { ok: true, active: false, generation: 0 };
      const { authority } = resolved;
      try {
        const res = await pool.checkoutHoldCapabilities(authority, {
          protocolVersion: CHECKOUT_HOLD_PROTOCOL_VERSION,
          holdRefVersion: CHECKOUT_HOLD_REF_VERSION,
        });
        if (!res?.ok) return { ok: false, code: "INVALID_CAPABILITIES" };
        return {
          ok: true,
          active: true,
          generation: authority.generation,
          maxBasketLines: INVENTORY_MAX_BASKET_LINES,
        };
      } catch (error) {
        if (errorMessage(error).includes("INACTIVE_OR_STALE_GENERATION")) {
          return { ok: true, active: false, generation: authority.generation };
        }
        return { ok: false, code: "INVENTORY_POOL_UNREACHABLE" };
      }
    },

    async pin(input: InventoryPinInput): Promise<InventoryPinResult> {
      const resolved = await resolveAuthority();
      if (resolved.kind !== "active") {
        return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", ...(resolved.kind === "error" ? { retryable: true } : {}) };
      }
      const { authority } = resolved;
      const parsed = parseDeterministicHoldRef(input.holdRef);
      if (!parsed || parsed.orderId !== input.orderId) {
        return { ok: false, code: "INVALID_HOLD_REF" };
      }
      try {
        let stockRequest: StockRequest | null = null;
        if (input.lines && input.lines.length > 0) {
          stockRequest = {
            operationId: `basket:${input.operationKey}`,
            binding: {
              poolId: binding.poolId,
              providerRef: "dinkuskit.inventory",
              defaultFulfillmentLocationId: binding.locationId,
            },
            requirements: input.lines.map((line) => ({
              skuId: line.sku,
              quantity: line.quantity,
              allowBackorders: false,
              ...(line.locationId ? { locationId: line.locationId } : {}),
            })),
          };
          const reserved = await pool.reserveCheckoutBasket(authority, stockRequest, CHECKOUT_PRINCIPAL);
          if (reserved.outcome === "rejected") {
            return { ok: false, code: sanitizeCode(reserved.code, "RESERVE_REJECTED") };
          }
          if (reserved.outcome !== "reserved") {
            return { ok: false, code: "RESERVE_REJECTED" };
          }
        }

        const pinned = await pool.pinCheckoutHold(
          authority,
          {
            operationKey: input.operationKey,
            attemptId: input.attemptId,
            holdRef: input.holdRef,
            ...(stockRequest ? { linkedOperationId: stockRequest.operationId } : {}),
          },
          CHECKOUT_PRINCIPAL,
        );
        if (pinned.outcome !== "pinned") {
          if (stockRequest && pinned.code === "HOLD_FENCED_NOT_HELD") {
            await pool.releaseCheckoutBasket(authority, stockRequest, CHECKOUT_PRINCIPAL).catch(() => undefined);
          }
          return { ok: false, code: sanitizeCode(pinned.code, "PIN_REJECTED") };
        }
        return { ok: true, holdRef: input.holdRef, status: "pinned" };
      } catch (error) {
        if (errorMessage(error).includes("INACTIVE_OR_STALE_GENERATION")) {
          return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" };
        }
        return { ok: false, code: "INVENTORY_POOL_UNREACHABLE", retryable: true };
      }
    },

    async release(input: InventoryReleaseInput): Promise<InventoryReleaseResult> {
      const resolved = await resolveAuthority();
      if (resolved.kind !== "active") {
        return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", ...(resolved.kind === "error" ? { retryable: true } : {}) };
      }
      const { authority } = resolved;
      try {
        const released = await pool.releaseCheckoutHold(
          authority,
          {
            operationKey: input.operationKey,
            attemptId: input.attemptId,
            holdRef: input.holdRef,
          },
          CHECKOUT_PRINCIPAL,
        );
        if (released.outcome === "released") return { ok: true, status: "released" };
        if (released.outcome === "not-held") return { ok: true, status: "not_held" };
        return { ok: false, code: sanitizeCode("code" in released ? released.code : undefined, "RELEASE_REJECTED") };
      } catch (error) {
        if (errorMessage(error).includes("INACTIVE_OR_STALE_GENERATION")) {
          return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" };
        }
        return { ok: false, code: "INVENTORY_POOL_UNREACHABLE", retryable: true };
      }
    },

    async consume(input: InventoryConsumeInput): Promise<InventoryConsumeResult> {
      const resolved = await resolveAuthority();
      if (resolved.kind !== "active") {
        return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", ...(resolved.kind === "error" ? { retryable: true } : {}) };
      }
      const { authority } = resolved;
      try {
        const consumed = await pool.consumeCheckoutHold(
          authority,
          {
            operationKey: input.operationKey,
            holdRef: input.holdRef,
          },
          CHECKOUT_PRINCIPAL,
        );
        if (consumed.outcome === "consumed") return { ok: true, status: "consumed" };
        return { ok: false, code: sanitizeCode(consumed.code, "CONSUME_REJECTED") };
      } catch (error) {
        if (errorMessage(error).includes("INACTIVE_OR_STALE_GENERATION")) {
          return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" };
        }
        return { ok: false, code: "INVENTORY_POOL_UNREACHABLE", retryable: true };
      }
    },

    async availability(input: InventoryAvailabilityInput): Promise<InventoryAvailabilityResult> {
      const resolved = await resolveAuthority();
      if (resolved.kind !== "active") {
        return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", ...(resolved.kind === "error" ? { retryable: true } : {}) };
      }
      const { authority } = resolved;
      const locationId = input.locationId ?? binding.locationId;
      const items: InventoryAvailabilityItem[] = [];
      try {
        for (const sku of input.skus) {
          const read = await pool.readBalance(authority, locationId, sku);
          if (read.outcome === "found") {
            const available = Number(read.balance.available.value);
            if (!Number.isFinite(available)) {
              return { ok: false, code: "INVALID_AVAILABILITY_BALANCE" };
            }
            items.push({ sku, available, locationId, tracked: true });
          } else {
            items.push({ sku, available: 0, locationId, tracked: false });
          }
        }
        return { ok: true, items };
      } catch (error) {
        if (errorMessage(error).includes("INACTIVE_OR_STALE_GENERATION")) {
          return { ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" };
        }
        return { ok: false, code: "INVENTORY_POOL_UNREACHABLE", retryable: true };
      }
    },
  };
}

/**
 * Per-request/per-env resolver passed to `createStoreHost({ resolveInventoryEngine, requireInventoryEngine: false })`.
 * - Returns `undefined` for unmanaged stores that have not enabled Store Worker inventory yet.
 * - Returns `null` when inventory is required or activated but the DO binding is missing (D5 `INVENTORY_ENGINE_UNBOUND`).
 * - Returns the live `InventoryHoldEngine` when bound (D5 `INVENTORY_ENGINE_UNHEALTHY` if inactive/stale/unreachable).
 */
export function resolveStoreInventoryEngine(env: unknown): InventoryHoldEngine | null | undefined {
  if (!isRecord(env)) return undefined;
  const required = env.DINKUS_INVENTORY_ENGINE_REQUIRED === "1";
  const hasExplicitAuthority =
    env.INVENTORY_AUTHORITY !== undefined && env.INVENTORY_AUTHORITY !== null && env.INVENTORY_AUTHORITY !== "";
  const explicitAuthority = hasExplicitAuthority ? parseStoreAuthority(env.INVENTORY_AUTHORITY) : null;
  if (hasExplicitAuthority && !explicitAuthority) {
    return createUnhealthyInventoryEngine();
  }
  const key = cacheKeyOf(env);
  const cached = authorityCache.get(key);
  if (cached?.kind === "error") {
    return createUnhealthyInventoryEngine();
  }
  if (!required && !explicitAuthority && cached?.kind !== "active") return undefined;
  return createStoreWorkerInventoryEngine(env);
}
