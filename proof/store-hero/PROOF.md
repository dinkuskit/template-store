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
