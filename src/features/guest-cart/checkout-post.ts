import { COUPONS_OFF, checkCoupons, type CouponBox } from "../coupons/checkout.js";
import { readCouponForm } from "../coupons/index.js";
import {
  REVIEWED_CART_CHANGED_MESSAGE,
  readReviewedToken,
  reviewedCartStale,
} from "./reviewed-cart.js";
import {
  readBoundedForm,
  readContactForm,
  sameStoreRequest,
  startServerCheckout,
  type ContactFieldError,
  type ContactFormValues,
  type ServerCartContext,
} from "./server-cart.js";
import { loadServerCartPage, openPaymentUrl, type ServerCartPage } from "./server-view.js";

export type CheckoutPostResult =
  | Readonly<{ redirect: string }>
  | Readonly<{
      redirect: null;
      status: number;
      page: ServerCartPage;
      values: ContactFormValues | null;
      error: ContactFieldError | Readonly<{ field: null; message: string }> | null;
      coupons: CouponBox;
      couponDraft: string;
    }>;

/**
 * Handles POST /checkout: validates contact, coupon intent, and the reviewed-cart
 * stamp both before calling Commerce and atomically at Commerce freeze via
 * `reviewToken`. Returns either a 303 redirect target or the updated page state.
 */
export async function handleCheckoutPost(
  cartContext: ServerCartContext,
  initialPage: ServerCartPage,
  admitted: boolean,
  initialCoupons: CouponBox,
): Promise<CheckoutPostResult> {
  let page = initialPage;
  let coupons = initialCoupons;
  let values: ContactFormValues | null = null;
  let error: ContactFieldError | { field: null; message: string } | null = null;
  let couponDraft = "";

  // Contact, delivery and billing fit well under 16 KB; a longer body is never parsed.
  const form = sameStoreRequest(cartContext) ? await readBoundedForm(cartContext.request, 16 * 1024) : null;
  const typed = form && coupons.on ? readCouponForm(form) : null;
  const read = form ? readContactForm(form, page.view.needsDelivery) : null;
  if (form && typed?.applying) {
    // Remove carries a draft forward without sending it to Coupons. Apply checks the typed code.
    couponDraft = typed.draft;
    const email = read?.values.email ?? "";
    coupons = (await checkCoupons(cartContext, page, typed.codes, /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : undefined, false)).box;
    values = read?.values ?? null;
  } else if (!read) {
    error = { field: null, message: "Checkout could not start. Try again." };
  } else if (read.error) {
    values = read.values;
    error = read.error;
  } else if (!admitted || !page.view.checkoutEnabled) {
    values = read.values;
    error = { field: null, message: page.view.checkoutReason };
  } else {
    const submittedToken = readReviewedToken(form);
    if (submittedToken === null || reviewedCartStale(submittedToken, page.reviewToken)) {
      // The cart changed since this form was rendered (another tab, an agent), or the form
      // lacked a valid review stamp: never place the order unreviewed. Redraw the current cart
      // with its fresh stamp and the contact details they typed (#287).
      values = read.values;
      error = { field: null, message: REVIEWED_CART_CHANGED_MESSAGE };
      page = await loadServerCartPage(cartContext, admitted);
    } else {
      // Each code is checked again and holds a use for this cart; a code refused now stops here, so the shopper sees why.
      const checked = typed ? await checkCoupons(cartContext, page, typed.codes, read.contact.email, true) : null;
      if (checked) coupons = checked.box;
      const started = checked && !checked.ok
        ? null
        : await startServerCheckout(
            cartContext,
            read.contact,
            read.news,
            checked?.answer ? [checked.answer] : [],
            submittedToken,
          );
      if (!started) {
        values = read.values;
        error = { field: null, message: coupons.message ?? "Check your discount codes, then continue." };
      } else {
        if (started.ok && started.checkout.state === "paid") return { redirect: "/checkout/success" };
        const payment = started.ok ? openPaymentUrl(started) : null;
        if (payment) return { redirect: payment };
        values = read.values;
        const mismatch = !started.ok && started.error.code === "REVIEWED_CART_MISMATCH";
        error = {
          field: null,
          message: started.ok
            ? "Checkout could not start. Try again."
            : mismatch
              ? REVIEWED_CART_CHANGED_MESSAGE
              : started.error.message,
        };
        page = await loadServerCartPage(cartContext, admitted);
        if (mismatch) {
          coupons = page.view.empty || page.paymentHeld
            ? COUPONS_OFF
            : coupons.on
              ? { ...COUPONS_OFF, on: true }
              : coupons;
        }
      }
    }
  }
  // Pay stopped before Coupons was asked (a contact field, or checkout closed), or Commerce
  // refused with REVIEWED_CART_MISMATCH after a concurrent edit: keep the codes and redraw what
  // they take off against the current cart, holding nothing, so the next Pay still carries them.
  if (typed && !typed.applying && typed.codes.length && coupons.on && !coupons.results.length && !coupons.message && !page.view.empty && !page.paymentHeld) {
    const email = read?.values.email ?? "";
    coupons = (await checkCoupons(cartContext, page, typed.codes, /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : undefined, false)).box;
  }
  return {
    redirect: null,
    status: typed?.applying ? 200 : 422,
    page,
    values,
    error,
    coupons,
    couponDraft,
  };
}
