# Dairy Cooperative Platform — Version 2 Architecture Summary

**Backend:** `jolla3/backened`  
**Source baseline:** `main` at `b30735995d3d6f68eb11ef6d6529474969de097d`  
**Status:** Integrated product and backend architecture plan. This is not a claim that implementation or production verification is complete.

## Read this first

- [PRD.md](./PRD.md): complete Version 2 product scope, actors, outcomes and acceptance criteria.
- [architecture.md](./architecture.md): backend domains, data contracts, security, POS surface boundary, scale-out topology, worker ownership and implementation sequence.
- [AUDIT-v2.md](./AUDIT-v2.md): source-backed backend findings and remediation evidence.
- [backend-impact-register.md](./backend-impact-register.md): detailed scale-out-specific source findings.
- [scale-out-migration-runbook.md](./scale-out-migration-runbook.md): controlled infrastructure rollout, monitoring and rollback.
- [scale-out-test-matrix.md](./scale-out-test-matrix.md): multi-instance, compatibility and failure verification.

## Product and stack

Dairy Hub is a multi-tenant dairy cooperative operations and accounting platform. Keep the existing Node.js, Express 5, Mongoose/MongoDB modular monolith, JWT/bcrypt authentication, Socket.IO, Joi validation, Mongo-backed SMS jobs, scheduled workers and CSV/Excel/PDF exporters. The main problem is inconsistent domain behaviour and incomplete contracts, not a need for microservices.

Version 2 covers cooperative settings, users, farmers, porters, zones, milk collection and corrections, POS and device operations, feed and feed budgets, inventory, farmer ledger/deductions, settlements, payments, dashboards, analytics, order monitoring, operational tasks, reports, exports, SMS/gateway and multi-instance runtime readiness.

Missed collections use `POST /api/milk/manual/batch`: one farmer/porter submission with individual date/shift/litres rows, separate historical-rate transactions and ledger credits, one atomic balance/porter/outbox commit, and one cumulative idempotent SMS. `manualBatchId` and `manualBatchSize` group rows without changing the established `entryMethod` enum or Android POS contract.

## Broadcast SMS audience

The existing broadcast flow supports **All active farmers** and **Farmers who delivered milk this month**. The latter is resolved server-side from distinct farmers with at least one completed milk transaction in the current `Africa/Nairobi` calendar month. The frontend defaults to milk deliverers but keeps the all-farmers option. The existing queue and delivery behavior remain unchanged.

## POS boundary: two separate surfaces

**Android POS client — protected:** preserve the current client source, configured API host, endpoint paths, methods, authentication, request/response contracts, status/error semantics, sync behaviour and workflows such as sign-in, farmer search and milk collection. No Android rebuild or new client requirement.

**Administrator web POS — in scope:** improve the browser POS monitoring experience, device listing/detail/approval/revocation and health visibility, order/transaction monitoring, administrator reports, dashboards and the admin APIs/screens that support them. The browser `/pos` page is not the Android client. Trace actual route consumers; do not infer route ownership from `/api/pos`.

## Non-negotiable engineering rules

1. Every tenant-owned query and mutation is cooperative-scoped.
2. Preserve the farmer balance accumulator (`Farmer.currentBalance` / `lastLedgerId`) and `ledgerUtils.updateFarmerBalance()`; make all writers atomic and concurrency-safe.
3. Money, ledger, stock and outbox writes commit or roll back together where applicable.
4. Idempotency is cooperative-scoped. Pending, failed and UNKNOWN are not completed, paid or safe to retry.
5. Use `Africa/Nairobi` business periods, UTC event timestamps and half-open time intervals.
6. Dashboard, admin POS monitoring, operational monitoring, reports and exports share canonical metrics.
7. Existing Settings, feed-budget persistence, cash-sale records and current product-price behaviour are preserved; trace and repair existing paths rather than inventing replacements.
8. The Android POS contract is protected. Administrator POS functions remain in scope.
9. MongoDB is the durable source of truth. Redis is used only for Socket.IO Pub/Sub in this phase.
10. API replica count does not multiply SMS worker count or provider send rate.
11. Liveness, API readiness and realtime readiness are distinct; mutating HTTP requests are not replayed after ambiguous upstream failures.

## Scale-out target

One stable public API host routes to multiple identical backend API instances through the project load balancer. Socket.IO cross-instance delivery uses project-owned Redis Pub/Sub. The existing Mongo-backed SMS queue has one explicitly owned worker process independent of API replica count. The Android client sees the same host and API contract as before; administrator/browser APIs may evolve with coordinated frontend changes.

## Version 3 roadmap extension

The integrated V2 backend is extended additively:

- dashboard summary exposes structured feed, low-stock and open-settlement blocks;
- monthly reports include ledger-derived actual payouts, and `/reports/month-over-month` compares the selected month with the previous one;
- `/api/imports` provides a shared import engine with a farmer handler, cooperative-scoped jobs, XLSX/CSV parsing, validation, duplicate/conflict preview, create-only commit, explicit bank-field approval, idempotent retries, history and downloadable errors.

Farmer imports never write balances, ledger entries, milk transactions, settlements, payments or receipts. No Android POS contract changes. Bank statement and payment imports remain future reconciliation work.

## Implementation order

1. Complete the route-to-consumer and persistence trace, especially Android POS versus administrator POS.
2. Start the backend coding pass with SMS/gateway and worker reliability.
3. Repair tenant security, core operations/ledger, feed/inventory, settlements/payments.
4. Complete admin POS/device/order management, dashboard/analytics, tasks, reports and exports.
5. Finish scale-out, lifecycle and performance work.
6. Run a dedicated Version 2 verification/debug pass. Do not claim unexecuted tests or production readiness.

**Scope rule:** this is the complete Version 2 plan. It is not reduced to load balancing, Redis or SMS, and it does not require changing or rebuilding the Android POS client.

## Notification result contract

- Broadcast details are readable recipient records: farmer name, optional farmer code, phone and per-recipient queue status. Do not return or render MongoDB ObjectIds in admin-facing recipient details.
- `queued` means accepted into the SMS queue, not delivered to the handset. Keep total, queued and failed counts aligned with per-recipient statuses.


- Feed purchase receipts: reuse `Transaction.purchaseId` and `receipt_num`; `collectedBy` identifies the physical recipient and stays separate from the authenticated sale operator.
- Feed `/feed/purchase` returns a compact 32-column printable aggregate: one combined product/quantity/unit/rate/line-total row where possible, with long names wrapped; `receipt.sms` and post-commit Celcom queueing remain unchanged.
- Milk and feed thermal receipts use concise transaction summaries; cash receipts do not show an unchanged wallet balance.
- Celcom is a direct backend provider/worker; Android gateway relay is a separate legacy path and must not be removed as part of Celcom delivery.

## 2026-12 addendum: offline milk and feed hardening

- Durable offline POS capture: local SQLite `local_milk_transactions` + `sync_outbox` (atomic insert), retry metadata, stable idempotency keys, single-flight background/foreground/reconnect sync, preserved rejected records; bootstrap reads `GET /api/pos/offline-data` and `GET /api/pos/current-rate` are authenticated and read-only.
- Milk audit metadata validation: optional explicit collection date/shift must match the timestampped Nairobi business date/shift; server rate stays authoritative. Celcom SMS is queued only post-commit with `milk_receipt:<txId>` idempotency and status returned separately; duplicates do not resend.
- Feed purchases: required bounded `clientIdempotencyKey`, deterministic per-line keys, server-authoritative stock/price, stored `receiptSnapshot` and `feedPeriod`; replay returns stored receipt as reprint without repeating stock/ledger/SMS. Cash feed sales do not change wallet balance.
- Feed closing day: cooperative setting `feedClosingDay` (integer 1-28, default 22) evaluated in Africa/Nairobi; transaction period snapshots protect historical settled periods; monthly settlement engine untouched.
- Feed web UI: stable attempt idempotency key per cart, browser print dialog after authoritative save, ORIGINAL/REPRINT labeling, retry-safe status; physical printer hardware remains unverified.

## Canonical receipt contract (2026-12)

- Backend receipt formatter emits additive `document` (`dairyhub.receipt/v1`) and `copies.original`/`copies.reprint` alongside existing `sms`/`printable`; values are authoritative, never recalculated by clients.
- Milk and feed committed responses expose the contract; duplicate feed replay keeps reprint semantics. Missed-collection batches expose a `batch_statement` document with entry breakdown, totals and original/reprint copies. Printing remains read-only and client-owned; failures never alter transactions, stock, ledger or SMS.
