/**
 * The volume ladder in the browser. Each size is a plain link to its variant, so it works without script; with
 * script a click picks the matching option button instead, and the highlight follows whatever size is picked.
 */
export function hydrateVolumeLadder(root: Document = document): void {
  const ladder = root.querySelector<HTMLElement>("[data-volume-ladder]");
  if (!ladder) return;
  const option = ladder.dataset.volumeLadderOption ?? "";
  const tiers = [...ladder.querySelectorAll<HTMLAnchorElement>("[data-volume-tier]")];
  const choices = [...root.querySelectorAll<HTMLInputElement>("[data-variant-choice]")]
    .filter((input) => input.dataset.variantOption === option);
  if (!choices.length) return;
  const sync = (): void => {
    const picked = choices.find((input) => input.checked)?.value ?? null;
    for (const tier of tiers) {
      if (tier.dataset.volumeTierValue === picked) tier.setAttribute("aria-current", "true");
      else tier.removeAttribute("aria-current");
    }
  };
  for (const tier of tiers) {
    tier.addEventListener("click", (event) => {
      // A modified click still opens the size's own address in a new tab or window.
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const input = choices.find((choice) => choice.value === tier.dataset.volumeTierValue);
      if (!input) return;
      event.preventDefault();
      if (!input.checked) {
        input.checked = true;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
  }
  for (const input of choices) input.addEventListener("change", sync);
}
