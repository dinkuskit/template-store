/**
 * Client behavior for the floating playground shop guide:
 * pointer placement, Hide/Show focus management, Show-me focus + live-region
 * announcements, and bottom scroll clearance while the overlay is open.
 */
export const PLAYGROUND_GUIDE_HIDDEN_KEY = "dinkus-playground-guide-hidden";
export const PLAYGROUND_GUIDE_DEFAULT_CLEARANCE = "18rem";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "iframe",
  '[contenteditable]:not([contenteditable="false"])',
].join(", ");

const CLEARANCE_BUFFER_PX = 16;

function isFocusable(element: HTMLElement): boolean {
  if (element.matches(FOCUSABLE_SELECTOR)) return true;
  const tabIndex = element.getAttribute("tabindex");
  return tabIndex !== null && tabIndex.trim() !== "";
}

function focusWithoutScroll(element: HTMLElement): void {
  try {
    element.focus({ preventScroll: true });
  } catch {
    element.focus();
  }
}

export function initPlaygroundGuide(doc: Document = document, win: Window = window): void {
  const guide = doc.querySelector<HTMLElement>("[data-playground-guide]");
  if (!guide) return;

  const nextCard = guide.querySelector<HTMLElement>("[data-playground-guide-card]:not([data-playground-guide-placed])");
  const show = guide.querySelector<HTMLButtonElement>("[data-playground-guide-show]");
  const pointer = guide.querySelector<HTMLElement>("[data-playground-guide-pointer]");
  const text = guide.querySelector<HTMLElement>("[data-playground-guide-text]");
  if (!nextCard || !show || !pointer || !text) return;

  const placedCard = guide.querySelector<HTMLElement>("[data-playground-guide-placed]");
  const live = guide.querySelector<HTMLElement>("[data-playground-guide-live]");
  let card = nextCard;
  const pageText = text.textContent ?? "";

  const remember = (hidden: boolean) => {
    try {
      if (hidden) win.sessionStorage.setItem(PLAYGROUND_GUIDE_HIDDEN_KEY, "1");
      else win.sessionStorage.removeItem(PLAYGROUND_GUIDE_HIDDEN_KEY);
    } catch {}
  };

  const wasHidden = () => {
    try {
      return win.sessionStorage.getItem(PLAYGROUND_GUIDE_HIDDEN_KEY) === "1";
    } catch {
      return false;
    }
  };

  const visible = (element: Element | null): element is HTMLElement => {
    if (!element || typeof (element as HTMLElement).getClientRects !== "function") return false;
    return !element.closest("[hidden]") && element.getClientRects().length > 0;
  };

  const cartHasItems = () => {
    const count = doc.querySelector<HTMLElement>("[data-guest-cart-count]");
    return Boolean(count && !count.hidden && Number(count.textContent) > 0);
  };

  const targetFor = (): HTMLElement | null => {
    const cartTarget = guide.dataset.playgroundGuideCartTarget;
    const toCart = Boolean(cartTarget && cartHasItems());
    const words = toCart ? guide.dataset.playgroundGuideCartText ?? pageText : pageText;
    if (text.textContent !== words) text.textContent = words;
    if (toCart && cartTarget) {
      const cart = doc.querySelector(cartTarget);
      if (visible(cart)) return cart;
    }
    const selector = guide.dataset.playgroundGuideTarget;
    if (!selector) return null;
    return [...doc.querySelectorAll(selector)].find(visible) ?? null;
  };

  const syncClearance = (open: boolean) => {
    const root = doc.documentElement;
    if (!open) {
      root.removeAttribute("data-playground-guide-open");
      root.style.removeProperty("--playground-guide-clearance");
      root.style.removeProperty("scroll-padding-bottom");
      doc.body.style.removeProperty("padding-bottom");
      return;
    }
    const rect = card.getBoundingClientRect();
    const measured = rect.height > 0 && win.innerHeight > 0 && rect.top < win.innerHeight
      ? `${Math.ceil(win.innerHeight - rect.top + CLEARANCE_BUFFER_PX)}px`
      : PLAYGROUND_GUIDE_DEFAULT_CLEARANCE;
    root.setAttribute("data-playground-guide-open", "true");
    root.style.setProperty("--playground-guide-clearance", measured);
    root.style.scrollPaddingBottom = measured;
    doc.body.style.paddingBottom = measured;
  };

  const announce = (message: string) => {
    const trimmed = message.trim();
    if (!live || !trimmed) return;
    if (live.textContent === trimmed) {
      live.textContent = "";
      queueMicrotask(() => {
        live.textContent = trimmed;
      });
      return;
    }
    live.textContent = trimmed;
  };

  let frame = 0;
  const place = () => {
    frame = 0;
    if (!card.hidden) syncClearance(true);
    const target = card.hidden ? null : targetFor();
    if (!target) {
      pointer.hidden = true;
      return;
    }
    const box = target.getBoundingClientRect();
    const inset = 6;
    pointer.style.left = `${box.left - inset}px`;
    pointer.style.top = `${box.top - inset}px`;
    pointer.style.width = `${box.width + inset * 2}px`;
    pointer.style.height = `${box.height + inset * 2}px`;
    pointer.hidden = false;
  };

  const schedule = () => {
    if (!frame) frame = win.requestAnimationFrame(place);
  };

  const setHidden = (hidden: boolean, moveFocus = false) => {
    card.hidden = hidden;
    show.hidden = !hidden;
    remember(hidden);
    syncClearance(!hidden);
    if (moveFocus) {
      if (hidden) {
        show.focus();
      } else {
        const focusTarget =
          card.querySelector<HTMLElement>("[data-playground-guide-title]") ??
          card.querySelector<HTMLElement>("[data-playground-guide-hide]") ??
          card;
        focusTarget.focus();
      }
    }
    schedule();
  };

  // On the return page, switch to "Your test order is in" once the page shows the order Commerce confirmed.
  const showPlaced = () => {
    const order = doc.querySelector<HTMLElement>("[data-guest-checkout-order]");
    if (!placedCard || card === placedCard || !order || order.hidden) return;
    placedCard.hidden = card.hidden;
    nextCard.hidden = true;
    card = placedCard;
    syncClearance(!card.hidden);
    schedule();
  };

  guide.querySelector("[data-playground-guide-find]")?.addEventListener("click", () => {
    const target = targetFor();
    if (!target) return;
    // Near the top of the screen, clear of this card at the bottom.
    const top = win.scrollY + target.getBoundingClientRect().top - win.innerHeight * 0.18;
    const reduced = typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;
    win.scrollTo({ top: Math.max(0, top), behavior: reduced ? "auto" : "smooth" });
    if (!isFocusable(target)) target.setAttribute("tabindex", "-1");
    focusWithoutScroll(target);
    announce(text.textContent ?? pageText);
  });

  guide.querySelectorAll("[data-playground-guide-hide]").forEach((hide) =>
    hide.addEventListener("click", () => setHidden(true, true)),
  );
  show.addEventListener("click", () => setHidden(false, true));

  if (wasHidden()) {
    setHidden(true);
  } else {
    syncClearance(true);
  }

  win.addEventListener("scroll", schedule, { passive: true });
  win.addEventListener("resize", schedule);

  // The page's own changes move or reveal the target; the guide's own changes don't.
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver((records) => {
      if (!records.some((record) => !guide.contains(record.target))) return;
      showPlaced();
      schedule();
    }).observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "disabled", "class"] });
  }
  showPlaced();
  schedule();
}
