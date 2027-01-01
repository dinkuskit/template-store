import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// The plugins this repository's tests and playground build from their public source, at the commits package.json pins
// (dinkuskit.sourcePins and dinkuskit.playgroundPlugins). A merchant's store has no such pins: it runs npm releases.

export const PIN_STAMP = ".dinkus-source-commit";

/** Record the exact fetched commit in `dir` so commit verification works after `.git` is stripped. */
export function writePinStamp(dir, commit) {
  if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) {
    throw new Error(`Refusing to write invalid pin stamp commit: ${commit}`);
  }
  writeFileSync(resolve(dir, PIN_STAMP), `${commit}\n`, "utf8");
}

/** Remove a disposable checkout's nested `.git` directory so lifecycle sweepers never flag it as nested VCS. */
export function stripNestedGit(dir) {
  rmSync(resolve(dir, ".git"), { recursive: true, force: true });
}

/** One pin of package.json, checked. `tagged` also asks for the release tag the commit has. */
export function readPin(root, group, name, { tagged = false } = {}) {
  const pin = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dinkuskit?.[group]?.[name];
  if (
    pin?.repository !== `https://github.com/dinkuskit/${name}.git` ||
    !(pin.tag === undefined ? !tagged : /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(pin.tag)) ||
    !/^[0-9a-f]{40}$/u.test(pin.commit ?? "")
  ) {
    throw new Error(`package.json dinkuskit.${group}.${name} must name the public repository, a full commit and ${tagged ? "its" : "any"} release tag.`);
  }
  return { repository: pin.repository, ...(pin.tag ? { tag: pin.tag } : {}), commit: pin.commit };
}

/** The commit recorded in `dir` (via `.dinkus-source-commit` stamp or `.git` HEAD), or null. */
export function headOf(dir) {
  const stamp = resolve(dir, PIN_STAMP);
  if (existsSync(stamp)) {
    const observed = readFileSync(stamp, "utf8").trim();
    if (/^[0-9a-f]{40}$/u.test(observed)) return observed;
  }
  const result = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * The pin's build in `dir`, fetched and built when missing: the exact commit, `npm ci` without scripts, `beforeBuild`'s
 * commands, `npm run build`. `isBuilt` says whether a folder holds the build.
 */
export function ensurePinnedBuild({ label, pin, dir, root, isBuilt, beforeBuild = [], log = console.log }) {
  const ready = `${label}: ${pin.tag ? `${pin.tag} ` : ""}${pin.commit.slice(0, 12)} built`;
  if (isBuilt(dir) && headOf(dir) === pin.commit) {
    writePinStamp(dir, pin.commit);
    stripNestedGit(dir);
    log(ready);
    return dir;
  }
  if (!dir.startsWith(`${resolve(root, ".artifacts")}/`)) throw new Error(`Refusing to build ${label} outside .artifacts.`);
  const run = (command, args, cwd = dir) => {
    const result = spawnSync(command, args, { cwd, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with status ${result.status ?? "unknown"}`);
  };
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run("git", ["init", "--quiet", dir], root);
  run("git", ["remote", "add", "origin", pin.repository]);
  run("git", ["fetch", "--quiet", "--depth", "1", "origin", pin.commit]);
  run("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  if (headOf(dir) !== pin.commit) throw new Error(`${label}: the fetched source did not resolve to ${pin.commit}`);
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  for (const [command, ...args] of beforeBuild) run(command, args);
  run("npm", ["run", "build"]);
  if (!isBuilt(dir)) throw new Error(`${label}: ${pin.commit} built no plugin under ${dir}`);
  writePinStamp(dir, pin.commit);
  stripNestedGit(dir);
  log(ready);
  return dir;
}
