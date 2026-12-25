import { resolve } from "node:path";
import { hasRegistryBuild } from "../../starter/scripts/lib/paired-commerce.mjs";
import { commerceProfile } from "../../starter/src/features/commerce-profile/profiles.mjs";
import { ensurePinnedBuild, readPin } from "./pinned-build.mjs";

// The Commerce the playground runs, and the source of the one the store runs. The store itself mounts the npm release
// starter/package.json pins (starter/scripts/lib/paired-commerce.mjs); only the playground, which stays on an earlier
// release, builds Commerce from its public source.

const projectRoot = resolve(import.meta.dirname, "../..");

/** The source of the Commerce release the store runs. Tests take fixtures from it; the store runs the npm package. */
export function pairedCommercePin(root = projectRoot) {
  return readPin(root, "sourcePins", "commerce");
}

/**
 * The released Commerce the playground runs. It has a pin of its own while its checkout still goes through the hosted
 * Payments service: the store's Commerce asks for no network, and only @dinkuskit/host carries its payments.
 */
export function playgroundCommercePin(root = projectRoot) {
  return readPin(root, "playgroundPlugins", "commerce", { tagged: true });
}

/** The Registry package the pin's build is: a pre-release tag is the beta package, everything else the stable one. */
export function pairedCommerceProfile(pin) {
  return pin.tag?.includes("-") ? "beta" : "stable";
}

/** The Registry id the playground installs its own Commerce release under. */
export function playgroundCommerceRuntimeId(env = process.env, root = projectRoot) {
  return commerceProfile(env.DINKUS_COMMERCE_PROFILE ?? pairedCommerceProfile(playgroundCommercePin(root))).runtimeId;
}

/** Where the pin's build lives, one directory per commit, under ignored .artifacts. */
export function pairedCommerceDefaultDir(pin, root = projectRoot) {
  return resolve(root, ".artifacts/paired-commerce", pin.commit);
}

/** The playground's Commerce release, fetched and built when missing. Returns its directory. */
export function ensurePlaygroundCommerceBuild({ root = projectRoot, log = console.log, pin = playgroundCommercePin(root) } = {}) {
  return ensurePinnedBuild({
    label: "paired commerce", pin, root, log, dir: pairedCommerceDefaultDir(pin, root), isBuilt: hasRegistryBuild,
    // A beta tag sits on a main commit whose files still carry the last release's version: Commerce's Cut beta
    // stamps the beta version into its checkout before building and never commits it. Do the same, so the
    // build is the one the beta listing published.
    beforeBuild: pairedCommerceProfile(pin) === "beta" ? [["node", "scripts/release-flow.mjs", "stamp-beta-version", "--version", pin.tag.slice(1)]] : [],
  });
}
