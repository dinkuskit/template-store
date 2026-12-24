import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type ColorMode = "light" | "dark";
type PresetName = "aizome" | "forest" | "cobalt";
type TokenPair = Readonly<Record<ColorMode, string>>;
type TokenMap = Record<string, TokenPair>;

const PRESETS: readonly PresetName[] = ["aizome", "forest", "cobalt"];
const MODES: readonly ColorMode[] = ["light", "dark"];
const TEXT_MIN_CONTRAST = 4.5;
const UI_MIN_CONTRAST = 3.0;

function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(hex.trim());
  if (!match) {
    throw new Error(`Expected 6-digit hex color, received: ${hex}`);
  }
  const channels = match.slice(1).map((pair) => {
    const normalized = Number.parseInt(pair, 16) / 255;
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseTokenDeclarations(blockBody: string): TokenMap {
  const tokens: TokenMap = {};
  for (const line of blockBody.split("\n")) {
    const lightDarkMatch = /(--[a-z0-9-]+)\s*:\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)\s*;/iu.exec(
      line,
    );
    if (lightDarkMatch) {
      tokens[lightDarkMatch[1]!] = {
        light: lightDarkMatch[2]!.toLowerCase(),
        dark: lightDarkMatch[3]!.toLowerCase(),
      };
      continue;
    }
    const singleHexMatch = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-f]{6})\s*;/iu.exec(line);
    if (singleHexMatch) {
      const hex = singleHexMatch[2]!.toLowerCase();
      tokens[singleHexMatch[1]!] = { light: hex, dark: hex };
    }
  }
  return tokens;
}

function parsePresetTokens(tokensCss: string): Record<PresetName, TokenMap> {
  const rootMatch = /:root\s*\{([\s\S]*?)\n\s*\}/u.exec(tokensCss);
  const aizomeMatch = /:root,\s*:root\[data-preset="aizome"\]\s*\{([\s\S]*?)\n\s*\}/u.exec(
    tokensCss,
  );
  const forestMatch = /:root\[data-preset="forest"\]\s*\{([\s\S]*?)\n\s*\}/u.exec(tokensCss);
  const cobaltMatch = /:root\[data-preset="cobalt"\]\s*\{([\s\S]*?)\n\s*\}/u.exec(tokensCss);

  expect(rootMatch, "missing :root block in starter/src/styles/tokens.css").not.toBeNull();
  expect(aizomeMatch, "missing aizome preset block in starter/src/styles/tokens.css").not.toBeNull();
  expect(forestMatch, "missing forest preset block in starter/src/styles/tokens.css").not.toBeNull();
  expect(cobaltMatch, "missing cobalt preset block in starter/src/styles/tokens.css").not.toBeNull();

  const baseRoot = parseTokenDeclarations(rootMatch![1]!);
  const aizome = { ...baseRoot, ...parseTokenDeclarations(aizomeMatch![1]!) };
  const forest = { ...aizome, ...parseTokenDeclarations(forestMatch![1]!) };
  const cobalt = { ...aizome, ...parseTokenDeclarations(cobaltMatch![1]!) };

  return { aizome, forest, cobalt };
}

function requireToken(tokens: TokenMap, name: string, mode: ColorMode): string {
  const entry = tokens[name];
  expect(entry, `missing token ${name}`).toBeDefined();
  return entry![mode];
}

describe("Storefront WCAG 2.2 AA contrast tokens and focus/border rules", () => {
  const tokensCss = readFileSync(resolve("starter/src/styles/tokens.css"), "utf8");
  const presets = parsePresetTokens(tokensCss);

  it("distinguishes passing and failing WCAG 2.2 contrast ratios", () => {
    expect(contrastRatio("#334155", "#141e30")).toBeLessThan(UI_MIN_CONTRAST);
    expect(contrastRatio("#d1492f", "#f4f1ea")).toBeLessThan(TEXT_MIN_CONTRAST);
    expect(contrastRatio("#215cc8", "#101827")).toBeLessThan(UI_MIN_CONTRAST);
    expect(contrastRatio("#101827", "#f4f1ea")).toBeGreaterThanOrEqual(TEXT_MIN_CONTRAST);
  });

  it("clears WCAG AA 4.5:1 text contrast across all 3 Stitch presets in both light and dark modes", () => {
    const textPairs: readonly (readonly [string, string])[] = [
      ["--store-ink", "--store-bg"],
      ["--store-ink", "--store-surface"],
      ["--store-ink", "--store-surface-subtle"],
      ["--store-muted", "--store-bg"],
      ["--store-muted", "--store-surface"],
      ["--store-muted", "--store-surface-subtle"],
      ["--store-accent", "--store-bg"],
      ["--store-accent", "--store-surface"],
      ["--store-accent", "--store-surface-subtle"],
      ["--store-accent-ink", "--store-accent"],
      ["--dinkus-action-color", "--dinkus-action-background"],
      ["--store-stock-ink", "--store-stock"],
      ["--store-alert-ink", "--store-alert"],
      ["--store-alert-ink", "--store-surface"],
      ["--store-backorder-ink", "--store-backorder"],
      ["--store-vault-ink", "--store-vault-bg"],
      ["--store-vault-ink", "--store-vault-surface"],
      ["--store-vault-muted", "--store-vault-bg"],
      ["--store-vault-muted", "--store-vault-surface"],
    ];

    for (const preset of PRESETS) {
      const tokens = presets[preset];
      for (const mode of MODES) {
        for (const [fgToken, bgToken] of textPairs) {
          const fg = requireToken(tokens, fgToken, mode);
          const bg = requireToken(tokens, bgToken, mode);
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${preset}/${mode} ${fgToken} (${fg}) on ${bgToken} (${bg}) = ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(TEXT_MIN_CONTRAST);
        }
      }
    }
  });

  it("clears WCAG AA 3.0:1 non-text contrast for focus rings and control borders across all 3 presets in light and dark modes", () => {
    const uiPairs: readonly (readonly [string, string])[] = [
      ["--store-focus-ring", "--store-bg"],
      ["--store-focus-ring", "--store-surface"],
      ["--store-focus-ring", "--store-surface-subtle"],
      ["--store-vault-focus-ring", "--store-vault-bg"],
      ["--store-vault-focus-ring", "--store-vault-surface"],
      ["--store-ink-border", "--store-bg"],
      ["--store-ink-border", "--store-surface"],
      ["--store-ink-border", "--store-surface-subtle"],
      ["--store-vault-muted", "--store-vault-bg"],
      ["--store-vault-muted", "--store-vault-surface"],
    ];

    for (const preset of PRESETS) {
      const tokens = presets[preset];
      for (const mode of MODES) {
        for (const [uiToken, bgToken] of uiPairs) {
          const fg = requireToken(tokens, uiToken, mode);
          const bg = requireToken(tokens, bgToken, mode);
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${preset}/${mode} ${uiToken} (${fg}) on ${bgToken} (${bg}) = ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(UI_MIN_CONTRAST);
        }
      }
    }
  });

  it("wires accessible focus rings, error surfaces, and interactive control borders in global.css and storefront controls", () => {
    const globalCss = readFileSync(resolve("starter/src/features/store-shell/global.css"), "utf8");
    expect(globalCss).toMatch(/:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--store-focus-ring\);/u);
    expect(globalCss).toContain(".store-header__search-pill :focus-visible");
    expect(globalCss).toContain(".store-footer :focus-visible");
    expect(globalCss).toContain("outline: 3px solid var(--store-vault-focus-ring);");
    expect(globalCss).toMatch(
      /\.store-error\s*\{[^}]*background:\s*var\(--store-alert\);[^}]*color:\s*var\(--store-alert-ink\);/u,
    );

    // No hardcoded light-only #215cc8 focus/target outlines in storefront components
    for (const file of [
      "starter/src/features/guest-cart/GuestCart.astro",
      "apps/proof/src/features/managed-product-availability/ManagedProductAvailability.astro",
      "apps/proof/src/features/unmanaged-product-sellability/UnmanagedProductSellability.astro",
    ]) {
      const source = readFileSync(resolve(file), "utf8");
      expect(source, file).not.toContain("#215cc8");
      expect(source, file).toContain("var(--store-focus-ring)");
    }

    // Interactive form/button borders use the high-contrast control border token rather than subtle dividers
    const addToCart = readFileSync(resolve("starter/src/features/guest-cart/AddToCart.astro"), "utf8");
    expect(addToCart).toMatch(/\.guest-cart-add__stepper\{[^}]*border:1\.5px solid var\(--store-ink-border\)/u);
    expect(addToCart).toMatch(/\.guest-cart-add__stepper input\{[^}]*border-inline:1\.5px solid var\(--store-ink-border\)/u);

    const guestCart = readFileSync(resolve("starter/src/features/guest-cart/GuestCart.astro"), "utf8");
    expect(guestCart).toMatch(/\[data-guest-cart-qty\]\{[^}]*border:1\.5px solid var\(--store-ink-border\)/u);
    expect(guestCart).toMatch(/\[data-guest-cart-line\] button\{[^}]*border:1\.5px solid var\(--store-ink-border\)/u);

    const guestCheckout = readFileSync(
      resolve("starter/src/features/guest-cart/GuestCheckout.astro"),
      "utf8",
    );
    expect(guestCheckout).toContain(
      ".guest-checkout-vault :focus-visible{outline:3px solid var(--store-vault-focus-ring);",
    );
    expect(guestCheckout).toMatch(
      /\.guest-checkout :global\(\[data-guest-cart-qty\]\)\{[^}]*border:1\.5px solid var\(--store-ink-border\)/u,
    );
    expect(guestCheckout).toMatch(
      /\.guest-checkout :global\(\[data-guest-cart-remove\]\)\{[^}]*border:1\.5px solid var\(--store-ink-border\)/u,
    );

    const vaultBorderMatch = /\.guest-cart-contact input,\.guest-cart-contact select\{[^}]*border:1\.5px solid (#[0-9a-f]{6})/iu.exec(
      guestCheckout,
    );
    expect(vaultBorderMatch, "missing dark-vault contact input border").not.toBeNull();
    const vaultControlBorder = vaultBorderMatch![1]!;
    for (const vaultBg of ["#11192a", "#0b111e", "#1e293b"]) {
      expect(
        contrastRatio(vaultControlBorder, vaultBg),
        `vault border ${vaultControlBorder} on ${vaultBg}`,
      ).toBeGreaterThanOrEqual(UI_MIN_CONTRAST);
    }

    for (const file of [
      "starter/src/features/order-lookup/OrderLookup.astro",
      "starter/src/features/review-form/ReviewForm.astro",
    ]) {
      const source = readFileSync(resolve(file), "utf8");
      expect(source, file).toContain("border:1.5px solid var(--store-ink-border)");
      expect(source, file).toContain("color:var(--store-ink)");
    }

    for (const policyPage of ["starter/src/pages/shipping.astro", "starter/src/pages/returns.astro"]) {
      const source = readFileSync(resolve(policyPage), "utf8");
      expect(source, policyPage).toContain(
        ".policy-rail a:focus-visible{outline:3px solid var(--store-vault-focus-ring);",
      );
    }
  });
});
