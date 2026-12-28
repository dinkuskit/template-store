import { expect, test } from "@playwright/test";

import { COMMERCE, CONTACT, openStore, shown } from "./store.js";

test.skip(({ isMobile }) => Boolean(isMobile), "HTTP forms, no browser");

// No health visit or timer tick: this checkout itself gives Commerce the payment account.
test("the first physical checkout after connecting accepts the cart shown, but not a changed shipping rate", async () => {
  const store = await openStore();
  try {
    const slug = "river-cup", title = "River cup";
    const { item: { id: entryId } } = await store.admin("POST", "/_emdash/api/content/products", { slug, data: { title } });
    const { catalogItemId } = await store.plugin(COMMERCE, "catalog", { op: "create", commandId: slug, entryId, name: title, sku: "CUP", fulfillment: "physical" });
    await store.plugin(COMMERCE, "catalog", { op: "prices", catalogItemId, regular: "30", sale: "", stockStatus: "in-stock" });
    await store.admin("POST", `/_emdash/api/content/products/${entryId}/publish`, {});
    const setting = async (prefix: string, action_id: string, values: Record<string, unknown>) => {
      const page = "/settings";
      const { blocks } = await store.plugin(COMMERCE, "admin", { page, type: "page_load" });
      const { block_id } = blocks.find((block: { block_id?: string }) => block.block_id?.startsWith(`${prefix}:`));
      await store.plugin(COMMERCE, "admin", { page, type: "form_submit", block_id, action_id, values });
    };
    const shipping = (amount: string) => setting("shipping-rate", "shipping.save", { name: "Ground", amount, freeOver: "" });
    await shipping("5.50");
    await setting("merchant-store-settings", "merchant-store-settings.save", { storeCountry: "US", shippingCountries: "US", requirePhoneNumber: false });

    const jar = new Map<string, string>();
    const post = (path: string, fields: Record<string, string>) => store.ask("POST", path, {
      jar, body: String(new URLSearchParams(fields)), headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const pay = (html: string) => post("/checkout", {
      ...shown(html), email: CONTACT.email, billingSame: "on", "delivery[name]": "Test Shopper", "delivery[line1]": "1 Main St",
      "delivery[city]": "Albany", "delivery[region]": "NY", "delivery[postalCode]": "12207", "delivery[country]": "US",
    });
    expect((await post("/cart/add", { id: catalogItemId, quantity: "1" })).status).toBe(303);
    await store.connectStripe();
    const first = await store.ask("GET", "/checkout", { jar });
    expect((await pay(first.text)).status).toBe(303);
    expect([...store.stripe.sessions.values()].map((session) => session.amount_total)).toEqual([3550]);

    jar.clear();
    expect((await post("/cart/add", { id: catalogItemId, quantity: "1" })).status).toBe(303);
    const second = await store.ask("GET", "/checkout", { jar });
    await shipping("7.00");
    const stopped = await pay(second.text);
    expect(stopped.status).toBe(422);
    expect(stopped.text).toContain("Your cart or a price changed");
    expect(store.stripe.sessions.size).toBe(1);
    expect((await pay(stopped.text)).status).toBe(303);
    expect([...store.stripe.sessions.values()].map((session) => session.amount_total)).toEqual([3550, 3700]);
    expect(store.elsewhere).toEqual([]);
  } finally {
    await store.close();
  }
});
