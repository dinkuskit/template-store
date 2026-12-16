/**
 * A link the merchant typed into product content or store settings. Only a same-store path, an https address
 * or (when asked for) a mailto address becomes a link; everything else is dropped, so typed script or data
 * addresses never reach an href.
 */
const MAX_LINK_LENGTH = 2048;
const UNSAFE_LINK_CHARACTER = /[\u0000- \u007f"'<>\\`]/u;
const MAILTO = /^mailto:[^@\s?]+@[^@\s?]+(?:\?[^\s]*)?$/iu;

export function safeStoreLink(value: unknown, options: Readonly<{ mailto?: boolean }> = {}): string | null {
  if (typeof value !== "string") return null;
  const link = value.trim();
  if (!link || link.length > MAX_LINK_LENGTH || UNSAFE_LINK_CHARACTER.test(link)) return null;
  if (link.startsWith("/")) return link.startsWith("//") ? null : link;
  if (options.mailto === true && MAILTO.test(link)) return link;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** True when the link's path names a PDF file, so the link can say so before it is opened. */
export function isPdfLink(href: string): boolean {
  try {
    return new URL(href, "https://store.invalid").pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return false;
  }
}
