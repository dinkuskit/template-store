import type { PortableTextBlock } from "emdash";

/** Empty paragraphs, headings and list items do not make a policy body. */
export function hasPolicyBody(content: readonly PortableTextBlock[]): boolean {
  return content.some((block) => {
    if (!block || typeof block._type !== "string") return false;
    // Leave media and custom blocks to their existing Portable Text renderers.
    if (block._type !== "block") return true;
    return Array.isArray(block.children) && block.children.some((child: unknown) => {
      if (!child || typeof child !== "object" || !("_type" in child)) return false;
      if (child._type !== "span") return typeof child._type === "string";
      return "text" in child && typeof child.text === "string" && child.text.trim().length > 0;
    });
  });
}
