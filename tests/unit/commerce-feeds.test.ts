import { parse } from "csv-parse/sync";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { defaultMediaGet, eligibility, media } = vi.hoisted(() => {
  const eligibility = new Map<string, unknown>();
  const media = new Map<string, unknown>();
  const defaultMediaGet = (async (_db: unknown, id: string) => media.has(id)
    ? { success: true, data: { item: media.get(id) } }
    : { success: false }) as typeof handleMediaGet;
  return { defaultMediaGet, eligibility, media };
});

vi.mock("emdash", () => ({
  getEmDashCollection: vi.fn(),
  getSiteSettings: vi.fn(),
  handleMediaGet: vi.fn(defaultMediaGet),
  // Commerce 0.7.0 reads a product's feed channels from its catalog record first; these products have none saved there.
  PluginStorageRepository: class PluginStorageRepository {
    constructor(_db: unknown, _plugin: string, private readonly collection: string) {}
    async get(id: string) {
      if (this.collection !== "productFeedEligibility") {
        return id.startsWith("commerce-") ? { recordKind: "catalog-item", itemId: id } : null;
      }
      return eligibility.get(id) ?? null;
    }
  },
}));
vi.mock("emdash/runtime", () => ({
  getDb: vi.fn(),
}));

import { getEmDashCollection, getSiteSettings, handleMediaGet } from "emdash";
import { getDb } from "emdash/runtime";
import {
  buildAgentCatalogFeed,
  buildGoogleMerchantFeed,
  buildInstalledAgentCatalogFeed,
  buildInstalledCommerceFeedFacts,
  buildInstalledStorefrontAgentFeedOptions,
  buildMetaCatalogFeed,
  buildStorefrontAgentsMd,
  buildStorefrontLlmsFullTxt,
  buildStorefrontLlmsTxt,
} from "../../starter/src/features/commerce-feeds/index.js";
import { GET as getAgentCatalogRoute } from "../../starter/src/pages/feeds/agent-catalog.json.js";
import { GET as getGoogleMerchantRoute } from "../../starter/src/pages/feeds/google-merchant.xml.js";
import { GET as getMetaCatalogRoute } from "../../starter/src/pages/feeds/meta-catalog.csv.js";
import { REVIEWS_REGISTRY_RUNTIME_ID } from "../../starter/src/features/review-form/index.js";
import { STORE_TITLE } from "../../starter/src/features/store-shell/index.js";

const getCollection = vi.mocked(getEmDashCollection);
const siteSettings = vi.mocked(getSiteSettings);
const mediaGet = vi.mocked(handleMediaGet);
const getDbMock = vi.mocked(getDb);

const categories = [{ id: "tees", data: { title: "Tees", description: "Layers" } }];
const products = [
  {
    id: "hat",
    data: {
      title: "Hat",
      description: "A <hat> for the shop",
      id: "01HAT",
      categories: ["tees"],
    },
  },
  {
    id: "cap",
    data: {
      title: "Cap",
      description: "A cap",
      id: "01CAP",
      categories: ["tees"],
    },
  },
  {
    id: "mug",
    data: {
      title: "Mug",
      description: "A mug",
      id: "01MUG",
      categories: ["tees"],
    },
  },
];

// The page Commerce links each product to (template-no-commerce-box-20261029); the orphan has none.
const PAGES: Record<string, string> = { "commerce-hat": "01HAT", "commerce-cap": "01CAP", "commerce-mug": "01MUG" };
function catalogItem(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    ...(PAGES[id] ? { page: PAGES[id] } : {}),
    name: id,
    sku: id.toUpperCase(),
    price: { currency: "USD", minor: "1250" },
    availability: { status: "in-stock", sellable: true, listable: true },
    ...extra,
  };
}

const channel = { title: "Shop", link: "https://shop.example.test/", description: "Products from Shop" };

function context(items: unknown[]) {
  return {
    request: new Request("http://internal.invalid/feeds/google-merchant.xml"),
    site: new URL("https://shop.example.test"),
    runtime: {
      getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
      handlePublicPluginApiRoute: vi.fn(async () => ({ success: true, data: { products: items } })),
    },
  };
}

describe("installed Commerce feed facts", () => {
  beforeEach(() => {
    delete process.env.DINKUS_CATALOG_PROFILE;
    eligibility.clear();
    media.clear();
    getDbMock.mockReset().mockResolvedValue({ kind: "mock-db" } as never);
    mediaGet.mockReset().mockImplementation(defaultMediaGet);
    siteSettings.mockReset().mockResolvedValue({});
    getCollection.mockImplementation(async (name: string) => {
      if (name === "products") return { entries: products } as never;
      if (name === "categories") return { entries: categories } as never;
      throw new Error(`unexpected collection ${name}`);
    });
  });

  it("enriches only eligible families and preserves Commerce and Reviews authority", async () => {
    const ctx = context([
      catalogItem("commerce-hat"), catalogItem("commerce-cap"), catalogItem("commerce-mug", { name: "" }), catalogItem("commerce-orphan"),
    ]);
    ctx.request = new Request("https://shop.example.test/feeds/agent-catalog.json?cursor=foreign", { headers: { cookie: "shopper=private" } });
    const commerce = ctx.runtime.handlePublicPluginApiRoute;
    const reviewReads: string[] = [];
    const rating = { value: 4.3, scale_min: 1, scale_max: 5, count: 3 };
    const handle = vi.fn(async (plugin: string, method: string, route: string, request: Request) => {
      if (plugin !== REVIEWS_REGISTRY_RUNTIME_ID) return commerce();
      const url = new URL(request.url);
      expect(method).toBe("GET");
      expect(route).toBe("rating");
      expect([...url.searchParams.keys()]).toEqual(["product"]);
      expect(request.headers.has("cookie")).toBe(false);
      const productId = url.searchParams.get("product")!;
      reviewReads.push(productId);
      // A valid published aggregate has no review text/name in the resulting feed even if the plugin sent extra keys.
      const data = productId === "commerce-hat"
        ? { productId, rating: { ...rating, unexpected: "private" }, text: "private" }
        : { productId: "another-product", rating };
      return { success: true, data: { __emdashPluginResponse: true, status: 200, body: { kind: "text", value: JSON.stringify(data) } } };
    });
    const feed = await buildInstalledAgentCatalogFeed({ ...ctx, runtime: { handlePublicPluginApiRoute: handle } });
    expect(reviewReads).toEqual(["commerce-hat", "commerce-cap"]);
    expect(feed.products.map((item) => [item.id, item.rating])).toEqual([["commerce-hat", rating], ["commerce-cap", undefined]]);
    expect(feed.products[0]).toMatchObject({ canonicalUrl: "https://shop.example.test/products/hat", price: { minor: "1250" } });
  });

  it("uses each published page's standard category without guessing a Google id", async () => {
    const picks = ["aa-2-17", "bu", "zz-9999"];
    getCollection.mockImplementation(async (name: string) => ({
      entries: name === "products" ? products.map((entry, index) => ({
        ...entry, data: { ...entry.data, product_category: picks[index] },
      })) : categories,
    }) as never);
    const feedChannels = ["google-merchant", "meta-catalog"];
    const ctx = context(["commerce-mug", "commerce-hat", "commerce-cap"].map(id => catalogItem(id, { feedChannels })));
    const facts = await buildInstalledCommerceFeedFacts(ctx);
    const google = buildGoogleMerchantFeed(facts, { channel });
    expect(google.match(/<g:google_product_category>.*?<\/g:google_product_category>/g)).toEqual([
      "<g:google_product_category>173</g:google_product_category>",
    ]);
    const rows: Record<string, string>[] = parse(buildMetaCatalogFeed(facts), { columns: true });
    expect(Object.fromEntries(rows.map(row => [row.id, row.google_product_category]))).toEqual({
      "commerce-mug": "", "commerce-hat": "173", "commerce-cap": "",
    });
    const agent = await buildInstalledAgentCatalogFeed(ctx);
    expect(agent.products.map(item => item.category)).toEqual([
      undefined,
      { taxonomy: "shopify", version: "2026-11", id: "aa-2-17", name: "Hats" },
      { taxonomy: "shopify", version: "2026-11", id: "bu", name: "Bundles" },
    ]);
  });

  it("keeps simple fulfillment and derives family fulfillment only from choices", async () => {
    const variants = (id: string, kind: "simple" | "mixed" | "digital") => ({
      schema: "dinkuskit.commerce.product-variants/v1",
      productId: id,
      options: kind === "simple" ? [] : [{ optionId: "format" }],
      members: (kind === "simple" ? ["digital"] : ["digital", kind === "mixed" ? "physical" : "digital"])
        .map((fulfillment, index) => ({
          catalogItemId: kind === "simple" ? id : `${id}-${index}`,
          selections: kind === "simple" ? [] : [{ optionLabel: "Format", valueLabel: `Edition ${index + 1}` }],
          price: { currency: "USD", minor: "1250" },
          availability: { status: "in-stock", sellable: true, listable: true },
          fulfillment,
        })),
    });
    const ctx = context([
      catalogItem("commerce-hat", { variants: variants("commerce-hat", "simple") }),
      catalogItem("commerce-cap", { variants: variants("commerce-cap", "mixed") }),
      catalogItem("commerce-mug", { variants: variants("commerce-mug", "digital") }),
    ]);
    const options = await buildInstalledStorefrontAgentFeedOptions(ctx);
    const feed = buildAgentCatalogFeed(options);
    expect(feed.products.map(item => item.fulfillment)).toEqual(["digital", undefined, "digital"]);
    expect(feed.products[0]).not.toHaveProperty("variants");
    expect(feed.products[1]?.variants?.members.map(member => member.fulfillment)).toEqual(["digital", "physical"]);
    expect(feed.products[1]?.variants?.options).toEqual([]);
    expect(feed.products[1]?.variants?.members[0]?.selections[0]).toMatchObject({ optionId: "format", valueId: "edition-1" });
    expect(buildStorefrontLlmsFullTxt(options).split("### commerce-hat\n")[1]?.split("\n### ")[0]).toContain("- Fulfillment: `digital`");
  });

  it("keeps stable selection IDs across renamed labels and lists only projected choices", async () => {
    const member = (id: string, label: string, listable = true) => ({
      catalogItemId: id,
      selections: [
        { optionId: "size", optionLabel: "Size", valueId: "s", valueLabel: "Small", extra: "not a feed field" },
        { optionId: "finish:1", optionLabel: "Colour", valueId: id, valueLabel: label },
      ],
      price: { currency: "USD", minor: "1250" },
      availability: { status: "in-stock", sellable: listable, listable },
    });
    const feed = await buildInstalledAgentCatalogFeed(context([catalogItem("commerce-hat", { price: undefined,
      variants: { members: [member("a", "青"), member("b", "緑"), member("c", "Not listed", false)] },
    })]));
    const variants = feed.products[0]!.variants!;
    expect(variants.options).toEqual([
      { optionId: "size", label: "Size", values: [{ valueId: "s", label: "Small" }] },
      { optionId: "finish:1", label: "Colour", values: [{ valueId: "a", label: "青" }, { valueId: "b", label: "緑" }] },
    ]);
    expect(variants.members.map(m => m.selections[1]!.valueId)).toEqual(["a", "b"]);
    expect(variants.members[0]!.selections[0]).toEqual({ optionId: "size", optionLabel: "Size", valueId: "s", valueLabel: "Small" });
  });

  it("does not query Reviews on opt-out and stops probing an uninstalled Reviews route after one call", async () => {
    const items = [catalogItem("commerce-hat"), catalogItem("commerce-cap")];
    const ctx = context(items);
    let offCatalog = true;
    const dispatch = vi.fn(async (plugin: string) => plugin === REVIEWS_REGISTRY_RUNTIME_ID
      ? { success: false, error: { code: "NOT_FOUND" } }
      : { success: true, data: { products: items, offCatalog } });
    const run = () => buildInstalledAgentCatalogFeed({ ...ctx, runtime: { handlePublicPluginApiRoute: dispatch } });
    const reviewCalls = () => dispatch.mock.calls.filter(([id]) => id === REVIEWS_REGISTRY_RUNTIME_ID).length;
    expect((await run()).products).toEqual([]);
    expect(reviewCalls()).toBe(0);
    offCatalog = false;
    const { products } = await run();
    expect(reviewCalls()).toBe(1);
    expect(products).toHaveLength(2);
    for (const item of products) expect(item).not.toHaveProperty("rating");
  });

  it("joins only published pages, keeps projected channels, and uses the page canonical origin", async () => {
    const facts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", { gtin: "4006381333931", feedChannels: ["google-merchant"] }),
      catalogItem("commerce-cap", { feedChannels: ["meta-catalog"] }),
      catalogItem("commerce-mug"),
      catalogItem("commerce-orphan", { feedChannels: ["google-merchant", "meta-catalog"] }),
    ]));
    expect(facts.map((fact) => fact.product.id)).toEqual(["commerce-hat", "commerce-cap", "commerce-mug"]);
    expect(facts[0]).toMatchObject({
      eligibility: ["google-merchant"],
      content: {
        canonicalUrl: "https://shop.example.test/products/hat",
        title: "commerce-hat",
        description: "A <hat> for the shop",
      },
      product: { gtin: "4006381333931" },
    });
    expect(facts[1]!.eligibility).toEqual(["meta-catalog"]);
    expect(facts[2]!.eligibility).toEqual([]);
    expect(JSON.stringify(facts)).not.toContain("internal.invalid");
    expect(JSON.stringify(facts)).not.toContain("commerce-orphan");

    const google = buildGoogleMerchantFeed(facts, { channel });
    const meta = buildMetaCatalogFeed(facts);
    expect(google).toContain("<g:id>commerce-hat</g:id>");
    expect(google).toContain("<g:link>https://shop.example.test/products/hat</g:link>");
    expect(google).toContain("<g:gtin>4006381333931</g:gtin>");
    expect(google).toContain("&lt;hat&gt;");
    expect(google).not.toContain("commerce-cap");
    expect(google).not.toContain("commerce-mug");
    expect(google).not.toContain("commerce-orphan");
    expect(meta).toContain("commerce-cap");
    expect(meta).not.toContain("commerce-hat");
    expect(meta).not.toContain("commerce-orphan");
  });

  it("provides published member landing URLs without changing the family canonical or Commerce facts", async () => {
    const member = (id: string, label: string, status = "in-stock", sellable = true) => ({
      catalogItemId: id, selections: [{ optionId: "size", optionLabel: "Size", valueId: label, valueLabel: label }],
      price: { currency: "USD", minor: "3400" }, availability: { status, sellable, listable: true }, fulfillment: "physical",
    });
    const items = [catalogItem("commerce-hat", {
      price: undefined, feedChannels: ["google-merchant", "meta-catalog"],
      variants: { schema: "dinkuskit.commerce.product-variants/v1", productId: "commerce-hat", options: [],
        members: [member("hat-m", "M"), member("hat-l", "L", "available-on-backorder"), member("hat-xl", "XL", "out-of-stock", false),
          member("unsafe&member", "Invalid")] },
    }), catalogItem("commerce-orphan", { feedChannels: ["google-merchant"] }), catalogItem("commerce-cap")];
    const original = structuredClone(items);
    const ctx = context(items);
    ctx.request = new Request("http://internal.invalid/feeds/google-merchant.xml?variant=foreign&token=not-forwarded");
    const facts = await buildInstalledCommerceFeedFacts(ctx);
    expect(facts[0]!.content).toMatchObject({
      canonicalUrl: "https://shop.example.test/products/hat",
      variantUrls: {
        "hat-m": "https://shop.example.test/products/hat?variant=hat-m",
        "hat-l": "https://shop.example.test/products/hat?variant=hat-l",
        "hat-xl": "https://shop.example.test/products/hat?variant=hat-xl",
      },
    });
    expect(facts[1]!.content).not.toHaveProperty("variantUrls");
    expect(facts[0]!.product.variants!.members.map(m => [m.catalogItemId, m.price?.minor, m.availability.status])).toEqual([
      ["hat-m", "3400", "in-stock"], ["hat-l", "3400", "available-on-backorder"], ["hat-xl", "3400", "out-of-stock"],
    ]);
    expect(JSON.stringify(facts)).not.toMatch(/internal.invalid|foreign|not-forwarded|unsafe&member|commerce-orphan/);
    expect(items).toEqual(original);
    const requestOriginFacts = await buildInstalledCommerceFeedFacts({ ...ctx, site: null,
      request: new Request("https://request.example.test/feeds/meta-catalog.csv?variant=foreign"),
    });
    expect(requestOriginFacts[0]!.content.canonicalUrl).toBe("https://request.example.test/products/hat");
    expect(requestOriginFacts[0]!.content).toMatchObject({ variantUrls: {
      "hat-xl": "https://request.example.test/products/hat?variant=hat-xl",
    } });
  });

  it("passes Commerce's expected ship dates only for the backordered offers that own them", async () => {
    const stock = (status: string, shipBy?: unknown) => ({ status, shipBy, sellable: true, listable: true });
    const member = (size: string, availability: ReturnType<typeof stock>) => ({
      catalogItemId: `hat-${size}`, selections: [{ optionLabel: "Size", valueLabel: size }],
      price: { currency: "USD", minor: "3400" }, availability,
    });
    const channels = ["google-merchant", "meta-catalog"];
    const [family, simple, old] = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", {
        price: undefined, feedChannels: channels, variants: { members: [
          member("M", stock("in-stock", "2026-12-01")),
          member("XL", stock("available-on-backorder", "2026-12-13")),
          member("XS", stock("available-on-backorder", ["2026-12-13"])),
        ] },
      }),
      catalogItem("commerce-cap", { availability: stock("available-on-backorder", "2026-12-08"), feedChannels: channels }),
      catalogItem("commerce-mug", { availability: stock("available-on-backorder"), feedChannels: channels }),
    ]));
    expect(simple!.product.availability).toMatchObject({ shipBy: "2026-12-08" });
    expect(old!.product.availability).not.toHaveProperty("shipBy");
    expect(family!.product.variants!.members.map(({ catalogItemId, availability }) => [catalogItemId, availability])).toEqual([
      ["hat-M", { status: "in-stock", listable: true, sellable: true }],
      ["hat-XL", { status: "available-on-backorder", listable: true, sellable: true, shipBy: "2026-12-13" }],
      ["hat-XS", { status: "available-on-backorder", listable: true, sellable: true }],
    ]);
  });

  it("puts a product the public catalog lists without feed channels in no feed", async () => {
    // Commerce's public catalog carries each product's approved channels; the store never reads its storage
    // for them (template-one-build-registry-20261031), so a stored eligibility the catalog omits counts for nothing.
    eligibility.set("commerce-hat", {
      recordKind: "product-feed-eligibility",
      channels: ["google-merchant"],
    });
    const facts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat"),
      catalogItem("commerce-cap"),
    ]));
    expect(facts.map((fact) => [fact.product.id, fact.eligibility])).toEqual([
      ["commerce-hat", []],
      ["commerce-cap", []],
    ]);
    expect(buildGoogleMerchantFeed(facts, { channel })).not.toContain("commerce-hat");
  });

  it("resolves approved primary and gallery images into absolute XML and CSV feed URLs", async () => {
    const image = (id: string) => ({ id, alt: id, width: 640, height: 480, placeholder: false, url: "https://unapproved.example.test/payload.jpg" });
    media.set("main", { mimeType: "image/jpeg", storageKey: "main.jpg", status: "ready" });
    media.set("gallery", { mimeType: "image/png", storageKey: "gallery.png", status: "ready" });
    media.set("document", { mimeType: "application/pdf", storageKey: "document.pdf", status: "ready" });
    media.set("unsafe", { mimeType: "image/png", storageKey: "../unsafe.png", status: "ready" });
    const facts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", {
        feedChannels: ["google-merchant", "meta-catalog"], image: image("main"),
        gallery: [image("gallery"), image("main"), image("document"), image("unsafe")],
      }),
    ]));
    const primary = "https://shop.example.test/_emdash/api/media/file/main.jpg";
    const gallery = "https://shop.example.test/_emdash/api/media/file/gallery.png";
    expect(facts[0]!.content.imageUrls).toEqual([primary, gallery]);
    const google = buildGoogleMerchantFeed(facts, { channel });
    expect(google).toContain(`<g:image_link>${primary}</g:image_link>`);
    expect(google).toContain(`<g:additional_image_link>${gallery}</g:additional_image_link>`);
    expect(buildMetaCatalogFeed(facts)).toContain(`"${primary}","${gallery}"`);
    expect(google).not.toContain("unapproved");
    expect(google).not.toContain("document.pdf");
    expect(google).not.toContain("internal.invalid");
  });

  it("uses the runtime-approved public media URL and omits unsafe resolver output", async () => {
    media.set("main", { mimeType: "image/jpeg", storageKey: "main.jpg", status: "ready" });
    const ctx = context([catalogItem("commerce-hat", {
      feedChannels: ["google-merchant"],
      image: { id: "main", alt: "Hat", width: null, height: null, placeholder: false },
    })]);
    const approved = { ...ctx, runtime: { ...ctx.runtime, getPublicMediaUrl: (key: string) => `https://media.example.test/${key}` } };
    expect((await buildInstalledCommerceFeedFacts(approved))[0]!.content.imageUrls)
      .toEqual(["https://media.example.test/main.jpg"]);
    const unsafe = { ...ctx, runtime: { ...ctx.runtime, getPublicMediaUrl: () => "javascript:alert(1)" } };
    expect((await buildInstalledCommerceFeedFacts(unsafe))[0]!.content.imageUrls).toBeUndefined();
  });

  it("builds storefront /llms.txt, /llms-full.txt, and /agents.md from installed catalog facts", async () => {
    const facts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", { gtin: "4006381333931", feedChannels: ["google-merchant"] }),
      catalogItem("commerce-cap", {
        price: undefined,
        availability: { status: "in-stock", sellable: false, listable: true },
        feedChannels: ["meta-catalog"],
        variants: {
          schema: "dinkuskit.commerce.product-variants/v1",
          productId: "commerce-cap",
          options: [{ optionId: "size", label: "Size", values: [{ valueId: "sm", label: "Small" }, { valueId: "lg", label: "Large" }] }],
          members: [
            {
              catalogItemId: "commerce-cap-sm",
              selections: [{ optionId: "size", optionLabel: "Size", valueId: "sm", valueLabel: "Small" }],
              price: { currency: "USD", minor: "1800" },
              availability: { status: "in-stock", sellable: true, listable: true },
              fulfillment: "physical",
            },
            {
              catalogItemId: "commerce-cap-lg",
              selections: [{ optionId: "size", optionLabel: "Size", valueId: "lg", valueLabel: "Large" }],
              price: { currency: "USD", minor: "2200" },
              availability: { status: "out-of-stock", sellable: false, listable: true },
              fulfillment: "physical",
            },
          ],
        },
      }),
      catalogItem("commerce-mug", { availability: { status: "out-of-stock", sellable: false, listable: true } }),
    ]));
    const options = {
      products: facts,
      storeName: "Dinkus Store",
      siteOrigin: "https://shop.example.test",
      description: "Agent-ready store.",
      checkoutBreakdownSelector: "[data-checkout-breakdown]",
      policies: [
        { slug: "shipping", title: "Shipping policy", url: "https://shop.example.test/shipping", body: "Ships in 2 business days." },
        { slug: "returns", title: "Returns policy", url: "https://shop.example.test/returns", body: "30-day returns." },
      ],
    };
    const agentFeed = buildAgentCatalogFeed(options);
    expect(agentFeed.virtualCardSizing.taxMinor).toBe("0");
    expect(agentFeed.products.map((item) => [item.id, item.availability.sellable])).toEqual([
      ["commerce-hat", true],
      ["commerce-cap", true],
      // No Google or Meta box is ticked on the mug: the agent feed lists it anyway
      // (GrillTrack template-agent-feed-lists-all-20261122).
      ["commerce-mug", false],
    ]);
    expect(agentFeed.products[1]?.variants?.members.map((member) => [member.catalogItemId, member.price.minor])).toEqual([
      ["commerce-cap-sm", "1800"],
      ["commerce-cap-lg", "2200"],
    ]);

    const llmsTxt = buildStorefrontLlmsTxt(options);
    expect(llmsTxt).toContain("# Dinkus Store");
    expect(llmsTxt).toContain("https://shop.example.test/llms-full.txt");
    expect(llmsTxt).toContain("https://shop.example.test/agents.md");
    expect(llmsTxt).toContain("[commerce-hat](https://shop.example.test/products/hat)");
    expect(llmsTxt).toContain("[commerce-cap](https://shop.example.test/products/cap): from $18.00 USD");
    expect(llmsTxt).toContain("[commerce-mug](https://shop.example.test/products/mug)");

    const llmsFullTxt = buildStorefrontLlmsFullTxt(options);
    expect(llmsFullTxt).toContain("## Detailed Product Projections");
    expect(llmsFullTxt).toContain("- GTIN: `4006381333931`");
    expect(llmsFullTxt).toContain("`catalogItemId: \"commerce-cap-sm\"` (Size: Small)");
    expect(llmsFullTxt).toContain("## Store Policies Corpus");

    const agentsMd = buildStorefrontAgentsMd(options);
    expect(agentsMd).toContain("# Shopping Agent & Virtual Card Contract — Dinkus Store");
    expect(agentsMd).toContain("data-checkout-tax-minor=\"0\"");
    expect(agentsMd).toContain("tax: { currency: \"USD\", minor: \"0\" }");
    expect(agentsMd).toContain("/api/guest-cart/snapshot?ids=<id1,id2>");
    expect(agentsMd).not.toContain("/catalog/public");
    expect(agentsMd).toContain("/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/prepare");
    expect(agentsMd).toContain("data.capability.capability");
    expect(agentsMd).toContain("/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/cart");
    expect(agentsMd).toContain("/cart/update.js");
    expect(agentsMd).not.toContain("checkout/guest/status");
    expect(agentsMd).not.toContain("/api/checkout/status");
    // Only the store's own page starts a checkout, in the browser the agent hands its cart to.
    expect(agentsMd).not.toContain("checkout/guest/start");
    expect(agentsMd).toMatch(/https?:\/\/[^/`]+\/cart\/c\/<capabilityId>\?key=<secret>/u);
    expect(agentsMd).toContain("released-retry");
    expect(agentsMd).toContain("Pre-Start Checkout DOM Estimate Attributes");
    expect(agentsMd).toContain("exclusively from the total on the payment page, which Commerce freezes when checkout starts");
    // The handed-over items open in a cart of that browser's own, so the agent's token follows neither its total nor its order.
    expect(agentsMd).toContain("Read the Total, Status & Receipt in That Browser");
    expect(agentsMd).not.toContain("data.checkout");
  });

  it("uses the current EmDash site title in the agent catalog and discovery guides", async () => {
    const ctx = context([catalogItem("commerce-hat")]);
    siteSettings.mockResolvedValue({ title: "  Creek Workshop  " });
    expect((await buildInstalledAgentCatalogFeed(ctx)).storeName).toBe("Creek Workshop");
    const options = await buildInstalledStorefrontAgentFeedOptions(ctx);
    expect(buildStorefrontLlmsTxt(options)).toMatch(/^# Creek Workshop\n/u);
    expect(buildStorefrontLlmsFullTxt(options)).toMatch(/^# Creek Workshop\n/u);
    expect(buildStorefrontAgentsMd(options)).toMatch(/^# Shopping Agent & Virtual Card Contract — Creek Workshop\n/u);

    siteSettings.mockResolvedValue({ title: "Creek Outfitters" });
    expect((await buildInstalledAgentCatalogFeed(ctx)).storeName).toBe("Creek Outfitters");
  });

  it("keeps a populated agent catalog when the EmDash site title is unavailable", async () => {
    const ctx = context([catalogItem("commerce-hat")]);
    for (const settings of [{}, { title: " " }]) {
      siteSettings.mockResolvedValue(settings);
      const fallback = await buildInstalledAgentCatalogFeed(ctx);
      expect(fallback.storeName).toBe(STORE_TITLE);
      expect(fallback.products).toHaveLength(1);
    }

    siteSettings.mockRejectedValue(new Error("Site settings unavailable"));
    const fallback = await buildInstalledAgentCatalogFeed(ctx);
    expect(fallback.storeName).toBe(STORE_TITLE);
    expect(fallback.products).toHaveLength(1);
  });

  it("links agents to the store's EmDash policy pages and reads no Commerce policy records", async () => {
    // A store's policies are its EmDash pages; Commerce keeps no policy records (GrillTrack policy-pages-content-20261031).
    const items = [catalogItem("commerce-hat", { feedChannels: ["google-merchant"] })];
    const dispatch = vi.fn(async (_pluginId: string, _method: string, path: string) => {
      if (path === "policies/public") throw new Error("Commerce keeps no policy records");
      return { success: true, data: { products: items } };
    });
    const installedOptions = await buildInstalledStorefrontAgentFeedOptions({
      request: new Request("http://internal.invalid/llms-full.txt"),
      site: new URL("https://shop.example.test"),
      runtime: { getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }), handlePublicPluginApiRoute: dispatch },
    });
    expect(dispatch.mock.calls.map((call) => call[2])).not.toContain("policies/public");
    expect(installedOptions.shipping).toBeNull();
    expect(installedOptions.policies).toEqual([
      { slug: "shipping", title: "Shipping policy", url: "https://shop.example.test/shipping" },
      { slug: "returns", title: "Returns policy", url: "https://shop.example.test/returns" },
    ]);
    expect(buildStorefrontLlmsTxt(installedOptions)).toContain("Calculated at checkout");
  });

  it("states a free-over threshold when a shipping quote is given", () => {
    const text = buildStorefrontLlmsTxt({
      storeName: "Shop", siteOrigin: "https://shop.example.test", products: [],
      shipping: { mode: "flat", amount: { currency: "USD", minor: "500" }, freeOver: { currency: "USD", minor: "5000" } },
    });
    expect(text).toContain("free when discounted net merchandise (netMerchandise) is at least $50.00 USD (>= 5000 minor units, inclusive, after coupon discounts)");
  });

  it("resolves getDb() once and deduplicates shared media IDs across products and galleries", async () => {
    const image = (id: string) => ({ id, alt: id, width: 640, height: 480, placeholder: false });
    const mockDb = { kind: "single-db-handle" };
    getDbMock.mockResolvedValue(mockDb as never);
    media.set("img-a", { mimeType: "image/jpeg", storageKey: "a.jpg", status: "ready" });
    media.set("img-b", { mimeType: "image/png", storageKey: "b.png", status: "ready" });
    media.set("img-c", { mimeType: "image/webp", storageKey: "c.webp", status: "ready" });
    media.set("img-d", { mimeType: "image/jpeg", storageKey: "d.jpg", status: "ready" });

    const facts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", { image: image("img-a"), gallery: [image("img-b"), image("img-a")] }),
      catalogItem("commerce-cap", { image: image("img-b"), gallery: [image("img-c")] }),
      catalogItem("commerce-mug", { image: image("img-a"), gallery: [image("img-c"), image("img-d")] }),
    ]));

    expect(getDbMock).toHaveBeenCalledTimes(1);
    expect(mediaGet).toHaveBeenCalledTimes(4);
    expect(mediaGet.mock.calls.map(([db, id]) => [db, id])).toEqual([
      [mockDb, "img-a"],
      [mockDb, "img-b"],
      [mockDb, "img-c"],
      [mockDb, "img-d"],
    ]);
    expect(facts.map((item) => item.content.imageUrls)).toEqual([
      ["https://shop.example.test/_emdash/api/media/file/a.jpg", "https://shop.example.test/_emdash/api/media/file/b.png"],
      ["https://shop.example.test/_emdash/api/media/file/b.png", "https://shop.example.test/_emdash/api/media/file/c.webp"],
      [
        "https://shop.example.test/_emdash/api/media/file/a.jpg",
        "https://shop.example.test/_emdash/api/media/file/c.webp",
        "https://shop.example.test/_emdash/api/media/file/d.jpg",
      ],
    ]);
  });

  it("executes media lookups in bounded parallel without exceeding the concurrency cap", async () => {
    const productCount = 20;
    const cmsProducts = Array.from({ length: productCount }, (_, index) => ({
      id: `item-${index}`,
      data: { title: `Item ${index}`, description: `Desc ${index}`, id: `01ITEM${index}`, categories: ["tees"] },
    }));
    const catalogItems = Array.from({ length: productCount }, (_, index) => ({
      id: `commerce-item-${index}`,
      page: `01ITEM${index}`,
      name: `Item ${index}`,
      sku: `SKU-${index}`,
      price: { currency: "USD", minor: "1250" },
      availability: { status: "in-stock", sellable: true, listable: true },
      image: { id: `media-${index}`, alt: `Alt ${index}`, width: 640, height: 480, placeholder: false },
    }));
    getCollection.mockImplementation(async (name: string) => {
      if (name === "products") return { entries: cmsProducts } as never;
      if (name === "categories") return { entries: categories } as never;
      throw new Error(`unexpected collection ${name}`);
    });

    let inFlight = 0;
    let maxInFlight = 0;
    const waiters: Array<{ id: string; resolve: () => void }> = [];
    let notifyWaiter: (() => void) | null = null;
    mediaGet.mockImplementation((_db: unknown, id: string) => new Promise((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      waiters.push({
        id,
        resolve: () => {
          inFlight -= 1;
          resolve({
            success: true,
            data: { item: { mimeType: "image/jpeg", storageKey: `${id}.jpg`, status: "ready" } },
          } as never);
        },
      });
      notifyWaiter?.();
      notifyWaiter = null;
    }));

    const factsPromise = buildInstalledCommerceFeedFacts(context(catalogItems));
    const waitForBatch = () => new Promise<void>((resolve) => {
      if (waiters.length > 0) {
        resolve();
        return;
      }
      notifyWaiter = resolve;
    });
    // Wait until the first bounded wave saturates at 8 concurrent lookups before releasing any.
    while (waiters.length < 8) {
      await waitForBatch();
    }
    expect(inFlight).toBe(8);
    expect(maxInFlight).toBe(8);
    let completed = 0;
    while (completed < productCount) {
      await waitForBatch();
      const next = waiters.shift()!;
      next.resolve();
      completed += 1;
    }

    const facts = await factsPromise;
    expect(getDbMock).toHaveBeenCalledTimes(1);
    expect(mediaGet).toHaveBeenCalledTimes(productCount);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(facts[0]!.content.imageUrls).toEqual(["https://shop.example.test/_emdash/api/media/file/media-0.jpg"]);
    expect(facts[19]!.content.imageUrls).toEqual(["https://shop.example.test/_emdash/api/media/file/media-19.jpg"]);
  });

  it("skips media lookups for ineligible products on channel feeds while agent-catalog keeps all published products", async () => {
    const image = (id: string) => ({ id, alt: id, width: 640, height: 480, placeholder: false });
    media.set("img-hat", { mimeType: "image/jpeg", storageKey: "hat.jpg", status: "ready" });
    media.set("img-cap", { mimeType: "image/jpeg", storageKey: "cap.jpg", status: "ready" });
    media.set("img-mug", { mimeType: "image/jpeg", storageKey: "mug.jpg", status: "ready" });
    const items = [
      catalogItem("commerce-hat", { feedChannels: ["google-merchant"], image: image("img-hat") }),
      catalogItem("commerce-cap", { feedChannels: ["meta-catalog"], image: image("img-cap") }),
      catalogItem("commerce-mug", { image: image("img-mug") }),
    ];
    const routeInput = (url: string) => ({
      locals: {
        emdash: {
          getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
          handlePublicPluginApiRoute: vi.fn(async (plugin: string) => plugin === REVIEWS_REGISTRY_RUNTIME_ID
            ? { success: false, error: { code: "NOT_FOUND" } }
            : { success: true, data: { products: items } }),
        },
      },
      request: new Request(url),
      site: new URL("https://shop.example.test"),
    });

    const googleRes = await getGoogleMerchantRoute(routeInput("https://shop.example.test/feeds/google-merchant.xml") as never);
    expect(googleRes.status).toBe(200);
    expect(googleRes.headers.get("cache-control")).toBe("no-store");
    expect(mediaGet.mock.calls.map(([, id]) => id)).toEqual(["img-hat"]);
    const googleXml = await googleRes.text();
    expect(googleXml).toContain("https://shop.example.test/_emdash/api/media/file/hat.jpg");
    expect(googleXml).not.toContain("cap.jpg");
    expect(googleXml).not.toContain("mug.jpg");

    getDbMock.mockClear();
    mediaGet.mockClear();
    const metaRes = await getMetaCatalogRoute(routeInput("https://shop.example.test/feeds/meta-catalog.csv") as never);
    expect(metaRes.status).toBe(200);
    expect(metaRes.headers.get("cache-control")).toBe("no-store");
    expect(mediaGet.mock.calls.map(([, id]) => id)).toEqual(["img-cap"]);
    const metaCsv = await metaRes.text();
    expect(metaCsv).toContain("https://shop.example.test/_emdash/api/media/file/cap.jpg");
    expect(metaCsv).not.toContain("hat.jpg");
    expect(metaCsv).not.toContain("mug.jpg");

    getDbMock.mockClear();
    mediaGet.mockClear();
    const agentRes = await getAgentCatalogRoute(routeInput("https://shop.example.test/feeds/agent-catalog.json") as never);
    expect(agentRes.status).toBe(200);
    expect(agentRes.headers.get("cache-control")).toBe("no-store");
    expect(getDbMock).toHaveBeenCalledTimes(1);
    expect(mediaGet.mock.calls.map(([, id]) => id)).toEqual(["img-hat", "img-cap", "img-mug"]);
    const agentJson = await agentRes.json() as { products: Array<{ id: string; imageUrls: string[] }> };
    expect(agentJson.products.map((p) => [p.id, p.imageUrls])).toEqual([
      ["commerce-hat", ["https://shop.example.test/_emdash/api/media/file/hat.jpg"]],
      ["commerce-cap", ["https://shop.example.test/_emdash/api/media/file/cap.jpg"]],
      ["commerce-mug", ["https://shop.example.test/_emdash/api/media/file/mug.jpg"]],
    ]);
  });

  it("preserves image order, URL dedupe, and error/null isolation across batch lookups", async () => {
    const image = (id: string) => ({ id, alt: id, width: 640, height: 480, placeholder: false });
    media.set("primary", { mimeType: "image/jpeg", storageKey: "shared.jpg", status: "ready" });
    media.set("dup-url", { mimeType: "image/jpeg", storageKey: "shared.jpg", status: "ready" });
    media.set("pending", { mimeType: "image/jpeg", storageKey: "pending.jpg", status: "pending" });
    media.set("bad-mime", { mimeType: "application/pdf", storageKey: "doc.pdf", status: "ready" });
    media.set("second", { mimeType: "image/png", storageKey: "second.png", status: "ready" });
    mediaGet.mockImplementation(async (db, id) => {
      if (id === "throws") throw new Error("transient media read error");
      return defaultMediaGet(db, id);
    });

    const facts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", {
        image: image("primary"),
        gallery: [image("throws"), image("missing"), image("pending"), image("bad-mime"), image("dup-url"), image("second")],
      }),
      catalogItem("commerce-cap", { image: image("throws"), gallery: [] }),
    ]));

    expect(facts[0]!.content.imageUrls).toEqual([
      "https://shop.example.test/_emdash/api/media/file/shared.jpg",
      "https://shop.example.test/_emdash/api/media/file/second.png",
    ]);
    expect(facts[1]!.content.imageUrls).toBeUndefined();

    // A getDb() failure omits images gracefully without aborting the feed, and a zero-image feed skips getDb().
    getDbMock.mockClear();
    mediaGet.mockClear();
    getDbMock.mockRejectedValueOnce(new Error("db unavailable"));
    const dbFailFacts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", { image: image("primary") }),
    ]));
    expect(dbFailFacts[0]!.content.imageUrls).toBeUndefined();
    expect(mediaGet).not.toHaveBeenCalled();

    getDbMock.mockClear();
    const emptyMediaFacts = await buildInstalledCommerceFeedFacts(context([
      catalogItem("commerce-hat", { feedChannels: ["meta-catalog"], image: image("primary") }),
    ]), { channel: "google-merchant" });
    expect(emptyMediaFacts).toEqual([]);
    expect(getDbMock).not.toHaveBeenCalled();
    expect(mediaGet).not.toHaveBeenCalled();
  });
});
