#!/usr/bin/env node

/**
 * Keeps this repository out of the merchant's store. starter/ is all a merchant gets, so nothing in it may import a file
 * outside it: no app of this repository, no script, no test and not packages/host by its path, only @dinkuskit/host by its
 * name. What a store serves, starter/src, stays clear of the store's own scripts and tests too. packages/ may not reach
 * an app, the store or this repository's tooling. None of it counts as kept by a detour: a relative path, an alias, a link
 * and a file in between are all followed. No string may lead to an app's file either, since that is how a plugin or a
 * route names its code.
 *
 * The other way round, an app in apps/ adds to the store and replaces nothing in it but the slots apps/overlay.mjs lists:
 * its pages and public files may not take a place the store has, and its config may not move, alias or load the store's
 * files itself.
 *
 * What the store serves shoppers, starter/src and every file of this repository it imports, is Astro, CSS and plain
 * scripts: no .jsx or .tsx file, and no import of react, react-dom or @cloudflare/kumo, or of anything inside them such as
 * react/jsx-runtime. React stays in EmDash's admin, which starter/package.json still depends on for it.
 *
 * Nothing is run or built. Astro files are read with Astro's own compiler, so a page means here what it means in the
 * build. A file it can't read fails, and so does an import it can't find or that is worked out as it runs. Installed
 * packages aren't opened: one from a registry can't import the store's files.
 *
 * Usage: node scripts/check-import-boundaries.mjs [repository root]
 */
import { existsSync, globSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire, SourceMap } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { STARTER_SLOTS, planOverlay } from "../apps/overlay.mjs";

const fromAstro = createRequire(createRequire(import.meta.url).resolve("astro/package.json"));
const { transform } = await import(pathToFileURL(fromAstro.resolve("@astrojs/compiler-rs")).href);

/** What has to stay free of this repository's apps and tools. */
const GUARDED = ["packages", "starter"];
/** The store's own build: its config, its scripts and its tests. They may use one another, which what it serves may not. */
const STORE_BUILD = /^starter\/(?:astro\.config\.mjs$|scripts\/|tests\/)/u;
/** A store has no playground of its own either: a file by that name in starter/ is one that was left behind. */
const PLAYGROUND = /^(?:apps\/|starter\/(?:.*\/)?playground)/iu;
/** What none of it may reach. */
const FORBIDDEN = [
  [/^apps\/(?!playground\/)/u, "belongs to an app of this repository"],
  [PLAYGROUND, "belongs to the playground"],
  [/^scripts\//u, "is a repository script"],
  [/^tests\//u, "is a repository test"],
  [/^\.artifacts\//u, "is a local build artifact"],
];
/** Why a file may not be reached by one in `from`, "starter" or "packages"; `build` for the store's config, scripts and tests. */
function reasonAgainst(name, { from, build }) {
  const forbidden = FORBIDDEN.find(([pattern]) => pattern.test(name))?.[1];
  if (forbidden || /(?:^|\/)node_modules\//u.test(name) || name.startsWith("../")) return forbidden;
  if (from === "starter" && name.startsWith("packages/")) return "a store has only by its package's name";
  if (from === "starter" && !name.startsWith("starter/")) return "is outside the store";
  if (from === "packages" && name.startsWith("starter/")) return "belongs to the store";
  if (from === "starter" && !build && STORE_BUILD.test(name)) return "belongs to the store's build";
  return undefined;
}
/** The name of a playground folder or file, as `join(dir, "..", "playground", "contract.ts")` has it. */
const PLAYGROUND_NAME = /^playground(?:-[\w-]+)?(?:\.\w+)*$/u;
/** Loads the pinned plugins' own test doubles by a path it works out; no store ships it. */
const MAY_COMPUTE = /^packages\/host\/tests\//u;
/** Authenticated admin surfaces under /_emdash/admin, kept strictly apart from shopper storefront routes. */
const STORE_ADMIN = /^starter\/src\/admin\//u;
/** What the store serves shoppers. */
const STOREFRONT = /^starter\/src\/(?!admin\/)/u;
/** What the storefront may not import, by name or by a path inside it. */
const UI_PACKAGE = /^(?:react|react-dom|@cloudflare\/kumo|@dinkuskit\/inventory\/admin-ui)(?:\/|$)/u;
/** Files only React's JSX is written in. */
const UI_FILE = /\.[jt]sx$/u;
/** Files that hold no code. Every other kind has to be one `importsOf` can read. */
const NO_CODE = /(?:\.(?:jsonc?|ya?ml|sh|svg|png|jpe?g|gif|webp|avif|ico|woff2?|txt|xml|csv)|\/(?:LICENSE|\.[^/]+))$/u;

/** What a written extension may stand for: TypeScript is imported by the name of its output. */
const SOURCES = { ".js": [".ts", ".tsx", ".d.ts"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
const IMPLIED = [".ts", ".tsx", ".mts", ".js", ".mjs", ".jsx", ".d.ts", ".astro", ".json"];

const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const isFolder = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The file an import of `base` loads. A folder with a package.json of its own may lead elsewhere, so it isn't followed. */
function findSource(base) {
  const extension = Object.keys(SOURCES).find((candidate) => base.endsWith(candidate));
  const stem = extension ? base.slice(0, -extension.length) : base;
  return [base, ...(SOURCES[extension] ?? []).map((source) => stem + source), ...IMPLIED.map((source) => base + source),
    ...(existsSync(join(base, "package.json")) ? [] : IMPLIED.map((source) => join(base, `index${source}`)))].find(isFile);
}

function parse(path, text) {
  const kind = /\.[cm]?js$/u.test(path) ? ts.ScriptKind.JS : /\.[jt]sx$/u.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}
const lineOf = (source, node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
/** The line of `text` on which a part of it starts. */
const lineIn = (text, part) => text.slice(0, Math.max(0, text.indexOf(part))).split("\n").length;

/** An expression without its casts and parentheses, which the build drops before it looks for imports. */
function plain(node) {
  const wrapped = ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node);
  if (wrapped) return plain(node.expression);
  return ts.isPropertyAccessExpression(node) ? `${plain(node.expression)}.${node.name.text}` : node.getText();
}

/** What a node loads, by name: the names, and whether they are imports or globs. A string that is neither only names something. */
function namesIn(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier ? { names: [node.moduleSpecifier], kind: "import" } : null;
  if (ts.isExternalModuleReference(node)) return { names: [node.expression], kind: "import" };
  if (ts.isImportTypeNode(node)) return { names: [ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined], kind: "import" };
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) return { names: [node], kind: "name" };
  if (!ts.isCallExpression(node)) return null;
  const [first, options] = node.arguments, callee = plain(node.expression);
  if (/^(?:import|require(?:\.resolve)?|import\.meta\.resolve)$/u.test(callee)) return { names: [first], kind: "import" };
  if (callee !== "import.meta.glob") return null;
  // Its options can move where the patterns start.
  if (options && /\bbase\b|\.\.\./u.test(options.getText())) return { names: [undefined], kind: "glob" };
  return { names: first && ts.isArrayLiteralExpression(first) ? [...first.elements] : [first], kind: "glob" };
}

/** Everything a script loads or names, each `{ line, specifier, kind }`; no specifier when it is worked out as it runs. */
function scriptImports(path, text, originalLine = (line) => line + 1) {
  const source = parse(path, text);
  if (source.parseDiagnostics.length > 0) return null;
  const found = source.referencedFiles.map(({ fileName }) => ({ line: lineIn(text, fileName), specifier: fileName, kind: "import" }));
  const visit = (node, seen) => {
    const { names = [], kind } = seen.has(node) ? {} : namesIn(node) ?? {};
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart());
    for (const name of names) found.push({ line: originalLine(line, character), specifier: name && (ts.isStringLiteralLike(name) || kind === "name") ? name.text : null, kind });
    ts.forEachChild(node, (child) => visit(child, new Set([...seen, ...names])));
  };
  visit(source, new Set());
  return found;
}

/** The sheets a stylesheet imports, or takes a class from, and the files it only names. */
function styleImports(text, lineOfName = (name) => lineIn(text, name)) {
  const css = text.replace(/\/\*[\s\S]*?\*\//gu, "");
  const all = (pattern, kind) => [...css.matchAll(pattern)].map(([, name]) => ({ line: lineOfName(name), specifier: name, kind }));
  return [...all(/(?:@import\s*(?:url\(\s*)?["']?|\bfrom\s*["'])([^"')\s;]+)/gu, "style"), ...all(/(?<!@import\s*)url\(\s*["']?([^"')\s]+)/gu, "name")];
}

function astroImports(path, text) {
  const page = transform(text, { filename: path, normalizedFilename: path, sourcemap: "external", internalURL: "astro/compiler-runtime", resolvePath: (specifier) => specifier });
  if (page.diagnostics.some(({ severity }) => severity === "error")) return null;
  const origins = new SourceMap(JSON.parse(page.map));
  const parts = [
    // The page imports its own styles and scripts by its own name; those are read below.
    scriptImports(`${path}.ts`, page.code, (line, column) => (origins.findEntry(line, column).originalLine ?? 0) + 1)?.filter(({ specifier }) => !specifier?.startsWith(`${path}?astro&`)),
    ...page.scripts.map((script) => (script.type === "external" ? [{ line: lineIn(text, script.src), specifier: script.src, kind: "import" }]
      : scriptImports(`${path}.ts`, script.code, (line) => lineIn(text, script.code) + line))),
    ...page.css.map((css) => styleImports(css, (name) => lineIn(text, name))),
  ];
  return parts.includes(null) || parts.includes(undefined) ? null : parts.flat();
}

/** A Markdown page imports the layout its frontmatter names. */
function markdownImports(text) {
  const frontmatter = /^\s*(---|\+\+\+)\r?\n([\s\S]*?)\r?\n\1/u.exec(text)?.[2] ?? "";
  const layout = /^\s*["']?layout["']?\s*[:=]\s*(.+?)\s*$/mu.exec(frontmatter)?.[1].replace(/^(["'])(.*)\1$/u, "$2");
  return layout ? [{ line: lineIn(text, layout), specifier: layout, kind: "import" }] : [];
}

/** Every import in a file, or null when it can't be read. */
function importsOf(path, text) {
  if (/\.[cm]?[jt]sx?$/u.test(path)) return scriptImports(path, text);
  if (path.endsWith(".astro")) return astroImports(path, text);
  if (path.endsWith(".css")) return styleImports(text);
  if (path.endsWith(".md")) return markdownImports(text);
  return NO_CODE.test(path) ? [] : null;
}

/**
 * Every alias the code in `folder` can import by: its tsconfig.json's `paths` and `baseUrl`, which Astro follows too, and
 * Vite's in its astro.config.mjs. Each answers the paths an import may mean. The config is read here and never run, so one that
 * hides its aliases fails.
 */
function readAliases(home, folder, failures) {
  const aliases = [], prefix = folder === home ? "" : `${relative(home, folder)}/`;
  const tsconfigPath = join(folder, "tsconfig.json");
  if (existsSync(tsconfigPath)) {
    const { config, error } = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    const { options, errors } = ts.parseJsonConfigFileContent(config ?? {}, { ...ts.sys, readDirectory: () => [] }, folder, undefined, tsconfigPath);
    // 18003: it names no files, because none were looked for.
    if ([error, ...errors].some((problem) => problem && problem.code !== 18003)) failures.push(`${prefix}tsconfig.json can't be read, so its aliases can't be checked`);
    const { baseUrl, paths = {}, pathsBasePath = folder } = options;
    // With a baseUrl, "src/pages/x" needs no dots. A name that isn't a file there is a package's.
    if (baseUrl) aliases.push((specifier, glob) => (glob || findSource(resolve(baseUrl, specifier)) ? [resolve(baseUrl, specifier)] : []));
    for (const [pattern, targets] of Object.entries(paths)) {
      const [before, after] = pattern.split("*");
      aliases.push((specifier) => {
        const matches = after === undefined ? specifier === before : specifier.length >= before.length + after.length && specifier.startsWith(before) && specifier.endsWith(after);
        if (!matches) return [];
        const middle = after === undefined ? "" : specifier.slice(before.length, specifier.length - after.length);
        return targets.map((target) => resolve(baseUrl ?? pathsBasePath, target.replace("*", () => middle)));
      });
    }
  }
  const configPath = join(folder, "astro.config.mjs");
  if (existsSync(configPath)) {
    const config = parse(configPath, readFileSync(configPath, "utf8"));
    const constants = new Map(config.statements.filter(ts.isVariableStatement).flatMap(({ declarationList }) => [...declarationList.declarations]).map(({ name, initializer }) => [name.getText(), initializer]));
    const valueOf = (node) => (node && ts.isIdentifier(node) && constants.get(node.text) ? valueOf(constants.get(node.text)) : node);
    /** The path an alias names: a string, `new URL("…", import.meta.url)`, or either in fileURLToPath. */
    const pathOf = (named) => {
      const node = valueOf(named);
      if (!node) return null;
      if (ts.isStringLiteralLike(node)) return resolve(folder, node.text);
      if (ts.isNewExpression(node) && node.expression.getText() === "URL" && node.arguments?.[1]?.getText() === "import.meta.url") return pathOf(node.arguments[0]);
      if (ts.isCallExpression(node) && node.expression.getText() === "fileURLToPath") return pathOf(node.arguments[0]);
      if (ts.isPropertyAccessExpression(node) && ["href", "pathname"].includes(node.name.text)) return pathOf(node.expression);
      return null;
    };
    const visit = (node) => {
      if (ts.isObjectLiteralElementLike(node) && ["vite", "resolve", "alias"].includes(node.name?.getText().replace(/^["']|["']$/gu, ""))) {
        const value = valueOf(ts.isPropertyAssignment(node) ? node.initializer : ts.isShorthandPropertyAssignment(node) ? node.name : undefined);
        const entries = value && ts.isObjectLiteralExpression(value) ? [...value.properties] : null;
        const isAlias = node.name.getText().includes("alias");
        const read = isAlias && entries?.map((entry) => [entry.name?.text, ts.isPropertyAssignment(entry) ? pathOf(entry.initializer) : null]);
        if (!entries || entries.some((entry) => ts.isSpreadAssignment(entry)) || (read && read.some(([find, target]) => find === undefined || target === null))) {
          failures.push(`${prefix}astro.config.mjs:${lineOf(config, node)}: this \`${node.name.getText()}\` can't be read, so an alias in it can't be checked`);
        } else if (read) {
          for (const [find, target] of read) aliases.push((specifier) => (specifier === find ? [target] : specifier.startsWith(`${find}/`) ? [target + specifier.slice(find.length)] : []));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(config);
  }
  return (specifier, glob) => [...new Set(aliases.flatMap((alias) => alias(specifier, glob)))];
}

/** Every way the merchant's code reaches what it may not, as lines to print, and how many of its files were read. */
export function checkImportBoundaries(root) {
  const home = realpathSync.native(root), failures = [];
  const nameOf = (path) => relative(home, path).replaceAll("\\", "/");
  const storeHome = join(home, "starter");
  const resolveAlias = { starter: readAliases(home, storeHome, failures), packages: readAliases(home, home, failures) };
  /** Links are followed, as the build follows them, but for one that leads back into a folder it is in. */
  const filesIn = (folder, around = []) => {
    const real = realpathSync.native(folder);
    if (around.includes(real)) return [];
    return readdirSync(folder).map((name) => join(folder, name)).flatMap((path) => {
      if (!isFolder(path)) return isFile(path) ? [path] : [];
      return path.endsWith("node_modules") || /^(?:packages\/[^/]+|starter)\/(?:dist|runs|\.\w+)$/u.test(nameOf(path)) ? [] : filesIn(path, [...around, real]);
    });
  };
  const guarded = GUARDED.map((folder) => join(home, folder)).filter(isFolder).flatMap((folder) => filesIn(folder));
  /** Whether a string leads into an app: from the file's own folder, from the store's or the repository's root, or by its name alone. */
  const namesPlayground = (text, folder) => PLAYGROUND_NAME.test(text) || [folder, storeHome, home].some((from) => PLAYGROUND.test(nameOf(resolve(from, `./${text}`))));
  /** Each file to read, the one that first led to it, whose it is, and whether only the store's build runs it. What a file imports is held to its rule. */
  const reached = new Map(guarded.map((path) => {
    const name = nameOf(path);
    return [path, { from: null, rule: { from: name.startsWith("starter/") ? "starter" : "packages", build: STORE_BUILD.test(name) } }];
  }));
  /** What each file imports of React or Kumo, and the files of this repository it imports. */
  const uiImports = new Map(), edges = new Map();
  for (const [path, { from: first, rule }] of reached) {
    const file = nameOf(path), real = nameOf(realpathSync.native(path));
    const chain = [];
    for (let from = first; from; from = reached.get(from).from) chain.unshift(nameOf(from));
    const route = chain.length ? ` (reached from ${chain.join(" -> ")})` : "";
    if (reasonAgainst(real, rule)) { failures.push(`${file}: ${real === file ? "" : `is a link to ${real}, which `}${reasonAgainst(real, rule)}`); continue; }
    const imports = importsOf(path, readFileSync(path, "utf8"));
    if (!imports) { failures.push(`${file}: can't be read, so its imports can't be checked${route}`); continue; }
    for (const { line, specifier, kind } of imports) {
      const at = `${file}:${line}: `;
      if (specifier === null) {
        if (!rule.build && !MAY_COMPUTE.test(file)) failures.push(`${at}an import is worked out as it runs, so it can't be checked${route}`);
        continue;
      }
      if (kind === "name") {
        if (namesPlayground(specifier, dirname(path))) failures.push(`${at}names ${specifier}, which belongs to the playground${route}`);
        continue;
      }
      // Another site's address, or a glob's exception to its other patterns.
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(specifier) || (kind === "glob" && specifier.startsWith("!"))) continue;
      const bare = specifier.replace(/(?<=.)[?#].*$/u, "");
      if (kind === "import" && UI_PACKAGE.test(bare)) uiImports.set(path, [...(uiImports.get(path) ?? []), { at, bare }]);
      const beside = resolve(dirname(path), bare);
      // Vite reads a leading slash as the store's own root. One that starts with # is package.json's to resolve; none is in use.
      const bases = bare.startsWith("/") ? [join(rule.from === "starter" ? storeHome : home, bare)] : /^(?:\.{1,2}(?:\/|$)|#)/u.test(bare) || (kind === "style" && isFile(beside)) ? [beside] : resolveAlias[rule.from](bare, kind === "glob");
      for (const base of bases) {
        const hits = kind === "glob" ? globSync(base, { exclude: (name) => String(name) === "node_modules" }).filter(isFile) : [findSource(base)];
        for (const hit of hits) {
          const target = hit ? realpathSync.native(hit) : base, name = nameOf(target);
          // Judged by both names, so neither a link nor a file that isn't there yet is a way round.
          const reason = reasonAgainst(name, rule) ?? reasonAgainst(nameOf(hit ?? base), rule);
          if (reason) failures.push(`${at}imports ${nameOf(hit ?? base)}, which ${reason}${route}`);
          else if (/(?:^|\/)node_modules\//u.test(nameOf(base))) continue; // An installed package has no way back into the store.
          else if (!hit) failures.push(`${at}imports "${specifier}", which can't be found, so it can't be checked${route}`);
          else if (name.startsWith("../")) failures.push(`${at}imports "${specifier}", which is outside this repository${route}`);
          else {
            edges.set(path, [...(edges.get(path) ?? []), target]);
            if (!reached.has(target)) reached.set(target, { from: path, rule });
          }
        }
      }
    }
  }
  failures.push(...checkStorefront(guarded.filter((path) => STOREFRONT.test(nameOf(path))), uiImports, edges, nameOf));
  const apps = checkOverlays(home);
  return { failures: [...new Set([...failures, ...apps.failures])], files: guarded.length, apps: apps.count };
}

/** Every JSX file, React/Kumo/admin-ui import, or admin-surface import in the storefront, or in a file of this repository it reaches. */
function checkStorefront(storefront, uiImports, edges, nameOf) {
  const failures = [], via = new Map(storefront.map((path) => [path, null]));
  for (const [path, first] of via) {
    const chain = [];
    for (let from = first; from; from = via.get(from)) chain.unshift(nameOf(from));
    const route = chain.length ? ` (reached from ${chain.join(" -> ")})` : "";
    if (STORE_ADMIN.test(nameOf(path))) failures.push(`${nameOf(path)}: belongs to the admin workbench, which the storefront may not import${route}`);
    if (UI_FILE.test(path)) failures.push(`${nameOf(path)}: is a JSX file, which the storefront may not have; it is Astro, CSS and plain scripts${route}`);
    for (const { at, bare } of uiImports.get(path) ?? []) failures.push(`${at}imports ${bare}, which the storefront may not use; React and Kumo stay in EmDash's admin${route}`);
    for (const target of edges.get(path) ?? []) if (!via.has(target)) via.set(target, path);
  }
  return failures;
}

/** What only apps/overlay.mjs may do, since it is where the store's own files are looked up first. */
const OVERLAY_ONLY = /^(?:root|srcDir|publicDir|plugins|resolveId|load|transform|injectRoute|addMiddleware|updateConfig|addVirtualImports)$/u;
/** An alias an app may give: an installed package's name, which no import of the store's own files looks like. */
const PACKAGE_NAME = /^@?[a-z\d][\w.-]*(?:\/[\w.-]+)*$/u;

/** Every way an app in apps/ takes the place of a file of the store's that isn't a slot. */
function checkOverlays(home) {
  const failures = [], folder = join(home, "apps");
  const apps = isFolder(folder) ? readdirSync(folder).map((name) => join(folder, name)).filter(isFolder) : [];
  for (const dir of apps) {
    const app = relative(home, dir), slots = {};
    for (const file of readdirSync(dir).filter((name) => /\.[cm]?[jt]s$/u.test(name))) {
      const source = parse(join(dir, file), readFileSync(join(dir, file), "utf8"));
      const refuse = (node, why) => failures.push(`${app}/${file}:${lineOf(source, node)}: ${why}`);
      const visit = (node) => {
        const name = ts.isObjectLiteralElementLike(node) || ts.isBindingElement(node) ? node.name?.getText().replace(/^["']|["']$/gu, "") : undefined;
        const inEmdash = (at) => at && ((ts.isCallExpression(at) && at.expression.getText() === "emdash") || inEmdash(at.parent));
        if (name && OVERLAY_ONLY.test(name) && !inEmdash(node)) refuse(node, `sets \`${name}\`, which could replace the store's files; storeOverlay in apps/overlay.mjs is the way to add to the store`);
        if (name === "alias" || name === "slots") {
          const entries = ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer) ? node.initializer.properties : null;
          for (const entry of entries ?? [undefined]) {
            const key = entry && ts.isPropertyAssignment(entry) && entry.name && !ts.isComputedPropertyName(entry.name) ? entry.name.text : undefined;
            if (key === undefined) refuse(entry ?? node, `this \`${name}\` can't be read, so what it replaces can't be checked`);
            else if (name === "alias" && (!PACKAGE_NAME.test(key) || key === "@dinkuskit/host")) refuse(entry, `the alias ${key} could replace the store's files`);
            else if (name === "slots" && !STARTER_SLOTS.includes(key)) refuse(entry, `replaces starter/${key}, which is the store's own; an overlay may replace only ${STARTER_SLOTS.join(", ")}`);
            else if (name === "slots") slots[key] = ts.isStringLiteralLike(entry.initializer) ? entry.initializer.text : "";
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    try {
      planOverlay({ dir, slots, starter: join(home, "starter"), nameOf: (path) => relative(home, path) });
    } catch (error) {
      failures.push(`${app}: ${error.message}`);
    }
  }
  return { failures, count: apps.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { failures, files, apps } = checkImportBoundaries(process.argv[2] ?? resolve(import.meta.dirname, ".."));
  for (const failure of failures) console.error(`import boundaries: ${failure}`);
  if (failures.length > 0) process.exit(1);
  console.log(`import boundaries: ok (${files} merchant files, ${apps} overlays)`);
}
