import { createRequire } from "node:module";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { media } = vi.hoisted(() => ({
  media: new Map<string, unknown>(),
}));

vi.mock("emdash", () => ({
  getEmDashCollection: vi.fn(),
  getSiteSettings: vi.fn(),
  handleMediaGet: vi.fn(async (_db: unknown, id: string) =>
    media.has(id)
      ? { success: true, data: { item: media.get(id) } }
      : { success: false },
  ),
}));

vi.mock("emdash/runtime", () => ({
  getDb: vi.fn(),
}));

import { getEmDashCollection, getSiteSettings } from "emdash";
import {
  buildGoogleMerchantFeed,
  buildInstalledCommerceFeedFacts,
  buildMetaCatalogFeed,
  readInstalledGoogleMerchantChannel,
  resolveGoogleMerchantChannelMetadata,
} from "../../src/features/commerce-feeds/index.js";
import { STORE_TITLE } from "../../src/features/store-shell/index.js";
import { GET } from "../../src/pages/feeds/google-merchant.xml.js";

interface SaxOpenTag {
  name: string;
  attributes: Record<string, string>;
}

interface SaxParser {
  onopentag: ((node: SaxOpenTag) => void) | null;
  onclosetag: ((name: string) => void) | null;
  ontext: ((text: string) => void) | null;
  onerror: ((err: Error) => void) | null;
  write(xml: string): SaxParser;
  close(): SaxParser;
}

interface SaxModule {
  parser(strict: boolean): SaxParser;
}

const require = createRequire(import.meta.url);
const sax = require("sax") as SaxModule;

interface ParsedChannelChild {
  readonly name: string;
  readonly text: string;
}

interface ParsedGoogleMerchantXml {
  readonly rootName: string;
  readonly rootAttributes: Record<string, string>;
  readonly channelChildren: readonly ParsedChannelChild[];
  readonly items: readonly Record<string, string>[];
}

function parseGoogleMerchantXml(xml: string): ParsedGoogleMerchantXml {
  const parser = sax.parser(true);
  const stack: string[] = [];
  let rootName = "";
  let rootAttributes: Record<string, string> = {};
  const channelChildren: ParsedChannelChild[] = [];
  const items: Record<string, string>[] = [];

  let activeChannelChild: { name: string; text: string } | null = null;
  let activeItem: Record<string, string> | null = null;
  let activeItemField: { name: string; text: string } | null = null;

  parser.onerror = (err: Error) => {
    throw new Error(`Invalid Google Merchant XML: ${err.message}`);
  };

  parser.onopentag = (node: SaxOpenTag) => {
    if (!rootName) {
      rootName = node.name;
      rootAttributes = { ...node.attributes };
    }
    const parentPath = stack.join("/");
    if (parentPath === "rss/channel") {
      activeChannelChild = { name: node.name, text: "" };
      if (node.name === "item") {
        activeItem = {};
      }
    } else if (parentPath === "rss/channel/item" && activeItem) {
      activeItemField = { name: node.name, text: "" };
    }
    stack.push(node.name);
  };

  parser.ontext = (text: string) => {
    if (activeItemField) {
      activeItemField.text += text;
    } else if (activeChannelChild && activeChannelChild.name !== "item") {
      activeChannelChild.text += text;
    }
  };

  parser.onclosetag = (name: string) => {
    stack.pop();
    const parentPath = stack.join("/");
    if (parentPath === "rss/channel/item" && activeItem && activeItemField && activeItemField.name === name) {
      activeItem[activeItemField.name] = activeItemField.text;
      activeItemField = null;
    } else if (parentPath === "rss/channel" && activeChannelChild && activeChannelChild.name === name) {
      channelChildren.push({ name: activeChannelChild.name, text: activeChannelChild.text });
      if (name === "item" && activeItem) {
        items.push(activeItem);
        activeItem = null;
      }
      activeChannelChild = null;
    }
  };

  parser.write(xml).close();

  return {
    rootName,
    rootAttributes,
    channelChildren,
    items,
  };
}

const getCollection = vi.mocked(getEmDashCollection);
const siteSettings = vi.mocked(getSiteSettings);

const categories = [{ id: "tees", data: { title: "Tees", description: "Layers" } }];
const products = [
  {
    id: "hat",
    data: {
      title: "Hat",
      description: "A wool hat for the shop",
      visual_label: "CAP",
      id: "01HAT",
      categories: ["tees"],
    },
  },
];

function catalogItem(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    page: "01HAT",
    name: "Product Row Title That Must Not Leak To Channel",
    sku: id.toUpperCase(),
    price: { currency: "USD", minor: "1250" },
    availability: { status: "in-stock", sellable: true, listable: true },
    feedChannels: ["google-merchant"],
    ...extra,
  };
}

function makeRuntime(items: unknown[], failCatalog = false) {
  return {
    getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
    handlePublicPluginApiRoute: vi.fn(async () =>
      failCatalog
        ? { success: false, error: { code: "CATALOG_UNAVAILABLE" } }
        : { success: true, data: { products: items } },
    ),
  };
}

describe("Google Merchant RSS channel metadata and route", () => {
  beforeEach(() => {
    media.clear();
    siteSettings.mockReset().mockResolvedValue({});
    getCollection.mockImplementation(async (name: string) => {
      if (name === "products") return { entries: products } as never;
      if (name === "categories") return { entries: categories } as never;
      throw new Error(`unexpected collection ${name}`);
    });
  });

  it("emits exactly one direct title, link, and description before item elements for populated and empty feeds", async () => {
    const channel = resolveGoogleMerchantChannelMetadata({
      request: new Request("http://internal.invalid/feeds/google-merchant.xml"),
      site: new URL("https://shop.example.test/store"),
      siteSettings: {
        title: "  Creek Outfitters  ",
        tagline: "  Small-batch goods for field and studio.  ",
      },
    });

    expect(channel).toEqual({
      title: "Creek Outfitters",
      link: "https://shop.example.test/",
      description: "Small-batch goods for field and studio.",
    });

    const facts = await buildInstalledCommerceFeedFacts({
      request: new Request("http://internal.invalid/feeds/google-merchant.xml"),
      site: new URL("https://shop.example.test"),
      runtime: makeRuntime([catalogItem("commerce-hat")]),
    });

    const populatedXml = buildGoogleMerchantFeed(facts, { channel });
    const parsedPopulated = parseGoogleMerchantXml(populatedXml);

    expect(parsedPopulated.rootName).toBe("rss");
    expect(parsedPopulated.rootAttributes).toMatchObject({
      version: "2.0",
      "xmlns:g": "http://base.google.com/ns/1.0",
    });
    expect(parsedPopulated.channelChildren.map((child) => child.name)).toEqual([
      "title",
      "link",
      "description",
      "item",
    ]);
    expect(parsedPopulated.channelChildren.slice(0, 3)).toEqual([
      { name: "title", text: "Creek Outfitters" },
      { name: "link", text: "https://shop.example.test/" },
      { name: "description", text: "Small-batch goods for field and studio." },
    ]);
    expect(parsedPopulated.items).toHaveLength(1);
    expect(parsedPopulated.items[0]).toMatchObject({
      "g:id": "commerce-hat",
      "g:title": "Product Row Title That Must Not Leak To Channel",
      "g:link": "https://shop.example.test/products/hat",
    });

    const emptyXml = buildGoogleMerchantFeed([], { channel });
    const parsedEmpty = parseGoogleMerchantXml(emptyXml);
    expect(parsedEmpty.channelChildren).toEqual([
      { name: "title", text: "Creek Outfitters" },
      { name: "link", text: "https://shop.example.test/" },
      { name: "description", text: "Small-batch goods for field and studio." },
    ]);
    expect(parsedEmpty.items).toHaveLength(0);
  });

  it("escapes XML special characters in channel title and description and round-trips exact text", () => {
    const rawTitle = `A & B <Goods> "Prime" 'Store'`;
    const rawDescription = `Tools & gear <100% tested> for "builders" & 'makers'`;
    const channel = resolveGoogleMerchantChannelMetadata({
      request: new Request("https://shop.example.test/feeds/google-merchant.xml"),
      site: new URL("https://shop.example.test"),
      siteSettings: {
        title: rawTitle,
        description: rawDescription,
      },
    });

    const xml = buildGoogleMerchantFeed([], { channel });
    expect(xml).toContain("&amp;");
    expect(xml).toContain("&lt;Goods&gt;");
    expect(xml).toContain("&quot;Prime&quot;");
    expect(xml).toContain("&apos;Store&apos;");

    const parsed = parseGoogleMerchantXml(xml);
    expect(parsed.channelChildren).toEqual([
      { name: "title", text: rawTitle },
      { name: "link", text: "https://shop.example.test/" },
      { name: "description", text: rawDescription },
    ]);
  });

  it("strips invalid XML 1.0 control characters and unpaired surrogates without breaking XML or throwing", () => {
    const channel = resolveGoogleMerchantChannelMetadata({
      request: new Request("https://shop.example.test/feeds/google-merchant.xml"),
      site: new URL("https://shop.example.test"),
      siteSettings: {
        title: "  North\u0000 Creek\u0008 Goods\u001F\uFFFE\uD800  ",
        tagline: "\u0000\u000B\u000C   ",
        description: "  Handcrafted\u0007 essentials\uFFFF  ",
      },
    });

    expect(channel).toEqual({
      title: "North Creek Goods",
      link: "https://shop.example.test/",
      description: "Handcrafted essentials",
    });

    const parsed = parseGoogleMerchantXml(buildGoogleMerchantFeed([], { channel }));
    expect(parsed.channelChildren).toEqual([
      { name: "title", text: "North Creek Goods" },
      { name: "link", text: "https://shop.example.test/" },
      { name: "description", text: "Handcrafted essentials" },
    ]);

    const fallbackChannel = resolveGoogleMerchantChannelMetadata({
      request: new Request("https://shop.example.test/feeds/google-merchant.xml"),
      site: new URL("https://shop.example.test"),
      siteSettings: {
        title: "\u0000\u0001\uFFFE  ",
        tagline: "\u0002",
        description: "\uD800",
      },
    });

    expect(fallbackChannel).toEqual({
      title: STORE_TITLE,
      link: "https://shop.example.test/",
      description: `${STORE_TITLE} product catalog feed`,
    });
  });

  it("resolves canonical home link from site vs request.url and strips embedded credentials", () => {
    const fromSite = resolveGoogleMerchantChannelMetadata({
      request: new Request("http://internal.invalid/feeds/google-merchant.xml?token=secret"),
      site: new URL("https://merchant:secret-pass@store.example.test/nested/path?preview=1"),
      siteSettings: { title: "Store" },
    });
    expect(fromSite.link).toBe("https://store.example.test/");

    const fromRequest = resolveGoogleMerchantChannelMetadata({
      request: new Request("https://request.example.test:8443/feeds/google-merchant.xml?foo=bar"),
      site: null,
      siteSettings: { title: "Store" },
    });
    expect(fromRequest.link).toBe("https://request.example.test:8443/");

    const fromCredentialedRequest = resolveGoogleMerchantChannelMetadata({
      request: { url: "https://user:pass@request.example.test:8443/feeds/google-merchant.xml?foo=bar" },
      site: null,
      siteSettings: { title: "Store" },
    });
    expect(fromCredentialedRequest.link).toBe("https://request.example.test:8443/");

    expect(() =>
      resolveGoogleMerchantChannelMetadata({
        request: { url: "ftp://files.example.test/feeds/google-merchant.xml" },
        site: null,
        siteSettings: { title: "Store" },
      }),
    ).toThrow(TypeError);
  });

  it("reads site settings safely and falls back when getSiteSettings rejects", async () => {
    siteSettings.mockRejectedValueOnce(new Error("settings offline"));
    const channel = await readInstalledGoogleMerchantChannel({
      request: new Request("https://shop.example.test/feeds/google-merchant.xml"),
      site: new URL("https://shop.example.test"),
      runtime: undefined,
    });

    expect(channel).toEqual({
      title: STORE_TITLE,
      link: "https://shop.example.test/",
      description: `${STORE_TITLE} product catalog feed`,
    });
  });

  it("serves 200 application/xml from route GET for populated and empty catalogs, 503 on catalog failure, and leaves Meta CSV unchanged", async () => {
    siteSettings.mockResolvedValue({
      title: "Harbor & Co.",
      tagline: "Everyday goods",
    });

    const populatedCtx = {
      locals: { emdash: makeRuntime([catalogItem("commerce-hat")]) },
      request: new Request("http://internal.invalid/feeds/google-merchant.xml"),
      site: new URL("https://harbor.example.test"),
    };
    const populatedResponse = await GET(populatedCtx as unknown as Parameters<typeof GET>[0]);
    expect(populatedResponse.status).toBe(200);
    expect(populatedResponse.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(populatedResponse.headers.get("cache-control")).toBe("no-store");

    const parsedPopulated = parseGoogleMerchantXml(await populatedResponse.text());
    expect(parsedPopulated.channelChildren.map((child) => child.name)).toEqual([
      "title",
      "link",
      "description",
      "item",
    ]);
    expect(parsedPopulated.channelChildren.slice(0, 3)).toEqual([
      { name: "title", text: "Harbor & Co." },
      { name: "link", text: "https://harbor.example.test/" },
      { name: "description", text: "Everyday goods" },
    ]);
    expect(parsedPopulated.items).toHaveLength(1);

    const emptyCtx = {
      locals: { emdash: makeRuntime([]) },
      request: new Request("https://harbor-request.example.test/feeds/google-merchant.xml"),
      site: undefined,
    };
    const emptyResponse = await GET(emptyCtx as unknown as Parameters<typeof GET>[0]);
    expect(emptyResponse.status).toBe(200);
    expect(emptyResponse.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(emptyResponse.headers.get("cache-control")).toBe("no-store");

    const parsedEmpty = parseGoogleMerchantXml(await emptyResponse.text());
    expect(parsedEmpty.channelChildren).toEqual([
      { name: "title", text: "Harbor & Co." },
      { name: "link", text: "https://harbor-request.example.test/" },
      { name: "description", text: "Everyday goods" },
    ]);
    expect(parsedEmpty.items).toHaveLength(0);

    const failedCtx = {
      locals: { emdash: makeRuntime([], true) },
      request: new Request("https://harbor.example.test/feeds/google-merchant.xml"),
      site: new URL("https://harbor.example.test"),
    };
    const failedResponse = await GET(failedCtx as unknown as Parameters<typeof GET>[0]);
    expect(failedResponse.status).toBe(503);
    expect(failedResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(failedResponse.headers.get("cache-control")).toBe("no-store");

    const metaFacts = await buildInstalledCommerceFeedFacts({
      request: new Request("http://internal.invalid/feeds/meta-catalog.csv"),
      site: new URL("https://harbor.example.test"),
      runtime: makeRuntime([catalogItem("commerce-cap", { feedChannels: ["meta-catalog"] })]),
    });
    const metaCsv = buildMetaCatalogFeed(metaFacts);
    expect(metaCsv.split("\n")[0]).toBe(
      '"id","retailer_id","title","description","availability","condition","price","link","image_link","additional_image_link","brand","gtin","mpn","shipping"',
    );
    expect(metaCsv).toContain('"commerce-cap","commerce-cap","Product Row Title That Must Not Leak To Channel"');
    expect(metaCsv).not.toContain("Harbor & Co.");
  });
});
