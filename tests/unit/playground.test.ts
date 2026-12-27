import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveGuestCheckoutAdmission } from "../../starter/src/features/guest-cart/checkout-admission.js";
import {
  PLAYGROUND_TTL_SECONDS,
  PLAYGROUND_WARNING_SECONDS,
  applyPlaygroundNoIndex,
  checkPlaygroundCreationLimit,
  dropRewrittenBodyHeaders,
  injectPlaygroundExpiryNotice,
  injectPlaygroundNoIndex,
  injectPlaygroundStoreTag,
  playgroundDatabaseKey,
  playgroundSessionWarningMinutes,
} from "../../apps/playground/src/features/playground/contract.js";

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulidAt(ms: number, suffix = "0123456789ABCDEF"): string {
  let value = ms;
  let time = "";
  for (let i = 0; i < 10; i += 1) {
    time = ULID_ALPHABET[value % 32] + time;
    value = Math.floor(value / 32);
  }
  return `${time}${suffix}`;
}

describe("TemplateStore playground", () => {
  it("maps each visitor token to a distinct private database name", () => {
    expect(playgroundDatabaseKey("visitor-a")).not.toBe(
      playgroundDatabaseKey("visitor-b"),
    );
    expect(playgroundDatabaseKey("visitor-a")).toBe("template-store:visitor-a");
  });

  it("uses the template's own seed and no payment or coupon binding", () => {
    const seed = JSON.parse(
      readFileSync(resolve("starter/seed/seed.json"), "utf8"),
    ) as { content?: { pages?: unknown[]; products?: unknown[] } };
    expect(seed.content?.pages?.length).toBeGreaterThan(0);
    expect(seed.content?.products?.length).toBeGreaterThan(0);

    const config = readFileSync("apps/playground/wrangler.playground.jsonc", "utf8");
    expect(config).not.toMatch(/"(?:PAYMENTS|COUPON|STRIPE)[^"]*"\s*:/i);
    expect(config).not.toMatch(/(?:secret|payments|coupon|stripe)/i);
    expect(config).toContain("PLAYGROUND_DB");
    expect(config).toContain('"workers_dev": false');
    expect(config).toContain('"preview_urls": false');
    expect(config).toContain('"account_id": "cddb32366789cab1bdf4c25584dc1920"');
    expect(config).toContain('"pattern": "playground.dinkuskit.com"');
    expect(config).toContain('"previews_enabled": true');
    expect(config).toContain('"head_sampling_rate": 1');
  });

  it("rate-limits creation per client IP and globally with friendly 429s", async () => {
    const calls: string[] = [];
    const limiter = (blocked: boolean) => ({
      async limit({ key }: { key: string }) {
        calls.push(key);
        return { success: !blocked };
      },
    });
    const request = new Request("https://playground.dinkuskit.com/_playground/init", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.10" },
    });

    const ipLimited = await checkPlaygroundCreationLimit(request, {
      perIp: limiter(true),
      global: limiter(false),
    });
    expect(ipLimited?.status).toBe(429);
    expect(await ipLimited?.text()).toContain("from this IP");
    expect(calls).toEqual(["template-store:playground:create:ip:203.0.113.10"]);

    calls.length = 0;
    const globalLimited = await checkPlaygroundCreationLimit(request, {
      perIp: limiter(false),
      global: limiter(true),
    });
    expect(globalLimited?.status).toBe(429);
    expect(await globalLimited?.text()).toContain("busy");
    expect(calls).toEqual([
      "template-store:playground:create:ip:203.0.113.10",
      "template-store:playground:create:global",
    ]);
  });

  it("keeps checkout closed without the exact supported authority", () => {
    expect(
      resolveGuestCheckoutAdmission({ runtime: null, catalog: null }),
    ).toBeNull();
    expect(readFileSync("starter/src/features/guest-cart/present.ts", "utf8")).toContain(
      "Checkout unavailable",
    );
  });

  it("marks every playground response and HTML document noindex", () => {
    const headers = new Headers();
    applyPlaygroundNoIndex(headers);
    expect(headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(injectPlaygroundNoIndex("<html><head><title>Store</title></head>"))
      .toContain('<meta name="robots" content="noindex, nofollow" />');
  });

  it("drops length and validator headers once the HTML body is rewritten", () => {
    const headers = new Headers({
      "Content-Length": "12",
      ETag: '"abc"',
      "Content-Type": "text/html",
    });
    dropRewrittenBodyHeaders(headers);
    expect(headers.has("Content-Length")).toBe(false);
    expect(headers.has("ETag")).toBe(false);
    expect(headers.get("Content-Type")).toBe("text/html");
  });

  it("warns only inside the 10-minute early-warning window and injects an idempotent status notice", () => {
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    const page = '<html><head><title>Store</title></head><body class="store"><main>Shop</main></body></html>';

    const freshToken = ulidAt(now - 5 * 60_000);
    expect(PLAYGROUND_WARNING_SECONDS).toBe(10 * 60);
    expect(playgroundSessionWarningMinutes(freshToken, now)).toBeUndefined();
    expect(injectPlaygroundExpiryNotice(page, freshToken, now)).toBe(page);

    const started = now - 5 * 60_000;
    const tagged = injectPlaygroundStoreTag(page, "tag123", started);
    expect(tagged).toContain(
      `<meta name="dinkus-playground-store" content="tag123" data-started="${started}" data-expires="${started + PLAYGROUND_TTL_SECONDS * 1000}" />`,
    );
    expect(injectPlaygroundStoreTag(page, "tag123", started, started + 123_000)).toContain(
      `data-expires="${started + 123_000}"`,
    );

    const beforeWindowToken = ulidAt(now - 50 * 60_000 + 1);
    expect(playgroundSessionWarningMinutes(beforeWindowToken, now)).toBeUndefined();

    const exactWindowToken = ulidAt(now - 50 * 60_000);
    expect(playgroundSessionWarningMinutes(exactWindowToken, now)).toBe(10);

    const nearExpiryToken = ulidAt(now - 53 * 60_000);
    expect(playgroundSessionWarningMinutes(nearExpiryToken, now)).toBe(7);
    const warned = injectPlaygroundExpiryNotice(page, nearExpiryToken, now);
    expect(warned).toContain(
      '<body class="store"><div class="ec-pg-expiry-warning" role="status" data-playground-expiry-warning="7">This guest playground resets in 7 min. Save or download your work before the session ends.</div><main>Shop</main>',
    );
    expect(injectPlaygroundExpiryNotice(warned, nearExpiryToken, now)).toBe(warned);

    const finalMinuteToken = ulidAt(now - 59 * 60_000 - 50_000);
    expect(playgroundSessionWarningMinutes(finalMinuteToken, now)).toBe(1);

    const expiredAtBoundary = ulidAt(now - 60 * 60_000);
    expect(playgroundSessionWarningMinutes(expiredAtBoundary, now)).toBeUndefined();
    expect(injectPlaygroundExpiryNotice(page, expiredAtBoundary, now)).toBe(page);

    const expiredPast = ulidAt(now - 65 * 60_000);
    expect(playgroundSessionWarningMinutes(expiredPast, now)).toBeUndefined();
    expect(injectPlaygroundExpiryNotice(page, expiredPast, now)).toBe(page);

    expect(playgroundSessionWarningMinutes("not-a-ulid", now)).toBeUndefined();
    expect(playgroundSessionWarningMinutes(ulidAt(now + 10 * 60_000), now)).toBeUndefined();
  });
});
