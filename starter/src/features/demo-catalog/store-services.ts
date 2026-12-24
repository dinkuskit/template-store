import { storeServices } from "../store-host/services.js";
import { demoPlaceholderImage } from "./demo-products.js";

/** The proof profile's demo catalog (`pnpm dev:fresh`): a merchant's store, with art for the demo's products. */
export function provideDemoCatalog(locals: object): void {
  storeServices.provide(locals, { demoPlaceholderImage });
}
