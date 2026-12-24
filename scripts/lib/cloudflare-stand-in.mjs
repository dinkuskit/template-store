/**
 * Loaded with `node --import` into every process of the scaffold proof's `pnpm run deploy --dry-run`. The store's own
 * deploy command runs unchanged; where it starts Wrangler, the deploy tests' stand-in answers, and no request leaves.
 */
import { fakeWrangler } from "../../tests/unit/helpers/fake-wrangler.mjs";

if (/[\\/]wrangler[\\/]bin[\\/]wrangler\.js$/u.test(process.argv[1] ?? "")) {
  const { status, stdout, stderr } = fakeWrangler(process.argv.slice(2), process.env);
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(status ?? 1);
}
/** An account with a workers.dev address and nothing else: every other question gets the "there is none" the deploy knows. */
const NONE = [[/\/r2\/buckets\/[^/]+$/u, 10006], [/\/workers\/scripts\/[^/]+\/settings$/u, 10007]];
globalThis.fetch = async (input, init) => {
  const { origin, pathname } = new URL(typeof input === "string" ? input : input.url ?? input);
  if (origin === "https://api.cloudflare.com" && (init?.method ?? "GET") === "GET") {
    if (pathname.endsWith("/workers/subdomain")) return Response.json({ success: true, result: { subdomain: "scaffold-proof" } });
    const code = NONE.find(([path]) => path.test(pathname))?.[1];
    if (code) return Response.json({ success: false, errors: [{ code, message: "There is none." }] }, { status: 404 });
  }
  throw new Error(`the dry run asked ${origin}${pathname}`);
};
