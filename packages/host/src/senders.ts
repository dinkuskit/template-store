import { checkSenders, type SenderProblem } from "@dinkuskit/courier";
import type { HostRuntime } from "./call.ts";
import { PLUGIN_IDS } from "./contract.ts";

/**
 * Which installed plugin each sender's name means. Receivers ask for news by the sender's Registry slug, and a mounted
 * plugin's id doesn't say its slug, so without this no order email leaves the store. Commerce is the only DinkusKit
 * plugin that sends news.
 */
export function courierSenders(): Readonly<Record<string, string>> {
  return Object.freeze({ "dinkus-commerce": PLUGIN_IDS.commerce });
}

/** What is wrong with the map for the plugins this store has; empty when it is sound. */
export const checkCourierSenders = (runtime: HostRuntime): Promise<SenderProblem[]> => checkSenders(runtime, { senders: courierSenders() });
