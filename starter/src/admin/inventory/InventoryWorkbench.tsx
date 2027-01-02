import { Banner, Button, LayerCard, Text } from "@cloudflare/kumo";
import "@cloudflare/kumo/styles/standalone";
import { createHttpAdminClient } from "@dinkuskit/inventory/admin-contract";
import { InventoryAdminApp } from "@dinkuskit/inventory/admin-ui";
import "@dinkuskit/inventory/admin-ui/inventory-admin.css";
import { useMemo, useState, type SyntheticEvent } from "react";

export interface InventoryWorkbenchStatus {
  bound: boolean;
  active: boolean;
  receipt: {
    storeId: string;
    datasetId: string;
    bundleId: string;
    epoch: number;
    generation: number;
    delegatedAt: string;
    workbench: string;
  } | null;
}

export interface InventoryWorkbenchProps {
  apiPrefix: string;
  csrfToken: string;
  scope: string;
  initialStatus: InventoryWorkbenchStatus;
}

export function InventoryWorkbench({ apiPrefix, csrfToken, scope, initialStatus }: InventoryWorkbenchProps) {
  const [status, setStatus] = useState<InventoryWorkbenchStatus>(initialStatus);
  const [handoffJson, setHandoffJson] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [receiptCopied, setReceiptCopied] = useState(false);

  const receiptJson = useMemo(
    () => (status.receipt ? JSON.stringify(status.receipt, null, 2) : ""),
    [status.receipt],
  );

  async function copyReceipt() {
    if (!receiptJson) return;
    try {
      await navigator.clipboard.writeText(receiptJson);
      setReceiptCopied(true);
      setFeedback({ kind: "info", text: "Delegation receipt JSON copied to clipboard." });
    } catch {
      setFeedback({ kind: "error", text: "Clipboard copy was blocked; select and copy the JSON receipt below." });
    }
  }

  function downloadReceipt() {
    if (!receiptJson || !status.receipt) return;
    const blob = new Blob([`${receiptJson}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `delegation-receipt-${status.receipt.bundleId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const client = useMemo(
    () =>
      createHttpAdminClient((path, init) => {
        const headers = new Headers(init.headers);
        if ((init.method ?? "GET").toUpperCase() !== "GET") {
          headers.set("x-dinkus-inventory-csrf", csrfToken);
        }
        return fetch(`${apiPrefix}${path}`, {
          ...init,
          credentials: "same-origin",
          headers,
        });
      }),
    [apiPrefix, csrfToken],
  );

  async function submitHandoff(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setFeedback(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(handoffJson);
    } catch {
      setFeedback({ kind: "error", text: "Paste valid JSON containing all frozen handoff parts in order." });
      return;
    }
    const parts = Array.isArray(parsed) ? parsed : [parsed];
    setSubmitting(true);
    try {
      const response = await fetch(`${apiPrefix}/handoff`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "x-dinkus-inventory-csrf": csrfToken,
        },
        body: JSON.stringify({ parts }),
      });
      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        receipt?: InventoryWorkbenchStatus["receipt"];
        message?: string;
      } | null;
      if (!response.ok || !data?.ok || !data.receipt) {
        setFeedback({ kind: "error", text: data?.message ?? "Frozen handoff import failed." });
        return;
      }
      setStatus({ bound: true, active: true, receipt: data.receipt });
      setHandoffJson("");
      setFeedback({
        kind: "info",
        text: `Store Worker inventory activated at generation ${data.receipt.generation}. Return the delegation receipt to the Standalone Stock Tracker to finish handoff.`,
      });
    } catch {
      setFeedback({ kind: "error", text: "Could not reach the Store Worker inventory API." });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main style={{ maxWidth: "1200px", margin: "0 auto", padding: "24px", display: "grid", gap: "16px" }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
        <div>
          <Text as="h1" variant="heading2">Store Worker Inventory</Text>
          <Text variant="secondary">Checkout-managed stock ledger backed by the store SQLite Durable Object.</Text>
        </div>
        <a href="/_emdash/admin" style={{ fontSize: "14px" }}>Back to EmDash Admin</a>
      </header>

      {feedback && (
        <Banner variant={feedback.kind === "error" ? "error" : "default"}>
          {feedback.text}
        </Banner>
      )}

      {!status.bound ? (
        <Banner variant="error">
          Store Worker inventory Durable Object is not bound. Verify the INVENTORY_POOL SQLite Durable Object binding and
          INVENTORY_STORE configuration in wrangler.jsonc, then redeploy.
        </Banner>
      ) : !status.active ? (
        <LayerCard>
          <form onSubmit={submitHandoff} style={{ display: "grid", gap: "12px", padding: "16px" }}>
            <Text as="h2" variant="heading3">Activate Store Worker Inventory</Text>
            <Text variant="secondary">
              Paste the ordered JSON array of frozen handoff parts exported from the Standalone Stock Tracker to activate
              checkout-managed inventory in one atomic transaction.
            </Text>
            <textarea
              aria-label="Frozen handoff parts JSON"
              rows={10}
              value={handoffJson}
              onChange={(event) => setHandoffJson(event.target.value)}
              placeholder='[{ "kind": "handoff", "version": 1, ... }]'
              style={{ width: "100%", fontFamily: "monospace", padding: "12px", borderRadius: "6px" }}
            />
            <div>
              <Button type="submit" disabled={submitting || handoffJson.trim().length === 0}>
                {submitting ? "Importing handoff..." : "Import frozen handoff"}
              </Button>
            </div>
          </form>
        </LayerCard>
      ) : (
        <div style={{ display: "grid", gap: "16px" }}>
          {status.receipt && (
            <LayerCard>
              <div style={{ display: "grid", gap: "10px", padding: "16px" }} data-delegation-receipt-panel>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                  <div>
                    <Text as="h2" variant="heading3">Delegation Receipt (Generation {status.receipt.generation})</Text>
                    <Text variant="secondary">
                      Return this JSON receipt to the Standalone Stock Tracker to record delegation to this Store Worker.
                    </Text>
                  </div>
                  <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    <Button type="button" onClick={copyReceipt} data-copy-delegation-receipt>
                      {receiptCopied ? "Copied receipt JSON" : "Copy receipt JSON"}
                    </Button>
                    <Button type="button" onClick={downloadReceipt} data-download-delegation-receipt>
                      Download receipt JSON
                    </Button>
                  </div>
                </div>
                <pre
                  data-delegation-receipt
                  style={{
                    margin: 0,
                    padding: "12px",
                    borderRadius: "6px",
                    overflowX: "auto",
                    fontSize: "12px",
                    fontFamily: "monospace",
                  }}
                >
                  {receiptJson}
                </pre>
              </div>
            </LayerCard>
          )}
          <InventoryAdminApp client={client} scope={scope} />
        </div>
      )}
    </main>
  );
}
