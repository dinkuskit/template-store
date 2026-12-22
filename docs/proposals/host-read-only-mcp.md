# Narrow WHAT — read-only MCP in the store Worker

**Draft · Frozen pending Path B.** This is a proposal for GrillTrack review.
It records no decision, implementation approval or claim of client support.

## Admission gates

Keep all MCP implementation and trials frozen until the Path B owner records
evidence for **all three** conditions on the candidate store build.

1. A checkout network trace shows zero requests to dinkuskit.com or its subdomains.
2. Elapsed time from starting store creation to a working deployment is strictly
   under five minutes.
3. A real Stripe purchase succeeds and its refund completes. A simulated payment
   cannot satisfy this gate.

Missing evidence keeps the freeze in place. Passing permits reconsideration.
It grants no authority to transact, deploy or release.

## Goal and boundary

Can an operator answer a recurring catalog or order question more reliably or
with fewer manual steps than with existing feeds? Test that question with
exactly four Model Context Protocol (MCP) tools in the store's
`@dinkuskit/host` Worker (`packages/host`).

| Proposed tool | Allowed operation |
| --- | --- |
| Catalog list | Read one bounded page of catalog entries |
| Catalog show | Read one catalog entry by its Commerce identifier |
| Orders list | Read one bounded page of minimal order summaries |
| Orders show | Read one order's operational status by its Commerce identifier |

Each tool wraps an existing Commerce read route. Commerce owns identity,
visibility, pagination and state. No direct storage access, replica, derived
status or caller-selected route. The [storefront catalog](../implementation/commerce-catalog.md)
and [buyer lookup](../../FEATURE_MAP.md) do not establish operator access.
This starter checkout lacks the host package. Before admission, identify its
owning revision and map each operation to the paired Commerce route, permission
and allowed response fields. An unsupported operation blocks the proposal.

Follow the pinned EmDash MCP authentication pattern on the store origin.
Verify its actual scope and revocation semantics before selecting a mapping.
Bind every call to the authorized store and principal. Enforce catalog and
order read permissions separately, including on detail reads and pagination.
Deny missing, expired, revoked, wrong-store or insufficient grants before
dispatch. Return only allowlisted operational fields. Exclude customer details,
free text and payment information from responses, errors and logs.

Keep transport, authentication and tool code entirely in the host. Add zero
bytes to the Commerce Registry artifact. Use zero dinkuskit.com hosts,
including subdomains, for discovery, authentication, dispatch or telemetry.
Checkout never initializes, calls or waits for MCP or a client.

**Non-goals.** No writes, payments, refunds, Shopify backend adapter, new
Commerce routes, checkout changes, assistant requirement or paid panel.
Shopify Shell is one prospective client.

## Verification plan after admission

Use a disposable sandbox with synthetic fixtures, multiple pages and distinct
catalog and order states. Pin the Worker, EmDash, Commerce artifact and client
versions. Record only sanitized comparisons and counts. No live records or
authentication material belong in proof.

| Risk | Passing case | Adverse case and evidence |
| --- | --- | --- |
| Client incompatibility or stale answers | Connect Shopify Shell and a non-Shopify client such as MCP Inspector independently. Discover exactly four tools. Compare populated pages and detail results with the fixture manifest and authorized Commerce reads in both clients. | Check unknown identifiers and route failure. Require explicit absence or failure, never invented results. Record per-client outcomes. An unavailable client leaves proof incomplete. |
| Excess authority or disclosure | With catalog access alone, both catalog tools work. With both grants, all four work. | Try order access with catalog scope, cross-store identifiers, revoked access and a write. Verify denial, no disclosure, no unauthorized dispatch and unchanged business state. Compare field names against the allowlist. |
| Hidden dependency or shared Worker failure | Establish a baseline for browsing, cart, sandbox checkout and order confirmation on desktop Chromium and mobile. | Disconnect Shell, block dinkuskit.com and all subdomains, and disable or stall MCP. Repeat the journey. Compare outcomes and traces for zero blocked-host attempts and zero checkout calls to MCP. |
| Registry growth | Use the same pinned Commerce artifact before and after the host change. | Compare digest, counted bytes and bundle contents. Any MCP contribution fails even if the bundle remains under the cap. |

## Success and kill criteria

Require every technical check above. On separate occasions, have an operator
repeat the same real-world question using synthetic scenarios with feeds alone
and then with MCP. Compare correctness against the fixture manifest and count
manual lookups. Advance only if MCP repeatedly answers a question feeds cannot
answer or consistently removes manual steps without reducing accuracy.

Stop on scope leakage, checkout coupling, a required central host or Registry
growth. If the trial shows no recurring operational value over feeds, drop the
server proposal and prioritize WooCommerce migration tooling for separate review.
