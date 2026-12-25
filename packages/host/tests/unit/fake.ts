import { PLUGIN_IDS, STORE_ROUTES, type StorePlugin } from "../../src/contract.ts";
import type { HostRuntime, RunWithRuntime } from "../../src/call.ts";

/* A store whose plugins answer what a test says, for the cases real plugins can't be brought to. The real ones are in ../integration. */

export interface Sent { plugin: string; route: string; method: string; body: unknown; headers: Record<string, string>; user: unknown }
export type Answers = Record<string, (body: never, sent: Sent) => unknown>;
/** A sandboxed plugin's refusal as EmDash 1.8.0 passes it on. */
export class Refusal extends Error {}
export const refuse = (message: string): never => { throw new Refusal(`Plugin r_demo:1.0.0 route demo failed: ${message}`); };

const nameOf = (id: string) => Object.entries(PLUGIN_IDS).find(([, value]) => value === id)?.[0] ?? id;

export function fakeStore(answers: Answers, { mounted = ["commerce", "payments", "ship"] as StorePlugin[] } = {}) {
  const sent: Sent[] = [];
  /** Every plugin id the host named, as it named it. */
  const named = new Set<string>();
  const runtime = {
    config: { siteUrl: "https://shop.example" },
    getPluginRouteMeta: (id: string, route: string) => {
      named.add(id);
      const plugin = nameOf(id) as StorePlugin;
      return mounted.includes(plugin) ? { public: false, ...((STORE_ROUTES[plugin] as readonly string[]).includes(route) ? { methods: ["POST"] } : {}) } : null;
    },
    async handlePluginApiRoute(id: string, method: string, route: string, request: Request, user?: unknown) {
      named.add(id);
      const plugin = nameOf(id), bytes = new Uint8Array(await request.arrayBuffer());
      const isJson = request.headers.get("content-type") === "application/json";
      const call: Sent = {
        plugin, route, method, user, headers: Object.fromEntries(request.headers),
        body: isJson ? JSON.parse(new TextDecoder().decode(bytes)) : method === "GET" ? new URL(request.url).search : bytes,
      };
      sent.push(call);
      const answer = answers[`${plugin} ${route}`];
      if (!answer) return { success: false, error: { code: "ROUTE_ERROR", message: "nothing answers here" } };
      try {
        return { success: true, data: await answer(call.body as never, call) };
      } catch (error) {
        if (error instanceof Refusal) return { success: false, error: { code: "ROUTE_ERROR", message: error.message } };
        throw error;
      }
    },
  } as unknown as HostRuntime;
  const run: RunWithRuntime = async (work) => work(runtime);
  return { runtime, run, sent, named, routes: () => sent.map(({ plugin, route }) => `${plugin} ${route}`) };
}

export const event = (n: number, extra: Record<string, unknown> = {}) => ({
  ledgerId: `ledger-${n}`, acknowledged: false, evidence: { orderId: `order:${n}`, providerOpId: `op-${n}` }, proof: { kid: "v1", signature: "00" }, ...extra,
});
export const recorded = ({ evidence }: { evidence: { orderId: string } }, extra: Record<string, unknown> = {}) => ({ orderId: evidence.orderId, result: "applied", state: "paid", review: [], ...extra });

/** EmDash's options table, as far as the host uses it. One per test file; `reset` before each test. */
export const options = {
  rows: new Map<string, { value: unknown; revision: string }>(),
  /** How many conditional writes another minute gets in before. */
  contention: 0,
  value: (name: string) => options.rows.get(`dinkuskit:host:${name}`)?.value,
  reset() { options.rows.clear(); options.contention = 0; },
};
export class FakeOptions {
  async get(name: string) { return structuredClone(options.rows.get(name)?.value ?? null); }
  async set(name: string, value: unknown) { options.rows.set(name, { value: structuredClone(value), revision: crypto.randomUUID() }); }
  async getVersioned(name: string) { return structuredClone(options.rows.get(name) ?? null); }
  async compareAndSet(name: string, revision: string | null, value: unknown) {
    if (options.contention-- > 0 || (options.rows.get(name)?.revision ?? null) !== revision) return { applied: false };
    await this.set(name, value);
    return { applied: true };
  }
}
