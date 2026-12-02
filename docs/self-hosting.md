# Self-hosting this store

A store built from this template does not have to use the hosted DinkusKit
sign-in and payment services. A self-hosted store runs the same template,
unchanged, with two choices made outside the template:

1. Install **Commerce (self-hosted)** instead of Commerce.
2. Point Commerce's **Connect** at your own sign-in (pass service) address
   instead of the hosted DinkusKit sign-in.

Nothing else in the template changes: no service addresses to edit, no extra
environment variables, and no separate build. This page explains why, and the
steps an owner follows once the paired Commerce release ships the
self-hosted listing.

## Why nothing here changes

This template never calls a hosted `*.dinkuskit.com` service itself. The
shop, cart, feeds, and checkout pages talk only to the Commerce installed in
the same EmDash site, in-process and relative to the store's own address.
Commerce is the one place that knows about sign-in, payments, and shipping
services, and it learns those addresses from its own Connect step. So moving
to self-hosted services is a Commerce install-and-connect choice, not a
template change.

Two automated checks keep that true:

- `tests/unit/self-hosted-address-audit.test.ts` fails if shipping runtime
  code under `src/` names a hosted `dinkuskit.com` service host, such as the
  payments or shipping hosts. The only files allowed to name those hosts are
  the playground's pretend stand-in and demo surface, which a real store
  never mounts as its own service client. Shared schema names such as
  `dinkuskit.commerce.product-variants/v1` are identifiers, not addresses,
  and stay the same for hosted and self-hosted stores.
- The installed Commerce identity comes from one reviewed build profile
  (`src/features/commerce-profile/profiles.mjs`, selected with
  `DINKUS_COMMERCE_PROFILE`). Template code reads that one selected identity;
  it never writes a listing's runtime id or a hosted endpoint inline, so the
  storefront behaves the same whichever listing installed Commerce.

## Steps for the store owner

Do these in EmDash and Commerce admin, in order. The exact listing identity
and Connect field names come from the paired Commerce release; this template
adds no steps of its own.

1. Set up the store from the approved TemplateStore release exactly as in
   [v1 setup](v1-setup.md). Do not edit template source, and do not add
   template settings for payments, shipping, or sign-in addresses — there
   are none to set.
2. When setup asks which Commerce to install, choose **Commerce
   (self-hosted)** instead of Commerce. Everything the storefront reads —
   prices, availability, checkout — comes from the installed Commerce either
   way, so products and pages work the same.
3. Open the installed Commerce's settings and run its **Connect** step. A
   hosted store signs in at the hosted DinkusKit address here; on a
   self-hosted store, enter your own sign-in (pass service) address instead,
   then approve the connection once, as Connect describes. Payments and
   shipping services are reached through that connection, under your own
   addresses.
4. Add a product (Name, SKU, Regular price), publish the product page, then
   reload the Shop to confirm the catalog lists it, the same check as a
   hosted store. A new page starts as a draft and stays off the Shop until
   it is published, so the publish step comes before the Shop check.

If Commerce is not installed, or Connect has not finished, the storefront
fails closed — an empty shop and unavailable checkout — rather than falling
back to hosted addresses. That is expected until steps 2 and 3 are done.

## Status

This is the template side of self-hosting, and it is complete: the audit
above found no hosted service address in shipping runtime code to override.
The self-hosted Commerce listing itself ships with its paired Commerce
release (see the release gates in [v1 pairing](v1-pairing.md)); until that
release, there is no released self-hosted install to choose in step 2.
