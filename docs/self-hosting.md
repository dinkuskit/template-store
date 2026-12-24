# Self-hosting this store

A store built from this template runs on your own Cloudflare account and takes payments with your own Stripe or
Authorize.net account. It needs no DinkusKit service to sell, take payments, refund or settle an order, so there is
nothing to switch over and no address to edit.

| Part | Where it runs |
| --- | --- |
| Shop, cart, checkout, admin | Your Worker and your D1 database ([`pnpm run deploy`](DEPLOY.md)) |
| Payments | Your Stripe or Authorize.net account, with keys you paste on **Store > Payment settings** |
| Order email | Cloudflare Email Sending from your own domain, or your SMTP server |
| Shipping labels | DinkusKit Ship's hosted service, only if you install and connect Ship |

## Steps

1. Run `pnpm run deploy` and open the one-time link it shows you to make the admin account.
2. Commerce, Payments and Email are already there. Install Ship in the admin if you want its labels. If you put
   Cloudflare Access in front of `/_emdash*`, first add [the bypasses your store needs](DEPLOY.md#rule), or Ship's
   Connect and your uploaded pictures stop at Access's login page.
3. Paste your Stripe or Authorize.net keys on **Store > Payment settings**.
4. Add a product (Name, SKU, Regular price) and publish the product page, then reload the Shop to see it listed. A new
   page starts as a draft and stays off the Shop until you publish it.

## What keeps it true

- `tests/unit/self-hosted-address-audit.test.ts` fails if shipping code under `src/` names a hosted `dinkuskit.com`
  service. Only the playground's pretend stand-in and demo pages may.
- `scripts/verify-host-checkout.mjs` runs checkout, settlement and the agents' tools on the built Worker and fails if it
  asks for any address but Stripe's, Authorize.net's and the public DNS lookup EmDash makes before a plugin's call.
- The installed Commerce's identity comes from one reviewed build profile
  (`src/features/commerce-profile/profiles.mjs`), never from an address.

With Commerce turned off the shop is empty, and with Payments turned off checkout stays closed. `/_emdash/api/dinkus/health`, opened as an
Administrator, says what is missing. See [checkout through the host](implementation/host-checkout.md).
