import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { discoverSpecs, getShardFilters, planShards } from "./e2e-shards.mjs";
import { planE2EServers } from "./lib/e2e-server-plan.mjs";
import { OFFLINE_E2E_ARTIFACT_ROOTS } from "./lib/offline-e2e-environment.mjs";

export function browserLanes(projectArgs = []) {
  const plan = planShards(discoverSpecs(), { shards: 2 });
  const { proof } = planE2EServers(projectArgs);
  return plan.shards
    // A shipping-only selection has no tests in the other lane.
    .filter((bucket) => proof || bucket.needsShippingServer)
    .map(({ shard }) => {
      const port = 28650 + 10 * (shard - 1);
      const suffix = `-lane-${shard}`;
      return {
        env: {
          DINKUS_E2E_PORT: String(port),
          DINKUS_SHIPPING_E2E_PORT: String(port + 1),
          DINKUS_BUILT_FALLBACK_PREP_PORT: String(port + 2),
          DINKUS_BUILT_FALLBACK_PORT: String(port + 3),
          DINKUS_E2E_ARTIFACT_DIR: OFFLINE_E2E_ARTIFACT_ROOTS.proof + suffix,
          DINKUS_SHIPPING_E2E_ARTIFACT_DIR: OFFLINE_E2E_ARTIFACT_ROOTS.shipping + suffix,
          DINKUS_BUILT_FALLBACK_DIR: `.artifacts/built-unknown-fallback${suffix}`,
        },
        args: [...projectArgs, `--output=test-results/playwright${suffix}`, ...getShardFilters(plan, shard)],
      };
    });
}

async function runLanes() {
  const cli = fileURLToPath(import.meta.resolve("@playwright/test/cli"));
  const children = new Set();
  let interrupted = false;

  function signalGroups(signal) {
    for (const child of children) {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }

  function stop() {
    if (interrupted) return;
    interrupted = true;
    // Playwright handles SIGINT by tearing down its own webServer groups.
    signalGroups("SIGINT");
    setTimeout(() => signalGroups("SIGKILL"), 15_000).unref();
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("exit", () => signalGroups("SIGKILL"));

  const runs = browserLanes(process.argv.slice(2)).map(({ args, env }) => {
    const child = spawn(process.execPath, [cli, "test", ...args], {
      detached: true,
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    children.add(child);
    return new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        children.delete(child);
        resolve(code);
      });
    });
  });
  const codes = await Promise.all(runs);
  return interrupted || codes.some((code) => code !== 0) ? 1 : 0;
}

if (import.meta.main) process.exitCode = await runLanes();
