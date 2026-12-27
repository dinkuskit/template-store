# Verify a generated store

The [starter command and optional GitHub workflow](../../starter/README.md#verify)
run without deployment credentials. The workflow is a README example. The archive
contains no active GitHub workflow. Root `pnpm verify` still runs `bin/verify-web full`.

## Reproduce

Use Node 24.22.0 and pnpm 11.9.0. From the repository root, run these commands on
a commit containing the starter changes.

```sh
pnpm install --frozen-lockfile
bin/verify-web quick
pnpm starter:export --check
pnpm scaffold:proof
sed -n '/^```yaml$/,/^```$/p' starter/README.md | sed '1d;$d' | actionlint -
```

The [scaffold proof](../../scripts/scaffold-proof.mjs) unpacks the committed archive
outside the repository, installs from the frozen lockfile with a fresh pnpm store,
visits the storefront and runs `pnpm verify` inside that store. Its additional
Worker and deployment dry runs stay in the maintainer suite.

## Observed locally

- Starter tree `397dd9cafc8d93a0422a765d017b608b4bb314cc` packed twice identically
  at 200 files and 1,973,564 unpacked bytes within the existing size limit.
- The [shopping test](../../starter/tests/storefront.test.mjs) used a temporary
  database and loopback HTTP. The home page linked to the demo mug, the cart
  accepted two mugs, another shopper saw an empty cart and GET `/checkout`
  displayed both mugs with payments closed. The test follows no redirects and
  submits no checkout or payment.
- The [workflow tests](../../tests/workflows/scaffold-proof.test.mjs) checked
  command order, the separate maintainer command and the read-only PR example.
  The example passed actionlint. No hosted workflow was enabled or exercised.
- Maintainer quick passed 322 workflow tests and 1,059 unit tests. Astro
  reported no errors or warnings and five hints. The clean scaffold took
  54.7 seconds for the install and 107.7 seconds for `pnpm verify` on this run.
- The full candidate scaffold proof passed, including the Worker build and
  deployment dry runs. Installation used npm packages with Git disabled.

## Review follow-up

The results above cover the first candidate. Review found that losing the dev
server output hid the reason a retired configuration stopped setup. Verification
now keeps only the last 4 KiB of output and explains recognized startup errors
without echoing arbitrary server text. All eight tests in
`node --test tests/workflows/scaffold-proof.test.mjs` passed, including a real
failed startup with `DINKUS_CATALOG_PROFILE=native-development`. The test
requires the instruction to unset the option and checks that the original
configuration message is withheld.

As a separate control, removing the product heading from a disposable copy
stopped verification before build. Restoring it passed all three phases.

## Browser verification after opening the editor

The mobile CI run and its rerun lost the connection on the first write
after the layout popup. The test now reads the entry first and checks that
opening the editor left the layout unchanged. Only that GET can retry one
connection reset. Writes are never retried. Both viewport tests passed with
the readback on disposable local stores.

```sh
pnpm exec playwright test tests/e2e/upstream-blocks.spec.ts --project=chromium-desktop --project=chromium-mobile
```
