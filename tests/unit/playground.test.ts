import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { resolveGuestCheckoutAdmission } from "../../starter/src/features/guest-cart/checkout-admission.js";
import {
  PLAYGROUND_TTL_SECONDS,
  PLAYGROUND_WARNING_SECONDS,
  applyPlaygroundNoIndex,
  checkPlaygroundCreationLimit,
  dropRewrittenBodyHeaders,
  injectPlaygroundExpiryNotice,
  injectPlaygroundExpiryScript,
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

  it("schedules and updates the expiry warning on already-open pages across the 10-minute threshold", () => {
    const start = Date.UTC(2026, 11, 27, 12, 0, 0);
    const expiresAt = start + PLAYGROUND_TTL_SECONDS * 1000;
    const basePage = '<html><head><title>Store</title></head><body class="store"><main>Shop</main></body></html>';
    const tagged = injectPlaygroundStoreTag(basePage, "tag123", start, expiresAt);
    const withScript = injectPlaygroundExpiryScript(tagged);
    expect(withScript).toContain("<script data-playground-expiry-script>");
    expect(injectPlaygroundExpiryScript(withScript)).toBe(withScript);
    expect(
      injectPlaygroundExpiryScript(tagged, { csp: "default-src 'self'; script-src 'nonce-abc123'" }),
    ).toBe(tagged);
    expect(
      injectPlaygroundExpiryScript(tagged, { csp: "default-src 'self'" }),
    ).toBe(tagged);
    expect(
      injectPlaygroundExpiryScript(tagged, { csp: "default-src 'self'; script-src 'self' 'unsafe-inline'" }),
    ).toBe(withScript);
    expect(
      injectPlaygroundExpiryScript(tagged, { csp: "default-src 'self'; script-src 'unsafe-inline' 'nonce-abc123'" }),
    ).toBe(tagged);

    const scriptMatch = withScript.match(/<script data-playground-expiry-script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();

    function runExpiryScript(initialNow: number, initialExpires: string | null, hasSsrBanner = false) {
      let currentNow = initialNow;
      let nextId = 1;
      const timers = new Map<number, { fn: () => void; delay: number }>();
      const listeners = new Map<string, () => void>();
      let banner: {
        className: string;
        attrs: Record<string, string>;
        textContent: string;
        getAttribute(name: string): string | null;
        setAttribute(name: string, value: string): void;
      } | null = hasSsrBanner
        ? {
            className: "ec-pg-expiry-warning",
            attrs: { role: "status", "data-playground-expiry-warning": "7" },
            textContent: "This guest playground resets in 7 min. Save or download your work before the session ends.",
            getAttribute(name) { return this.attrs[name] ?? null; },
            setAttribute(name, value) { this.attrs[name] = value; },
          }
        : null;
      let inserts = 0;

      const body = {
        firstChild: banner,
        insertBefore(node: typeof banner) {
          inserts += 1;
          banner = node;
          this.firstChild = node;
        },
      };
      const document = {
        body,
        visibilityState: "visible",
        querySelector(selector: string) {
          if (selector === 'meta[name="dinkus-playground-store"]') {
            return initialExpires === null ? null : { getAttribute: () => initialExpires };
          }
          if (selector === "[data-playground-expiry-warning]") return banner;
          return null;
        },
        createElement() {
          const attrs: Record<string, string> = {};
          return {
            className: "",
            attrs,
            textContent: "",
            getAttribute(name: string) { return attrs[name] ?? null; },
            setAttribute(name: string, value: string) { attrs[name] = value; },
          };
        },
        addEventListener(event: string, fn: () => void) {
          listeners.set(event, fn);
        },
      };

      const context = {
        document,
        Date: { now: () => currentNow },
        setTimeout(fn: () => void, delay: number) {
          const id = nextId++;
          timers.set(id, { fn, delay });
          return id;
        },
        clearTimeout(id: number) {
          timers.delete(id);
        },
      };
      vm.runInNewContext(scriptMatch![1], context);
      return {
        getBanner: () => banner,
        getInserts: () => inserts,
        getTimers: () => [...timers.values()],
        advanceTo(targetNow: number) {
          currentNow = targetNow;
          const pending = [...timers.values()];
          timers.clear();
          for (const timer of pending) timer.fn();
        },
        wakeTab(targetNow: number) {
          currentNow = targetNow;
          listeners.get("visibilitychange")?.();
        },
      };
    }

    // Loaded at minute 49 (11 min left): hidden initially, scheduled for minute 50.
    const open = runExpiryScript(start + 49 * 60_000, String(expiresAt));
    expect(open.getBanner()).toBeNull();
    expect(open.getTimers().map((t) => t.delay)).toEqual([60_000]);

    // Minute 50: warning appears automatically with role="status" and 10 min.
    open.advanceTo(start + 50 * 60_000);
    expect(open.getInserts()).toBe(1);
    expect(open.getBanner()?.getAttribute("role")).toBe("status");
    expect(open.getBanner()?.getAttribute("data-playground-expiry-warning")).toBe("10");
    expect(open.getBanner()?.textContent).toContain("resets in 10 min");

    // Tab wake at minute 53 updates the single banner to 7 min without duplicating.
    open.wakeTab(start + 53 * 60_000);
    expect(open.getInserts()).toBe(1);
    expect(open.getBanner()?.getAttribute("data-playground-expiry-warning")).toBe("7");
    expect(open.getBanner()?.textContent).toContain("resets in 7 min");

    // Minute 59: 1 min remaining.
    open.advanceTo(start + 59 * 60_000);
    expect(open.getBanner()?.getAttribute("data-playground-expiry-warning")).toBe("1");
    expect(open.getBanner()?.textContent).toContain("resets in 1 min");

    // Minute 60: marks session ended and stops scheduling timers.
    open.advanceTo(expiresAt);
    expect(open.getBanner()?.getAttribute("data-playground-expiry-warning")).toBe("0");
    expect(open.getBanner()?.textContent).toContain("session has ended");
    expect(open.getTimers()).toEqual([]);

    // SSR banner present at minute 53 is reused and updated at minute 54.
    const ssr = runExpiryScript(start + 53 * 60_000, String(expiresAt), true);
    expect(ssr.getInserts()).toBe(0);
    expect(ssr.getBanner()?.getAttribute("data-playground-expiry-warning")).toBe("7");
    ssr.advanceTo(start + 54 * 60_000);
    expect(ssr.getInserts()).toBe(0);
    expect(ssr.getBanner()?.getAttribute("data-playground-expiry-warning")).toBe("6");

    // Missing or invalid expiry metadata does nothing.
    expect(runExpiryScript(start + 50 * 60_000, null).getBanner()).toBeNull();
    expect(runExpiryScript(start + 50 * 60_000, "not-a-number").getBanner()).toBeNull();
  });
});
