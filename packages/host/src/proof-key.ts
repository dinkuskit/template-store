import { createSettingsAccess, OptionsRepository, resolvePluginEncryptionKeys } from "emdash";
import { isMounted, type HostRuntime } from "./call.ts";
import { HOST_PROOF_KEY_SETTING, PLUGIN_IDS } from "./contract.ts";

/*
 * Payments proves each payment to Commerce with a key both hold (D10). The host derives it from the store's
 * EMDASH_ENCRYPTION_KEY, so there is nothing to type, back up or lose, and writes it into both plugins' encrypted
 * settings. It never goes through a plugin route, an answer or a log.
 */

export const ACTIVE_KID = "v1";
const SALT = "dinkuskit/host-proof";
const encoder = new TextEncoder();

/** HKDF-SHA256 of the store's key, 256 bits, as lowercase hex. */
export async function deriveHostProofKey(root: Uint8Array, kid: string = ACTIVE_KID): Promise<string> {
  const material = await crypto.subtle.importKey("raw", new Uint8Array(root), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: encoder.encode(SALT), info: encoder.encode(kid) }, material, 256);
  return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** One plugin's encrypted setting, through EmDash's own settings access. */
export function secretSetting(runtime: Pick<HostRuntime, "db">, plugin: "commerce" | "payments", key: string) {
  const access = createSettingsAccess(new OptionsRepository(runtime.db), PLUGIN_IDS[plugin], { [key]: { type: "secret", label: key } });
  return {
    /** Null when it was never saved. `value` is null when the store's key can't open it. */
    async read(): Promise<{ value: string | null; revision: string | null } | null> {
      try {
        return await access.getVersioned<string>(key);
      } catch (error) {
        if (error instanceof Error && error.name === "PluginSettingEncryptionError") return { value: null, revision: null };
        throw error;
      }
    },
    write: (value: string) => access.set(key, value),
  };
}

export type ProofKeySync =
  | { ready: true; kid: string; writes: number }
  | { ready: false; reason: "PLUGIN_MISSING" | "ENCRYPTION_KEY_MISSING" };

/**
 * Gives Commerce and Payments the same key, and writes only what differs: nothing when both have it, both after the
 * store's key changed. A setting the store's key can't open anymore counts as different. Safe to repeat and to overlap,
 * because every caller writes the same value.
 */
export async function syncHostProofKey(runtime: HostRuntime): Promise<ProofKeySync> {
  if (!isMounted(runtime, "commerce") || !isMounted(runtime, "payments")) return { ready: false, reason: "PLUGIN_MISSING" };
  const root = (await resolvePluginEncryptionKeys().catch(() => null))?.[0];
  if (!root) return { ready: false, reason: "ENCRYPTION_KEY_MISSING" };
  const ring = JSON.stringify({ activeKid: ACTIVE_KID, keys: { [ACTIVE_KID]: await deriveHostProofKey(root.key) } });
  let writes = 0;
  for (const plugin of ["commerce", "payments"] as const) {
    const setting = secretSetting(runtime, plugin, HOST_PROOF_KEY_SETTING);
    if ((await setting.read())?.value === ring) continue;
    await setting.write(ring);
    writes += 1;
  }
  return { ready: true, kid: ACTIVE_KID, writes };
}
