import { createRequire } from "node:module";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("emdash", () => ({
  getEmDashCollection: vi.fn(),
  getSiteSettings: vi.fn(),
  handleMediaGet: vi.fn(async () => ({ success: false })),
}));
vi.mock("emdash/runtime", () => ({ getDb: vi.fn() }));

import { getEmDashCollection, getSiteSettings } from "emdash";
import { STORE_TITLE } from "../../starter/src/features/store-shell/index.js";
import { GET } from "../../starter/src/pages/feeds/google-merchant.xml.js";

interface SaxParser {
  onopentag: (node: { name: string }) => void;
  onclosetag: () => void;
  ontext: (text: string) => void;
  onerror: (error: Error) => void;
  write(xml: string): SaxParser;
  close(): SaxParser;
}
const sax = createRequire(import.meta.url)("sax") as {
  parser(strict: boolean, options: { xmlns: boolean; strictEntities: boolean }): SaxParser;
};

/** Direct children of `rss/channel` in document order, with the text of each one that is not an item. */
function channelChildren(xml: string): [string, string][] {
  const parser = sax.parser(true, { xmlns: true, strictEntities: true });
  const path: string[] = [];
  const children: [string, string][] = [];
  parser.onopentag = ({ name }) => {
    if (path.join("/") === "rss/channel") children.push([name, ""]);
    path.push(name);
  };
  parser.onclosetag = () => { path.pop(); };
  parser.ontext = (text) => { if (path.length === 3) children.at(-1)![1] += text; };
  parser.onerror = (error) => { throw error; };
  parser.write(xml).close();
  return children;
}

const siteSettings = vi.mocked(getSiteSettings);
const hat = {
  id: "commerce-hat", page: "01HAT", name: "Wool hat", sku: "HAT",
  price: { currency: "USD", minor: "1250" },
  availability: { status: "in-stock", sellable: true, listable: true },
  feedChannels: ["google-merchant"],
};

interface FeedRequest {
  catalog?: unknown;
  site?: URL;
  url?: string;
}

async function getFeed({
  catalog = { success: true, data: { products: [hat] } },
  site = new URL("https://shop.example.test"),
  url = "http://internal.invalid/feeds/google-merchant.xml",
}: FeedRequest = {}): Promise<Response> {
  const emdash = {
    getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
    handlePublicPluginApiRoute: async () => catalog,
  };
  return GET({ locals: { emdash }, request: new Request(url), site } as unknown as Parameters<typeof GET>[0]);
}

async function readChannel(options?: FeedRequest) {
  const response = await getFeed(options);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-store");
  return channelChildren(await response.text());
}

describe("/feeds/google-merchant.xml", () => {
  beforeEach(() => {
    delete process.env.DINKUS_CATALOG_PROFILE;
    siteSettings.mockReset().mockResolvedValue({ title: "Creek Outfitters", tagline: "Goods for field and studio." });
    vi.mocked(getEmDashCollection).mockImplementation(async (name: string) => ({
      entries: name === "products"
        ? [{ id: "hat", data: { title: "Hat", description: "A hat", visual_label: "CAP", id: "01HAT", categories: ["tees"] } }]
        : [{ id: "tees", data: { title: "Tees", description: "Layers" } }],
    }) as never);
  });

  const required = [
    ["title", "Creek Outfitters"],
    ["link", "https://shop.example.test/"],
    ["description", "Goods for field and studio."],
  ];

  it("puts the store's title, link and description before the products", async () => {
    const children = await readChannel();
    expect(children.slice(0, 3)).toEqual(required);
    expect(children.slice(3).map(([name]) => name)).toEqual(["item"]);
  });

  it("keeps the title, link and description when no product is in the feed", async () => {
    expect(await readChannel({ catalog: { success: true, data: { products: [] } } })).toEqual(required);
  });

  it("escapes XML characters in the store's title and tagline", async () => {
    const title = `Creek & <Sons> "Outfitters"`;
    const tagline = `Hats & <caps> for 'everyone'`;
    siteSettings.mockResolvedValue({ title, tagline });
    const xml = await (await getFeed()).text();
    expect(xml).toContain("<title>Creek &amp; &lt;Sons&gt; ");
    expect(xml).toContain("<description>Hats &amp; &lt;caps&gt; for ");
    expect(channelChildren(xml).slice(0, 3)).toEqual([["title", title], required[1], ["description", tagline]]);
  });

  it("drops characters XML cannot hold instead of losing the feed", async () => {
    siteSettings.mockResolvedValue({ title: " Creek\u0000 Goods\uD800 ", tagline: "Hats\u0008 \u{1F3A9}￿" });
    expect((await readChannel()).slice(0, 3)).toEqual([["title", "Creek Goods"], required[1], ["description", "Hats \u{1F3A9}"]]);
  });

  it("falls back when the title and tagline are missing, blank or unreadable", async () => {
    const fallback = [["title", STORE_TITLE], required[1], ["description", `Products from ${STORE_TITLE}`]];
    for (const settings of [{}, { title: " ", tagline: "\u0000 " }]) {
      siteSettings.mockResolvedValue(settings);
      expect((await readChannel()).slice(0, 3)).toEqual(fallback);
    }
    siteSettings.mockRejectedValue(new Error("Site settings unavailable"));
    expect((await readChannel()).slice(0, 3)).toEqual(fallback);
    siteSettings.mockResolvedValue({ title: "Creek Outfitters" });
    expect((await readChannel())[2]).toEqual(["description", "Products from Creek Outfitters"]);
  });

  it("links to the storefront root without credentials, path or query", async () => {
    const site = new URL("https://shop.example.test:8443/nested/page?preview=1#top");
    site.username = "example-user";
    site.password = "example-password";
    expect(site.href).toContain("example-user:example-password@");
    expect((await readChannel({ site }))[1]).toEqual(["link", "https://shop.example.test:8443/"]);
  });

  it("answers 503 when the storefront URL is not HTTP(S)", async () => {
    expect((await getFeed({ site: new URL("ftp://shop.example.test") })).status).toBe(503);
  });

  it("answers 503 when the installed Commerce catalog is unavailable", async () => {
    const response = await getFeed({ catalog: { success: false, error: { code: "CATALOG_UNAVAILABLE" } } });
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("Feed unavailable until the installed Commerce public catalog is available.");
  });
});
