export { postAdd as POST } from "../../features/guest-cart/cart-routes.js";
export const prerender = false;

export function GET() {
  return new Response(null, { status: 302, headers: { Location: "/cart" } });
}
export const HEAD = GET;
