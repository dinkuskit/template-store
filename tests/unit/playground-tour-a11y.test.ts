import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  EMPTY_TOUR_STATE,
  tourGoalSteps,
  tourGuideKicker,
  tourSteps,
  type TourState,
} from "../../src/features/playground-tour/state.js";
import {
  initPlaygroundGuide,
  PLAYGROUND_GUIDE_DEFAULT_CLEARANCE,
  PLAYGROUND_GUIDE_HIDDEN_KEY,
} from "../../src/features/playground-tour/guide-client.js";

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

class FakeStyle {
  private readonly props = new Map<string, string>();
  get scrollPaddingBottom(): string {
    return this.props.get("scroll-padding-bottom") ?? "";
  }
  set scrollPaddingBottom(value: string) {
    this.props.set("scroll-padding-bottom", value);
  }
  get paddingBottom(): string {
    return this.props.get("padding-bottom") ?? "";
  }
  set paddingBottom(value: string) {
    this.props.set("padding-bottom", value);
  }
  left = "";
  top = "";
  width = "";
  height = "";
  setProperty(name: string, value: string): void {
    this.props.set(name, value);
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? "";
  }
  removeProperty(name: string): string {
    const prev = this.props.get(name) ?? "";
    this.props.delete(name);
    return prev;
  }
}

class FakeElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string | undefined> = {};
  readonly style = new FakeStyle();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<() => void>>();
  parent: FakeElement | null = null;
  hidden = false;
  textContent = "";
  rect: FakeRect = { left: 20, top: 600, width: 320, height: 180 };
  focusCalls: Array<FocusOptions | undefined> = [];
  private readonly owner: FakeDocument;

  constructor(owner: FakeDocument, tagName: string, attrs: Record<string, string> = {}) {
    this.owner = owner;
    this.tagName = tagName.toLowerCase();
    for (const [key, value] of Object.entries(attrs)) {
      this.setAttribute(key, value);
    }
  }

  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
    return this;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const listener of this.listeners.get("click") ?? []) listener();
  }

  focus(options?: FocusOptions): void {
    this.focusCalls.push(options);
    this.owner.activeElement = this;
  }

  getBoundingClientRect(): FakeRect {
    return this.rect;
  }

  getClientRects(): FakeRect[] {
    return this.hidden ? [] : [this.rect];
  }

  contains(other: unknown): boolean {
    let cursor = other as FakeElement | null;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parent;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let cursor: FakeElement | null = this;
    while (cursor) {
      if (selector === "[hidden]" && cursor.hidden) return cursor;
      cursor = cursor.parent;
    }
    return null;
  }

  matches(selectorList: string): boolean {
    return selectorList.split(",").some((raw) => this.matchesSingle(raw.trim()));
  }

  private matchesSingle(selector: string): boolean {
    if (!selector) return false;
    if (selector.includes(" ")) {
      const parts = selector.split(/\s+/u);
      const last = parts.pop()!;
      if (!this.matchesSingle(last)) return false;
      let ancestor = this.parent;
      while (ancestor) {
        if (ancestor.matchesSingle(parts.join(" "))) return true;
        ancestor = ancestor.parent;
      }
      return false;
    }
    if (selector.includes(":not(")) {
      const match = /^([^:]*):not\(([^)]+)\)(.*)$/u.exec(selector);
      if (match) {
        const [, before, negated, after] = match;
        if (before && !this.matchesSingle(before)) return false;
        if (this.matchesSingle(negated!)) return false;
        return after ? this.matchesSingle(after) : true;
      }
    }
    const tagMatch = /^[a-z]+/iu.exec(selector);
    if (tagMatch && tagMatch[0].toLowerCase() !== this.tagName) return false;
    for (const attrMatch of selector.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/gu)) {
      const [, name, expected] = attrMatch;
      if (name === "hidden") {
        if (!this.hidden) return false;
        continue;
      }
      if (!this.hasAttribute(name!)) return false;
      if (expected !== undefined && this.getAttribute(name!) !== expected) return false;
    }
    return true;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeDocument {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement | null;

  constructor() {
    this.documentElement = new FakeElement(this, "html");
    this.body = new FakeElement(this, "body");
    this.documentElement.append(this.body);
    this.activeElement = this.body;
  }

  el(tag: string, attrs: Record<string, string> = {}, text = ""): FakeElement {
    const element = new FakeElement(this, tag, attrs);
    element.textContent = text;
    return element;
  }

  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector);
  }
}

function createFakeWindow(initialStorage: Record<string, string> = {}) {
  const storage = new Map<string, string>(Object.entries(initialStorage));
  const scrolls: Array<ScrollToOptions> = [];
  const win = {
    scrollY: 100,
    innerHeight: 800,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    matchMedia: () => ({ matches: false }),
    scrollTo: (options: ScrollToOptions) => {
      scrolls.push(options);
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    addEventListener: () => {},
  };
  return { win: win as unknown as Window, storage, scrolls };
}

function buildGuideDom(options: { targetTag?: string; targetAttrs?: Record<string, string>; cardRect?: FakeRect } = {}) {
  const doc = new FakeDocument();
  const target = doc.el(
    options.targetTag ?? "button",
    { "data-add-to-cart": "", ...(options.targetAttrs ?? {}) },
    "Add to cart",
  );
  target.rect = { left: 40, top: 680, width: 160, height: 44 };

  const guide = doc.el("aside", {
    "data-playground-guide": "",
    "data-playground-guide-target": "[data-add-to-cart]",
  });
  const card = doc.el("div", { "data-playground-guide-card": "" });
  card.rect = options.cardRect ?? { left: 400, top: 580, width: 320, height: 150 };
  const title = doc.el("p", { "data-playground-guide-title": "", tabindex: "-1" }, "Place a test order");
  const text = doc.el("p", { "data-playground-guide-text": "" }, "Pick an option if there is one, then press Add to cart.");
  const findBtn = doc.el("button", { "data-playground-guide-find": "" }, "Show me");
  const hideBtn = doc.el("button", { "data-playground-guide-hide": "" }, "Hide");
  const showBtn = doc.el("button", { "data-playground-guide-show": "" }, "Show tour");
  showBtn.hidden = true;
  const pointer = doc.el("div", { "data-playground-guide-pointer": "" });
  pointer.hidden = true;
  const live = doc.el("p", {
    "data-playground-guide-live": "",
    role: "status",
    "aria-live": "polite",
    "aria-atomic": "true",
  });

  card.append(title, text, findBtn, hideBtn);
  guide.append(card, showBtn, pointer, live);
  doc.body.append(target, guide);
  return { doc, target, guide, card, title, text, findBtn, hideBtn, showBtn, pointer, live };
}

describe("playground tour step count and accessibility (D1b + C7)", () => {
  const state = (patch: Partial<TourState> = {}): TourState => ({
    ...EMPTY_TOUR_STATE,
    checkoutOpen: true,
    ...patch,
  });

  it("counts the 4 goal steps (Step 1..4 of 4) and renders All done on real-store", () => {
    const steps = tourSteps(state());
    const goals = tourGoalSteps(steps);
    expect(goals).toHaveLength(4);
    expect(goals.map((step) => step.id)).toEqual([
      "edit-product",
      "connect-payments",
      "place-order",
      "ship-order",
    ]);

    expect(tourGuideKicker(steps, steps[0]!)).toBe("Playground tour · Step 1 of 4");
    expect(tourGuideKicker(steps, steps[1]!)).toBe("Playground tour · Step 2 of 4");
    expect(tourGuideKicker(steps, steps[2]!)).toBe("Playground tour · Step 3 of 4");
    expect(tourGuideKicker(steps, steps[3]!)).toBe("Playground tour · Step 4 of 4");
    expect(tourGuideKicker(steps, steps[4]!)).toBe("Playground tour · All done");

    // PlaygroundGuide.astro delegates to tourGuideKicker instead of steps.length (which yielded "of 5").
    const guideSource = readFileSync("src/features/playground-tour/PlaygroundGuide.astro", "utf8");
    expect(guideSource).toContain("tourGuideKicker(steps, step)");
    expect(guideSource).not.toContain("steps.length");
    expect(guideSource).toContain('role="status" aria-live="polite" aria-atomic="true"');
  });

  it("gives the tour page <progress> element an explicit accessible name (WCAG 4.1.2)", () => {
    const tourPage = readFileSync("src/pages/playground-tour.astro", "utf8");
    expect(tourPage).toMatch(/<progress[\s\S]*?aria-label="Playground tour progress"/u);
    expect(tourPage).toMatch(/<progress[\s\S]*?aria-valuetext=/u);
    expect(tourPage).toContain("tourGoalSteps(steps)");
  });

  it("transfers focus on Hide and Show, toggles scroll-padding-bottom clearance, and preserves focus when hidden on load", () => {
    const { doc, card, title, hideBtn, showBtn } = buildGuideDom();
    const { win, storage } = createFakeWindow();

    initPlaygroundGuide(doc as unknown as Document, win);

    // Open by default: scroll-padding-bottom and body padding-bottom clear the floating overlay (800 - 580 + 16 = 236px).
    expect(doc.documentElement.getAttribute("data-playground-guide-open")).toBe("true");
    expect(doc.documentElement.style.scrollPaddingBottom).toBe("236px");
    expect(doc.body.style.paddingBottom).toBe("236px");
    expect(doc.activeElement).toBe(doc.body);

    // Clicking Hide moves focus cleanly to the Show tour button and clears scroll-padding-bottom.
    hideBtn.click();
    expect(card.hidden).toBe(true);
    expect(showBtn.hidden).toBe(false);
    expect(doc.activeElement).toBe(showBtn);
    expect(storage.get(PLAYGROUND_GUIDE_HIDDEN_KEY)).toBe("1");
    expect(doc.documentElement.hasAttribute("data-playground-guide-open")).toBe(false);
    expect(doc.documentElement.style.scrollPaddingBottom).toBe("");
    expect(doc.body.style.paddingBottom).toBe("");

    // Clicking Show tour reopens the card, moves focus into the card heading, and restores scroll clearance.
    showBtn.click();
    expect(card.hidden).toBe(false);
    expect(showBtn.hidden).toBe(true);
    expect(doc.activeElement).toBe(title);
    expect(storage.has(PLAYGROUND_GUIDE_HIDDEN_KEY)).toBe(false);
    expect(doc.documentElement.getAttribute("data-playground-guide-open")).toBe("true");
    expect(doc.documentElement.style.scrollPaddingBottom).toBe("236px");
    expect(doc.body.style.paddingBottom).toBe("236px");

    // A fresh page load when already hidden neither steals focus nor applies scroll clearance.
    const hiddenDom = buildGuideDom({ cardRect: { left: 0, top: 0, width: 0, height: 0 } });
    const hiddenWin = createFakeWindow({ [PLAYGROUND_GUIDE_HIDDEN_KEY]: "1" });
    initPlaygroundGuide(hiddenDom.doc as unknown as Document, hiddenWin.win);
    expect(hiddenDom.card.hidden).toBe(true);
    expect(hiddenDom.doc.activeElement).toBe(hiddenDom.doc.body);
    expect(hiddenDom.doc.documentElement.style.scrollPaddingBottom).toBe("");

    // When unmeasured (zero rect), falls back to the default clearance token when open.
    const unmeasured = buildGuideDom({ cardRect: { left: 0, top: 0, width: 0, height: 0 } });
    initPlaygroundGuide(unmeasured.doc as unknown as Document, createFakeWindow().win);
    expect(unmeasured.doc.documentElement.style.scrollPaddingBottom).toBe(PLAYGROUND_GUIDE_DEFAULT_CLEARANCE);
  });

  it("scrolls and focuses the target on Show me (adding tabindex=-1 only if non-focusable) and announces guidance politely", () => {
    // Natively focusable <button>: focused without adding tabindex="-1".
    const native = buildGuideDom({ targetTag: "button" });
    const nativeWin = createFakeWindow();
    initPlaygroundGuide(native.doc as unknown as Document, nativeWin.win);

    native.findBtn.click();
    expect(nativeWin.scrolls).toHaveLength(1);
    expect(nativeWin.scrolls[0]?.top).toBe(Math.max(0, 100 + 680 - 800 * 0.18));
    expect(native.doc.activeElement).toBe(native.target);
    expect(native.target.hasAttribute("tabindex")).toBe(false);
    expect(native.target.focusCalls[0]).toEqual({ preventScroll: true });
    expect(native.live.textContent).toBe("Pick an option if there is one, then press Add to cart.");

    // Non-focusable <div>: gets tabindex="-1", receives focus, and announces guidance.
    const nonFocusable = buildGuideDom({ targetTag: "div" });
    const nonFocusableWin = createFakeWindow();
    initPlaygroundGuide(nonFocusable.doc as unknown as Document, nonFocusableWin.win);

    nonFocusable.findBtn.click();
    expect(nonFocusable.target.getAttribute("tabindex")).toBe("-1");
    expect(nonFocusable.doc.activeElement).toBe(nonFocusable.target);
    expect(nonFocusable.live.textContent).toBe("Pick an option if there is one, then press Add to cart.");
  });
});
