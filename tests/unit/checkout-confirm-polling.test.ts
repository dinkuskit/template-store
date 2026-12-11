import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REFRESH_SECONDS,
  createCheckoutConfirmPoller,
  parseRefreshSeconds,
  resolveSameOriginPollUrl,
  resolveSameOriginRedirectUrl,
  type CheckoutReturnSnapshot,
} from "../../src/features/guest-cart/checkout-return-script.js";

interface FakeTimerScheduler {
  activeCount(): number;
  lastDelay(): number | null;
  fireNext(): void;
  setTimer: (callback: () => void, ms: number) => number;
  clearTimer: (handle: number) => void;
}

function createFakeTimers(): FakeTimerScheduler {
  let nextId = 1;
  let lastDelayMs: number | null = null;
  const pending = new Map<number, () => void>();
  return {
    activeCount: () => pending.size,
    lastDelay: () => lastDelayMs,
    fireNext() {
      const first = pending.entries().next();
      if (first.done) throw new Error("No pending timer to fire");
      const [id, callback] = first.value;
      pending.delete(id);
      callback();
    },
    setTimer(callback, ms) {
      const id = nextId++;
      lastDelayMs = ms;
      pending.set(id, callback);
      return id;
    },
    clearTimer(handle) {
      pending.delete(handle);
    },
  };
}

function fakeResponse(opts: {
  status?: number;
  ok?: boolean;
  redirected?: boolean;
  url?: string;
  location?: string | null;
  body?: string;
}): Response {
  const status = opts.status ?? 200;
  const headers = new Headers();
  if (opts.location) headers.set("location", opts.location);
  return {
    status,
    ok: opts.ok ?? (status >= 200 && status < 300),
    redirected: opts.redirected ?? false,
    url: opts.url ?? "https://shop.test/checkout/success?check=1",
    headers,
    text: async () => opts.body ?? "",
  } as unknown as Response;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("checkout confirmation page markup and WCAG 2.2 SC 2.2.1 contract", () => {
  it("removes unconditional meta http-equiv refresh from checkout/success.astro", () => {
    const page = readFileSync(resolve("src/pages/checkout/success.astro"), "utf8");
    expect(page).not.toMatch(/http-equiv\s*=\s*["']refresh["']/iu);
    expect(page).toContain('Astro.response.headers.set("Cache-Control", "no-store")');
    expect(page).toContain("<GuestCheckoutReturn result={result} contactHref={contactHref} />");
  });

  it("renders no-JS Check now link, Pause/Resume toggle, and always-mounted polite live region in GuestCheckoutReturn.astro", () => {
    const component = readFileSync(resolve("src/features/guest-cart/GuestCheckoutReturn.astro"), "utf8");
    expect(component).toContain('data-guest-checkout-refresh-url={result.kind === "confirming" ? result.refreshUrl : undefined}');
    expect(component).toContain('data-guest-checkout-refresh-seconds={result.kind === "confirming" ? String(result.refreshSeconds) : undefined}');
    expect(component).toContain('<a class="guest-checkout-check-now" data-guest-checkout-status-retry href={result.refreshUrl}>Check now</a>');
    expect(component).toContain('<button type="button" class="guest-checkout-poll-toggle" data-guest-checkout-poll-toggle aria-pressed="false" hidden>Pause auto-check</button>');
    expect(component).toContain('<p class="guest-checkout-poll-live" data-guest-checkout-poll-live role="status" aria-live="polite" aria-atomic="true"></p>');
    expect(component).toContain("hydrateCheckoutReturn()");
  });
});

describe("checkout confirmation URL and interval helpers", () => {
  it("parses and bounds refresh seconds safely", () => {
    expect(parseRefreshSeconds("3")).toBe(3);
    expect(parseRefreshSeconds("5")).toBe(5);
    expect(parseRefreshSeconds("0.2")).toBe(1);
    expect(parseRefreshSeconds("120")).toBe(60);
    expect(parseRefreshSeconds("")).toBe(DEFAULT_REFRESH_SECONDS);
    expect(parseRefreshSeconds(null)).toBe(DEFAULT_REFRESH_SECONDS);
    expect(parseRefreshSeconds("-2")).toBe(DEFAULT_REFRESH_SECONDS);
    expect(parseRefreshSeconds("abc")).toBe(DEFAULT_REFRESH_SECONDS);
  });

  it("allows only same-origin /checkout/success poll URLs", () => {
    expect(resolveSameOriginPollUrl("/checkout/success?check=2", "https://shop.test")).toBe("/checkout/success?check=2");
    expect(resolveSameOriginPollUrl("https://shop.test/checkout/success?check=3", "https://shop.test")).toBe("/checkout/success?check=3");
    expect(resolveSameOriginPollUrl("https://evil.test/checkout/success?check=2", "https://shop.test")).toBeNull();
    expect(resolveSameOriginPollUrl("/cart?cart_error=NOT_PAID", "https://shop.test")).toBeNull();
    expect(resolveSameOriginPollUrl("javascript:alert(1)", "https://shop.test")).toBeNull();
  });

  it("allows only same-origin redirect targets to a different path", () => {
    expect(resolveSameOriginRedirectUrl("/cart?cart_error=NOT_PAID", "https://shop.test")).toBe("/cart?cart_error=NOT_PAID");
    expect(resolveSameOriginRedirectUrl("https://shop.test/cart?cart_error=NOT_PAID", "https://shop.test")).toBe("/cart?cart_error=NOT_PAID");
    expect(resolveSameOriginRedirectUrl("/checkout/success?check=2", "https://shop.test")).toBeNull();
    expect(resolveSameOriginRedirectUrl("https://evil.test/cart", "https://shop.test")).toBeNull();
  });
});

describe("checkout confirmation polling controller", () => {
  function setupPoller(overrides: {
    responses?: Array<Response | Error>;
    snapshots?: Map<string, CheckoutReturnSnapshot<string> | null>;
    refreshSeconds?: number;
    hidden?: { value: boolean };
  } = {}) {
    const timers = createFakeTimers();
    const queue = [...(overrides.responses ?? [])];
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const announcements: string[] = [];
    const toggleStates: boolean[] = [];
    const busyStates: boolean[] = [];
    const refreshUrls: string[] = [];
    const transitions: Array<CheckoutReturnSnapshot<string>> = [];
    const navigations: string[] = [];
    const onDestroy = vi.fn();
    const hidden = overrides.hidden ?? { value: false };
    const snapshots = overrides.snapshots ?? new Map<string, CheckoutReturnSnapshot<string> | null>();

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push({ url, ...(init ? { init } : {}) });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next ?? fakeResponse({ body: "confirming-2" });
    });

    const poller = createCheckoutConfirmPoller<string, number>({
      initialUrl: "/checkout/success?check=1",
      refreshSeconds: overrides.refreshSeconds ?? 3,
      origin: "https://shop.test",
      fetchImpl,
      parseDocument: (html) => snapshots.get(html) ?? null,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      isHidden: () => hidden.value,
      onAnnounce: (message) => announcements.push(message),
      onToggleChange: (paused) => toggleStates.push(paused),
      onBusyChange: (busy) => busyStates.push(busy),
      onRefreshUrlChange: (url) => refreshUrls.push(url),
      onTransition: (snapshot) => transitions.push(snapshot),
      onNavigate: (url) => navigations.push(url),
      onDestroy,
    });

    return {
      poller,
      timers,
      fetchCalls,
      announcements,
      toggleStates,
      busyStates,
      refreshUrls,
      transitions,
      navigations,
      onDestroy,
      hidden,
    };
  }

  it("polls with credentials same-origin, updates next URL quietly while confirming, and transitions cleanly when paid", async () => {
    const snapshots = new Map<string, CheckoutReturnSnapshot<string>>([
      ["check-1", {
        state: "confirming",
        refreshUrl: "/checkout/success?check=2",
        refreshSeconds: 4,
        statusText: "We are checking with the payment provider.",
        titleText: "Confirming your payment",
        node: "confirming-node",
      }],
      ["check-2", {
        state: "paid",
        refreshUrl: null,
        refreshSeconds: null,
        statusText: "Order confirmed.",
        titleText: "Order confirmation",
        node: "paid-node",
      }],
    ]);
    const harness = setupPoller({
      responses: [
        fakeResponse({ body: "check-1", url: "https://shop.test/checkout/success?check=1" }),
        fakeResponse({ body: "check-2", url: "https://shop.test/checkout/success?check=2" }),
      ],
      snapshots,
    });

    harness.poller.start();
    expect(harness.timers.activeCount()).toBe(1);
    expect(harness.timers.lastDelay()).toBe(3000);
    expect(harness.toggleStates).toEqual([false]);

    harness.timers.fireNext();
    await flushMicrotasks();

    expect(harness.fetchCalls[0]?.url).toBe("/checkout/success?check=1");
    expect(harness.fetchCalls[0]?.init?.credentials).toBe("same-origin");
    expect(harness.fetchCalls[0]?.init?.cache).toBe("no-store");
    expect(harness.refreshUrls).toEqual(["/checkout/success?check=2"]);
    expect(harness.transitions).toEqual([]);
    // Silent background confirmations do not spam screen readers.
    expect(harness.announcements).toEqual([]);
    expect(harness.timers.activeCount()).toBe(1);
    expect(harness.timers.lastDelay()).toBe(4000);

    harness.timers.fireNext();
    await flushMicrotasks();

    expect(harness.fetchCalls[1]?.url).toBe("/checkout/success?check=2");
    expect(harness.transitions).toHaveLength(1);
    expect(harness.transitions[0]?.state).toBe("paid");
    expect(harness.announcements).toEqual(["Order confirmed."]);
    expect(harness.timers.activeCount()).toBe(0);
    expect(harness.poller.getState()).toMatchObject({ status: "stopped", timerActive: false, inFlight: false });
    expect(harness.onDestroy).toHaveBeenCalledTimes(1);
  });

  it("pauses and resumes cleanly without leaking timers, and allows manual Check now while paused", async () => {
    const snapshots = new Map<string, CheckoutReturnSnapshot<string>>([
      ["still-confirming", {
        state: "confirming",
        refreshUrl: "/checkout/success?check=2",
        refreshSeconds: 3,
        statusText: "Checking.",
        titleText: "Confirming your payment",
        node: "confirming-2",
      }],
    ]);
    const harness = setupPoller({
      responses: [fakeResponse({ body: "still-confirming" })],
      snapshots,
    });

    harness.poller.start();
    expect(harness.timers.activeCount()).toBe(1);

    harness.poller.pause();
    expect(harness.timers.activeCount()).toBe(0);
    expect(harness.poller.getState()).toMatchObject({ status: "paused", timerActive: false });
    expect(harness.toggleStates).toEqual([false, true]);
    expect(harness.announcements.at(-1)).toMatch(/paused/i);

    await harness.poller.checkNow();
    expect(harness.fetchCalls).toHaveLength(1);
    expect(harness.refreshUrls).toEqual(["/checkout/success?check=2"]);
    expect(harness.announcements.slice(-2)).toEqual([
      "Checking payment status…",
      "Still confirming your payment.",
    ]);
    // Manual check while paused must keep auto-polling paused.
    expect(harness.timers.activeCount()).toBe(0);
    expect(harness.poller.getState().status).toBe("paused");

    harness.poller.resume();
    expect(harness.poller.getState()).toMatchObject({ status: "active", timerActive: true });
    expect(harness.timers.activeCount()).toBe(1);
    expect(harness.toggleStates).toEqual([false, true, false]);
    expect(harness.announcements.at(-1)).toMatch(/resumed/i);
  });

  it("navigates cleanly on same-origin redirect and refuses cross-origin redirects", async () => {
    const followed = setupPoller({
      responses: [
        fakeResponse({
          status: 200,
          redirected: true,
          url: "https://shop.test/cart?cart_error=NOT_PAID",
          body: "<html>cart</html>",
        }),
      ],
    });
    followed.poller.start();
    followed.timers.fireNext();
    await flushMicrotasks();

    expect(followed.navigations).toEqual(["/cart?cart_error=NOT_PAID"]);
    expect(followed.poller.getState().status).toBe("stopped");
    expect(followed.timers.activeCount()).toBe(0);
    expect(followed.onDestroy).toHaveBeenCalledTimes(1);

    const crossOrigin = setupPoller({
      responses: [
        fakeResponse({
          status: 303,
          ok: false,
          location: "https://evil.test/phish",
        }),
      ],
    });
    crossOrigin.poller.start();
    crossOrigin.timers.fireNext();
    await flushMicrotasks();

    expect(crossOrigin.navigations).toEqual([]);
    expect(crossOrigin.poller.getState().status).toBe("paused");
    expect(crossOrigin.timers.activeCount()).toBe(0);
    expect(crossOrigin.announcements.at(-1)).toMatch(/Check now/i);
  });

  it("stops automatic polling cleanly on network error, page hide, and unload destroy", async () => {
    const errored = setupPoller({
      responses: [new Error("network offline")],
    });
    errored.poller.start();
    errored.timers.fireNext();
    await flushMicrotasks();

    expect(errored.poller.getState()).toMatchObject({ status: "paused", timerActive: false, inFlight: false });
    expect(errored.timers.activeCount()).toBe(0);
    expect(errored.toggleStates).toEqual([false, true]);
    expect(errored.announcements.at(-1)).toMatch(/Could not check payment status/i);

    const hidden = { value: false };
    const visibility = setupPoller({ hidden });
    visibility.poller.start();
    expect(visibility.timers.activeCount()).toBe(1);

    hidden.value = true;
    visibility.poller.handleVisibilityChange();
    expect(visibility.timers.activeCount()).toBe(0);

    hidden.value = false;
    visibility.poller.handleVisibilityChange();
    expect(visibility.timers.activeCount()).toBe(1);

    visibility.poller.destroy();
    expect(visibility.timers.activeCount()).toBe(0);
    expect(visibility.poller.getState().status).toBe("stopped");
    // Becoming visible after destroy must never restart timers.
    visibility.poller.handleVisibilityChange();
    expect(visibility.timers.activeCount()).toBe(0);
  });

  it("aborts an in-flight automatic poll when paused so stale results never reschedule timers", async () => {
    const deferred = Promise.withResolvers<Response>();
    let observedSignal: AbortSignal | undefined;
    const timers = createFakeTimers();
    const announcements: string[] = [];
    const poller = createCheckoutConfirmPoller<string, number>({
      initialUrl: "/checkout/success?check=1",
      refreshSeconds: 3,
      origin: "https://shop.test",
      fetchImpl: vi.fn((_input, init) => {
        observedSignal = init?.signal ?? undefined;
        return deferred.promise;
      }),
      parseDocument: () => ({
        state: "confirming",
        refreshUrl: "/checkout/success?check=2",
        refreshSeconds: 3,
        statusText: "",
        titleText: "",
        node: "n",
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onAnnounce: (msg) => announcements.push(msg),
      onToggleChange: () => {},
      onTransition: () => {},
      onNavigate: () => {},
    });

    poller.start();
    timers.fireNext();
    expect(poller.getState().inFlight).toBe(true);

    poller.pause();
    expect(observedSignal?.aborted).toBe(true);
    expect(poller.getState()).toMatchObject({ status: "paused", inFlight: false, timerActive: false });

    deferred.resolve(fakeResponse({ body: "stale" }));
    await flushMicrotasks();

    expect(timers.activeCount()).toBe(0);
    expect(poller.getState()).toMatchObject({ status: "paused", timerActive: false });
    expect(announcements.at(-1)).toMatch(/paused/i);
  });
});
