# Changelog

## 0.1.0 (not published yet)

The first version.

- **Checkout.** `createStoreHost` starts, continues and settles checkout between Commerce and Payments with the store's own
  Stripe or Authorize.net keys, answers the providers' webhooks, and runs late payments, Ship and the courier each minute.
- **Build profile.** Commerce, Payments and Ship are called under the ids of the store's build profile
  (`DINKUS_COMMERCE_PROFILE`, baked in by Vite): their stable listings, or under `beta` their `-beta` ones. Any other
  value keeps checkout closed. No request can name a plugin.
- **Services.** `createStoreServices` keeps what a storefront runs on, request by request. Every request gets the
  merchant's own database, settings and checkout unless the store's own middleware gave that one request others.
- **Addresses.** `readTrustedReturnOrigin` reads the store's own origin from its settings alone, and `visitorIp` the
  visitor's address from Cloudflare.
- **Agents.** `@dinkuskit/host/mcp` adds four read-only tools to EmDash's MCP endpoint, off until an Administrator turns
  them on.

Works with EmDash `>=1.7.1 <2` (tested on 1.8.0), Astro 7 and Node 24.
