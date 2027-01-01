import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { buildGoogleMerchantFeed, buildMetaCatalogFeed } from "@dinkuskit/commerce/features/feeds";
import { verifySite } from "../../bin/verify-site";
import { pairedCommerceRuntimeId } from "../../starter/scripts/lib/paired-commerce.mjs";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = resolve(root, "bin/verify-site");

function html(links) {
  return `<!doctype html><html><head><title>fixture</title></head><body>${links
    .map((href) => `<a href="${href}">link</a>`)
    .join("")}</body></html>`;
}

function serveSvgIfProductImage(pathname, res) {
  if (/^\/(?:merch|images\/products)\/[a-z]+\.svg$/.test(pathname)) {
    res.writeHead(200, { "content-type": "image/svg+xml" });
    res.end("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"/>");
    return true;
  }
  return false;
}

function listen(handler) {
  return new Promise((resolveListen, reject) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected a TCP address"));
        return;
      }
      resolveListen({ server, origin: `http://127.0.0.1:${address.port}` });
    });
    server.on("error", reject);
  });
}

async function runVerifier(origin, options = {}) {
  const stdout = [];
  const stderr = [];
  const status = await verifySite(origin, {
    ...options,
    env: { ...process.env, ...options.env },
    logger: { log: (line) => stdout.push(line), error: (line) => stderr.push(line) },
  });
  return { status, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

async function runCli(args, env = {}) {
  try {
    const result = await execFileAsync(process.execPath, [cli, ...args], {
      cwd: root,
      env: {
        ...process.env,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
        ...env,
      },
    });
    return { status: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failed = error;
    return {
      status: failed.code ?? 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

test("verify-site CLI reports usage without an origin", async () => {
  const result = await runCli(["--check-access"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: bin\/verify-site <origin>/u);
});

test("verify-site CLI fails when the origin exceeds the configured request timeout", async () => {
  const { server, origin } = await listen((req, res) => {
    if (req.url !== "/") accessFixture(null)(req, res);
  });
  try {
    const result = await runCli([origin], { VERIFY_SITE_TIMEOUT_MS: "250" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /FAIL HTTP availability — \/: .*abort/iu);
    assert.match(result.stderr, /::error title=verify-site::HTTP availability/u);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

test("drains a nested internal link discovered on a child page and can fail on it", async () => {
  const fetched = [];
  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    fetched.push(url.pathname);
    if (serveSvgIfProductImage(url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html(["/child"]));
      return;
    }
    if (url.pathname === "/home") {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/child") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html(["/nested-missing"]));
      return;
    }
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    if (url.pathname === "/nested-missing") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(`${result.stdout}\n${result.stderr}`, /\/nested-missing returned 404/);
    assert.equal(fetched.includes("/nested-missing"), true);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test("rewrites loopback sitemap child locs onto the verifier origin", async () => {
  const fetched = [];
  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    fetched.push(url.pathname);
    const port = new URL(origin).port;
    if (serveSvgIfProductImage(url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<html><body><img src="/_emdash/api/media/file/tee.svg" alt="Tee"></body></html>');
      return;
    }
    if (url.pathname === "/_emdash/api/media/file/tee.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
      return;
    }
    if (url.pathname === "/home") {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>http://localhost:${port}/sitemap-pages.xml</loc></sitemap></sitemapindex>`,
      );
      return;
    }
    if (url.pathname === "/sitemap-pages.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>`,
      );
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Sitemap availability/);
    assert.match(result.stdout, /PASS Product images/);
    assert.equal(fetched.includes("/sitemap-pages.xml"), true);
    assert.equal(fetched.includes("/_emdash/api/media/file/tee.svg"), true);
    assert.equal(fetched.includes("/images/products/tote.svg"), true);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test("skips an empty sitemap index on this starter", async () => {
  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (serveSvgIfProductImage(url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html([]));
      return;
    }
    if (url.pathname === "/home") {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>`,
      );
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /SKIP Sitemap contract/);
    assert.doesNotMatch(result.stdout, /FAIL Sitemap XML/);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test("fails when a sitemap-listed URL redirects instead of serving a page", async () => {
  const fetched = [];
  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    fetched.push(url.pathname);
    if (serveSvgIfProductImage(url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html([]));
      return;
    }
    if (url.pathname === "/home") {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/old") {
      res.writeHead(302, { location: "/new", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/new") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html([]));
      return;
    }
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/old</loc></url></urlset>`,
      );
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const result = await runCli([origin]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(`${result.stdout}\n${result.stderr}`, /listed in the sitemap but returned 302/);
    assert.equal(fetched.includes("/old"), true);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

for (const scenario of [
  { name: "accepts a canonical product with a linked review page", pass: true },
  {
    name: "reports the listed product's wrong canonical, not the review page's canonical",
    wrongCanonical: true,
    message: /FAIL Sitemap canonical — \/products\/bag canonical is http:\/\/[^/]+\/, not .*\/products\/bag$/m,
  },
  {
    name: "cannot use the review page's JSON-LD to pass a broken product page",
    missingJsonLd: true,
    message: /FAIL Product JSON-LD .* \/products\/bag shows SKU BAG-1 but has 0 Product JSON-LD block/,
  },
  {
    name: "checks the exact query URL when the sitemap lists it",
    listReviewPage: true,
    message: /FAIL Sitemap canonical — \/products\/bag\?reviews=older canonical is .*\/products\/bag, not .*\/products\/bag\?reviews=older$/m,
  },
]) {
  test(`sitemap and Product verification ${scenario.name}`, async () => {
    const product = "/products/bag";
    const older = `${product}?reviews=older`;
    const fetched = [];
    const { server, origin } = await listen((req, res) => {
      const url = new URL(req.url ?? "/", origin);
      const path = url.pathname;
      fetched.push(path + url.search);
      if (serveSvgIfProductImage(path, res)) return;
      if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html([product]));
      if (path === "/home") return res.writeHead(302, { location: "/" }).end();
      if (path === "/robots.txt") return res.writeHead(200).end("User-agent: *\nAllow: /\n");
      if (path === "/sitemap.xml") return res.writeHead(200, { "content-type": "application/xml" })
        .end(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url><url><loc>${origin}${scenario.listReviewPage ? older : product}</loc></url></urlset>`);
      if (path === product) {
        const isOlder = url.search !== "";
        const canonical = origin + (!isOlder && scenario.wrongCanonical ? "/" : product);
        const data = { "@type": "Product", name: "Bag", sku: "BAG-1", url: canonical };
        return res.writeHead(200, { "content-type": "text/html" }).end(
          `<!doctype html><link rel="canonical" href="${canonical}"><article data-product-sku="BAG-1"><h1>Bag</h1></article>` +
          (isOlder ? `<a href="${product}#reviews">Latest reviews</a>` : `<a href="${older}#reviews">More reviews</a>`) +
          (isOlder || !scenario.missingJsonLd ? `<script type="application/ld+json">${JSON.stringify(data)}</script>` : ""),
        );
      }
      if (path === "/feeds/google-merchant.xml") return res.writeHead(200, { "content-type": "application/xml" }).end(EMPTY_GOOGLE_FEED);
      if (path === "/feeds/meta-catalog.csv") return res.writeHead(200, { "content-type": "text/csv" }).end(EMPTY_META_FEED);
      return res.writeHead(404).end();
    });
    try {
      const result = await runVerifier(origin);
      assert.ok(fetched.includes(older), result.stdout + result.stderr);
      assert.equal(result.status, scenario.pass ? 0 : 1, result.stdout + result.stderr);
      if (scenario.message) assert.match(result.stdout, scenario.message);
      else assert.match(result.stdout, /1 commerce-linked product page\(s\) and 0 editorial page\(s\) of 1/);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
}

test("fails when a seeded or demo product image returns 404 or a non-image content type", async () => {
  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/images/products/tote.svg") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Route not found." }));
      return;
    }
    if (url.pathname === "/images/products/mug.svg") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>not an image</title>");
      return;
    }
    if (serveSvgIfProductImage(url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html([]));
      return;
    }
    if (url.pathname === "/home") {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>`,
      );
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /FAIL Product images — \/images\/products\/tote\.svg returned 404/);
    assert.match(result.stdout, /FAIL Product images — \/images\/products\/mug\.svg returned non-image Content-Type: text\/html/);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test("fails a commerce-linked page without Product JSON-LD and a missing feed", async () => {
  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (serveSvgIfProductImage(url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html(["/products/linked", "/products/editorial"]));
      return;
    }
    if (url.pathname === "/home") {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/products/linked") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><head><link rel=\"canonical\" href=\"" + origin + "/products/linked\"></head><body><article data-product-sku=\"HAT-1\"><h1>Hat</h1></article></body></html>");
      return;
    }
    if (url.pathname === "/products/editorial") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><head><link rel=\"canonical\" href=\"" + origin + "/products/editorial\"></head><body><h1>Preview</h1><script type=\"application/ld+json\">{\"@type\":\"Product\",\"name\":\"Preview\",\"url\":\"" + origin + "/products/editorial\"}</script></body></html>");
      return;
    }
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /\/products\/linked shows SKU HAT-1 but has 0 Product JSON-LD block/);
    assert.match(result.stdout, /\/feeds\/google-merchant\.xml returned 404/);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

const EMPTY_GOOGLE_FEED = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>Shop</title><link>https://shop.example.test/</link><description>Products from Shop</description></channel></rss>';
const EMPTY_META_FEED = '"id","retailer_id","title","description","availability","condition","price","link","image_link","additional_image_link","brand","gtin","mpn","shipping"\n';

for (const scenario of [
  { name: 'healthy empty feeds with editorial pages', status: 200, editorial: true, pass: true },
  { name: 'healthy empty feeds with no product pages', status: 200, editorial: false, pass: true },
  { name: 'absent Commerce with editorial pages', status: 503, editorial: true, pass: true },
  { name: 'corrupt empty XML', status: 200, editorial: true, xml: '<rss><channel>broken', pass: false },
  { name: 'corrupt empty XML without product pages', status: 200, editorial: false, xml: '<rss><channel>broken', pass: false },
  { name: 'feed without the store title, link and description', status: 200, editorial: true, xml: EMPTY_GOOGLE_FEED.replace(/<title>.*<\/description>/u, ''), pass: false },
  { name: 'feed with a blank store title', status: 200, editorial: true, xml: EMPTY_GOOGLE_FEED.replace('Shop</title>', ' </title>'), pass: false },
  { name: 'corrupt empty CSV', status: 200, editorial: true, csv: 'error,not a feed\n', pass: false },
  { name: 'wrong empty feed content type', status: 200, editorial: true, type: 'text/html', pass: false },
  { name: 'feed server error', status: 500, editorial: true, pass: false },
  { name: 'duplicate trailing slash feed', status: 200, editorial: true, slash: true, pass: false },
]) {
  test(`feed verification distinguishes ${scenario.name}`, async () => {
    const { server, origin } = await listen((req, res) => {
      const path = new URL(req.url ?? '/', origin).pathname;
      if (serveSvgIfProductImage(path, res)) return;
      if (path === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html(scenario.editorial ? ['/products/editorial'] : []));
      if (path === '/home') return res.writeHead(302, { location: '/' }).end();
      if (path === '/robots.txt') return res.writeHead(200).end('User-agent: *\nAllow: /\n');
      if (path === '/sitemap.xml') return res.writeHead(200, { 'content-type': 'application/xml' })
        .end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url>${scenario.editorial ? `<url><loc>${origin}/products/editorial</loc></url>` : ''}</urlset>`);
      if (path === '/products/editorial') {
        return res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><link rel="canonical" href="${origin}${path}"><h1>Preview</h1><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Preview', url: origin + path })}</script>`);
      }
      if (path === '/feeds/google-merchant.xml' || path === '/feeds/meta-catalog.csv' || (scenario.slash && /^\/feeds\/.+\/$/.test(path))) {
        const xml = path.includes('.xml');
        return res.writeHead(scenario.status, { 'content-type': scenario.type ?? (xml ? 'application/xml' : 'text/csv') })
          .end(scenario.status === 200 ? (xml ? scenario.xml ?? EMPTY_GOOGLE_FEED : scenario.csv ?? EMPTY_META_FEED) : 'Feed unavailable');
      }
      return res.writeHead(404).end();
    });
    try {
      const result = await runVerifier(origin);
      assert.equal(result.status === 0, scenario.pass, result.stdout + result.stderr);
      assert.match(result.stdout, scenario.pass ? /PASS Feeds/ : /FAIL Feeds/);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
}

for (const scenario of [
  { name: "actual Commerce XML and CSV with quotes, newlines, and escaped text", linked: true, pass: true },
  { name: "valid nonempty feeds without a discovered linked SKU", linked: false, pass: true },
  { name: "empty Commerce feeds when a linked product opted out", linked: true, optedOut: true, pass: true },
  { name: "truncated XML with a linked product", linked: true, xml: "<rss><channel>broken", pass: false },
  { name: "mismatched XML tags with a linked product", linked: true, xml: "<rss><channel></rss>", pass: false },
  { name: "a non-feed XML document with a linked product", linked: true, xml: "<error>Unavailable</error>", pass: false },
  { name: "unterminated CSV quoting with a linked product", linked: true, csv: EMPTY_META_FEED + '"unterminated', pass: false },
  { name: "a short CSV row with a linked product", linked: true, csv: EMPTY_META_FEED + '"id","short"\n', pass: false },
  { name: "an extra CSV column with a linked product", linked: true, csv: EMPTY_META_FEED + Array(15).fill('"field"').join(",") + "\n", pass: false },
  { name: "malformed nonempty CSV without a linked SKU", linked: false, csv: EMPTY_META_FEED + '"unterminated', pass: false },
  { name: "named ampersand SKU entity", linked: true, attribute: "A&amp;B", sku: "A&B", pass: true },
  { name: "quoted SKU entity", linked: true, attribute: "A&quot;B", sku: 'A"B', pass: true },
  { name: "decimal numeric SKU entity", linked: true, attribute: "A&#38;B", sku: "A&B", pass: true },
  { name: "hexadecimal numeric SKU entity", linked: true, attribute: "A&#x26;B", sku: "A&B", pass: true },
  { name: "apostrophe within a double-quoted SKU attribute", linked: true, attribute: "A'B", sku: "A'B", pass: true },
  { name: "older variant preview without a borrowed SKU", linked: true, variant: true, preview: true, pass: true },
  { name: "selected member SKU distinct from the visible parent", linked: true, variant: true, sku: "BAG-L", offer: true, pass: true },
  { name: "variant Offer without member SKU", linked: true, variant: true, preview: true, offer: true, pass: false },
  { name: "a genuine decoded SKU mismatch", linked: true, attribute: "A&amp;B", sku: "DIFFERENT", pass: false, mismatch: true },
]) {
  test(`feed and SKU verification handles ${scenario.name}`, async () => {
    const { server, origin } = await listen((req, res) => {
      const path = new URL(req.url ?? "/", origin).pathname;
      if (serveSvgIfProductImage(path, res)) return;
      if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html(["/products/linked"]));
      if (path === "/home") return res.writeHead(302, { location: "/" }).end();
      if (path === "/robots.txt") return res.writeHead(200).end("User-agent: *\nAllow: /\n");
      if (path === "/sitemap.xml") return res.writeHead(200, { "content-type": "application/xml" })
        .end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url><url><loc>${origin}/products/linked</loc></url></urlset>`);
      if (path === "/products/linked") {
        const product = { "@type": "Product", name: "Bag", url: origin + path,
          ...(scenario.linked && !scenario.preview ? { sku: scenario.sku ?? "BAG-1" } : {}),
          ...(scenario.offer ? { offers: { url: origin + path, price: "10.00" } } : {}) };
        const attribute = scenario.linked ? `data-product-sku="${scenario.attribute ?? "BAG-1"}"` : "";
        return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><link rel="canonical" href="${origin}${path}"><article ${attribute}><h1>Bag</h1></article>${scenario.variant ? '<script type="application/json" data-variant-members>[]</script>' : ''}<script type="application/ld+json">${JSON.stringify(product)}</script>`);
      }
      if (path === "/feeds/google-merchant.xml" || path === "/feeds/meta-catalog.csv") {
        const facts = [{
          product: { id: "bag", name: "Bag", sku: "BAG-1", price: { currency: "USD", minor: "1000" }, availability: { status: "in-stock", sellable: true, listable: true } },
          content: { canonicalUrl: `${origin}/products/linked`, title: 'Bag & "tag"', description: 'A quoted "bag", with\na newline & more.', imageUrls: [`${origin}/bag.jpg`] },
          eligibility: scenario.optedOut ? [] : ["google-merchant", "meta-catalog"],
        }];
        const xml = path.endsWith(".xml");
        const body = xml ? scenario.xml ?? buildGoogleMerchantFeed(facts, { channel: { title: "Shop", link: `${origin}/`, description: "Products from Shop" } }) : scenario.csv ?? buildMetaCatalogFeed(facts);
        return res.writeHead(200, { "content-type": xml ? "application/xml" : "text/csv" }).end(body);
      }
      return res.writeHead(404).end();
    });
    try {
      const result = await runVerifier(origin);
      assert.equal(result.status === 0, scenario.pass, result.stdout + result.stderr);
      if (scenario.mismatch) assert.match(result.stdout, /JSON-LD sku DIFFERENT does not match visible SKU A&B/);
      else if (scenario.variant && !scenario.pass) assert.match(result.stdout, /variant metadata must pair an Offer with a member SKU, or omit both/);
      else assert.match(result.stdout, scenario.pass ? /PASS Feeds/ : /FAIL Feeds/);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
}

const ACCESS_BYPASSES = {
  mode: "checkout-on",
  bypasses: [
    { path: "/_emdash/api/plugins/example-commerce/checkout/guest/cart", methods: ["POST"], surface: "registry" },
    { path: "/webhooks/stripe", methods: ["POST"], surface: "hosted", auth: "provider-signature" },
  ],
};

const ACCESS_DENIED_HEADERS = { "cf-access-domain": "example.cloudflareaccess.com" };

function accessFixture(leakedStatus) {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (serveSvgIfProductImage(path, res)) return;
    if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html([]));
    if (path === "/home") return res.writeHead(302, { location: "/", "cache-control": "no-store" }).end();
    if (path === "/robots.txt") return res.writeHead(200).end("User-agent: *\nAllow: /\n");
    if (path === "/sitemap.xml") {
      return res.writeHead(200, { "content-type": "application/xml" })
        .end(`<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>`);
    }
    if (path === "/_emdash/api/plugins/__probe__") {
      if (leakedStatus) return res.writeHead(leakedStatus).end("worker reached");
      return res.writeHead(302, { location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" }).end();
    }
    if (path === "/_emdash/api/plugins/example-commerce/checkout/guest/cart" || path === "/webhooks/stripe") {
      return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "worker reached" }));
    }
    if (path.startsWith("/_emdash/")) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("access denied");
    return res.writeHead(404).end();
  };
}

test("verify-site Access check passes when only exact public routes reach the Worker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-access-"));
  const { server, origin } = await listen(accessFixture(null));
  try {
    const policyFile = join(dir, "policy.json");
    await writeFile(policyFile, JSON.stringify(ACCESS_BYPASSES));
    const result = await runCli([origin, "--check-access", `--access-bypasses=${policyFile}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS Cloudflare Access enforcement \(#45\)/);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(dir, { recursive: true, force: true });
  }
});

for (const leakedStatus of [200, 404]) {
  test(`verify-site Access check fails closed when a probe plugin path returns ${leakedStatus}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "verify-site-access-leak-"));
    const { server, origin } = await listen(accessFixture(leakedStatus));
    try {
      const policyFile = join(dir, "policy.json");
      await writeFile(policyFile, JSON.stringify(ACCESS_BYPASSES));
      const result = await runVerifier(origin, { checkAccess: true, accessBypasses: policyFile });
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /FAIL Cloudflare Access enforcement \(#45\) — \/_emdash\/api\/plugins\/__probe__ reached the Worker/);
    } finally {
      await new Promise((done) => server.close(done));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

const { dependencies } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

function boundRoutes() {
  return [
    { name: "catalog/public", path: "/_emdash/api/plugins/dinkus-commerce/catalog/public", public: true, methods: ["GET"], surface: "registry", auth: "public" },
    { name: "checkout/guest/cart", path: "/_emdash/api/plugins/dinkus-commerce/checkout/guest/cart", public: true, methods: ["POST"], surface: "registry", auth: "public" },
    { name: "admin", path: "/_emdash/api/plugins/dinkus-commerce/admin", public: false, methods: ["POST"], surface: "registry", auth: "emdash", permission: "content:edit_any" },
    { name: "catalog", path: "/_emdash/api/plugins/dinkus-commerce/catalog", public: false, methods: ["POST"], surface: "registry", auth: "emdash", permission: "content:edit_any" },
  ];
}

async function writeBoundManifest(dir) {
  const bytes = Buffer.from("installed-commerce-backend");
  const routes = boundRoutes();
  const manifest = {
    schema: "dinkus-commerce/route-manifest@1",
    plugin: "dinkus-commerce",
    artifact: {
      package: "@dinkuskit/commerce",
      version: dependencies["@dinkuskit/commerce"],
      file: "backend.js",
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    routes,
    publicRoutes: routes.filter((route) => route.public).map((route) => route.path),
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "backend.js"), bytes);
  await writeFile(join(dir, "route-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

const installedEnv = (dir) => ({ ACCESS_ROUTES_INSTALLED_ROOT: dir });

test("matched installed manifest is deployment authority and its public routes are probed read-only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-bound-"));
  const seen = [];
  try {
    const installed = join(dir, "installed");
    await writeBoundManifest(installed);
    const env = installedEnv(installed);
    const runtimeId = pairedCommerceRuntimeId({ ...process.env, ...env });
    const generated = await execFileAsync(process.execPath, [
      "scripts/verify-access-routes.mjs",
      `--commerce-manifest=${join(installed, "route-manifest.json")}`,
      "--checkout=on",
    ], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
    const policy = JSON.parse(generated.stdout);
    assert.equal(policy.authority.deploymentReady, true);
    const publicCatalog = `/_emdash/api/plugins/${runtimeId}/catalog/public`;
    const publicCart = `/_emdash/api/plugins/${runtimeId}/checkout/guest/cart`;
    assert.deepEqual(policy.bypasses.map(({ path }) => path), [publicCatalog, publicCart]);
    const policyFile = join(dir, "policy.json");
    await writeFile(policyFile, generated.stdout);
    const { server, origin } = await listen((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      seen.push({ method: req.method, path });
      if (path === publicCatalog || path === publicCart) return res.writeHead(400).end("{}");
      if (path.startsWith(`/_emdash/api/plugins/${runtimeId}/`)) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("denied");
      return accessFixture(null)(req, res);
    });
    try {
      const result = await runVerifier(origin, { checkAccess: true, accessBypasses: policyFile, env });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /PASS Cloudflare Access enforcement \(#45\)/);
      assert.equal(seen.some((hit) => hit.path === publicCart && hit.method === "GET"), true);
      assert.equal(seen.some((hit) => hit.path === `/_emdash/api/plugins/${runtimeId}/admin` && hit.method === "GET"), true);
      assert.equal(seen.some((hit) => ["DELETE", "PUT", "PATCH", "POST"].includes(hit.method)), false);
    } finally {
      await new Promise((done) => server.close(done));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Ship's and Email's private routes must stay behind Access, and their public ones may go either way", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-companions-"));
  try {
    const installed = join(dir, "installed");
    await writeBoundManifest(installed);
    const env = installedEnv(installed);
    const { stdout } = await execFileAsync(process.execPath, ["scripts/verify-access-routes.mjs", `--commerce-manifest=${join(installed, "route-manifest.json")}`, "--checkout=on"],
      { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
    const policy = JSON.parse(stdout);
    const policyFile = join(dir, "policy.json");
    await writeFile(policyFile, stdout);
    const checkout = new Set(policy.bypasses.map(({ path }) => path));
    const conditional = policy.conditional.map(({ path }) => path).filter((path) => path.startsWith("/_emdash/api/plugins/"));
    const leak = policy.ship.routes.find((route) => !route.public).path;
    const run = async (open) => {
      const { server, origin } = await listen((req, res) => {
        const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (checkout.has(path) || open.includes(path)) return res.writeHead(400).end("{}");
        if (path.startsWith("/_emdash/api/plugins/")) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("denied");
        return accessFixture(null)(req, res);
      });
      try {
        return await runVerifier(origin, { checkAccess: true, accessBypasses: policyFile, env });
      } finally {
        await new Promise((done) => server.close(done));
      }
    };
    assert.equal(conditional.length, 2);
    for (const open of [[], conditional]) {
      const result = await run(open);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    const leaked = await run([leak]);
    assert.notEqual(leaked.status, 0);
    assert.match(leaked.stdout, new RegExp(`${leak} reached the Worker`, "u"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkout-off probes an installed plugin wildcard that leaves the sentinel protected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-checkout-off-"));
  try {
    const installed = join(dir, "installed");
    await writeBoundManifest(installed);
    const env = installedEnv(installed);
    const runtimeId = pairedCommerceRuntimeId({ ...process.env, ...env });
    const prefix = `/_emdash/api/plugins/${runtimeId}/`;
    const { server, origin } = await listen((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path.startsWith(prefix)) return res.writeHead(200).end("plugin wildcard");
      return accessFixture(null)(req, res);
    });
    try {
      const leaked = await runVerifier(origin, { checkAccess: true, env });
      assert.notEqual(leaked.status, 0, leaked.stdout + leaked.stderr);
      assert.match(leaked.stdout, new RegExp(prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.equal(leaked.stdout.includes("PASS Cloudflare Access enforcement (#45)"), false);
    } finally {
      await new Promise((done) => server.close(done));
    }
    const protectedServer = await listen((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path.startsWith(prefix)) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("denied");
      return accessFixture(null)(req, res);
    });
    try {
      const held = await runVerifier(protectedServer.origin, { checkAccess: true, env });
      assert.equal(held.status, 0, held.stdout + held.stderr);
      assert.match(held.stdout, /PASS Cloudflare Access enforcement \(#45\)/);
    } finally {
      await new Promise((done) => protectedServer.server.close(done));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("foreign, protocol-relative, traversal, and DELETE policies are rejected before any request", async () => {
  const policies = [
    [{ path: "https://other.example/resource", methods: ["GET"] }],
    [{ path: "//other.example/resource", methods: ["GET"] }],
    [{ path: "/_emdash/../secret", methods: ["GET"] }],
    [{ path: "/_emdash/api/plugins/example/admin?x=1", methods: ["GET"] }],
    [{ path: "/_emdash/api/plugins/example/admin#frag", methods: ["GET"] }],
    [{ path: "/_emdash/api/plugins/example/admin\n", methods: ["GET"] }],
    [{ path: "/_emdash/api/plugins/example/admin", methods: ["DELETE"] }],
    [{ path: "/_emdash/api/plugins/example/admin", methods: ["PUT"] }],
    [{ path: "/_emdash/api/plugins/example/admin", methods: ["PATCH"] }],
    { mode: "checkout-on", bypasses: [{ path: "https://other.example/resource", methods: ["DELETE"] }] },
    { mode: "checkout-off", bypasses: [{ path: "https://other.example/resource", methods: ["DELETE"] }] },
    [{ path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin", methods: ["GET"] }],
    [{ path: "/_emdash/admin", methods: ["GET"] }],
    [{ path: "/_emdash/api/admin", methods: ["GET"] }],
    [{ path: "/_emdash/api/auth/me", methods: ["GET"] }],
    { mode: "checkout-on", bypasses: [{ path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin", methods: ["GET"] }] },
    { mode: "checkout-off", bypasses: [], checkoutEnabled: { bypasses: [{ path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin", methods: ["GET"] }] } },
  ];
  for (const policy of policies) {
    const dir = await mkdtemp(join(tmpdir(), "verify-site-policy-"));
    let fetches = 0;
    const { server, origin } = await listen((req, res) => {
      fetches += 1;
      res.writeHead(500).end(req.method ?? "");
    });
    try {
      const policyFile = join(dir, "policy.json");
      await writeFile(policyFile, JSON.stringify(policy));
      const result = await runVerifier(origin, { checkAccess: true, accessBypasses: policyFile });
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /FAIL Cloudflare Access enforcement \(#45\)/);
      assert.equal(fetches, 0, result.stdout + result.stderr);
    } finally {
      await new Promise((done) => server.close(done));
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("checkout-off without installed manifest probes pinned routes and catches wildcard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-checkout-off-missing-"));
  const emptyInstalled = join(dir, "installed-missing");
  await mkdir(emptyInstalled, { recursive: true });
  const env = { ACCESS_ROUTES_INSTALLED_ROOT: emptyInstalled };
  const betaId = pairedCommerceRuntimeId({ ...process.env, DINKUS_COMMERCE_PROFILE: "beta", ...env });
  const stableId = "r_gshdrqaldna3r7sn";
  const seen = [];
  const leakedServer = await listen((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    seen.push(path);
    if (path.startsWith(`/_emdash/api/plugins/${betaId}/`)) return res.writeHead(200).end("plugin wildcard");
    return accessFixture(null)(req, res);
  });
  try {
    const leaked = await runVerifier(leakedServer.origin, { checkAccess: true, env });
    assert.notEqual(leaked.status, 0, leaked.stdout + leaked.stderr);
    assert.match(leaked.stdout, new RegExp(betaId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(leaked.stdout.includes("PASS Cloudflare Access enforcement (#45)"), false);
    assert.ok(seen.some((path) => path === `/_emdash/api/plugins/${betaId}/admin`), "pinned beta admin probed");
    assert.ok(seen.some((path) => path === `/_emdash/api/plugins/${stableId}/admin`), "pinned stable admin probed");
  } finally {
    await new Promise((done) => leakedServer.server.close(done));
  }
  const heldServer = await listen((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path.startsWith("/_emdash/api/plugins/") && !path.includes("__probe__")) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("denied");
    return accessFixture(null)(req, res);
  });
  try {
    const held = await runVerifier(heldServer.origin, { checkAccess: true, env });
    assert.equal(held.status, 0, held.stdout + held.stderr);
    assert.match(held.stdout, /PASS Cloudflare Access enforcement \(#45\)/);
  } finally {
    await new Promise((done) => heldServer.server.close(done));
  }
  await rm(dir, { recursive: true, force: true });
});

test("mixed installed beta plus stable policy probes both plugin ids and catches stable wildcard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-mixed-"));
  const installed = join(dir, "installed");
  await writeBoundManifest(installed);
  const env = installedEnv(installed);
  const betaId = pairedCommerceRuntimeId({ ...process.env, ...env });
  const stableId = "r_gshdrqaldna3r7sn";
  const stablePublic = `/_emdash/api/plugins/${stableId}/catalog/public`;
  const policyFile = join(dir, "policy.json");
  await writeFile(policyFile, JSON.stringify({
    mode: "checkout-on",
    bypasses: [{ path: stablePublic, methods: ["GET"], surface: "registry" }],
  }));
  const seen = [];
  const leakedServer = await listen((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    seen.push(path);
    if (path === stablePublic) return res.writeHead(200).end("{}");
    if (path.startsWith(`/_emdash/api/plugins/${stableId}/`)) return res.writeHead(200).end("stable wildcard");
    if (path.startsWith(`/_emdash/api/plugins/${betaId}/`)) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("denied");
    return accessFixture(null)(req, res);
  });
  try {
    const leaked = await runVerifier(leakedServer.origin, { checkAccess: true, accessBypasses: policyFile, env });
    assert.notEqual(leaked.status, 0, leaked.stdout + leaked.stderr);
    assert.match(leaked.stdout, new RegExp(stableId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(leaked.stdout.includes("PASS Cloudflare Access enforcement (#45)"), false);
    assert.ok(seen.includes(`/_emdash/api/plugins/${stableId}/admin`), "stable per-plugin admin probed");
    assert.ok(seen.some((path) => path.startsWith(`/_emdash/api/plugins/${betaId}/`)), "installed beta probed");
  } finally {
    await new Promise((done) => leakedServer.server.close(done));
  }
  const heldServer = await listen((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === stablePublic) return res.writeHead(200).end("{}");
    if (path.startsWith("/_emdash/api/plugins/") && !path.includes("__probe__")) return res.writeHead(403, ACCESS_DENIED_HEADERS).end("denied");
    return accessFixture(null)(req, res);
  });
  try {
    const held = await runVerifier(heldServer.origin, { checkAccess: true, accessBypasses: policyFile, env });
    assert.equal(held.status, 0, held.stdout + held.stderr);
    assert.match(held.stdout, /PASS Cloudflare Access enforcement \(#45\)/);
  } finally {
    await new Promise((done) => heldServer.server.close(done));
  }
  await rm(dir, { recursive: true, force: true });
});

test("verify-site rejects a bare administrative bypass policy before making a request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verify-site-admin-bypass-"));
  let fetches = 0;
  const { server, origin } = await listen((req, res) => {
    fetches += 1;
    res.writeHead(500).end(req.method ?? "");
  });
  try {
    const policyFile = join(dir, "policy.json");
    await writeFile(policyFile, JSON.stringify([
      { path: "/_emdash/api/plugins/r_fjzjvld3ssb4j63o/admin", methods: ["GET"] },
    ]));
    const result = await runCli([origin, "--check-access", `--access-bypasses=${policyFile}`]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /FAIL Cloudflare Access enforcement \(#45\)/);
    assert.match(result.stdout, /admin or protected route must not be an Access bypass/u);
    assert.equal(result.stdout.includes("PASS Cloudflare Access enforcement (#45)"), false);
    assert.equal(fetches, 0, result.stdout + result.stderr);
  } finally {
    await new Promise((done) => server.close(done));
  }
  // A bare array of legitimate public routes still passes cleanly.
  const legitPolicy = join(dir, "legit-policy.json");
  await writeFile(legitPolicy, JSON.stringify(ACCESS_BYPASSES.bypasses));
  const heldServer = await listen(accessFixture(null));
  try {
    const held = await runVerifier(heldServer.origin, { checkAccess: true, accessBypasses: legitPolicy });
    assert.equal(held.status, 0, held.stdout + held.stderr);
    assert.match(held.stdout, /PASS Cloudflare Access enforcement \(#45\)/);
  } finally {
    await new Promise((done) => heldServer.server.close(done));
    await rm(dir, { recursive: true, force: true });
  }
});

test("strict crawl fails when sitemap is missing", async () => {
  const { server, origin } = await listen((req, res) => {
    const path = new URL(req.url ?? "/", origin).pathname;
    if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html([]));
    if (path === "/home") return res.writeHead(302, { location: "/" }).end();
    if (path === "/robots.txt") return res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\n");
    if (path === "/sitemap.xml") return res.writeHead(404).end("missing");
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin, { strictCrawl: true });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Strict crawl.*sitemap URL/iu);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("strict crawl fails when sitemap index has zero child sitemaps", async () => {
  const { server, origin } = await listen((req, res) => {
    const path = new URL(req.url ?? "/", origin).pathname;
    if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html([`${origin}/products/seeded`]));
    if (path === "/home") return res.writeHead(302, { location: "/" }).end();
    if (path === "/robots.txt") return res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\n");
    if (path === "/sitemap.xml") return res.writeHead(200, { "content-type": "application/xml" }).end('<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>');
    if (serveSvgIfProductImage(path, res)) return;
    if (path === "/feeds/google-merchant.xml" || path === "/feeds/meta-catalog.csv") return res.writeHead(503).end("not configured");
    if (path === "/products/seeded") return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><head><link rel="canonical" href="${origin}/products/seeded"><script type="application/ld+json">{"@type":"Product","name":"Seeded","url":"${origin}/products/seeded"}</script></head><body>Seeded</body></html>`);
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin, { strictCrawl: true });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /FAIL Sitemap contract/u);
    assert.match(result.stdout, /Strict crawl.*sitemap URL/iu);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("strict crawl fails when sitemap exists but exposes no product page", async () => {
  const { server, origin } = await listen((req, res) => {
    const path = new URL(req.url ?? "/", origin).pathname;
    if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html([]));
    if (path === "/home") return res.writeHead(302, { location: "/" }).end();
    if (path === "/robots.txt") return res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\n");
    if (path === "/sitemap.xml") return res.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>`);
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin, { strictCrawl: true });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /verified Product JSON-LD product page/iu);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("strict crawl passes on seeded sitemap and Product JSON-LD fixture", async () => {
  const { server, origin } = await listen((req, res) => {
    const path = new URL(req.url ?? "/", origin).pathname;
    if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html([`${origin}/products/seeded`]));
    if (path === "/home") return res.writeHead(302, { location: "/" }).end();
    if (path === "/robots.txt") return res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\n");
    if (path === "/sitemap.xml") return res.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/products/seeded</loc></url></urlset>`);
    if (serveSvgIfProductImage(path, res)) return;
    if (path === "/feeds/google-merchant.xml" || path === "/feeds/meta-catalog.csv") return res.writeHead(503).end("not configured");
    if (path === "/products/seeded") return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><head><link rel="canonical" href="${origin}/products/seeded"><script type="application/ld+json">{"@type":"Product","name":"Seeded","url":"${origin}/products/seeded"}</script></head><body>Seeded</body></html>`);
    res.writeHead(404).end();
  });
  try {
    const result = await runVerifier(origin, { strictCrawl: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS Sitemap availability/);
    assert.match(result.stdout, /PASS Product JSON-LD \(#35\)/);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
