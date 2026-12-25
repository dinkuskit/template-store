import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hydrateStoreMenu } from "../../starter/src/features/store-shell/store-menu-client.js";

function astroFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return astroFiles(full);
    return entry.name.endsWith(".astro") ? [full] : [];
  });
}

class FakeNode {
  readonly children: FakeNode[] = [];
  parent: FakeNode | null = null;
  isConnected = true;

  append(...nodes: FakeNode[]): this {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
    return this;
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false;
    let cursor: FakeNode | null = target;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parent;
    }
    return false;
  }
}

type FakeEvent = {
  key?: string;
  pointerType?: string;
  target?: FakeNode | null;
  relatedTarget?: FakeNode | null;
};

type FakeListener = (event: FakeEvent) => void;

class FakeElement extends FakeNode {
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, FakeListener[]>();
  readonly selectorMatches = new Set<string>();
  hidden = false;
  focusCount = 0;
  private readonly onFocus: (el: FakeElement) => void;

  constructor(onFocus: (el: FakeElement) => void, ...selectors: string[]) {
    super();
    this.onFocus = onFocus;
    for (const selector of selectors) this.selectorMatches.add(selector);
  }

  addEventListener(type: string, listener: FakeListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: FakeEvent = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attributes.has(name);
    if (next) this.attributes.set(name, "");
    else this.attributes.delete(name);
    return next;
  }

  focus(): void {
    this.focusCount += 1;
    this.onFocus(this);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (child instanceof FakeElement && child.selectorMatches.has(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

describe("storefront header accessibility contract", () => {
  const headerSource = readFileSync(resolve("starter/src/features/store-shell/StoreHeader.astro"), "utf8");
  const cssSource = readFileSync(resolve("starter/src/features/store-shell/global.css"), "utf8");
  const searchPageSource = readFileSync(resolve("starter/src/pages/search.astro"), "utf8");
  const footerSource = readFileSync(resolve("starter/src/features/store-shell/StoreFooter.astro"), "utf8");

  it("places a skip-to-content link first in StoreHeader and #main-content on every storefront page", () => {
    const skipIndex = headerSource.indexOf('<a class="store-skip-link" href="#main-content">Skip to content</a>');
    const headerIndex = headerSource.indexOf('<header class="store-header" data-store-header>');
    const brandIndex = headerSource.indexOf('<a class="store-header__mark" href="/">{brandTitle}</a>');

    expect(skipIndex).toBeGreaterThan(-1);
    expect(headerIndex).toBeGreaterThan(skipIndex);
    expect(brandIndex).toBeGreaterThan(headerIndex);

    expect(cssSource).toContain(".store-skip-link");
    expect(cssSource).toContain(".store-skip-link:focus");

    const pagesWithHeader = ["starter/src/pages", "apps/playground/src/pages", "apps/proof/src/pages"].flatMap((folder) => astroFiles(resolve(folder))).filter((file) =>
      readFileSync(file, "utf8").includes("<StoreHeader"),
    );
    expect(pagesWithHeader.length).toBeGreaterThanOrEqual(15);
    for (const file of pagesWithHeader) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toMatch(/<main\b[^>]*\bid="main-content"[^>]*\btabindex="-1"/u);
    }
  });

  it("aligns header DOM order with visual order and removes all CSS flex order overrides", () => {
    expect(cssSource).not.toMatch(/\border\s*:/u);

    const positions = [
      headerSource.indexOf('class="store-skip-link"'),
      headerSource.indexOf('class="store-header__mark"'),
      headerSource.indexOf('class="store-menu-toggle"'),
      headerSource.indexOf('class="store-main-nav"'),
      headerSource.indexOf('class="store-header__nav"'),
      headerSource.indexOf('class="store-header__search-pill"'),
    ];
    for (let i = 0; i < positions.length; i++) {
      expect(positions[i], `element ${i}`).toBeGreaterThan(-1);
      if (i > 0) expect(positions[i]).toBeGreaterThan(positions[i - 1]!);
    }
  });

  it("keeps mobile search visible in a full-width row and labels all storefront search forms", () => {
    const mobileBlocks = [...cssSource.matchAll(/@media\s*\(max-width:\s*47\.99rem\)\s*\{([\s\S]*?)\n  \}/gu)].map(
      (match) => match[1] ?? "",
    );
    expect(mobileBlocks.length).toBeGreaterThan(0);
    const mobileCss = mobileBlocks.join("\n");
    expect(mobileCss).not.toMatch(/\.store-header__search-pill[^{]*\{[^}]*display\s*:\s*none/u);
    expect(mobileCss).toMatch(/\.store-header__search-pill\s*\{[^}]*flex\s*:\s*1\s+0\s+100%/u);
    expect(cssSource).not.toMatch(/\.store-header__search-pill[^{]*\{[^}]*display\s*:\s*none/u);

    // Header search form
    expect(headerSource).toMatch(/<form[^>]*role="search"[^>]*aria-label="Store search"/u);
    expect(headerSource).toContain('<label class="store-sr-only" for="store-header-search-input">Search products</label>');
    expect(headerSource).toMatch(/id="store-header-search-input"[\s\S]*aria-label="Search products"/u);

    // /search page native form + LiveSearch accessible label
    expect(searchPageSource).toMatch(/<form[^>]*role="search"[^>]*aria-label="Catalog search"/u);
    expect(searchPageSource).toContain('<label class="store-sr-only" for="store-search-query">Search products</label>');
    expect(searchPageSource).toMatch(/id="store-search-query"[\s\S]*aria-label="Search products"/u);
    expect(searchPageSource).toContain('id="store-live-search-label"');
    expect(searchPageSource).toContain('liveInput.setAttribute("aria-labelledby", "store-live-search-label")');

    // Footer fallback search form
    expect(footerSource).toMatch(/<form[^>]*class="widget-search"[^>]*role="search"[^>]*aria-label="Footer search"/u);
    expect(footerSource).toContain('<label class="store-sr-only" for="store-footer-search-input">Search products</label>');
  });
});

describe("store menu global Escape dismissal", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNode = globalThis.Node;

  afterEach(() => {
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "Node", { value: originalNode, configurable: true, writable: true });
  });

  function setupMenuHarness(desktopMatches: boolean) {
    let activeElement: FakeElement | null = null;
    const setActive = (el: FakeElement) => {
      activeElement = el;
    };
    const docListeners = new Map<string, FakeListener[]>();
    const root = new FakeElement(setActive);
    const header = new FakeElement(setActive, "[data-store-header]");
    const toggle = new FakeElement(setActive, "[data-store-menu-toggle]");
    toggle.hidden = true;
    const nav = new FakeElement(setActive, "[data-store-main-nav]");
    const navLink = new FakeElement(setActive);
    const parent = new FakeElement(setActive, "[data-store-menu-parent]");
    const expand = new FakeElement(setActive, "[data-store-menu-expand]");
    const sublink = new FakeElement(setActive);
    const externalInput = new FakeElement(setActive);

    parent.append(expand, sublink);
    nav.append(navLink, parent);
    header.append(toggle, nav);
    root.append(header, externalInput);

    const fakeDocument = {
      get activeElement() {
        return activeElement;
      },
      addEventListener(type: string, listener: FakeListener) {
        const list = docListeners.get(type) ?? [];
        list.push(listener);
        docListeners.set(type, list);
      },
      dispatch(type: string, event: FakeEvent = {}) {
        for (const listener of docListeners.get(type) ?? []) listener(event);
      },
      querySelectorAll(selector: string) {
        return root.querySelectorAll(selector);
      },
    };

    Object.defineProperty(globalThis, "Node", { value: FakeNode, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", {
      value: { matchMedia: () => ({ matches: desktopMatches }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });

    hydrateStoreMenu(root as unknown as ParentNode);

    return { header, toggle, nav, navLink, parent, expand, sublink, externalInput, fakeDocument, setActive };
  }

  it("dismisses a hovered desktop submenu on document Escape without stealing external focus", () => {
    const { parent, expand, externalInput, fakeDocument, setActive } = setupMenuHarness(true);
    setActive(externalInput);

    parent.dispatch("pointerenter", { pointerType: "mouse" });
    expect(parent.hasAttribute("data-open")).toBe(true);
    expect(expand.getAttribute("aria-expanded")).toBe("true");

    fakeDocument.dispatch("keydown", { key: "Enter" });
    expect(parent.hasAttribute("data-open")).toBe(true);

    fakeDocument.dispatch("keydown", { key: "Escape" });
    expect(parent.hasAttribute("data-open")).toBe(false);
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.focusCount).toBe(0);
    expect(fakeDocument.activeElement).toBe(externalInput);
  });

  it("returns focus to the submenu expand button on Escape when focus was inside the submenu", () => {
    const { parent, expand, sublink, fakeDocument, setActive } = setupMenuHarness(true);

    expand.dispatch("click");
    expect(parent.hasAttribute("data-open")).toBe(true);
    setActive(sublink);

    fakeDocument.dispatch("keydown", { key: "Escape" });
    expect(parent.hasAttribute("data-open")).toBe(false);
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.focusCount).toBe(1);
    expect(fakeDocument.activeElement).toBe(expand);
  });

  it("dismisses the mobile menu on document Escape and restores focus only when focus was inside the menu", () => {
    const { header, toggle, navLink, externalInput, fakeDocument, setActive } = setupMenuHarness(false);

    toggle.dispatch("click");
    expect(header.hasAttribute("data-menu-open")).toBe(true);
    setActive(externalInput);

    fakeDocument.dispatch("keydown", { key: "Escape" });
    expect(header.hasAttribute("data-menu-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.focusCount).toBe(0);
    expect(fakeDocument.activeElement).toBe(externalInput);

    toggle.dispatch("click");
    setActive(navLink);
    fakeDocument.dispatch("keydown", { key: "Escape" });
    expect(header.hasAttribute("data-menu-open")).toBe(false);
    expect(toggle.focusCount).toBe(1);
    expect(fakeDocument.activeElement).toBe(toggle);
  });
});
