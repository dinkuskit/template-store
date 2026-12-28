# Store hero in the native page layout

Use Node 24.22.0 and pnpm 11.9.0 with the locked dependencies. The tests run
against disposable local data using EmDash 1.8.0.

```sh
bin/verify-web quick
pnpm exec playwright test tests/e2e/upstream-blocks.spec.ts \
  tests/e2e/managed-product-availability.spec.ts \
  tests/e2e/unmanaged-product-sellability.spec.ts \
  --project=chromium-desktop --project=chromium-mobile
```

- [Native editing and rendering](../../tests/e2e/upstream-blocks.spec.ts) checks the
  fresh hero, duplicates it in EmDash admin and changes only the copy's headline.
  The two block keys differ and the page title stays unchanged. In Edit mode,
  selecting the headline opens the page's layout field in EmDash admin.
- The same test verifies the rendered image after a local upload, all three
  layouts, Portable Text fallback, revision restore and the retained
  `home_opener` renderer. The browser run writes screenshots under
  `runs/upstream-blocks-20260926/browser/` for both Chromium projects.
- [Existing stores](../../tests/unit/page-layout-upgrade.test.ts) checks that
  applying the seed in skip mode registers the block while preserving page rows
  and the existing layout restrictions. Follow the [upgrade steps](../../docs/implementation/upstream-blocks-transition.md)
  to allow a new Store hero on an older installation.

The native editor and storefront run without Canvas or Pi. The block and field
attributes identify possible targets. Any editor must separately verify the
saved revision, unique key, allowed field and current permissions. Publication
in these tests affects only the disposable local fixture.

## Fresh install and packaged starter

Run `pnpm starter:export --check` to verify the archive independently of the
repository overlay. The local export reproduced 200 files and 1,974,262
unpacked bytes. The archive contains the native schema and both renderers.
No separate block package or editor plugin is required.

On the starter source at `4514313ecb46e8243901b163b6cc2aadcef4eaa5`,
1,059 store tests, 320 workflow tests and all six targeted Chromium cases
passed. The new instance uses `starter-store-hero`. The original instance
uses `store-home-opener`. Neither string is a universal selector for a
duplicated block. Read the unique key saved by EmDash for that instance.
