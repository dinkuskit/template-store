import { onRequest as visitorStore } from "../../../apps/playground/src/store-middleware.js";
import { onRequest as merchantStore } from "../../../starter/src/middleware.js";

type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;

/** The playground's requests as its build runs them: the overlay's middleware, then the merchant's own. */
export const onRequest: Handler = (context, next) =>
  (visitorStore as unknown as Handler)(context, () => (merchantStore as unknown as Handler)(context, next));
