import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { publishedPluginDir } from "../../../../scripts/lib/store-plugins.mjs";

/*
 * The plugins the host is written against. Commerce and Payments are the npm releases a store runs; Ship, which stores
 * install from the Registry, is packed once from its pinned public commit. Commerce's upgrade fixture and Payments'
 * provider stand-ins aren't published, so each plugin's source at its own release (package.json dinkuskit.sourcePins) is
 * fetched too, under ignored .artifacts, and never built for those two.
 */
const root = resolve(import.meta.dirname, "../../../..");
const { sourcePins } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dinkuskit;

function run(command, args, cwd) {
  const done = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${`${done.stdout}${done.stderr}`.slice(-2000)}`);
}

const PUBLISHED = new Set(["commerce", "payments"]);
/** Packed the way the Registry packs it. */
async function build(dir) {
  const { bundlePlugin } = await import("@emdash-cms/plugin-cli");
  const out = resolve(dir, ".host-build"), { tarballPath } = await bundlePlugin({ dir, outDir: out });
  run("tar", ["-xzf", tarballPath, "-C", out], dir);
}
const files = (name, dir) => (PUBLISHED.has(name)
  ? { manifest: resolve(publishedPluginDir(name, root), "manifest.json"), code: resolve(publishedPluginDir(name, root), "plugin.mjs") }
  : { manifest: resolve(dir, ".host-build/manifest.json"), code: resolve(dir, ".host-build/backend.js") });

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Longer than any build takes, so a lock this old was left by a stopped one. */
const LOCK_MS = 5 * 60_000;

/** The plugin and its source. Test files run side by side, so the first one fetches and builds, and the others wait. */
export async function pinnedPlugin(name) {
  const { commit } = sourcePins[name], dir = resolve(root, ".artifacts/host-plugins", name, commit), { manifest, code } = files(name, dir);
  // The npm packages are there or not; fetching the source again would not bring them.
  const ready = () => existsSync(dir) && (PUBLISHED.has(name) || (existsSync(manifest) && existsSync(code)));
  const lock = `${dir}.lock`;
  while (!ready()) {
    mkdirSync(resolve(dir, ".."), { recursive: true });
    try { mkdirSync(lock); } catch {
      if (Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > LOCK_MS) rmSync(lock, { recursive: true, force: true });
      await sleep(250);
      continue;
    }
    const work = `${dir}.work`;
    try {
      if (ready()) break;
      // Built beside its place and moved there whole, so a stopped build is never taken for a finished one.
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work, { recursive: true });
      run("git", ["init", "--quiet"], work);
      run("git", ["fetch", "--quiet", "--depth", "1", `https://github.com/dinkuskit/${name}.git`, commit], work);
      run("git", ["checkout", "--quiet", "--detach", commit], work);
      if (!PUBLISHED.has(name)) await build(work);
      rmSync(dir, { recursive: true, force: true });
      renameSync(work, dir);
    } finally { rmSync(lock, { recursive: true, force: true }); }
  }
  return { dir, commit, manifest: JSON.parse(readFileSync(manifest, "utf8")), code: readFileSync(code, "utf8") };
}
