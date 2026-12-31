# Dairy Cooperative Platform — Version 2 Architecture Summary

**Backend:** `jolla3/backened`  
**Source baseline:** `main` at `8099cd7b148fab6ede3d029b747e6e6950c5a30f`  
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
7. Mongoose 9 schema pre-hooks use synchronous, promise-based or async middleware; do not use callback-style `next` in pre-hooks. Shared ledger actor validation is covered by regression tests.
8. Mongoose 9 multi-document `Model.create()` calls in a transaction must pass both `session` and `ordered: true`; ledger and adjustment batches must commit or roll back with the enclosing business operation.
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
- Feed purchases: required bounded `clientIdempotencyKey`, deterministic per-line keys, server-authoritative stock/price, stored `receiptSnapshot` and `feedPeriod`; replay returns stored receipt as reprint without repeating stock/ledger/SMS. Cash feed sales do not change wallet balance. New balance feed sales use `feedAccountingModel: 'DEFERRED_DEBT'`, leave the wallet unchanged at purchase with no `FEED_DEBIT` row, and create a traceable `FeedRecoveryAllocation` for the frozen period's settlement; legacy balance rows remain `LEGACY_WALLET_DEBIT`.
- Feed closing day: cooperative setting `feedClosingDay` (integer 1-28, default 22) evaluated in Africa/Nairobi; each transaction freezes its Nairobi business date and feed-period snapshot and settlement recovery consumes frozen-period allocations. Offline sync preserves the original business date and frozen period; retries are idempotent with deterministic key `feed_purchase:<first transaction id>`.
- Feed web UI: stable attempt idempotency key per cart, browser print dialog after authoritative save, ORIGINAL/REPRINT labeling, retry-safe status; physical printer hardware remains unverified.

## Canonical receipt contract (2026-12)

- Backend receipt formatter emits additive `document` (`dairyhub.receipt/v1`) and `copies.original`/`copies.reprint` alongside existing `sms`/`printable`; values are authoritative, never recalculated by clients.
- Milk and feed committed responses expose the contract; duplicate feed replay keeps reprint semantics. Missed-collection batches expose a `batch_statement` document with entry breakdown, totals and original/reprint copies. Printing remains read-only and client-owned; failures never alter transactions, stock, ledger or SMS.

- Monthly summaries include the selected period in readable SMS copy, format quantities/currency to two decimals, and pass `monthly_summary:{cooperative}:{farmer}:{period}` through to the outbox idempotency key. The notification never changes the entered financial figures.

Android farmer history uses the ID-based `GET /api/pos/farmer/id/:farmerId/history` route with explicit limit/offset/cooperative options. Results include stable transaction/receipt IDs, collection date/shift, status and `pagination.hasMore`; ledger data remains separate.
Porter shift printing reads `GET /pos/porter/my-shift-summary?date=&shift=` and includes only completed server transactions attributed to the authenticated porter and selected collection date/AM-PM shift.

## Milk-rate reconciliation (developer-only)

The Developer Portal can preview and apply a retroactive credit for completed milk collections in an explicit cooperative/date range against a selected higher milk RateVersion. Apply adds idempotent MANUAL_ADJUSTMENT credits to farmer wallets; it preserves original milk transactions and MILK_CREDIT entries, updates the balance projection atomically, and sends no SMS. Transaction-level adjustment records and a stale-preview hash prevent duplicate or stale application. Positive adjustments flow into the existing settlement calculation in the posting period. Original payouts keep the current two-decimal calculation, so fractional litres can yield fractional KES amounts even when the entered rate is a whole shilling value. No Android client/API change.

## Developer Portal — permanent milk transaction purge

- New platform-only capability; separate from cooperative milk correction and from the farmer-facing correction modal.
- Exact target is a completed milk transaction selected by transaction ObjectId or exact receipt number. Never search by farmer code.
- Developer API stays under `routes/developerRoutes.js`, which already applies `developerAuth` to the entire router. Preview is read-only; execution requires a fresh preview fingerprint, reason and exact receipt confirmation.
- The service validates the target-linked `MILK_CREDIT`/`REVERSAL` movements, the full chronological farmer ledger, farmer projection, porter counters, settlement/payment state, transaction-level milk-rate adjustments, missed-entry batch membership and linked SMS queue state. Only a linked job currently `processing` blocks while its provider request is in flight.
- Later wallet activity is allowed. The service removes only the target's financial movements, safely reduces any verified shared milk-rate reconciliation credit, and replays surviving wallet movements in `(timestamp, _id)` order while preserving `FEED_CASH_SALE` as a non-wallet reporting event that does not own `Farmer.lastLedgerId`, to recalculate downstream `runningBalance` values. It does not change unrelated transaction or receipt snapshots. A pre-existing chain mismatch, non-replayable ledger or mismatched farmer projection still blocks; purge does not silently repair unrelated accounting drift.
- Execute in one MongoDB transaction: delete the target transaction and its validated linked movements/adjustment evidence, update or remove the exact shared rate-adjustment ledger credit, rebase affected ledger balances, update the farmer's final balance/last-ledger pointer, decrement porter litres/count, change linked `queued` SMS jobs to `cancelled` in place, and write a mandatory permanent `AuditLog` record. Never delete OutboundSms or SmsUsageLedger rows. Audit failure aborts the purge.
- Sent/delivered/failed/unknown SMS jobs and all provider-usage/billing records are retained unchanged and do not block purge. Only active `processing` jobs block until resolved; queued jobs are cancelled atomically so the worker (which claims only `queued`) cannot send them after purge. SMS messages, provider response, provider message IDs, usage records and delivery history are never erased. Receipt/device counters are not rewound. Existing correction workflow and Android POS wire contracts remain untouched.
- Each linked SMS job is marked with `metadata.purgeDisposition`; this prevents failed historical jobs from being re-queued by administrator retry or low-credit recovery after the operational milk transaction is gone.
- The audit tombstone stores the original request idempotency key and available device ID/sequence pair. POS, offline sync, and manual entry paths reject matching retries, preventing a late replay from recreating the purged transaction.


- Porter litres are reversed at three decimal places; monetary ledger reconciliation remains at two decimal places. The purge must not round a recorded volume such as 20.567 L to 20.57 L.

## 2026-12 remediation summary

- Canonical milk acceptance: committed `rate` + `receiptSnapshot` using shared `formatMilkReceipt`; `/sync/batch` success and duplicate replay return equivalent canonical receipt (`document`/`copies`/`printable`), farmer/cooperative identity, litres/rate/payout and nullable wallet balance. `/pos/milk` uses the same snapshot.
- Honest balance: formatter and POS search/bootstrap/search services distinguish missing balance (null/unavailable) from authoritative zero.
- SMS recovery: atomic `sms_receipt_intent` with deterministic `milk_receipt:<txId>` key and conditionally updated intent state; replay recovers pending queue failures idempotently without duplicate SMS or internal farmer-facing text; legacy duplicate behavior preserved.

## 2026-12 feed-period accounting reconciliation (implemented)

Implemented and verified 2026-12-31 (M1–M6 plus deferred feed-debt conservation): `Ledger.postingSeq`/guarded wallet posting, frozen Nairobi feed periods with effective-dated closing-day policy, `FeedRecoveryAllocation`, line-level partial `FeedReturn`, v2 settlement entitlement/carry with atomic lock and single transfer, full `Payment` reservation/confirm/cancel/fail/reverse lifecycle including closed settlements, dual-control `LiabilityAdjustment` write-offs/reinstatements, accounting report APIs and v2 bank/summary exports, and dry-run-only legacy exception reconciliation tooling. Backend suite passes 38 suites / 229 tests including the M6 lifecycle/concurrency integration tests and the KES 11,749/350 deferred-debt example; production migration remains dry-run/review gated.

Pre-fix source audit confirmed feed accounting was not period-correct: `feedPeriod` existed only on Transaction, settlement used ledger posting timestamps/UTC calendar windows, offline sales posted ledger at sync time, opening balances summed all ledger types including zero-wallet-effect cash sales, `REVERSAL` was omitted from period net, monthly payment exports and settlements used different payouts, `settleBatch` capped payout by live wallet without reducing stored payable, feed/sync writes lacked the farmer optimistic guard, manual feed deductions bypassed inventory/period records, offline period resolution read current closing day at sync, and no feed reversal route existed. Payments also had lifecycle gaps: `recordPayment` ignored other pending instructions, failed/cancelled release routes were absent, `closeBatch` could close with unpaid liability, and settlement reports equated `SETTLED` wallet transfer with cash paid.

Target separation: (1) **live wallet (`W`)** is the wallet-only journal; new deferred balance feed and cash feed never enter wallet totals at purchase, while legacy balance rows retain their historical wallet debit. (2) **Feed charge/allocation** preserves original Nairobi business date/frozen period and allocates recovery once; an allocation changes settlement entitlement only and never posts a wallet debit. A late offline charge after the intended settlement closed retains the original period for disclosure but allocates `LATE_RECOVERY` to the earliest open settlement. (3) **Settlement clearing** computes entitlement `E = -priorDebtCarry + milk earnings + adjustments − feed recovery − other deductions`; positive `S=max(E,0)` and applied deferred fee recovery `D=deferredFeedRecovery` are cleared by one idempotent wallet transfer `-(S+D)` while only `S` opens cooperative payable liability `L=S`; negative `min(E,0)` carries as debt. Positive entitlement never carries forward. (4) **Payments** reserve when PENDING, reduce `L` only when CONFIRMED, release only the reservation on CANCELLED/FAILED, and restore `L`/reduce confirmed cash on full CONFIRMED→REVERSED without changing `W`; approved write-offs/reinstatements adjust only unreserved `L`, never `W` or confirmed cash. A closed settlement remains collectible/payable across later periods; closing never clears `L`. (5) **Outstanding feed debt** is the deferred allocation subledger balance (`deferredOutstandingAmount`), separate from wallet balance; legacy allocations remain in separate audit buckets. (6) **Legacy feed returns/refunds** remain immutable `FeedReturn` facts for historical legacy sales only; deferred-debt-origin returns are rejected with `409 FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED`. Conservation from a declared opening baseline (`W0`, `L0`), with `R` net non-settlement wallet movements, `S` new settlement amounts, `D` deferred recovery claimed at lock, `K` confirmed payments less payment reversals and `X` net write-offs: `W = W0 + R − S − D`, `L = L0 + S − K − X`, therefore `W + K + L + X = W0 + L0 + R − D` and `L0 + sum(new S) = K + X + L`. Total posted settlement amounts including opening balances/historical adjustments equal `K + L + X` (confirmed payments net of reversals + outstanding unpaid liability + net approved write-offs); opening/historical amounts included in posted settlements must not be omitted or double-counted. Pending is only a reservation inside `L`. Full lifecycle transitions, formulas, source-audit defects, late/transfer/negative carry journals H–J, concurrency/idempotency proofs, model mapping and migration safeguards are in `architecture.md` § “2026-12 feed accounting reconciliation architecture” and `PRD.md` § “2026-12 feed accounting reconciliation model”.


## Deferred feed debt, farmer API and SMS sync (2026-12-31)

New balance feed purchases explicitly carry `feedAccountingModel: 'DEFERRED_DEBT'`, `balanceAdjusted: false` and no purchase-time wallet debit; legacy rows without the marker remain `LEGACY_WALLET_DEBIT` and cash remains `CASH_SALE`. `feedDebtService.summarizeFeedAllocations` exposes separate deferred and legacy buckets. At settlement lock `claimPlannedAllocations` returns `deferredFeedRecovery` (net applied deferred recovery; legacy excluded), the single `SETTLEMENT` transfer is `-(settlementAmount + deferredFeedRecovery)`, settlement liability opens at `settlementAmount`, and accounting reconciliation expects the same transfer magnitude. Closed periods remain immutable: Dec 22, 2026 close is untouched; Dec 30 KES 350 deferred purchase leaves wallet 11,749 unchanged and assigns 350 to January 2027; January milk 1,000 yields entitlement/settlement 650, deferred recovery 350, transfer -1,000, wallet 11,749, one-time recovery; February recovery 0. Offline sync preserves original business date/frozen period and feeds form data, `/pos/sync` returns full results/conflicts/duplicates with SMS statuses attached, and feed purchase SMS uses persisted `sms_receipt_intent` state (`pending -> queued|disabled|not_requested`) with deterministic key `feed_purchase:<first transaction id>`; queued is never reported delivered. `/farmers` and `/farmers/:id/history` expose the expanded list/detail DTOs (identity, wallet vs deferred debt buckets, allocations, feed purchase items/totals/collectors/recorders/frozen periods, milk collections with collector/recorder/date/shift/reference/sync metadata, and audit metadata), returning null/empty rather than fabricating missing metadata. Deferred-origin returns are rejected `409 FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED`; legacy return workflow is retained only for historical audit.