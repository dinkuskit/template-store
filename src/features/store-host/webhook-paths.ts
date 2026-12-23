/**
 * The addresses Payments registers with Stripe and Authorize.net. Kept apart from the host so that the public boundary,
 * which runs before anything else, needs none of it. tests/unit/store-host.test.ts holds the two together.
 */
const WEBHOOK_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  "/webhooks/payments/stripe": "stripe",
  "/webhooks/payments/authorize-net": "authorize-net",
});

/** The provider an address belongs to, or null. Only the exact address counts, never an encoded one. */
export function providerOfWebhook(pathname: string): string | null {
  return Object.hasOwn(WEBHOOK_PROVIDERS, pathname) ? WEBHOOK_PROVIDERS[pathname]! : null;
}
