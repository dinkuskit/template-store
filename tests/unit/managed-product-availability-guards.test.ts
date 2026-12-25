import { beforeEach, describe, expect, it, vi } from "vitest";

const attempts = vi.hoisted(() => ({ count: 0, failOnce: false }));

vi.mock("@dinkuskit/commerce", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dinkuskit/commerce")>();
  return {
    ...actual,
    createStoreInventoryConfiguration: async (
      ...args: Parameters<typeof actual.createStoreInventoryConfiguration>
    ) => {
      attempts.count += 1;
      if (attempts.failOnce) {
        attempts.failOnce = false;
        throw new Error("transient configuration failure");
      }
      return actual.createStoreInventoryConfiguration(...args);
    },
  };
});

import {
  createManagedProductAvailabilityRuntime,
  MAX_RETAINED_PROOF_ADJUSTMENTS,
} from "../../apps/proof/src/features/managed-product-availability/runtime.js";
import type { StockProofAdjustment } from "../../apps/proof/src/features/managed-product-availability/types.js";

describe("managed product availability guards", () => {
  beforeEach(() => {
    attempts.count = 0;
    attempts.failOnce = false;
  });

  it("retries bootstrap after the cached bootstrap promise was rejected", async () => {
    attempts.failOnce = true;
    const runtime = createManagedProductAvailabilityRuntime();
    await expect(runtime.read()).rejects.toThrow(/transient configuration failure/);
    const recovered = await runtime.read();
    expect(recovered.inventory.available).toBe("8");
    expect(attempts.count).toBe(2);
  });

  it("snapshots a queued adjustment before the caller can change it", async () => {
    const runtime = createManagedProductAvailabilityRuntime();
    await runtime.read();
    const input: { -readonly [Key in keyof StockProofAdjustment]: StockProofAdjustment[Key] } = {
      commandId: "unit-snapshot",
      delta: "-3",
      reason: "proof-change",
    };
    const pending = runtime.adjust(input);
    input.commandId = "unit-snapshot-mutated";
    input.delta = "3";
    input.reason = "proof-restore";
    await expect(pending).resolves.toMatchObject({ inventory: { available: "5", version: "2" } });
    await expect(runtime.adjust({
      commandId: "unit-snapshot",
      delta: "-3",
      reason: "proof-change",
    })).resolves.toMatchObject({ inventory: { available: "5", version: "2" } });
    await expect(runtime.adjust({
      commandId: "unit-snapshot",
      delta: "3",
      reason: "proof-restore",
    })).rejects.toMatchObject({ code: "PROOF_INPUT_INVALID" });
  });

  it("drops proof adjustments outside the retained replay window without applying them again", async () => {
    const runtime = createManagedProductAvailabilityRuntime();
    await runtime.read();
    const retained = MAX_RETAINED_PROOF_ADJUSTMENTS;
    for (let index = 0; index < retained + 1; index += 1) {
      const restore = index % 2 === 1;
      await runtime.adjust({
        commandId: `unit-window-${index}`,
        delta: restore ? "3" : "-3",
        reason: restore ? "proof-restore" : "proof-change",
      });
    }
    const before = await runtime.read();
    await expect(runtime.adjust({
      commandId: "unit-window-0",
      delta: "-3",
      reason: "proof-change",
    })).rejects.toMatchObject({ code: "STOCK_ADJUSTMENT_REJECTED" });
    const after = await runtime.read();
    expect(after.inventory.available).toBe(before.inventory.available);
    expect(after.inventory.version).toBe(before.inventory.version);
    await expect(runtime.adjust({
      commandId: `unit-window-${retained}`,
      delta: "-3",
      reason: "proof-change",
    })).resolves.toMatchObject({ inventory: { version: after.inventory.version } });
  });
});
