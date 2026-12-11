import { renderCartCount } from "./cart-script.js";

export const DEFAULT_REFRESH_SECONDS = 3;
const MIN_REFRESH_SECONDS = 1;
const MAX_REFRESH_SECONDS = 60;
const CHECKOUT_SUCCESS_PATH = "/checkout/success";
const BOUND = Symbol.for("dinkuskit.checkout-return.bound");

export type CheckoutReturnSnapshot<TNode = unknown> = Readonly<{
  state: string;
  refreshUrl: string | null;
  refreshSeconds: number | null;
  statusText: string;
  titleText: string;
  node: TNode;
}>;

export type CheckoutConfirmPollerState = Readonly<{
  status: "active" | "paused" | "suspended" | "stopped";
  inFlight: boolean;
  nextUrl: string;
  refreshSeconds: number;
  timerActive: boolean;
}>;

export interface CheckoutConfirmPollerOptions<TNode = unknown, TTimer = ReturnType<typeof setTimeout>> {
  initialUrl: string;
  refreshSeconds: number;
  origin: string;
  currentPathname?: string;
  fetchImpl?: typeof fetch;
  parseDocument: (html: string) => CheckoutReturnSnapshot<TNode> | null;
  setTimer?: (callback: () => void, ms: number) => TTimer;
  clearTimer?: (handle: TTimer) => void;
  isHidden?: () => boolean;
  onAnnounce: (message: string) => void;
  onToggleChange: (paused: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  onRefreshUrlChange?: (url: string) => void;
  onTransition: (snapshot: CheckoutReturnSnapshot<TNode>) => void;
  onNavigate: (url: string) => void;
  onDestroy?: () => void;
}

export interface CheckoutConfirmPoller {
  start(): void;
  pause(): void;
  resume(): void;
  toggle(): void;
  checkNow(): Promise<void>;
  handleVisibilityChange(): void;
  suspend(): void;
  restore(): void;
  destroy(): void;
  getState(): CheckoutConfirmPollerState;
}

export function parseRefreshSeconds(raw: string | null | undefined): number {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_REFRESH_SECONDS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_REFRESH_SECONDS;
  return Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.round(value)));
}

export function resolveSameOriginPollUrl(raw: string | null | undefined, origin: string): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw, origin);
    if (url.origin !== origin || url.pathname !== CHECKOUT_SUCCESS_PATH) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

export function resolveSameOriginRedirectUrl(
  raw: string | null | undefined,
  origin: string,
  currentPathname: string = CHECKOUT_SUCCESS_PATH,
): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw, origin);
    if (url.origin !== origin || url.pathname === currentPathname) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

function isSameOriginUrl(raw: string, origin: string): boolean {
  try {
    return new URL(raw, origin).origin === origin;
  } catch {
    return false;
  }
}

export function createCheckoutConfirmPoller<TNode = unknown, TTimer = ReturnType<typeof setTimeout>>(
  options: CheckoutConfirmPollerOptions<TNode, TTimer>,
): CheckoutConfirmPoller {
  const origin = options.origin;
  const currentPathname = options.currentPathname ?? CHECKOUT_SUCCESS_PATH;
  const fetchImpl = options.fetchImpl ?? fetch;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms) as unknown as TTimer);
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>));
  const isHidden = options.isHidden ?? (() => false);

  let nextUrl = resolveSameOriginPollUrl(options.initialUrl, origin) ?? CHECKOUT_SUCCESS_PATH;
  let refreshSeconds = parseRefreshSeconds(String(options.refreshSeconds));
  let paused = false;
  let suspended = false;
  let stopped = false;
  let inFlight = false;
  let inFlightSource: "auto" | "manual" | null = null;
  let timerHandle: TTimer | null = null;
  let activeController: AbortController | null = null;
  let requestToken = 0;

  function clearPendingTimer(): void {
    if (timerHandle === null) return;
    clearTimer(timerHandle);
    timerHandle = null;
  }

  function abortInFlight(): void {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    if (inFlight) {
      inFlight = false;
      inFlightSource = null;
      options.onBusyChange?.(false);
    }
  }

  function scheduleNext(): void {
    clearPendingTimer();
    if (stopped || suspended || paused || inFlight || isHidden()) return;
    timerHandle = setTimer(() => {
      timerHandle = null;
      void runCheck("auto");
    }, refreshSeconds * 1000);
  }

  function stopPermanently(): void {
    if (stopped) return;
    stopped = true;
    suspended = false;
    clearPendingTimer();
    abortInFlight();
    options.onDestroy?.();
  }

  function failAndPause(): void {
    clearPendingTimer();
    paused = true;
    options.onToggleChange(true);
    options.onAnnounce("Could not check payment status. Select Check now to try again.");
  }

  async function runCheck(source: "auto" | "manual"): Promise<void> {
    if (stopped) return;
    if (source === "auto" && (paused || suspended || isHidden())) return;
    if (inFlight) {
      if (source === "manual" && inFlightSource === "auto") {
        requestToken += 1;
        abortInFlight();
      } else {
        return;
      }
    }

    clearPendingTimer();
    const token = ++requestToken;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    activeController = controller;
    inFlight = true;
    inFlightSource = source;
    options.onBusyChange?.(true);
    if (source === "manual") options.onAnnounce("Checking payment status…");

    try {
      const response = await fetchImpl(nextUrl, {
        method: "GET",
        headers: { accept: "text/html" },
        credentials: "same-origin",
        cache: "no-store",
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (stopped || token !== requestToken) return;

      if (response.status >= 300 && response.status < 400) {
        const redirectTarget = resolveSameOriginRedirectUrl(
          response.headers.get("location"),
          origin,
          currentPathname,
        );
        if (redirectTarget) {
          stopPermanently();
          options.onAnnounce("Payment was not completed. Returning to your cart.");
          options.onNavigate(redirectTarget);
          return;
        }
        failAndPause();
        return;
      }

      if (response.redirected) {
        const redirectTarget = resolveSameOriginRedirectUrl(response.url, origin, currentPathname);
        if (redirectTarget) {
          stopPermanently();
          options.onAnnounce("Payment was not completed. Returning to your cart.");
          options.onNavigate(redirectTarget);
          return;
        }
        if (!isSameOriginUrl(response.url, origin)) {
          failAndPause();
          return;
        }
      }

      if (!response.ok) {
        failAndPause();
        return;
      }

      const html = await response.text();
      if (stopped || token !== requestToken) return;

      const snapshot = options.parseDocument(html);
      if (!snapshot) {
        failAndPause();
        return;
      }

      if (snapshot.state === "confirming") {
        const updatedUrl = resolveSameOriginPollUrl(snapshot.refreshUrl, origin);
        if (updatedUrl) {
          nextUrl = updatedUrl;
          options.onRefreshUrlChange?.(nextUrl);
        }
        if (snapshot.refreshSeconds !== null) {
          refreshSeconds = parseRefreshSeconds(String(snapshot.refreshSeconds));
        }
        if (source === "manual") options.onAnnounce("Still confirming your payment.");
        return;
      }

      stopPermanently();
      options.onTransition(snapshot);
      options.onAnnounce(snapshot.statusText || snapshot.titleText || "Order status updated.");
    } catch {
      if (stopped || token !== requestToken || controller?.signal.aborted) return;
      failAndPause();
    } finally {
      if (token === requestToken) {
        activeController = null;
        if (inFlight) {
          inFlight = false;
          inFlightSource = null;
          options.onBusyChange?.(false);
        }
        if (!stopped && !suspended && !paused && !isHidden()) scheduleNext();
      }
    }
  }

  return {
    start() {
      if (stopped) return;
      options.onToggleChange(paused);
      scheduleNext();
    },
    pause() {
      if (stopped || paused) return;
      paused = true;
      clearPendingTimer();
      if (inFlight && inFlightSource === "auto") {
        requestToken += 1;
        abortInFlight();
      }
      options.onToggleChange(true);
      options.onAnnounce("Automatic payment checks paused. Select Check now to check manually.");
    },
    resume() {
      if (stopped || !paused) return;
      paused = false;
      options.onToggleChange(false);
      options.onAnnounce("Automatic payment checks resumed.");
      scheduleNext();
    },
    toggle() {
      if (paused) this.resume();
      else this.pause();
    },
    async checkNow() {
      await runCheck("manual");
    },
    handleVisibilityChange() {
      if (stopped || suspended) return;
      if (isHidden()) {
        clearPendingTimer();
        if (inFlight && inFlightSource === "auto") {
          requestToken += 1;
          abortInFlight();
        }
        return;
      }
      if (!paused) scheduleNext();
    },
    suspend() {
      if (stopped) return;
      suspended = true;
      clearPendingTimer();
      if (inFlight) {
        requestToken += 1;
        abortInFlight();
      }
    },
    restore() {
      if (stopped) return;
      suspended = false;
      if (!paused && !isHidden()) scheduleNext();
    },
    destroy() {
      stopPermanently();
    },
    getState() {
      return {
        status: stopped ? "stopped" : paused ? "paused" : suspended ? "suspended" : "active",
        inFlight,
        nextUrl,
        refreshSeconds,
        timerActive: timerHandle !== null,
      };
    },
  };
}

function parseReturnSection(html: string): CheckoutReturnSnapshot<Element> | null {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const section = parsed.querySelector("[data-guest-checkout-return]");
  const state = section?.getAttribute("data-guest-checkout-return-state")?.trim() ?? "";
  if (!section || !state) return null;
  const rawSeconds = section.getAttribute("data-guest-checkout-refresh-seconds");
  return {
    state,
    refreshUrl: section.getAttribute("data-guest-checkout-refresh-url"),
    refreshSeconds: rawSeconds ? parseRefreshSeconds(rawSeconds) : null,
    statusText: section.querySelector("[data-guest-checkout-return-status]")?.textContent?.trim() ?? "",
    titleText: section.querySelector("#guest-checkout-return-title")?.textContent?.trim() ?? "",
    node: section,
  };
}

function swapReturnContentInPlace(
  doc: Document,
  section: Element,
  liveRegion: Element | null,
  snapshot: CheckoutReturnSnapshot<Element>,
): void {
  const active = doc.activeElement;
  const focusWasInsideSection = Boolean(active && section.contains(active));

  section.setAttribute("data-guest-checkout-return-state", snapshot.state);
  section.removeAttribute("data-guest-checkout-refresh-url");
  section.removeAttribute("data-guest-checkout-refresh-seconds");

  for (const child of Array.from(section.childNodes)) {
    if (child !== liveRegion) child.remove();
  }
  for (const child of Array.from(snapshot.node.childNodes)) {
    if (child.nodeType === 1 && (child as Element).hasAttribute("data-guest-checkout-poll-live")) continue;
    const imported = doc.importNode(child, true);
    if (liveRegion && liveRegion.parentNode === section) section.insertBefore(imported, liveRegion);
    else section.appendChild(imported);
  }

  if (snapshot.state === "paid") renderCartCount();
  if (focusWasInsideSection) {
    const heading = section.querySelector<HTMLElement>("#guest-checkout-return-title");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus();
    }
  }
}

export function hydrateCheckoutReturn(
  doc: Document = document,
  win: Window = window,
): (() => void) | null {
  const section = doc.querySelector<HTMLElement>(
    '[data-guest-checkout-return][data-guest-checkout-return-state="confirming"]',
  );
  if (!section) return null;
  const keyed = section as HTMLElement & { [BOUND]?: boolean };
  if (keyed[BOUND]) return null;

  const initialUrl = resolveSameOriginPollUrl(
    section.getAttribute("data-guest-checkout-refresh-url")
      ?? section.querySelector<HTMLAnchorElement>("[data-guest-checkout-status-retry]")?.getAttribute("href"),
    win.location.origin,
  );
  if (!initialUrl) return null;

  keyed[BOUND] = true;
  const checkNowLink = section.querySelector<HTMLAnchorElement>("[data-guest-checkout-status-retry]");
  const toggleButton = section.querySelector<HTMLButtonElement>("[data-guest-checkout-poll-toggle]");
  const liveRegion = section.querySelector<HTMLElement>("[data-guest-checkout-poll-live]");
  if (toggleButton) toggleButton.hidden = false;

  const onToggleClick = () => poller.toggle();
  const onCheckNowClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    void poller.checkNow();
  };
  const onVisibilityChange = () => poller.handleVisibilityChange();
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) poller.suspend();
    else poller.destroy();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) poller.restore();
  };

  const poller = createCheckoutConfirmPoller<Element, number>({
    initialUrl,
    refreshSeconds: parseRefreshSeconds(section.getAttribute("data-guest-checkout-refresh-seconds")),
    origin: win.location.origin,
    currentPathname: win.location.pathname,
    fetchImpl: win.fetch.bind(win),
    parseDocument: parseReturnSection,
    setTimer: (callback, ms) => win.setTimeout(callback, ms),
    clearTimer: (handle) => win.clearTimeout(handle),
    isHidden: () => doc.hidden,
    onAnnounce: (message) => {
      if (liveRegion) liveRegion.textContent = message;
    },
    onToggleChange: (paused) => {
      if (!toggleButton) return;
      // The label names the next action; the live region announces the change in state.
      toggleButton.textContent = paused ? "Resume auto-check" : "Pause auto-check";
    },
    onBusyChange: (busy) => {
      if (checkNowLink) checkNowLink.setAttribute("aria-busy", busy ? "true" : "false");
    },
    onRefreshUrlChange: (url) => {
      section.setAttribute("data-guest-checkout-refresh-url", url);
      if (checkNowLink) checkNowLink.setAttribute("href", url);
    },
    onTransition: (snapshot) => {
      swapReturnContentInPlace(doc, section, liveRegion, snapshot);
    },
    onNavigate: (url) => {
      win.location.assign(url);
    },
    onDestroy: () => {
      toggleButton?.removeEventListener("click", onToggleClick);
      checkNowLink?.removeEventListener("click", onCheckNowClick);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("pagehide", onPageHide);
      win.removeEventListener("pageshow", onPageShow);
    },
  });

  toggleButton?.addEventListener("click", onToggleClick);
  checkNowLink?.addEventListener("click", onCheckNowClick);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("pageshow", onPageShow);
  poller.start();

  return () => poller.destroy();
}
