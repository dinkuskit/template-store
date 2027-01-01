/**
 * How an app in this folder runs the merchant's store with something of its own on top. The store is starter/, exactly
 * as a merchant gets it: Astro's root, pages, middleware and public files. An overlay only adds to it, as an Astro
 * integration:
 *
 * - every file under its src/pages becomes a page, and may not take an address the store has;
 * - its middleware runs after EmDash's and before the store's own;
 * - every file under its public/ is served beside the store's, and may not take the name of one;
 * - it may stand in for a store's file only where STARTER_SLOTS says the store leaves room for that.
 *
 * scripts/check-import-boundaries.mjs holds the same rules without building anything.
 */
import { cpSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const STARTER_DIR = fileURLToPath(new URL("../starter/", import.meta.url));
const REPOSITORY = resolve(STARTER_DIR, "..");

/** The store's files an overlay may replace. Each is empty in a merchant's store and there for this. */
export const STARTER_SLOTS = Object.freeze(["src/features/store-shell/DemoGuide.astro"]);

const PAGE_EXTENSIONS = new Set([".astro", ".ts", ".js", ".mjs", ".md", ".mdx", ".html"]);
const CONTENT_TYPES = Object.freeze({ ".pdf": "application/pdf", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".txt": "text/plain; charset=utf-8" });

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

/** The address Astro gives a file under src/pages. */
export function pagePattern(file) {
  const address = file.slice(0, -extname(file).length).replace(/(?:^|\/)index$/u, "");
  return `/${address}`;
}

const pagesOf = (dir) => filesUnder(join(dir, "src/pages")).filter((file) => PAGE_EXTENSIONS.has(extname(file)));

/** What an overlay adds and replaces. Throws where it would take something of the store's that is not a slot. */
export function planOverlay({ dir, slots = {}, starter = STARTER_DIR, nameOf = (path) => relative(REPOSITORY, path) }) {
  const taken = new Map(pagesOf(starter).map((file) => [pagePattern(file).toLowerCase(), file]));
  const pages = pagesOf(dir).map((file) => {
    const pattern = pagePattern(file);
    const owner = taken.get(pattern.toLowerCase());
    if (owner) throw new Error(`${nameOf(join(dir, "src/pages", file))} would replace the store's page starter/src/pages/${owner}.`);
    return { pattern, entrypoint: join(dir, "src/pages", file) };
  });
  const merchantAssets = new Set(filesUnder(join(starter, "public")).map((file) => file.toLowerCase()));
  const assets = filesUnder(join(dir, "public")).map((file) => {
    if (merchantAssets.has(file.toLowerCase())) throw new Error(`${nameOf(join(dir, "public", file))} would replace the store's file starter/public/${file}.`);
    return { file, path: join(dir, "public", file) };
  });
  const replacements = Object.entries(slots).map(([slot, file]) => {
    if (!STARTER_SLOTS.includes(slot)) throw new Error(`starter/${slot} is the store's own file; an overlay may replace only ${STARTER_SLOTS.join(", ")}.`);
    const from = resolve(starter, slot), to = resolve(dir, file);
    if (!to.startsWith(join(dir, "/"))) throw new Error(`The overlay slot starter/${slot} takes a file of ${nameOf(dir)}, not ${file}.`);
    for (const path of [from, to]) if (!existsSync(path)) throw new Error(`The overlay slot starter/${slot} needs ${nameOf(path)}, which is missing.`);
    return { slot, from, to };
  });
  return { pages, assets, replacements };
}

/**
 * Astro's folders for an app: it reads the store's own and writes to this repository's, so starter/ stays as it is
 * committed. Astro takes each from the folder it is run in, not from the config's, so they are absolute.
 */
export const overlayFolders = Object.freeze({
  root: STARTER_DIR,
  srcDir: join(STARTER_DIR, "src"),
  publicDir: join(STARTER_DIR, "public"),
  outDir: join(REPOSITORY, "dist"),
  cacheDir: join(REPOSITORY, "node_modules/.astro"),
});

const sameFile = (id, path) => id !== undefined && resolve(id.split("?", 1)[0]) === path;

/** The integration that puts an app's pages, middleware, files and slots on the store. List it after emdash(). */
export function storeOverlay({ name, dir, middleware, slots }) {
  const { pages, assets, replacements } = planOverlay({ dir, slots });
  return {
    name,
    hooks: {
      "astro:config:setup"({ injectRoute, addMiddleware, updateConfig }) {
        for (const { pattern, entrypoint } of pages) injectRoute({ pattern, entrypoint, prerender: false });
        if (middleware) addMiddleware({ order: "pre", entrypoint: resolve(dir, middleware) });
        if (replacements.length === 0) return;
        updateConfig({ vite: { plugins: [{
          name: `${name}:slots`,
          enforce: "pre",
          async resolveId(source, importer, options) {
            if (!importer || !replacements.some(({ slot }) => source.split("?", 1)[0].endsWith(slot.slice(slot.lastIndexOf("/") + 1)))) return null;
            const found = await this.resolve(source, importer, { ...options, skipSelf: true });
            const slot = replacements.find(({ from }) => sameFile(found?.id, from));
            return slot ? found.id.replace(/^[^?]*/u, slot.to) : null;
          },
        }] } });
      },
      "astro:server:setup"({ server }) {
        const byAddress = new Map(assets.map(({ file, path }) => [`/${file}`, path]));
        server.middlewares.use((request, response, next) => {
          const path = byAddress.get((request.url ?? "").split("?", 1)[0]);
          if (!path) return next();
          response.setHeader("Content-Type", CONTENT_TYPES[extname(path)] ?? "application/octet-stream");
          response.setHeader("Content-Length", statSync(path).size);
          response.end(readFileSync(path));
        });
      },
      "astro:build:done"({ dir: built }) {
        for (const { file, path } of assets) cpSync(path, fileURLToPath(new URL(file, built)), { errorOnExist: true, force: false });
      },
    },
  };
}
