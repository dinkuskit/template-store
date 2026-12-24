import type { StoreDemonstrations } from "../../../starter/src/features/store-shell/index.js";
import type { ManagedProductAvailability } from "./features/managed-product-availability/index.js";
import type { UnmanagedProductSellability } from "./features/unmanaged-product-sellability/index.js";

/** The page the store's sample products point to. */
export const PROOF_DEMONSTRATIONS_PATH = "/proof";

type ProofDemonstrations = StoreDemonstrations & Readonly<{ managed: ManagedProductAvailability; unmanaged: UnmanagedProductSellability }>;

/** The stock behind the store's two sample products: one counted by @dinkuskit/inventory, one with a hand-set status. */
export async function readProofDemonstrations(): Promise<ProofDemonstrations> {
  const [{ managedProductAvailabilityRuntime }, { unmanagedProductSellabilityRuntime }] = await Promise.all([
    import("./features/managed-product-availability/index.js"),
    import("./features/unmanaged-product-sellability/index.js"),
  ]);
  const [managed, unmanaged] = await Promise.all([managedProductAvailabilityRuntime.read(), unmanagedProductSellabilityRuntime.read()]);
  return { managed, unmanaged };
}
