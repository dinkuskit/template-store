import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Moves each playground plugin pin in package.json, Commerce's included, to
// that repository's latest stable GitHub release (prereleases are never
// picked), by exact tag and commit. The store's own pins
// (dinkuskit.sourcePins) are never moved here. The playground still pays
// through the hosted Payments service, which only its Commerce and Payments
// release lines do, so those two take patch releases only. A pin on a beta of
// a newer version than that release stays until a stable release reaches it, so
// the playground never goes back to a Commerce it cannot run
// (template-no-commerce-box-20261029).
// The "Update playground plugins" workflow opens the result as a PR, so every
// bump gets its own preview and review before it goes live.

const root = resolve(import.meta.dirname, "..");
const manifestPath = resolve(root, "package.json");
const source = readFileSync(manifestPath, "utf8");
const manifest = JSON.parse(source);
const pins = Object.entries(manifest.dinkuskit?.playgroundPlugins ?? {});

const HOSTED_CHECKOUT = new Set(["commerce", "payments"]);
const parts = (tag) => tag.slice(1).split(".").map(Number);

/** The newest stable release, or the newest patch of the pinned release line for a plugin that has to stay on it. */
async function latestStableTag(name, pinned) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "dinkuskit-template-store" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/dinkuskit/${name}/releases?per_page=100`, { headers });
  if (!response.ok) throw new Error(`Could not read the ${name} releases (HTTP ${response.status}).`);
  const line = HOSTED_CHECKOUT.has(name) ? `${pinned.split(".").slice(0, 2).join(".")}.` : "v";
  const tags = (await response.json()).filter(({ prerelease, draft, tag_name: tag }) => !prerelease && !draft && /^v\d+\.\d+\.\d+$/u.test(tag) && tag.startsWith(line)).map(({ tag_name: tag }) => tag);
  if (tags.length === 0) throw new Error(`${name} has no stable ${line}* release.`);
  return tags.sort((a, b) => parts(b).map((part, index) => part - parts(a)[index]).find((differs) => differs !== 0) ?? 0)[0];
}

function tagCommit(repository, tag) {
  const result = spawnSync("git", ["ls-remote", repository, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ls-remote failed for ${repository} ${tag}.`);
  const lines = result.stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t"));
  // An annotated tag lists its commit on the ^{} line; a lightweight tag only has the first.
  const peeled = lines.find(([, ref]) => ref.endsWith("^{}")) ?? lines[0];
  if (!peeled || !/^[0-9a-f]{40}$/u.test(peeled[0])) throw new Error(`${repository} has no commit for ${tag}.`);
  return peeled[0];
}

/** Whether stable release tag `stable` comes before beta tag `pinned`, by their X.Y.Z (a release follows its betas). */
function beforeBeta(stable, pinned) {
  const beta = /^v(\d+)\.(\d+)\.(\d+)-/u.exec(pinned);
  if (!beta) return false;
  const released = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(stable).slice(1).map(Number);
  const wanted = beta.slice(1).map(Number);
  const differs = released.findIndex((part, index) => part !== wanted[index]);
  return differs !== -1 && released[differs] < wanted[differs];
}

const changes = [];
for (const [name, pin] of pins) {
  const tag = await latestStableTag(name, pin.tag);
  if (tag === pin.tag || beforeBeta(tag, pin.tag)) {
    console.log(`playground plugins: ${name} stays at ${pin.tag}`);
    continue;
  }
  const commit = tagCommit(pin.repository, tag);
  changes.push(`${name} ${pin.tag} -> ${tag}`);
  pin.tag = tag;
  pin.commit = commit;
  console.log(`playground plugins: ${name} moves to ${tag} (${commit.slice(0, 12)})`);
}

if (changes.length > 0) writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changes.length > 0}\nsummary=${changes.join(", ")}\n`);
}
