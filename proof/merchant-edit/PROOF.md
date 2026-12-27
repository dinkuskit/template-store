# Native editing on the storefront

This extends [the homepage layout work](https://github.com/dinkuskit/template-store/pull/394).
EmDash owns the entry, editor, permissions, drafts and publishing. An editor
can use [Edit mode](https://docs.emdashcms.com/guides/preview/) without
Canvas, Pi or a separate account.

| Rendered source | Click target |
| --- | --- |
| A page without a layout | Its own title and Portable Text content |
| A page with a layout | The entry's layout field, including repeated blocks |
| Home with legacy Portable Text | Home content |
| Shipping and returns | The policy's title, optional intro and body |
| Product short description or rich summary | The matching Products field, whichever is shown |
| Product detail blocks | Products details |
| Product heading | Products title only when that is the displayed source |

The starter does not define an intro field. Stores that add a string field
named `intro` can edit it when the policy renders it. This change adds no
collection fields or migrations. The test temporarily extends a disposable
schema to cover this case.

The product name from Commerce, price, stock, SKU, actions, computed metadata,
navigation, shared support section and placeholder copy are outside these page
annotations. The same applies to a missing page. Nested headline clicks open
the parent layout. The renderer keeps distinct Canvas keys for block selection.
Editing a field never confers publication rights.

## Reproduction

On Node 24.22.0 and pnpm 11.9.0, run the following from the repository root.

```sh
pnpm install --frozen-lockfile
bin/verify-web quick
pnpm exec playwright test tests/e2e/native-edit.spec.ts --project=chromium-desktop --project=chromium-mobile
pnpm exec playwright test tests/e2e/shipping-storefront-profile.spec.ts --project=shipping-chromium-desktop --project=shipping-chromium-mobile
pnpm starter:export --check
```

The [browser test](../../tests/e2e/native-edit.spec.ts) uses a disposable
store and a separate shopper browser context. It checks actual editor focus
for plain strings and Portable Text, the destination entry and field for
block popups, and the absence of editor controls and references for shoppers.
Screenshots go to `runs/merchant-edit/` locally. The test publishes only
synthetic fixtures inside the loopback store.

## Local results

- Quick verification passed with 320 workflow checks, 1,059 store tests,
  zero type errors or warnings, and five hints. The SQLite upgrade test
  starts two processes and now allows up to 30 seconds.
- The two new Edit mode cases and both shipping cases passed on desktop
  Chromium and Pixel 7 emulation. The latter exercise a CMS-owned product
  heading without Commerce. The test planner now groups all shipping tests
  using the same list as the server selector.
- In local development, duplicate ProseMirror plugin instances prevented
  inline rich text from rendering. Prebundling the Tiptap imports used by
  EmDash restored the text and keyboard focus.
- A local installer rehearsal combined these starter files with the merchant
  verification changes in [#395](https://github.com/dinkuskit/template-store/pull/395).
  The export contained 200 files and 15 explicit edit markers. The installer
  with this replacement archive scaffolded a project with no active workflow.
  A frozen offline install, type checks, five tests and the build passed.
  Browser checks used repository fixtures.

## Distribution

Existing stores need to adopt the corresponding template and development
configuration changes explicitly. Preserve their custom layouts, fallbacks
and schema. A starter update alone does not upgrade any installed store.

Before release, export the reviewed starter from the release commit. Sync
its verified archive and manifest into [the installer](https://github.com/dinkuskit/create).
Pack the candidate, scaffold a fresh project, verify the lockfile, run
`pnpm verify` and exercise Edit mode and anonymous shopping before publishing.
Repeat the scaffold check against the version actually published to npm.
The inspected `@dinkuskit/create@0.2.0` snapshot at `17483b90f7d7` predates
StoreHero and these edit annotations.
