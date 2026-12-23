/*
 * What `astro.config.mjs` lists under EmDash's `plugins`. Kept apart from mcp.ts because the config runs in Node, where
 * EmDash's runtime can't be loaded.
 */

/** EmDash's grant for a plugin's tools is `mcp:tools:<plugin id>`, so what may be granted apart is a plugin of its own. */
export const MCP_PLUGINS = Object.freeze({
  catalog: { id: "dinkus-host-catalog", displayName: "DinkusKit catalog for agents", description: "Lets an agent you approve read the products on your shop. It can't change anything." },
  orders: { id: "dinkus-host-orders", displayName: "DinkusKit orders for agents", description: "Lets an agent you approve read order status and items, without customer or payment details. It can't change anything." },
} as const);
export type McpArea = keyof typeof MCP_PLUGINS;
export const MCP_VERSION = "0.1.0";

/** `plugins: [...dinkusMcp()]`. The tools stay off until the owner turns them on for each plugin in the admin. */
export function dinkusMcp() {
  return (["catalog", "orders"] as const).map((area) => ({
    ...MCP_PLUGINS[area], version: MCP_VERSION, format: "native" as const, entrypoint: "@dinkuskit/host/mcp-plugin", options: { area },
  }));
}
