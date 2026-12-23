import { z } from "astro/zod";
import { definePlugin, PluginRouteError, type ResolvedPlugin } from "emdash";
import { emdashRuntime, readCatalog, readOrders, type CallResult, type Principal, type RunWithRuntime } from "./call.ts";
import { isRecord } from "./contract.ts";
import { MCP_PLUGINS, MCP_VERSION, type McpArea } from "./mcp-plugins.ts";

/*
 * Four read-only tools on EmDash's own MCP endpoint (`/_emdash/api/mcp`), verified against EmDash 1.7.1:
 *
 * - `definePlugin({ mcp: { tools } })` declares a tool over one of the plugin's private routes, and
 *   `EmDashRuntime.getEnabledPluginMcpTools()` lists it once the owner turned the plugin's tools on.
 * - The endpoint takes only a bearer token this store's database knows, unexpired and not revoked (`#middleware/auth`).
 * - `createMcpServer` then wants the token to hold `mcp:tools:<plugin id>` and the person to hold the route's
 *   permission, and calls the route only after that (`handlePluginMcpTool`).
 *
 * There is no finer grant than the plugin id, so the catalog and the orders are two plugins. The names agents see are
 * EmDash's: `dinkus-host-catalog__dinkus_catalog_list` and so on.
 *
 * Every answer is built field by field from Commerce's own read routes. What isn't named below never leaves the store.
 */

/** Commerce's own bar for its catalog and orders doors: an Editor. */
const PERMISSION = "content:edit_any" as const;
const EDITOR = 40;

const text = z.string().min(1).max(1024);
const money = z.strictObject({ currency: z.string().max(8), minor: z.string().regex(/^\d{1,18}$/) });
const page = z.strictObject({ cursor: z.string().min(1).max(2048).optional().describe("nextCursor from the page before; leave it out for the first page") });
const nextCursor = z.string().max(2048).nullable();

const product = z.strictObject({
  id: text, name: text, sku: text,
  /** Null when the product is sold in several choices, each with its own price. */
  price: money.nullable(),
  onSale: z.boolean(),
  availability: z.string().max(64),
  sellable: z.boolean(),
});
const choice = z.strictObject({
  id: text, sku: text.nullable(), options: z.array(z.strictObject({ option: text, value: text })),
  price: money.nullable(), onSale: z.boolean(), availability: z.string().max(64), sellable: z.boolean(), fulfillment: z.enum(["physical", "digital"]),
});
const productDetail = product.extend({ choices: z.array(choice) });

const order = z.strictObject({
  id: text,
  /** The short number people use; null until Commerce gave one. */
  number: z.number().int().nullable(),
  status: z.enum(["processing", "completed"]),
  /** A test order: no money moved. */
  test: z.boolean(),
  paidAt: z.iso.datetime().nullable(),
  total: money,
});
const orderDetail = order.extend({
  version: z.number().int(),
  completedAt: z.iso.datetime().nullable(),
  lines: z.array(z.strictObject({ itemId: text, name: text, quantity: z.number().int().positive(), unitPrice: money })),
});

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (isRecord(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const moneyOf = (value: unknown) => (isRecord(value) ? { currency: value.currency, minor: value.minor } : null);

function toProduct(value: unknown) {
  const { id, name, sku, price, onSale, availability } = fields(value);
  const { status, sellable } = fields(availability);
  return { id, name, sku, price: moneyOf(price), onSale: onSale === true, availability: status, sellable };
}
function toProductDetail(value: unknown) {
  return {
    ...toProduct(value),
    choices: list(fields(fields(value).variants).members).map((member) => {
      const { catalogItemId, sku, selections, price, onSale, availability, fulfillment } = fields(member);
      const { status, sellable } = fields(availability);
      return {
        id: catalogItemId, sku: sku ?? null,
        options: list(selections).map((selection) => ({ option: fields(selection).optionLabel, value: fields(selection).valueLabel })),
        price: moneyOf(price), onSale: onSale === true, availability: status, sellable, fulfillment,
      };
    }),
  };
}
function toOrder(value: unknown) {
  const { orderId, number, status, test, paidAt, total } = fields(value);
  return { id: orderId, number: number ?? null, status, test, paidAt: paidAt ?? null, total: moneyOf(total) };
}
function toOrderDetail(value: unknown) {
  const { version, completed, lines } = fields(value);
  return {
    ...toOrder(value), version, completedAt: fields(completed).at ?? null,
    lines: list(lines).map((line) => {
      const { catalogItemId, name, quantity, unitPrice } = fields(line);
      return { itemId: catalogItemId, name, quantity, unitPrice: moneyOf(unitPrice) };
    }),
  };
}

const unavailable = () => new PluginRouteError("COMMERCE_UNAVAILABLE", "Commerce gave no usable answer. Nothing is known; try again.", 503);

/** Commerce's data, or an explicit failure. Its own words are left out: they could quote what is stored. */
function answered(result: CallResult): unknown {
  if (!result.ok) throw unavailable();
  return result.data;
}
/** The exact shape promised, or a failure that doesn't say which value was wrong. */
function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const read = schema.safeParse(value);
  if (!read.success) throw unavailable();
  return read.data;
}
const missing = (what: string) => new PluginRouteError("NOT_FOUND", `This store has no such ${what}.`, 404);

type Read<I> = (run: RunWithRuntime, input: I, principal: Principal) => Promise<unknown>;
interface Tool { route: string; description: string; input: z.ZodType; output: z.ZodType; read: Read<never> }
/** Keeps a tool's input type tied to its reader. */
const tool = <I extends z.ZodType>(definition: { route: string; description: string; input: I; output: z.ZodType; read: Read<z.output<I>> }): Tool => definition as Tool;

const TOOLS: Record<McpArea, Record<string, Tool>> = {
  catalog: {
    dinkus_catalog_list: tool({
      route: "list",
      description: "List the products on this shop, one page at a time: id, name, SKU, price in cents and availability. A page can be empty while nextCursor still names another. Drafts aren't listed. Read only.",
      input: page,
      output: z.strictObject({ products: z.array(product), nextCursor }),
      read: async (run, { cursor }) => {
        const data = fields(answered(await run((runtime) => readCatalog(runtime, { cursor }))));
        if (!Array.isArray(data.products)) throw unavailable();
        return { products: data.products.map(toProduct), nextCursor: data.cursor ?? null };
      },
    }),
    dinkus_catalog_show: tool({
      route: "show",
      description: "Show one product on this shop by its Commerce id, with the choices it is sold in. Read only.",
      input: z.strictObject({ id: text.describe("The product's id from dinkus_catalog_list") }),
      output: productDetail,
      read: async (run, { id }) => {
        const data = answered(await run((runtime) => readCatalog(runtime, { itemId: id })));
        if (data === null || data === undefined) throw missing("product");
        return toProductDetail(data);
      },
    }),
  },
  orders: {
    dinkus_orders_list: tool({
      route: "list",
      description: "List this store's paid orders, newest first, one page at a time: id, number, status, when it was paid and its total in cents. No customer or payment details. Read only.",
      input: page,
      output: z.strictObject({ orders: z.array(order), nextCursor }),
      read: async (run, { cursor }, principal) => {
        const data = fields(answered(await run((runtime) => readOrders(runtime, principal, { cursor }))));
        if (!Array.isArray(data.orders)) throw unavailable();
        return { orders: data.orders.map(toOrder), nextCursor: data.nextCursor ?? null };
      },
    }),
    dinkus_orders_show: tool({
      route: "show",
      description: "Show one paid order by its Commerce id: status, total and what was bought. No customer or payment details. Read only.",
      input: z.strictObject({ id: text.describe("The order's id from dinkus_orders_list") }),
      output: orderDetail,
      read: async (run, { id }, principal) => {
        const data = answered(await run((runtime) => readOrders(runtime, principal, { orderId: id })));
        if (!isRecord(data) || !("order" in data)) throw unavailable();
        if (data.order === null) throw missing("order");
        return toOrderDetail(data.order);
      },
    }),
  },
};

/** EmDash has checked the token and the permission by now. This holds even if a route is ever reached another way. */
function principalOf(user: { id: string; role: number } | undefined): Principal {
  if (!user?.id) throw new PluginRouteError("UNAUTHORIZED", "Sign in to use this tool.", 401);
  if (!(user.role >= EDITOR)) throw new PluginRouteError("FORBIDDEN", "This tool needs an Editor or Administrator.", 403);
  return { id: user.id, role: user.role };
}

/** EmDash calls this with the options from `dinkusMcp()`; `run` is only for tests. */
export function createPlugin({ area }: { area: McpArea }, run: RunWithRuntime = emdashRuntime): ResolvedPlugin {
  const tools = Object.entries(TOOLS[area]);
  return definePlugin({
    ...MCP_PLUGINS[area], version: MCP_VERSION,
    routes: Object.fromEntries(tools.map(([, { route, input, output, read }]) => [route, {
      public: false, permission: PERMISSION, methods: ["POST" as const], input,
      handler: async (ctx: { input: unknown; user?: { id: string; role: number } }) => {
        const principal = principalOf(ctx.user);
        return checked(output, await read(run, ctx.input as never, principal));
      },
    }])),
    mcp: { tools: Object.fromEntries(tools.map(([name, { route, description, input, output }]) => [name, { route, description, input, output, destructive: false }])) },
  });
}
