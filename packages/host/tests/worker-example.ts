// The README's Worker, kept here so that the type checks compile it. It is not run.
import astro from "@astrojs/cloudflare/entrypoints/server";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { createStoreHost } from "@dinkuskit/host";
import { createScheduledHandler, PluginBridge } from "@emdash-cms/cloudflare/worker";
export { PluginBridge };
const host = createStoreHost({ emdashScheduled: createScheduledHandler() });
export default {
  fetch: (request: Request, env: unknown, ctx: ExecutionContext) => host.webhook(request, env, ctx) ?? astro.fetch(request, env as never, ctx as never),
  scheduled: host.scheduled,
};
