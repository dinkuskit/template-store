# First-class page blocks and local upgrade

This starter uses EmDash **1.8.0** first-class `blocks` for page-level
composition. `pages.content` remains Portable Text and is not converted
implicitly. The homepage prefers a non-empty `pages.layout`; otherwise it keeps
rendering the existing Portable Text renderer, including local compatibility
components for the retained legacy page-hero, fact-rail, and query-card nodes.
The existing Commerce catalog, merchandise demo, and availability panels are
independent of this choice.

## Page blocks

New stores start with **Store hero** in the Home page layout. Open Edit mode
and select the hero to open the page layout in EmDash admin. Expand Store
hero and edit **Headline**. The page title is a separate field. You can also
start in Pages → Home. This works with Canvas and Pi disabled.

Use Split for a side-by-side image and text on wide screens, Full bleed for a
background image, or Compact for a smaller introduction. Without an image the
starter keeps its illustrated background. A duplicated hero has its own key
and content. Home opener remains available for existing layouts. Changing the
starter does not convert existing Home openers or publish changes.

EmDash owns the versioned `store_hero`, `home_opener`, `rich_text` and
`query_card` blocks in `pages.layout`. The local Astro components render them.
The two hero renderers mark the saved block key and headline for optional
visual editing. These markers grant no write access. The `/section` command
applies only to Portable Text.

A Query Card accepts one source collection and a limit from 1 through 24. It
queries only published records and renders title, text, image, and a safe link.
No filters, pagination, price, stock, or cart behavior is included. Old
`dinkus.query-card` nodes continue through the Portable Text renderer.

## Fresh starter and initialized starter

A fresh install seeds the first-class layout. An already-initialized database
does not receive a new field or new seed content just because the source changes.
EmDash 1.8.0 `seed --on-conflict=skip` registers Store hero and preserves
the existing Pages collection, including its layout restrictions. Using
`--on-conflict=update` can overwrite seeded page content. Leave that option off
when upgrading a local starter with existing content.

1. Stop the server and back up its SQLite database.
2. Apply the seed with `--on-conflict=skip` to register the versioned block
types without changing existing entries.
3. In EmDash Admin → Content Types → Pages, check the optional `layout`
field. For an existing layout, add `store_hero` to the allowed types and
retain the others. If missing, add a Blocks field with slug `layout` and
allow `store_hero`, `home_opener`, `rich_text` and `query_card` (maximum
50 blocks). Save the schema.
4. Run the migration tool in preview mode; review the proposed output before
using its guarded `--apply` mode.

```bash
sqlite3 starter/.artifacts/dev/content.db ".backup starter/.artifacts/dev/pre-schema-original.db"
pnpm exec emdash seed --database=starter/.artifacts/dev/content.db --uploads-dir=starter/.artifacts/dev/uploads --on-conflict=skip starter/seed/seed.json
```

The new schema does not copy existing `content` into `layout`. The migration
tool defaults to preview-only and emits a proposed layout from the current Home
entry. It groups ordinary Portable Text nodes into
`rich_text`, maps a Dinkus hero plus following fact rail into one copied
`home_opener`, and maps a Dinkus Query Card into the local `query_card`. It
preserves the original `content`, existing layout is never overwritten, and a
second apply is a no-op. Unknown/ordinary Portable Text is retained verbatim in
`rich_text` blocks. Standalone or reordered fact rails stay Portable Text-compatible;
they do not become opener cards with empty headings.

For an authenticated local dev session, use the guarded API mode only after a
verified backup:

```bash
DINKUS_EMDASH_DB_PATH=starter/.artifacts/dev/content.db \
DINKUS_EMDASH_BACKUP_PATH=starter/.artifacts/dev/apply-snapshot-20261001-<unique>.db \
DINKUS_EMDASH_SESSION_COOKIE='<session cookie>' \
DINKUS_EMDASH_MIGRATION_CONFIRM='apply:<home-entry-id>' \
node scripts/migrate-home-layout.mjs --apply --base-url=http://127.0.0.1:4321
```

The first backup is the immutable pre-schema original used for rollback if seed
application needs to be reversed. Apply mode creates a separate, new
pre-apply snapshot and refuses to overwrite an existing path; use a new unique
snapshot path for every attempt. Keep both files. To roll back, stop the local
server, copy the verified pre-schema original (or the verified pre-apply
snapshot) to a separate disposable database first, run `PRAGMA integrity_check`,
then replace the local database only after that copy has the expected original
content and revisions.

The script requires the exact Home ID confirmation and verified backup paths,
refuses to proceed unless the new snapshot passes SQLite `integrity_check`, and refuses to replace a
non-empty layout, updates only the existing entry's `layout` while retaining
`content`, and verifies both fields after save. For a dry run, pipe the JSON response from
`/_emdash/api/content/pages/home` into the script without `--apply`; it prints
proposed `layout` JSON and performs no writes. The cookie is only read from the environment and never printed. Apply mode
rejects non-loopback, HTTPS, path/query-bearing, and credential-bearing URLs;
API fetches also refuse redirects. This operator workflow is for a
throwaway/local starter; it is not a live-site or production migration
authorization.

## Revision, rollback, and mixed-runtime boundary

Block values retain `_type`, `_version`, and `_key`; EmDash page revisions store
both `content` and `layout`. Before switching a page, retain its pre-migration
revision and database backup. Rollback restores the old revision's Portable
Text and leaves the new schema field available but unused. Do not remove the
`layout` field during rollback. Sites older than EmDash 0.39 must first deploy
an unknown-field read-only/write-rejection-protected release to every runtime
before adding a blocks field. This starter pin is 1.0.1. Do not mix an older
runtime that could rewrite unknown blocks JSON as text.

## Proof boundaries

`bin/verify-web full` exercises desktop/mobile UI, admin editing, anonymous
public rendering, and the authenticated public Edit-mode toolbar for `blocks`
field cards. The first-class blocks remain card-edited in admin; this does not
claim inline editing in public Edit mode. The migration proof runs against an
initialized database separately from fresh seed proof. A bounded production
`dist/server` fixture proves registered missing-native and nested Portable Text
fallback without treating Astro DEV as production. The Portable Text
compatibility test remains the owner of its retained renderer contract;
first-class layout proof owns the new schema/renderer
and preservation/rollback contract.
