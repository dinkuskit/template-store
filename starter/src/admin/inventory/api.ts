import type { CatalogItem } from "@dinkuskit/inventory/admin-contract";
import type { FrozenHandoffPart } from "@dinkuskit/inventory/store-worker";
import type { APIRoute } from "astro";
import {
  INVENTORY_WORKBENCH_PATH,
  importStoreInventoryHandoff,
  lookupStoreAuthority,
  readInventoryPoolStub,
  resolveWorkerEnv,
  warmStoreInventoryAuthority,
} from "../../features/store-host/inventory.js";
import {
  adminPrincipalOf,
  requireInventoryAdmin,
  verifyInventoryAdminCsrf,
} from "./auth.js";

export const prerender = false;

const NO_STORE = Object.freeze({ "Cache-Control": "no-store" });

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyHandoffError(error: unknown): { status: number; code: string; message: string } {
  const text = errorMessage(error);
  if (text.includes("INVENTORY_ENGINE_UNBOUND")) {
    return {
      status: 503,
      code: "UNAVAILABLE",
      message: "Store Worker inventory Durable Object is not bound.",
    };
  }
  if (
    text.includes("ALREADY_ACTIVE_GENERATION") ||
    text.includes("HANDOFF_CONTENT_CONFLICT") ||
    text.includes("NONEMPTY_INVENTORY")
  ) {
    return {
      status: 409,
      code: "VERSION_CONFLICT",
      message: "Store Worker inventory is already populated or conflicts with the supplied handoff.",
    };
  }
  if (text.includes("INVALID_FULFILLMENT_LOCATION") || text.includes("INVALID_")) {
    return {
      status: 400,
      code: "VALIDATION",
      message: "The frozen handoff bundle failed validation against the Store Worker binding.",
    };
  }
  return {
    status: 400,
    code: "VALIDATION",
    message: "The frozen handoff bundle could not be imported.",
  };
}

function parseHandoffPayload(payload: unknown): readonly FrozenHandoffPart[] | null {
  if (Array.isArray(payload) && payload.length > 0) {
    return payload as readonly FrozenHandoffPart[];
  }
  if (
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as { parts?: unknown }).parts) &&
    (payload as { parts: unknown[] }).parts.length > 0
  ) {
    return (payload as { parts: readonly FrozenHandoffPart[] }).parts;
  }
  return null;
}

/**
 * Authenticated host API for the Store Worker `InventoryPool` Durable Object at `/_emdash/api/dinkus/inventory/[...path]`.
 * Enforces EmDash Administrator auth (`role >= 50`) on every request and strict CSRF checks on all mutations.
 */
export const ALL: APIRoute = async ({ request, locals, params, url }) => {
  const auth = requireInventoryAdmin(locals);
  if (!auth.ok) {
    return json({ code: auth.code, message: auth.message }, auth.status);
  }

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "POST") {
    return json({ code: "VALIDATION", message: "Method not allowed." }, 405);
  }

  if (method === "POST") {
    const csrf = verifyInventoryAdminCsrf(request, url);
    if (!csrf.ok) {
      return json({ code: csrf.code, message: csrf.message }, csrf.status);
    }
  }

  const runtimeEnv = resolveWorkerEnv(locals);
  const subpath = (params.path ?? "").replace(/^\/+/u, "");

  if (subpath === "status" && (method === "GET" || method === "HEAD")) {
    const stub = readInventoryPoolStub(runtimeEnv);
    const lookup = await lookupStoreAuthority(runtimeEnv);
    if (lookup.kind === "error") {
      return json({ ok: false, code: "UNAVAILABLE", message: "Store Worker inventory authority could not be verified." }, 503);
    }
    const receipt = lookup.kind === "active" ? lookup.receipt : null;
    await warmStoreInventoryAuthority(runtimeEnv).catch(() => null);
    return json({
      ok: true,
      bound: Boolean(stub),
      active: Boolean(stub && receipt),
      workbench: INVENTORY_WORKBENCH_PATH,
      binding: stub ? stub.binding : null,
      receipt,
    });
  }

  if (subpath === "handoff" && method === "POST") {
    const body = await request.json().catch(() => null);
    const parts = parseHandoffPayload(body);
    if (!parts) {
      return json({ code: "VALIDATION", message: "Expected a non-empty array of frozen handoff parts." }, 400);
    }
    try {
      const receipt = await importStoreInventoryHandoff(runtimeEnv, parts);
      return json({ ok: true, receipt }, 200);
    } catch (error) {
      const mapped = classifyHandoffError(error);
      return json({ code: mapped.code, message: mapped.message }, mapped.status);
    }
  }

  if (subpath.startsWith("v1/")) {
    const stub = readInventoryPoolStub(runtimeEnv);
    if (!stub) {
      return json({ code: "UNAVAILABLE", message: "Store Worker inventory Durable Object is not bound." }, 503);
    }
    const authorityLookup = await lookupStoreAuthority(runtimeEnv);
    if (authorityLookup.kind === "error") {
      return json({ code: "UNAVAILABLE", message: "Store Worker inventory authority could not be verified." }, 503);
    }
    if (authorityLookup.kind !== "active") {
      return json({ code: "UNAVAILABLE", message: "Store Worker inventory has not been activated via handoff import." }, 503);
    }
    const authority = authorityLookup.receipt;
    const forwardUrl = new URL(`/${subpath}${url.search}`, "https://inventory.internal");
    const contentType = request.headers.get("content-type");
    const forwardRequest = new Request(forwardUrl, {
      method,
      headers: contentType ? { "content-type": contentType } : {},
      body: method === "POST" ? await request.arrayBuffer() : undefined,
    });
    const catalog: readonly CatalogItem[] = [];
    try {
      const response = await stub.pool.admin(authority, forwardRequest, adminPrincipalOf(auth.user), catalog);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return json({ code: "UNAVAILABLE", message: "Store Worker inventory Durable Object is unavailable." }, 503);
    }
  }

  return json({ code: "NOT_FOUND", message: "Unknown inventory admin route." }, 404);
};
