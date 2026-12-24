/*
 * What a store runs on, one request at a time: its database, its settings and whatever else the storefront keeps here.
 * A merchant's store runs on its own services and on nothing else. The one exception is a demo, where every visitor has
 * a store to themselves, and only code built into the Worker can make one: it has to hold the resolver and the request's
 * own `locals` object, and call `provide`. A request can bring neither. Its headers, address, cookies and body only ever
 * become data, and no data is read here, so a property of `locals` under a name somebody knows changes nothing.
 */

/** What every storefront keeps here. It adds services of its own, each with what a merchant's store does. */
export interface StoreServices {
  /** The database this request reads and writes, in whatever form the storefront opens it. */
  database: unknown;
  /** The settings this request goes by, such as `EMDASH_SITE_URL`: the Worker's own `Env` will do. */
  env: object;
  /** Every visitor has a store of their own here, in which nobody pays. False unless code said so for this request. */
  isDemoStore: boolean;
}

export interface StoreServiceResolver<T extends StoreServices> {
  /** What this request runs on: the merchant's own services, unless `provide` was called with this very `locals`. */
  resolve(locals: unknown): Readonly<T>;
  /**
   * Gives this one request other services; what is left out is the merchant's, whatever an earlier call gave. For the
   * storefront's own middleware, before a page asks. A demo store has to bring a database, or its visitors would write to
   * the merchant's.
   */
  provide(locals: object, services: Partial<T>): void;
}

/** The services of one storefront. `own` is the merchant's: the D1 binding or other database, the settings, the rest. */
export function createStoreServices<T extends StoreServices>(own: Omit<T, "isDemoStore">): StoreServiceResolver<T> {
  const merchant = Object.freeze({ ...own, isDemoStore: false }) as unknown as Readonly<T>;
  // Keyed by the object itself. There is no property, symbol or name by which anything else could get in.
  const provided = new WeakMap<object, Readonly<T>>();
  return Object.freeze({
    resolve: (locals: unknown) => (typeof locals === "object" && locals !== null ? provided.get(locals) : undefined) ?? merchant,
    provide(locals: object, services: Partial<T>) {
      const given = Object.fromEntries(Object.entries(services).filter(([, service]) => service !== undefined)) as Partial<T>;
      const isDemoStore = given.isDemoStore === true;
      if (isDemoStore && (given.database == null || given.database === merchant.database)) {
        throw new Error("DEMO_STORE_DATABASE: a demo store needs a database of its own, never the merchant's.");
      }
      provided.set(locals, Object.freeze({ ...merchant, ...given, isDemoStore }));
    },
  });
}
