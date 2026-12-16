import { variantPickerView, type VariantPickerMember } from "../store-shell/variant-picker.js";
import { coaEntryIndexFor } from "./coa.js";

/**
 * The certificate of analysis in the browser: when the shopper picks another variant, show the lot written for
 * it. The server already drew every lot and marked the one for the first selection, so nothing here is needed
 * without script; a product without variants never changes.
 */
export function hydrateCoaBadge(root: Document = document): void {
  const badge = root.querySelector<HTMLElement>("[data-coa-badge]");
  const choices = [...root.querySelectorAll<HTMLInputElement>("[data-variant-choice]")];
  if (!badge || !choices.length) return;
  const records = [...badge.querySelectorAll<HTMLElement>("[data-coa-record]")];
  const entries = records.map((element) => ({
    memberIds: (element.dataset.coaMembers ?? "").split(" ").filter(Boolean),
  }));
  let members: VariantPickerMember[] = [];
  try {
    const parsed: unknown = JSON.parse(root.querySelector("[data-variant-members]")?.textContent ?? "[]");
    if (Array.isArray(parsed)) members = parsed as VariantPickerMember[];
  } catch {
    return;
  }
  const sync = (): void => {
    const picked = Object.fromEntries(
      choices.filter((input) => input.checked).map((input) => [input.dataset.variantOption ?? "", input.value]),
    );
    const shown = coaEntryIndexFor(entries, variantPickerView(members, picked).member?.id ?? null);
    records.forEach((element, index) => { element.hidden = index !== shown; });
    badge.hidden = shown < 0;
  };
  for (const input of choices) input.addEventListener("change", sync);
}
