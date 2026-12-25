import { defineMiddleware } from "astro:middleware";
import { provideDemonstrations } from "../../../starter/src/features/store-shell/index.js";
import { PROOF_DEMONSTRATIONS_PATH, readProofDemonstrations } from "./demonstrations.js";

provideDemonstrations({ path: PROOF_DEMONSTRATIONS_PATH, read: readProofDemonstrations });

/** The store asks for its demonstrations when it needs them; there is nothing to do per request. */
export const onRequest = defineMiddleware((_context, next) => next());
