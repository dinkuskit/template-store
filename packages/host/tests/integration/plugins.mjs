import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

/*
 * The plugins the host is written against. Commerce and Payments are the npm releases a store runs; Ship, which stores
 * install from the Registry, is packed once from its pinned public commit. Commerce's upgrade fixture and Payments'
 * provider stand-ins aren't published, so each plugin's source at its own release (package.json dinkuskit.sourcePins) is
 * fetched too, under ignored .artifacts, and never built for those two.
 */
const root = resolve(import.meta.dirname, "../../../..");
const { dependencies, dinkuskit: { sourcePins } } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

function run(command, args, cwd) {
  const done = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${`${done.stdout}${done.stderr}`.slice(-2000)}`);
}

/** The npm releases' built sandbox files. Payments' package has no `exports`, so its file is named by path. */
const PUBLISHED = new Map([["commerce", "@dinkuskit/commerce/sandbox"], ["payments", "@dinkuskit/payments/dist/sandbox/plugin.mjs"]]);
function publishedDir(name) {
  const dir = dirname(createRequire(resolve(root, "package.json")).resolve(PUBLISHED.get(name)));
  const { version } = JSON.parse(readFileSync(resolve(dir, "../../package.json"), "utf8")), pinned = dependencies[`@dinkuskit/${name}`];
  // A stale install would prove the host against another release than the one stores run.
  if (version !== pinned) throw new Error(`package.json pins @dinkuskit/${name} ${pinned}, but ${version} is installed. Run \`pnpm install --frozen-lockfile\`.`);
  return dir;
}
/** Packed the way the Registry packs it. */
async function build(dir) {
  const { bundlePlugin } = await import("@emdash-cms/plugin-cli");
  const out = resolve(dir, ".host-build"), { tarballPath } = await bundlePlugin({ dir, outDir: out });
  run("tar", ["-xzf", tarballPath, "-C", out], dir);
}
const files = (name, dir) => (PUBLISHED.has(name)
  ? { manifest: resolve(publishedDir(name), "manifest.json"), code: resolve(publishedDir(name), "plugin.mjs") }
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
