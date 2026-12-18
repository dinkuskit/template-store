import { getSiteSettings } from "emdash";
import { STORE_TITLE } from "../store-shell/index.js";
import { canonicalUrl } from "../store-shell/structured-data.js";

/**
 * Characters XML 1.0 forbids even as character references: C0 controls other than
 * tab, line feed, and carriage return, plus U+FFFE, U+FFFF, and lone surrogates.
 */
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF\uD800-\uDFFF]/gu;

export interface GoogleMerchantChannelMetadata {
  readonly title: string;
  readonly link: string;
  readonly description: string;
}

export interface ResolveGoogleMerchantChannelInput {
  readonly request: Pick<Request, "url">;
  readonly site?: URL | null;
  readonly siteSettings?: unknown;
}

export interface GoogleMerchantChannelContext {
  readonly request: Pick<Request, "url">;
  readonly site?: URL | null;
  readonly runtime?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeXmlText(value: unknown): string {
  return typeof value === "string" ? value.replace(NOT_XML, "").trim() : "";
}

function normalizePublicHttpUrl(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new TypeError("Google Merchant RSS channel link must use http: or https:");
  }
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

/** Resolve public RSS 2.0 `<channel>` metadata independently of catalog item rows. */
export function resolveGoogleMerchantChannelMetadata({
  request,
  site,
  siteSettings,
}: ResolveGoogleMerchantChannelInput): GoogleMerchantChannelMetadata {
  const settings = isRecord(siteSettings) ? siteSettings : null;
  const title = sanitizeXmlText(settings?.title) || STORE_TITLE;
  const link = normalizePublicHttpUrl(canonicalUrl("/", site, request.url));
  const description =
    sanitizeXmlText(settings?.tagline) ||
    sanitizeXmlText(settings?.description) ||
    `${title} product catalog feed`;

  return {
    title,
    link,
    description,
  };
}

/** Read EmDash site settings with safe fallbacks for the Google Merchant `<channel>`. */
export async function readInstalledGoogleMerchantChannel(
  context: GoogleMerchantChannelContext,
): Promise<GoogleMerchantChannelMetadata> {
  let siteSettings: unknown = null;
  try {
    siteSettings = await getSiteSettings();
  } catch {
    siteSettings = null;
  }
  return resolveGoogleMerchantChannelMetadata({
    request: context.request,
    site: context.site,
    siteSettings,
  });
}
