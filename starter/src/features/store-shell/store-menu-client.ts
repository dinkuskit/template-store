// StoreHeader starts the phone toggle before first paint. No JS: all links stacked.
const DESKTOP = "(min-width: 48rem)";

export function hydrateStoreMenu(root: ParentNode = document): void {
  const desktop = window.matchMedia(DESKTOP);
  for (const header of root.querySelectorAll<HTMLElement>("[data-store-header]")) {
    if (header.dataset.menuReady) continue;
    header.dataset.menuReady = "true";
    const toggle = header.querySelector<HTMLButtonElement>("[data-store-menu-toggle]");
    const nav = header.querySelector<HTMLElement>("[data-store-main-nav]");
    const parents = [...header.querySelectorAll<HTMLElement>("[data-store-menu-parent]")];
    // A chevron click pins a hovered dropdown.
    const hovered = new Set<HTMLElement>();

    const setParent = (parent: HTMLElement, open: boolean) => {
      parent.toggleAttribute("data-open", open);
      parent.querySelector("[data-store-menu-expand]")?.setAttribute("aria-expanded", String(open));
      if (!open) hovered.delete(parent);
    };
    const closeParents = (except?: HTMLElement) => {
      for (const parent of parents) if (parent !== except) setParent(parent, false);
    };
    const setMenu = (open: boolean) => {
      header.toggleAttribute("data-menu-open", open);
      toggle?.setAttribute("aria-expanded", String(open));
      if (!open) closeParents();
    };

    if (toggle) {
      toggle.onclick = null;
      toggle.hidden = false;
      // Keep early links visible, including the one holding focus.
      if (toggle.getAttribute("aria-expanded") === "true") {
        setMenu(true);
        if (!desktop.matches) for (const parent of parents) setParent(parent, true);
      }
      toggle.addEventListener("click", () => setMenu(!header.hasAttribute("data-menu-open")));
    }
    for (const parent of parents) {
      parent.querySelector("[data-store-menu-expand]")?.addEventListener("click", () => {
        if (hovered.has(parent)) {
          hovered.delete(parent);
          return;
        }
        const open = !parent.hasAttribute("data-open");
        closeParents(parent);
        setParent(parent, open);
      });
      parent.addEventListener("pointerenter", (event) => {
        if (event.pointerType !== "mouse" || !desktop.matches || parent.hasAttribute("data-open")) return;
        closeParents(parent);
        setParent(parent, true);
        hovered.add(parent);
      });
      parent.addEventListener("pointerleave", (event) => {
        if (event.pointerType === "mouse" && hovered.has(parent)) setParent(parent, false);
      });
      parent.addEventListener("focusout", (event) => {
        if (desktop.matches && !(event.relatedTarget instanceof Node && parent.contains(event.relatedTarget))) {
          setParent(parent, false);
        }
      });
    }
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !header.isConnected) return;
      const active = document.activeElement;
      const openParents = parents.filter((parent) => parent.hasAttribute("data-open"));
      if (openParents.length > 0) {
        const focusedParent = active instanceof Node ? openParents.find((parent) => parent.contains(active)) : undefined;
        closeParents();
        focusedParent?.querySelector<HTMLElement>("[data-store-menu-expand]")?.focus();
      } else if (header.hasAttribute("data-menu-open")) {
        const focusInMenu = active instanceof Node && (Boolean(nav?.contains(active)) || active === toggle);
        setMenu(false);
        if (focusInMenu) toggle?.focus();
      }
    });
    document.addEventListener("click", (event) => {
      if (!header.isConnected) return;
      if (event.target instanceof Node && !header.contains(event.target)) closeParents();
    });
  }
}
