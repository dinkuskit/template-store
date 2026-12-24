import type { GoogleMerchantFeedOptions } from "@dinkuskit/commerce/features/feeds";
import { getSiteSettings } from "emdash";
import { resolveStoreBrandTitle } from "../store-shell/index.js";
import { canonicalUrl } from "../store-shell/structured-data.js";
import type { CommerceFeedContext } from "./index.js";

/** Characters XML 1.0 cannot hold even as a reference; Commerce refuses a channel title or description with one. */
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿\uD800-\uDFFF]/gu;

function xmlText(value: string | undefined): string {
  return value?.replace(NOT_XML, "").trim() ?? "";
}

/** The storefront home page, on the same origin as the feed's product links. */
function storefrontUrl({ site, request }: Pick<CommerceFeedContext, "site" | "request">): string {
  const url = new URL(canonicalUrl("/", site, request.url));
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("The Google Merchant feed needs an HTTP(S) storefront URL");
  }
  url.username = "";
  url.password = "";
  return url.href;
}

/** The store facts RSS 2.0 requires in `<channel>`, from the public site title and tagline, never from products. */
export async function readGoogleMerchantChannel(
  context: Pick<CommerceFeedContext, "site" | "request">,
): Promise<GoogleMerchantFeedOptions["channel"]> {
  const settings = await getSiteSettings().catch(() => null);
  const title = resolveStoreBrandTitle({ title: xmlText(settings?.title) });
  return {
    title,
    link: storefrontUrl(context),
    description: xmlText(settings?.tagline) || `Products from ${title}`,
  };
}
