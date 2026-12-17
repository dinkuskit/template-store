import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commerceProfile } from "../commerce-profile/profiles.mjs";

/**
 * Commerce, Payments and Ship as the playground installs them: their Registry bundles, run inside the
 * visitor's own store (GrillTrack playground-plugins-in-store-20261023). Payments and Ship are packed from
 * their release tags; Commerce is the store's pinned Registry build (template-one-build-registry-20261031),
 * all prepared by scripts/prepare-playground-plugins.mjs.
 */
export const PLAYGROUND_REGISTRY_PLUGINS = ["commerce", "payments", "ship"];
/**
 * The Commerce package the store pins: Vite defines it for the Worker; at config time it is read when asked,
 * because the playground config sets DINKUS_COMMERCE_PROFILE from the pin only after this module is imported.
 */
function commercePackage() {
  return typeof __DINKUS_COMMERCE_PROFILE__ === "undefined"
    ? (globalThis.process?.env?.DINKUS_COMMERCE_PROFILE ?? "stable")
    : __DINKUS_COMMERCE_PROFILE__;
}
/** The ID a store gives each plugin when it installs it from the Registry; Connect builds its return links from it. */
export const PLAYGROUND_INSTALLED_PLUGIN_IDS = Object.freeze({
  get commerce() {
    return commerceProfile(commercePackage()).runtimeId;
  },
  payments: "r_3brsc2on3bu673rn",
  ship: "r_ehdlg5cxkb3ffqvr",
});

/** A prepared plugin's Registry manifest (config time only). */
export function playgroundPluginManifest(name) {
  const packed = new URL(`../../../.artifacts/playground-plugins/${name}/package/`, import.meta.url);
  try {
    return JSON.parse(readFileSync(new URL("manifest.json", packed), "utf8"));
  } catch {
    throw new Error(`The ${name} Registry bundle is missing; run pnpm prepare:sources first.`);
  }
}

export function playgroundRegistryPlugins() {
  return PLAYGROUND_REGISTRY_PLUGINS.map((name) => {
    const packed = new URL(`../../../.artifacts/playground-plugins/${name}/package/`, import.meta.url);
    const manifest = playgroundPluginManifest(name);
    return {
      id: PLAYGROUND_INSTALLED_PLUGIN_IDS[name],
      version: manifest.version,
      format: "standard",
      entrypoint: fileURLToPath(new URL("backend.js", packed)),
      capabilities: manifest.capabilities,
      allowedHosts: manifest.allowedHosts,
      storage: manifest.storage,
      routes: manifest.routes,
      hooks: manifest.hooks,
      adminPages: manifest.admin?.pages ?? [],
      adminWidgets: manifest.admin?.widgets ?? [],
      editorPanels: manifest.admin?.editorPanels ?? [],
      settingsSchema: manifest.admin?.settingsSchema,
    };
  });
}

/** The page in each plugin that its Connect returns to. */
const PLUGIN_HOME = { commerce: "settings", payments: "status", ship: "shipping" };
/** The playground's page about Connect: in a real store these links open DinkusKit.com or Ship. */
export const PLAYGROUND_CONNECT_PAGE = "/connect-to-dinkuskit";

const SHIP_PRACTICE_CANCEL_TEXT = "The practice label is thrown away. The order stays as it is in Commerce.";
const PLAYGROUND_PRACTICE_CANCEL_TEXT = "This discards the practice label. If the order still uses this label's tracking number, it moves back to Processing without tracking.";

/** Hosted Ship leaves the order unchanged. The playground stand-in reopens an order still using the label. */
function explainPlaygroundPracticeCancellation(body) {
  if (!body.includes(SHIP_PRACTICE_CANCEL_TEXT)) return body;
  let reply;
  try { reply = JSON.parse(body); }
  catch { return body; }
  if (reply?.success !== true || !Array.isArray(reply.data?.blocks)) return body;
  let changed = false;
  for (const block of reply.data.blocks) {
    if (block?.type !== "actions" || !Array.isArray(block.elements)) continue;
    for (const button of block.elements) {
      if (button?.type !== "button" || typeof button.action_id !== "string" || !button.action_id.startsWith("cancel:")) continue;
      if (button.confirm?.text !== SHIP_PRACTICE_CANCEL_TEXT) continue;
      button.confirm.text = PLAYGROUND_PRACTICE_CANCEL_TEXT;
      changed = true;
    }
  }
  return changed ? JSON.stringify(reply) : body;
}

/** Retarget plugin links inside the playground, and explain its practice-label cancellation on Ship's Admin route. */
export function playgroundPluginReplyRewriter(pathname, origin) {
  const name = PLAYGROUND_REGISTRY_PLUGINS.find((candidate) =>
    pathname.startsWith(`/_emdash/api/plugins/${PLAYGROUND_INSTALLED_PLUGIN_IDS[candidate]}/`));
  if (!name) return null;
  const id = PLAYGROUND_INSTALLED_PLUGIN_IDS[name];
  const shipAdmin = name === "ship" && pathname === `/_emdash/api/plugins/${id}/admin`;
  const back = encodeURIComponent(`/_emdash/admin/plugins/${id}/${PLUGIN_HOME[name]}`);
  const page = `${origin}${PLAYGROUND_CONNECT_PAGE}`;
  return (body) => {
    const linked = body
      .replaceAll("https://dinkuskit.com/account/connect?connection_id=", `${page}?back=${back}&connection_id=`)
      .replace(/https:\/\/ship\.dinkuskit\.com\/stores\/[^"\\]*/g, `${page}?back=${back}&from=ship`);
    return shipAdmin ? explainPlaygroundPracticeCancellation(linked) : linked;
  };
}
