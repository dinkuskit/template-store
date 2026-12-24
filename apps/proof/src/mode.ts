import { isProofStorefrontProfile } from "../../../starter/src/features/store-shell/index.js";

export const PROOF_STORE_DESCRIPTION =
  "A neutral proof storefront for EmDash, Commerce, and Inventory.";

/** Whether a test may change the demonstrations' stock: only on a store started for the proofs. */
export function isProofMutationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isProofStorefrontProfile(env) && env.DINKUS_PROOF_MODE === "1";
}
