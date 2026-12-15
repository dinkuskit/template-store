import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertProductJsonLdShape,
  type StructuredAvailabilityStatus,
} from "@dinkuskit/commerce/features/structured-data";
import {
  allowsProductJsonLd,
  buildBreadcrumbListJsonLd,
  buildCategoryBreadcrumbJsonLd,
  buildProductBreadcrumbJsonLd,
  canonicalUrl,
  formatStructuredPriceDecimal,
  jsonLdScript,
  linkedProductJsonLd,
  normalizeCanonicalUrl,
  parseStructuredPriceMinor,
  storeReturnPolicyJsonLd,
} from "../../src/features/store-shell/index.js";
import type { PublicCommerceProduct, PublicCommerceVariant } from "../../src/features/commerce-catalog/types.js";

const SITE = new URL("https://shop.example.test");
const REQUEST = "https://request.example.test/products/tee?utm_source=newsletter&fbclid=123#reviews";

function makeProduct(overrides: Partial<PublicCommerceProduct> = {}): PublicCommerceProduct {
  return {
    id: "prod_tee",
    name: "Heavyweight Tee",
    sku: "TEE-M",
    gtin: "012345678905",
    mpn: "TEE-M-01",
    brand: "Dinkus Goods",
    price: {
      listable: true,
      regularText: "$34.00",
      saleText: null,
      unitMinor: "3400",
    },
    availability: {
      status: "in-stock",
      listable: true,
      sellable: true,
    },
    image: null,
    gallery: [],
    ...overrides,
  };
}

function makeVariant(overrides: Partial<PublicCommerceVariant> = {}): PublicCommerceVariant {
  return {
    id: "var_tee_xl",
    sku: "TEE-XL",
    selections: [["Size", "XL"]],
    unitMinor: "3600",
    priceText: "$36.00",
    availability: {
      status: "out-of-stock",
      sellable: false,
    },
    ...overrides,
  };
}

describe("Canonical URL normalization", () => {
  it("strips tracking query parameters, variant params, and fragments by default", () => {
    expect(
      normalizeCanonicalUrl(
        "https://shop.example.test/products/tee?utm_source=google&utm_medium=cpc&fbclid=abc&gclid=xyz&variant=var_1&ref=home#reviews",
      ),
    ).toBe("https://shop.example.test/products/tee");
  });

  it("normalizes scheme/host casing, default ports, duplicate slashes, credentials, and non-root trailing slashes", () => {
    expect(
      normalizeCanonicalUrl("https://User:Secret@Shop.Example.TEST:443//products///heavyweight-tee/?q=1#top"),
    ).toBe("https://shop.example.test/products/heavyweight-tee");

    expect(
      normalizeCanonicalUrl("http://SHOP.example.test:80/categories/tees/"),
    ).toBe("http://shop.example.test/categories/tees");

    expect(
      normalizeCanonicalUrl("http://127.0.0.1:4321/products/tee/?utm_campaign=local"),
    ).toBe("http://127.0.0.1:4321/products/tee");

    expect(
      normalizeCanonicalUrl("https://shop.example.test/?utm_source=mail#hero"),
    ).toBe("https://shop.example.test/");
  });

  it("retains only explicitly allowlisted query parameters in deterministic sorted order", () => {
    expect(
      normalizeCanonicalUrl(
        "https://shop.example.test/search?utm_source=ad&page=2&q=hoodie&fbclid=9&tag=b&tag=a",
        { allowedQueryParams: ["q", "page", "tag"] },
      ),
    ).toBe("https://shop.example.test/search?page=2&q=hoodie&tag=b&tag=a");

    expect(
      normalizeCanonicalUrl("https://shop.example.test/products/tee?utm_source=ad", {
        allowedQueryParams: ["variant"],
      }),
    ).toBe("https://shop.example.test/products/tee");
  });

  it("resolves relative paths against a base and prefers Astro.site over requestUrl in canonicalUrl()", () => {
    expect(
      normalizeCanonicalUrl("/products/tee/?variant=xl&utm_source=x#details", {
        base: "https://shop.example.test/ignored?a=1",
      }),
    ).toBe("https://shop.example.test/products/tee");

    expect(canonicalUrl("/products/tee/?utm_source=x#top", SITE, REQUEST)).toBe(
      "https://shop.example.test/products/tee",
    );

    expect(canonicalUrl("/products/tee/", null, REQUEST)).toBe(
      "https://request.example.test/products/tee",
    );

    expect(canonicalUrl("/", SITE, REQUEST)).toBe("https://shop.example.test/");
  });

  it("rejects protocol-relative URLs, cross-origin canonical paths, empty input, and non-HTTP(S) schemes", () => {
    expect(() => normalizeCanonicalUrl("")).toThrow(/non-empty/u);
    expect(() => normalizeCanonicalUrl("   ")).toThrow(/non-empty/u);
    for (const protocolRelative of ["//evil.example/products/tee", "/\\evil.example/products/tee", "\\\\evil.example/products/tee"]) {
      expect(() => normalizeCanonicalUrl(protocolRelative, { base: SITE }), protocolRelative).toThrow(
        /Protocol-relative/u,
      );
      expect(() => canonicalUrl(protocolRelative, SITE, REQUEST), protocolRelative).toThrow(
        /Protocol-relative/u,
      );
    }
    expect(() => normalizeCanonicalUrl("javascript:alert(1)")).toThrow(/http or https/u);
    expect(() => normalizeCanonicalUrl("data:text/html,<script>alert(1)</script>")).toThrow(
      /http or https/u,
    );
    expect(() => canonicalUrl("https://evil.example/products/tee", SITE, REQUEST)).toThrow(
      /store origin/u,
    );
    expect(() => canonicalUrl("javascript:alert(1)", SITE, REQUEST)).toThrow(/http or https/u);
  });
});

describe("JSON-LD script serialization and XSS escaping", () => {
  it("prevents </script>, uppercase </SCRIPT>, HTML comment, ampersand, and line-separator breakouts", () => {
    const payloads = [
      "</script><script>alert(1)</script>",
      "</SCRIPT><IMG SRC=x ONERROR=alert(1)>",
      "</ScRiPt >",
      "<!-- hidden comment -->",
      "Tom & Jerry <3 > all",
      "Line\u2028separator and paragraph\u2029separator",
    ];

    for (const hostile of payloads) {
      const value = { "@context": "https://schema.org", "@type": "Product", name: hostile };
      const serialized = jsonLdScript(value);

      expect(serialized).not.toMatch(/[<>&\u2028\u2029]/u);
      expect(serialized.toLowerCase()).not.toContain("</script");
      expect(serialized).not.toContain("<!--");
      expect(serialized).not.toContain("-->");

      const html = `<script type="application/ld+json">${serialized}</script>`;
      expect(html.match(/<script\b/giu)).toHaveLength(1);
      expect(html.match(/<\/script>/giu)).toHaveLength(1);

      const extracted = html.slice(html.indexOf(">") + 1, html.lastIndexOf("</script>"));
      expect(JSON.parse(extracted)).toEqual(value);
    }
  });

  it("throws a TypeError when given a non-JSON-serializable top-level value", () => {
    expect(() => jsonLdScript(undefined)).toThrow(TypeError);
    expect(() => jsonLdScript(() => "nope")).toThrow(TypeError);
  });
});

describe("Product and Offer structured data hardening", () => {
  it("formats USD minor units exactly without floating-point drift and rejects invalid values", () => {
    expect(formatStructuredPriceDecimal("0")).toBe("0.00");
    expect(formatStructuredPriceDecimal("5")).toBe("0.05");
    expect(formatStructuredPriceDecimal("99")).toBe("0.99");
    expect(formatStructuredPriceDecimal("1250")).toBe("12.50");
    expect(formatStructuredPriceDecimal("100000")).toBe("1000.00");
    expect(formatStructuredPriceDecimal("900719925474099305")).toBe("9007199254740993.05");

    expect(parseStructuredPriceMinor("0")).toBe("0");
    expect(parseStructuredPriceMinor(" 3400 ")).toBe("3400");
    for (const bad of ["", "   ", "-100", "12.50", "0100", "NaN", "$12.50", null, undefined]) {
      expect(parseStructuredPriceMinor(bad), String(bad)).toBeNull();
    }
    for (const bad of ["", "-1", "12.50", "010", "abc"]) {
      expect(() => formatStructuredPriceDecimal(bad), bad).toThrow();
    }
  });

  it("maps every Commerce availability status accurately for simple products and variant members", () => {
    const cases: readonly (readonly [StructuredAvailabilityStatus, boolean, string])[] = [
      ["in-stock", true, "https://schema.org/InStock"],
      ["low-stock", true, "https://schema.org/LimitedAvailability"],
      ["out-of-stock", false, "https://schema.org/OutOfStock"],
      ["available-on-backorder", true, "https://schema.org/BackOrder"],
      ["availability-unavailable", false, "https://schema.org/OutOfStock"],
    ];

    for (const [status, sellable, expectedSchema] of cases) {
      const simple = linkedProductJsonLd(
        makeProduct({ availability: { status, listable: true, sellable } }),
        { url: "https://shop.example.test/products/tee/?utm_source=email#details", name: "Heavyweight Tee" },
      );
      assertProductJsonLdShape(simple);
      expect(simple.url).toBe("https://shop.example.test/products/tee");
      expect(simple.offers).toEqual({
        "@type": "Offer",
        url: "https://shop.example.test/products/tee",
        priceCurrency: "USD",
        price: "34.00",
        availability: expectedSchema,
      });

      const variantResult = linkedProductJsonLd(
        makeProduct(),
        { url: "https://shop.example.test/products/tee?variant=var_tee_xl&fbclid=abc", name: "Heavyweight Tee" },
        makeVariant({ availability: { status, sellable } }),
      );
      assertProductJsonLdShape(variantResult);
      expect(variantResult.sku).toBe("TEE-XL");
      expect(variantResult.url).toBe("https://shop.example.test/products/tee");
      expect(variantResult.offers).toEqual({
        "@type": "Offer",
        url: "https://shop.example.test/products/tee",
        priceCurrency: "USD",
        price: "36.00",
        availability: expectedSchema,
      });
      expect(variantResult).not.toHaveProperty("gtin");
      expect(variantResult).not.toHaveProperty("mpn");
    }
  });

  it("supports $0.00 offers while omitting offers for unlistable or malformed prices", () => {
    const freeProduct = linkedProductJsonLd(
      makeProduct({
        price: { listable: true, regularText: "$0.00", saleText: null, unitMinor: "0" },
      }),
      { url: "https://shop.example.test/products/free-guide", name: "Free Guide" },
    );
    assertProductJsonLdShape(freeProduct);
    expect(freeProduct.offers).toMatchObject({ price: "0.00", priceCurrency: "USD" });

    const unlistable = linkedProductJsonLd(
      makeProduct({
        price: { listable: false, regularText: null, saleText: null, unitMinor: "3400" },
      }),
      { url: "https://shop.example.test/products/draft", name: "Draft Product" },
    );
    assertProductJsonLdShape(unlistable);
    expect(unlistable).not.toHaveProperty("offers");

    const malformed = linkedProductJsonLd(
      makeProduct({
        price: { listable: true, regularText: "$34.00", saleText: null, unitMinor: "-3400" },
      }),
      { url: "https://shop.example.test/products/tee", name: "Heavyweight Tee" },
    );
    assertProductJsonLdShape(malformed);
    expect(malformed).not.toHaveProperty("offers");
  });

  it("degrades to preview Product facts when SKU is missing or whitespace-only", () => {
    const whitespaceVariant = linkedProductJsonLd(
      makeProduct(),
      {
        url: "https://shop.example.test/products/tee/?variant=var_tee_xl",
        name: "Heavyweight Tee",
        description: "Soft cotton tee",
      },
      makeVariant({ sku: "   " }),
    );
    expect(whitespaceVariant).toEqual({
      "@context": "https://schema.org",
      "@type": "Product",
      name: "Heavyweight Tee",
      url: "https://shop.example.test/products/tee",
      description: "Soft cotton tee",
    });

    const whitespaceProduct = linkedProductJsonLd(
      makeProduct({ sku: "   " }),
      {
        url: "https://shop.example.test/products/tee?utm_source=x",
        name: "Heavyweight Tee",
        description: "   ",
      },
    );
    expect(whitespaceProduct).toEqual({
      "@context": "https://schema.org",
      "@type": "Product",
      name: "Heavyweight Tee",
      url: "https://shop.example.test/products/tee",
    });
  });

  it("filters unsafe or malformed page images while keeping safe HTTP(S) CDN URLs", () => {
    const result = linkedProductJsonLd(makeProduct(), {
      url: "https://shop.example.test/products/tee",
      name: "Heavyweight Tee",
      images: [
        "https://cdn.example.test/tee-front.webp?w=1200",
        "javascript:alert(1)",
        "data:image/svg+xml,<svg/>",
        "not a url",
        "https://user:pass@cdn.example.test/tee-back.webp",
      ],
    });
    assertProductJsonLdShape(result);
    expect(result.image).toEqual([
      "https://cdn.example.test/tee-front.webp?w=1200",
      "https://cdn.example.test/tee-back.webp",
    ]);
  });

  it("permits Product JSON-LD only on integer 2xx HTTP statuses", () => {
    expect(allowsProductJsonLd(200)).toBe(true);
    expect(allowsProductJsonLd(201)).toBe(true);
    expect(allowsProductJsonLd(299)).toBe(true);
    for (const status of [199, 200.5, 300, 301, 302, 400, 404, 410, 500, 503, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(allowsProductJsonLd(status), String(status)).toBe(false);
    }
  });
});

describe("BreadcrumbList and store policy JSON-LD", () => {
  it("builds 1-indexed canonical BreadcrumbList JSON-LD and omits blank entries", () => {
    const list = buildBreadcrumbListJsonLd(
      [
        { name: " Catalog ", url: "/?utm_source=nav#top" },
        { name: "   ", url: "/ignored" },
        { name: "Tees", url: "/categories/tees/?sort=price" },
        { name: "Heavyweight Tee" },
      ],
      { site: SITE, requestUrl: REQUEST },
    );

    expect(list).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Catalog", item: "https://shop.example.test/" },
        { "@type": "ListItem", position: 2, name: "Tees", item: "https://shop.example.test/categories/tees" },
        { "@type": "ListItem", position: 3, name: "Heavyweight Tee" },
      ],
    });
  });

  it("returns null when no valid breadcrumb items remain", () => {
    expect(buildBreadcrumbListJsonLd([])).toBeNull();
    expect(buildBreadcrumbListJsonLd([{ name: "   ", url: "/" }])).toBeNull();
    expect(
      buildCategoryBreadcrumbJsonLd({
        categoryName: "  ",
        categoryPath: "/categories/tees",
        site: SITE,
        requestUrl: REQUEST,
      }),
    ).toBeNull();
    expect(
      buildProductBreadcrumbJsonLd({
        productName: "",
        productPath: "/products/tee",
        site: SITE,
        requestUrl: REQUEST,
      }),
    ).toBeNull();
  });

  it("builds category and product breadcrumbs with canonical query-stripped URLs and safe script escaping", () => {
    const categoryBreadcrumb = buildCategoryBreadcrumbJsonLd({
      categoryName: "Tees </script><script>alert(1)</script>",
      categoryPath: "/categories/tees/?utm_source=social",
      site: SITE,
      requestUrl: REQUEST,
    });

    expect(categoryBreadcrumb).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Catalog", item: "https://shop.example.test/" },
        {
          "@type": "ListItem",
          position: 2,
          name: "Tees </script><script>alert(1)</script>",
          item: "https://shop.example.test/categories/tees",
        },
      ],
    });

    const scriptContent = jsonLdScript(categoryBreadcrumb);
    expect(scriptContent).not.toContain("</script>");
    expect(JSON.parse(scriptContent)).toEqual(categoryBreadcrumb);

    const productWithCategory = buildProductBreadcrumbJsonLd({
      productName: "Heavyweight Tee",
      productPath: "/products/heavyweight-tee?variant=var_xl",
      category: { name: "Tees", path: "/categories/tees/" },
      site: SITE,
      requestUrl: REQUEST,
    });
    expect(productWithCategory).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Catalog", item: "https://shop.example.test/" },
        { "@type": "ListItem", position: 2, name: "Tees", item: "https://shop.example.test/categories/tees" },
        {
          "@type": "ListItem",
          position: 3,
          name: "Heavyweight Tee",
          item: "https://shop.example.test/products/heavyweight-tee",
        },
      ],
    });

    const productWithoutCategory = buildProductBreadcrumbJsonLd({
      productName: "Heavyweight Tee",
      productPath: "/products/heavyweight-tee",
      site: null,
      requestUrl: REQUEST,
    });
    expect(productWithoutCategory?.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Catalog", item: "https://request.example.test/" },
      {
        "@type": "ListItem",
        position: 2,
        name: "Heavyweight Tee",
        item: "https://request.example.test/products/heavyweight-tee",
      },
    ]);
  });

  it("rejects cross-origin breadcrumb URLs when store origin context is provided", () => {
    expect(() =>
      buildBreadcrumbListJsonLd(
        [{ name: "Evil", url: "https://evil.example/phish" }],
        { site: SITE, requestUrl: REQUEST },
      ),
    ).toThrow(/store origin/u);
  });

  it("normalizes storeReturnPolicyJsonLd URLs and strips query parameters", () => {
    expect(
      storeReturnPolicyJsonLd({
        storeName: "  Dinkus Store  ",
        storeUrl: "https://Shop.Example.test/?utm_source=footer#top",
        returnsUrl: "https://shop.example.test/returns/?ref=cart",
      }),
    ).toEqual({
      "@context": "https://schema.org",
      "@type": "OnlineStore",
      name: "Dinkus Store",
      url: "https://shop.example.test/",
      hasMerchantReturnPolicy: {
        "@type": "MerchantReturnPolicy",
        merchantReturnLink: "https://shop.example.test/returns",
      },
    });
  });

  it("wires canonicalUrl and escaped BreadcrumbList JSON-LD on /categories/[slug]", () => {
    const categoryPage = readFileSync(
      new URL("../../src/pages/categories/[slug].astro", import.meta.url),
      "utf8",
    );
    expect(categoryPage).toContain("canonicalUrl(categoryPath(category.slug), Astro.site, Astro.url)");
    expect(categoryPage).toContain("buildCategoryBreadcrumbJsonLd(");
    expect(categoryPage).toContain("allowsProductJsonLd(Astro.response.status ?? 200)");
    expect(categoryPage).toContain('type="application/ld+json" data-breadcrumb-jsonld set:html={jsonLdScript(breadcrumbJsonLd)}');
  });
});
