import {
  catalogUniqueIndexName,
  managedSkuRegistrationClaimUniqueIndexName,
  storeInventoryConfigurationUniqueIndexName,
  type CatalogPriceRecord,
  type CatalogPriceStorage,
  type CatalogStorage,
  type CatalogStorageRecord,
  type ConfigureInventoryCatalogStorage,
  type ConfigureInventoryClaimStorage,
  type ManagedSkuRegistrationClaimRecord,
  type StoreInventoryConfigurationStorage,
  type StoreInventoryConfigurationStorageRecord,
} from "@dinkuskit/commerce";

function uniqueViolation(field: "commandId" | "skuKey"): Error {
  const index = catalogUniqueIndexName(field);
  const error = new Error(
    `SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: ${index}`,
  );
  Object.assign(error, {
    code: "SQLITE_CONSTRAINT_UNIQUE",
    constraint: index,
    index,
  });
  return error;
}

function primitiveMatches(
  record: object,
  field: string,
  expected: string | number | boolean | null,
): boolean {
  const value = (record as unknown as Record<string, unknown>)[field];
  return value === expected;
}

const QUERY_LIMIT_DEFAULT = 50;
const QUERY_LIMIT_MAX = 100;

function pageStoredRecords<T extends object>(
  records: Map<string, T>,
  options: { where?: Readonly<Record<string, unknown>>; limit?: number; cursor?: string } = {},
): { items: { id: string; data: T }[]; cursor?: string; hasMore: boolean } {
  const where = options.where ?? {};
  const requested = options.limit ?? QUERY_LIMIT_DEFAULT;
  const limit = Number.isSafeInteger(requested) && requested >= 1
    ? Math.min(requested, QUERY_LIMIT_MAX)
    : QUERY_LIMIT_DEFAULT;
  const matched = [...records.entries()]
    .filter(([, record]) => Object.entries(where).every(([field, expected]) => {
      if (expected !== null && typeof expected === "object") return false;
      if (expected !== null && typeof expected !== "string" && typeof expected !== "number" && typeof expected !== "boolean") return false;
      return primitiveMatches(record, field, expected);
    }))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const cursor = options.cursor;
  let start = 0;
  if (cursor !== undefined) {
    const index = matched.findIndex(([id]) => id > cursor);
    start = index < 0 ? matched.length : index;
  }
  const window = matched.slice(start, start + limit + 1);
  const hasMore = window.length > limit;
  const page = hasMore ? window.slice(0, limit) : window;
  const last = page.at(-1);
  return {
    items: page.map(([id, data]) => ({ id, data: structuredClone(data) })),
    hasMore,
    ...(hasMore && last ? { cursor: last[0] } : {}),
  };
}

export type MemoryCatalogStorage = CatalogStorage &
  ConfigureInventoryCatalogStorage;

export function createMemoryCatalogStorage(): MemoryCatalogStorage {
  const records = new Map<string, CatalogStorageRecord>();
  const revisions = new Map<string, string>();

  function validateUniques(id: string, data: CatalogStorageRecord): void {
    for (const [existingId, existing] of records) {
      if (existingId === id) continue;
      if (existing.commandId === data.commandId) {
        throw uniqueViolation("commandId");
      }
      if (existing.skuKey === data.skuKey) {
        throw uniqueViolation("skuKey");
      }
    }
  }

  return {
    async get(id) {
      const record = records.get(id);
      return record === undefined ? null : structuredClone(record);
    },

    async getVersioned(id) {
      const record = records.get(id);
      if (record === undefined) return null;
      if (!revisions.has(id)) revisions.set(id, crypto.randomUUID());
      return {
        value: structuredClone(record),
        revision: revisions.get(id)!,
      };
    },

    async compareAndSet(id, expectedRevision, data) {
      const current = records.get(id);
      if (expectedRevision === null) {
        if (current !== undefined) return { applied: false };
      } else {
        if (current === undefined || revisions.get(id) !== expectedRevision) {
          return { applied: false };
        }
      }
      validateUniques(id, data);
      records.set(id, structuredClone(data));
      const revision = crypto.randomUUID();
      revisions.set(id, revision);
      return { applied: true, revision };
    },

    async put(id, data) {
      validateUniques(id, data);
      records.set(id, structuredClone(data));
      revisions.set(id, crypto.randomUUID());
    },

    async delete(id) {
      revisions.delete(id);
      return records.delete(id);
    },

    async query(options = {}) {
      return pageStoredRecords(records, options);
    },
  };
}

function configurationUniqueViolation(): Error {
  const index = storeInventoryConfigurationUniqueIndexName("configurationKey");
  const error = new Error(
    `SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: ${index}`,
  );
  Object.assign(error, {
    code: "SQLITE_CONSTRAINT_UNIQUE",
    constraint: index,
    index,
  });
  return error;
}

function createMemoryConfigurationStorage(): StoreInventoryConfigurationStorage {
  const records = new Map<string, StoreInventoryConfigurationStorageRecord>();

  return {
    async put(id, data) {
      for (const [existingId, existing] of records) {
        if (existingId !== id && existing.configurationKey === data.configurationKey) {
          throw configurationUniqueViolation();
        }
      }
      records.set(id, structuredClone(data));
    },

    async delete(id) {
      return records.delete(id);
    },

    async query(options = {}) {
      return pageStoredRecords(records, options);
    },
  };
}

function claimUniqueViolation(
  field: "claimKey" | "operationId",
): Error {
  const index = managedSkuRegistrationClaimUniqueIndexName(field);
  const error = new Error(
    `SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: ${index}`,
  );
  Object.assign(error, {
    code: "SQLITE_CONSTRAINT_UNIQUE",
    constraint: index,
    index,
  });
  return error;
}

function createMemoryClaimStorage(): ConfigureInventoryClaimStorage {
  const records = new Map<string, ManagedSkuRegistrationClaimRecord>();

  return {
    async put(id, data) {
      for (const [existingId, existing] of records) {
        if (existingId === id) continue;
        if (existing.claimKey === data.claimKey) {
          throw claimUniqueViolation("claimKey");
        }
        if (existing.operationId === data.operationId) {
          throw claimUniqueViolation("operationId");
        }
      }
      records.set(id, structuredClone(data));
    },

    async delete(id) {
      return records.delete(id);
    },

    async query(options = {}) {
      return pageStoredRecords(records, options);
    },
  };
}

export function createMemoryPriceStorage(): CatalogPriceStorage {
  const records = new Map<string, CatalogPriceRecord>();
  const revisions = new Map<string, string>();

  return {
    async get(id) {
      const record = records.get(id);
      return record === undefined ? null : structuredClone(record);
    },

    async getVersioned(id) {
      const record = records.get(id);
      if (record === undefined) return null;
      if (!revisions.has(id)) revisions.set(id, crypto.randomUUID());
      return {
        value: structuredClone(record),
        revision: revisions.get(id)!,
      };
    },

    async compareAndSet(id, expectedRevision, data) {
      const current = records.get(id);
      if (expectedRevision === null) {
        if (current !== undefined) return { applied: false };
      } else {
        if (current === undefined || revisions.get(id) !== expectedRevision) {
          return { applied: false };
        }
      }
      records.set(id, structuredClone(data));
      const revision = crypto.randomUUID();
      revisions.set(id, revision);
      return { applied: true, revision };
    },

    async compareAndDelete(id, expectedRevision) {
      const current = records.get(id);
      if (current === undefined || revisions.get(id) !== expectedRevision) {
        return { applied: false };
      }
      records.delete(id);
      revisions.delete(id);
      return { applied: true };
    },

    async put(id, data) {
      records.set(id, structuredClone(data));
      revisions.set(id, crypto.randomUUID());
    },

    async delete(id) {
      revisions.delete(id);
      return records.delete(id);
    },
  };
}

export interface MemoryCommerceStorage {
  catalog: MemoryCatalogStorage;
  prices: CatalogPriceStorage;
  configurations: StoreInventoryConfigurationStorage;
  claims: ConfigureInventoryClaimStorage;
}

export function createMemoryCommerceStorage(): MemoryCommerceStorage {
  return {
    catalog: createMemoryCatalogStorage(),
    prices: createMemoryPriceStorage(),
    configurations: createMemoryConfigurationStorage(),
    claims: createMemoryClaimStorage(),
  };
}
