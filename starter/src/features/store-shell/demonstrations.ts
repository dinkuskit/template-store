import type { PublicPriceView } from "./price.js";
import { isProofStorefrontProfile } from "./profile.js";

/**
 * Two of the seed's product pages, "everyday-tee" and "canvas-cap", stand for stock that is counted and stock that is
 * not. A merchant's store has nothing behind them, so they stay previews. A test build of this store that runs its own
 * sample stock gives it to the pages here, and only the proof profile reads it.
 */
export type StoreDemonstrations = Readonly<{
  managed: Readonly<{ price: PublicPriceView; inventory: Readonly<{ available: string }> }>;
  unmanaged: Readonly<{ price: PublicPriceView; storefront: Readonly<{ status: string }> }>;
}>;

type DemonstrationSource = Readonly<{
  /** The page that explains both samples. */
  path: string;
  read: () => Promise<StoreDemonstrations>;
}>;

let source: DemonstrationSource | null = null;

export function provideDemonstrations(provided: DemonstrationSource | null): void {
  source = provided;
}

/** Whether the visitor is on the page that explains the samples. */
export function isDemonstrationsPath(pathname: string): boolean {
  return source !== null && isProofStorefrontProfile() && (pathname.replace(/\/+$/u, "") || "/") === source.path;
}

export function demonstrationsPath(): string | null {
  return source?.path ?? null;
}

export async function readDemonstrations(env: NodeJS.ProcessEnv = process.env): Promise<StoreDemonstrations | null> {
  return source && isProofStorefrontProfile(env) ? source.read() : null;
}
