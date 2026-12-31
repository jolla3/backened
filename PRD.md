# Dairy Cooperative Platform — Product Requirements (v2)

**Product:** multi-tenant dairy cooperative operations and accounting platform  
**Backend repository:** `jolla3/backened`  
**Source baseline reviewed:** `main` at `b30735995d3d6f68eb11ef6d6529474969de097d`  
**Document status:** revised from the v1 source audit. Requirements marked `CONFIRM` are not implementation-ready until the named business decision is agreed.

---

## 1. Product purpose

The product helps a dairy cooperative operate milk collection and farmer accounts, manage farmers and porters, use the existing POS/device workflows, manage feed and inventory, calculate settlements and payments, monitor operations, and produce trustworthy management reports. The browser-based administrator experience also manages and monitors POS operations, devices and orders. The Android POS client remains an established integration whose current workflows and API contract are protected.

It is a multi-tenant platform. Each cooperative owns its operational records, users, settings, reporting periods, inventory, rates, financial accounts and integrations. The backend must prevent any cooperative from seeing or modifying another cooperative's data.

Preserve the product's existing configuration and enablement behaviour. Do not reclassify POS or other established workflows as optional, or create a new capability framework, unless the current product already does so.

## 2. Product outcomes

1. **Trustworthy numbers:** dashboard cards, graphs, monitoring screens, settlement calculations, reports and exports agree on the same definitions and source records.
2. **Financial integrity:** each financial operation is atomic, idempotent, auditable and reconciled to the farmer ledger.
3. **Operational control:** managers can understand milk collection, farmer participation, porter performance, zones, feed sales, inventory risks and outstanding work.
4. **Configurable operations:** cooperative profile and operating details are stored centrally and returned consistently by settings APIs.
5. **Reliable existing modules:** Settings, POS, devices, inventory, feed budgets and reporting continue to use their established product workflows and storage.
6. **Scale without misleading output:** analytics remain bounded and performant as farmers and transaction volume increase; calculation failures are visible rather than converted into healthy zeroes.

## 3. Users and permissions

| Actor | Product responsibilities | Permission principle |
|---|---|---|
| Platform developer | Create/manage cooperatives and platform-level provider operations | Separate developer identity and routes; no implicit tenant-user privileges |
| Cooperative Super Admin | Configure cooperative, manage users and approve sensitive operations | Full cooperative administration, restricted to own cooperative |
| Cooperative Admin | Manage daily operations and operational configuration | Explicit capabilities; no cross-tenant access |
| Manager | Monitor operations, farmers, porters, inventory and reports | Read/operational actions according to role matrix |
| Accountant | Review ledger, settlements, payments, reconciliation and finance reports | Financial capability; no unrelated admin privileges by default |
| Porter | Record or participate in milk collection when the cooperative uses the workflow | Limited actor identity; not a general cooperative admin |
| POS/device client | Submit signed/authenticated collection evidence and sync operations | Device-specific identity tied to one cooperative and approved operator |
| SMS gateway | Deliver queued messages for a cooperative that enabled gateway delivery | Dedicated gateway credential and cooperative scope |

**P0 product requirement:** publish a route/action permission matrix before coding. The role labels in code currently vary (`ADMIN` versus lowercase `admin`) and role checks are inconsistent.

## 4. Core product capabilities

### 4.1 Cooperative profile and operating settings

**Required:** legal/display identity, registration identifier, address/location, contact details, active status, relevant financial policy, and a stable settings response.

**Operating details:** these are existing Settings fields. Preserve the labels and values already displayed in the product. Investigate the existing UI request, API mapping, validation, persistence and read path to find why the current fields do not work. Do not add new fields or redesign the settings model.

**Requirements:**
- `COOP-SET-01`: profile and operating settings must have one canonical persistence/API contract.
- `COOP-SET-02`: settings updates must validate fields and return the saved, normalised configuration.
- `COOP-SET-03`: financial and operating-setting changes must record actor, timestamp and before/after values.
- `COOP-SET-04`: settings must not silently ignore fields supported by the product UI.


### 4.2 Farmer and porter management

- Farmer creation, lookup, update, activity status, bank information, balance and historical activity.
- Porter creation, update, assignment, activity status, performance and farmer/zone relationships.
- Historical financial/collection records must remain readable after a farmer or porter is deactivated.
- Farmer and porter codes/contacts must have clearly defined cooperative-scoped uniqueness rules.
- Porter PINs must be hashed and protected from enumeration/brute-force attempts.

### 4.3 Milk collection and corrections

- Record milk collection through manual and, where enabled, POS/device workflows.
- Calculate payout using the cooperative's effective rate version at the collection date.
- Store collection date/session as business data and server receipt timestamp for audit.
- Enforce duplicate rules and idempotency at cooperative/farmer/date/session scope.
- Corrections must preserve original accounting history, add an auditable reversal/adjustment, update operational volume, and retain correction reason/actor/history.
- Daily, weekly, monthly and cumulative milk summaries must use one approved date/status contract.
- An administrator or porter may submit multiple missed collection dates/shifts for one farmer in one batch. Litres are mandatory per date/shift; the backend calculates totals and never records an aggregate-only total as one dated transaction.
- Each batch row creates its own dated transaction, uses the effective rate for that collection date, and contributes its own ledger credit. The batch validates duplicates and commits all transaction, farmer-balance, porter-total and SMS-outbox effects atomically.
- A batch queues one idempotent cumulative SMS after commit. Ordinary individual milk entries retain their individual receipt SMS. Queue acceptance is not proof of delivery.
- The transaction records optional `manualBatchId` and `manualBatchSize` audit fields to link independently accounted entries from one submission.

### 4.4 Existing POS, Android client and administrator workflows

POS is an established product capability, not an excluded module and not a new optional add-on. Version 2 includes both the existing Android POS integration and the administrator-facing POS management experience. They are separate product surfaces and must not be confused.

**Android POS client — protected compatibility surface**

The Android client has existing workflows for sign-in/session handling, farmer lookup and search, milk collection, device communication, offline capture/synchronisation and other established POS operations. The actual route-to-client mapping must be verified from the current backend and client request inventory before any route is considered for change.

- Preserve the Android application's existing public API host, endpoint paths, HTTP methods, authentication/token conventions, required headers, request fields, response envelopes, status/error semantics, idempotency behaviour and business meaning.
- Do not rename, remove, move, split, consolidate or repurpose Android-consumed routes. Do not introduce new required request fields, headers, cookies, client transports or authentication steps.
- Do not change Android source, its configured API URL or its established user workflows. No Android rebuild is part of Version 2.
- The project load balancer may change which identical backend instance receives a request. It must not change the public endpoint or the contract observed by the Android client.
- Any backend internal correction that could affect an Android-consumed operation must first be proven compatible against the existing request/response contract. Do not redesign the client workflow as a way to repair an administrator-side problem.

**Administrator web/portal POS management — in scope**

The browser application's POS administration/monitoring experience is separate from the Android POS client. The existing web `/pos` page is an administrator-facing POS monitoring surface, not the Android application.

Version 2 includes repair and improvement of the administrator-facing POS capabilities, including:

- POS monitoring dashboards, selected-period summaries, charts, farmer/porter/zone performance and operational exceptions;
- device listing, detail, metadata display, approval, assignment, status, heartbeat/last-seen, sync history and revocation;
- administrator-facing order/transaction listing, search, filters, detail and status/exception visibility, using the existing order/transaction records and lifecycle;
- POS/device reporting, exports, health indicators and cooperative-scoped operational visibility;
- the administrator APIs and browser screens needed to expose these capabilities with appropriate role permissions and tenant isolation.

Admin-side APIs may be repaired or extended without changing the Android API contract. Trace the actual browser consumer before changing an existing route. A route prefix such as `/api/pos` does not, by itself, prove whether the Android app or the administrator browser calls it.

**Shared backend data rule**

Device and POS information submitted through the existing Android contract remains stored and interpreted by the established backend data model. Administrator screens consume that data through admin-authorized read/management paths. Do not invent a replacement device protocol, order model or parallel POS data store merely to improve the administrator UI.

Requirements:
- `POS-01`: the Android client compatibility contract described above remains unchanged.
- `POS-02`: administrator POS monitoring uses one agreed metric/date/status definition across cards, charts, tables and exports.
- `POS-03`: administrator device management shows persisted model fields and distinguishes never-connected, online/recent, stale and revoked states using actual evidence.
- `POS-04`: administrator order/transaction views use the existing persisted records and lifecycle; do not create a parallel order lifecycle without source evidence.
- `POS-05`: all administrator POS/device/order data is cooperative-scoped and protected by the administrator role matrix.
- `POS-06`: offline/device submissions retain their current Android-facing route and wire contract; internal consistency work must not require a client change.

### 4.5 Feed purchase, feed revenue and feed budgets

Existing feed purchases support cash and farmer-balance payment methods. Product price and stock must be authoritative on the server, not trusted from the client.

- `FEED-01`: all feed purchases must be idempotent across timeouts/retries.
- `FEED-02`: stock decrements must be atomic and cannot oversell.
- `FEED-03`: each product line must preserve product, quantity, unit price, line total and purchase grouping for reporting.
- `FEED-04`: new balance purchases create a deferred feed-debt charge and recovery allocation without debiting the wallet at purchase; historical legacy balance rows keep their original wallet debit.
- `FEED-05`: cash purchases must flow consistently through the existing transaction/accounting/report paths; do not add a separate cashbook as a speculative fix.
- `FEED-06`: feed revenue trends must report by period, product and payment method, based on completed transactions only.
- `FEED-07`: feed revenue and feed quantity are separate metrics; sales should not be confused with inventory procurement cost or farmer wallet deductions.

**Feed budgets:** the product owner confirms this workflow already exists in the product/settings. Trace the current UI fields, endpoint, persistence location and dashboard/report consumers. Repair that existing path; do not design a new budget model before establishing where the existing values are stored.

### 4.6 Inventory

- Product create/list/update/deactivate.
- Restock/receive, sale/issue, adjustment, return, transfer and reversal movement records.
- Current stock must reconcile to immutable movements or a verified balance projection.
- Low-stock thresholds and demand/stockout forecasts must be separate signals.
- Preserve the existing current-product-price behaviour. Ensure historical sale records retain the price and line total used at the time; do not introduce a new inventory costing method as part of this repair.
- All operations must be tenant-scoped and audited.

### 4.7 Farmer deductions and ledger

- Preserve the existing farmer balance accumulator: `Farmer.currentBalance` / `lastLedgerId`, updated through `ledgerUtils.updateFarmerBalance()`. Ledger entries retain the auditable movement history and are used by the existing reconciliation helper.
- Every financial writer must update the accumulator atomically with its ledger entry and handle concurrency failures; do not replace the existing balance design.
- Deduction reason/type, product lines, actor, reference, date and balance delta must be recorded atomically.
- Feed purchases, deductions, milk credits, reversals, settlements and payments must use one consistent balance update/concurrency strategy.
- Shared ledger validation middleware must follow the deployed Mongoose 9 hook contract; financial writes must not depend on the removed callback-style `next` argument. Cover developer and user ledger actors with validation regression tests.
- When a Mongoose `Model.create()` call writes multiple documents inside a MongoDB session, it must explicitly use `{ session, ordered: true }`. Multi-delivery reconciliation adjustments and multi-line feed ledger writes remain part of their enclosing atomic transaction.
- No client may supply authoritative actor identity, final amount, unit price or running balance.

### 4.8 Settlements and payments

The product must distinguish:

- period activity and period net;
- opening carry-forward balance;
- closing wallet position;
- amount payable to farmer for the period or settlement event;
- amount owed by farmer to cooperative;
- payment instruction/record;
- confirmed money actually paid;
- unpaid/partially paid/paid status.

Requirements:
- Generate, review, approve, settle, override/reconcile and close settlement batches.
- Preserve a frozen farmer identity snapshot and a complete calculation audit trail.
- Prevent duplicate generation and duplicate ledger movements.
- Payment recording and payment confirmation must be separate lifecycle steps.
- A pending payment must not be reported as paid.
- Concurrent payments must not exceed the payable amount.
- Monthly payout exports must clearly state their period-only versus carry-forward basis.

### 4.9 Dashboard, analytics and monitoring

The product needs a consistent manager and administrator dashboard containing relevant sections for:

- milk collection and trends;
- farmer participation and performance;
- porter performance;
- zone/branch collection;
- financial/ledger position and settlement status;
- feed sales, revenue trends and, if the existing budget workflow is enabled, budget-vs-actual;
- inventory value, stock movement and stock risk;
- POS operational monitoring, including device status, heartbeat/last-seen, sync health, selected-period collection summaries and operational exceptions;
- administrator-facing order/transaction volume, status and exception monitoring based on existing records;
- tasks, exceptions and operational alerts;
- data freshness and explicit degraded/unavailable states.

POS monitoring is an established administrator capability. Do not hide it behind a newly invented `posDevices` feature flag. Preserve existing cooperative configuration and actual device enrolment state. A device with no heartbeat or transaction evidence must not be reported as healthy merely because no failure has been observed.

Every KPI must define: formula, source, transaction statuses, date semantics/timezone, denominator, existing configuration dependency, and whether it is actual or forecast. Dashboard, POS monitoring, operational monitoring, reports and exports must use the same definitions.

### 4.10 Reports and exports

Required report families to validate and maintain:

- operational monthly report;
- financial/ledger movement report;
- farmer statement and account history;
- settlement summary and individual farmer statement;
- actual payment register/reconciliation;
- feed revenue by product/payment method and feed budget-vs-actual if budgets are enabled;
- inventory movement/stock valuation report;
- administrator-facing POS/device transaction and performance reports;
- administrator-facing order/transaction summaries and exception reports, based on the current persisted records;
- CSV, Excel, PDF and bank payment exports where those formats already exist in the product.

A report must state its period, timezone, status filters, data source and calculation basis. POS/admin reports are not permission to change Android client payloads or client-facing endpoints. Exports must have tests for numbers, details, column names, formulas/formatting and sensitive fields.

### 4.11 Notifications and external integrations (optional)

Preserve the existing SMS and gateway configuration and delivery behaviour. A cooperative that has not enabled them must not need credentials or provider connectivity for core milk, finance or inventory operations.

When enabled:
- send only committed business-event outbox records;
- retain explicit queued/processing/sent/failed/unknown/expired states;
- use cooperative-scoped idempotency;
- monthly farmer summaries must name the selected reporting month, display litres and monetary values to two decimal places, show gross payout/deductions/net clearly, and suppress a duplicate send for the same cooperative/farmer/month. SMS content must remain a concise, farmer-readable notice; values supplied by the administrator are not recalculated or changed by the notification service.
- apply permissions, quotas and provider rate limiting;
- protect gateway tokens and delivery metadata;
- avoid blind retry when provider outcome is unknown.

### Broadcast SMS audience selection

Administrator broadcast SMS supports two cooperative-scoped audiences:
- `all`: all active farmers with a non-empty phone number, preserving the existing broadcast behavior.
- `milk_deliverers_this_month`: active farmers with a non-empty phone number and at least one completed milk transaction in the current `Africa/Nairobi` calendar month, from its first day through the current Nairobi business date (inclusive).

The backend resolves the audience from persisted `Transaction` records, deduplicates by farmer ID, and excludes pending/failed transactions. Each qualifying farmer receives at most one broadcast job. The frontend selection is not an authorization or recipient source. Omitting `audience` remains backward-compatible and means `all`. Existing SMS queue, idempotency, provider and delivery semantics do not change.

### 4.12 Version 3 roadmap: dashboard, reports and farmer onboarding

The integrated V2 backend is extended additively for three capabilities:

- **Dashboard summary enrichment.** `/dashboard/summary` additionally exposes structured feed revenue/quantity, low-stock count, and open settlement count/amount from queries already used for its alert strings. Existing fields keep their meaning.
- **Report comparison and actual payouts.** A dedicated `GET /reports/month-over-month` compares the selected month with the previous one using the same operational, financial and settlement builders, so the main monthly report keeps its current response time. Monthly reports also add farmer payout totals from `MILK_CREDIT` ledger entries. Payout is never inferred from litres or a fixed rate, and a farmer with no credit shows no value rather than zero.
- **Centralized Import Center.** One import engine with a farmer handler supports XLSX/CSV templates, column mapping, server-side validation, duplicate and conflict preview, selective create-only commit, explicit bank-field approval for existing farmers, idempotent retries, history and downloadable row errors.

Import boundaries:

- cooperative ownership comes from `req.user.cooperativeId`;
- imports are restricted to `SUPER_ADMIN` and `ADMIN`;
- farmer imports write master data and supported bank fields only;
- balances, ledger entries, milk transactions, settlements, payments and receipts are never written;
- uploaded row contents and account numbers are not logged;
- bank statements and payment imports remain future work under a separate reconciliation workflow.

## 5. Cross-cutting invariants

1. **Tenant boundary:** every read/write is scoped to `cooperativeId` unless explicitly platform-level.
2. **Identity:** role, actor ID, cooperative ID and device ID come from authenticated context, not request body.
3. **Money:** no balance mutation without a corresponding ledger record in the same database transaction.
4. **Atomicity:** business transaction, ledger movement, stock movement and outbox intent commit or roll back together where applicable.
5. **Idempotency:** replaying the same command for the same cooperative cannot create another financial or stock movement.
6. **Status semantics:** pending/failed/unknown are not completed/successful/paid.
7. **Date semantics:** Nairobi business date, UTC event timestamps, and half-open period intervals are consistent.
8. **Optionality:** disabled modules do not create failures, mandatory setup work or negative health scores.
9. **Audit:** sensitive configuration, financial adjustments, approvals, overrides and payment decisions retain actor and reason.
10. **Truthful analytics:** zero, unavailable, not configured and degraded are different states.
11. **POS compatibility:** Android-consumed API paths and wire contracts remain stable; the administrator POS interface is a separate in-scope surface.
12. **Consumer-aware routing:** classify existing POS routes by their actual callers before changing them; never infer the client from a route prefix.

## 6. Non-functional requirements

- Cooperative isolation and least-privilege route access.
- Atomic financial and inventory operations with concurrency tests.
- Bounded analytics queries, pagination and index-backed filters.
- Explicit API version/response shape for dashboard and reports.
- Observability for request errors, slow queries, queue age, worker status and scheduled jobs.
- Graceful shutdown of HTTP, workers, schedulers and database connections.
- Deterministic test fixtures for Nairobi day/month boundaries, corrections, replay, concurrent stock deductions, settlement generation and payment confirmation.
- No credential values in logs or repository source.
- The API must be deployable as multiple identical backend instances behind the project-owned load balancer while retaining one stable public API host. Existing Android POS contracts remain unchanged. Administrator/browser APIs may be corrected or extended as part of Version 2, with coordinated frontend changes and the required role and cooperative protections.
- The project load balancer changes internal upstream selection only. It must not require Android client URL, route, method, authentication or payload changes.
- Redis is used for cross-instance Socket.IO Pub/Sub only in this phase. MongoDB remains authoritative for business records and durable jobs; do not add generic Redis caching, Redis sessions, distributed worker locks or financial state.
- API replicas must not start additional SMS workers or multiply the configured provider send rate. Worker ownership is explicit and independent of API replica count.
- Liveness, API readiness and realtime readiness are distinct. Graceful draining stops new traffic before sockets and in-flight work are closed.
- A load balancer must not automatically replay POST, PUT, PATCH or DELETE after an ambiguous upstream failure.

## 7. Release priorities

### P0 — data trust, security and compatibility

Tenant isolation, route/action permission matrix, public role escalation, financial ledger consistency, settlement schema parity, payment lifecycle, atomic/idempotent stock and feed operations, accurate dashboard failure semantics, and protection of the established Android POS API contract.

### P1 — management capability and operational completeness

Repair existing Settings/operating details, administrator POS monitoring and order visibility, device listing/detail/lifecycle, dashboard metrics, current stock and price paths, feed-budget persistence, feed revenue charts, monitoring/report contracts, task workflows, settlement/payment administration and SMS/gateway reliability.

### P2 — scale and refinements

Multi-instance readiness, project load-balancer integration, Socket.IO cross-instance delivery, worker/runtime separation, bounded analytics/materialised summaries after measurement, advanced forecasting and anomaly detection, runtime observability, expanded export templates and performance tuning.

## 8. Investigation constraints

- Existing Settings/Operating Details fields are fixed; trace and repair their current read/write path.
- Feed budgets are an existing workflow; locate the current persistence/API contract before any schema change.
- Use the existing cash-sale record and accounting/report paths; do not add a separate cashbook.
- Keep current product prices as the established pricing behaviour and preserve historical sale price snapshots.
- POS is an existing module with two distinct surfaces: preserve the Android client's existing workflows and API contract; improve the administrator web POS monitoring, device management, order visibility, reporting and related APIs.
- Map every POS-related route to its actual caller before editing it. Admin-side route work is in scope; Android-consumed route paths and wire contracts are protected.
- Preserve the existing farmer balance accumulator and verify consistency, concurrency and reconciliation.

## 9. Explicit product boundary

Version 2 is the complete Dairy Hub cooperative platform improvement, not a load-balancer-only release. The administrator web experience, including its POS monitoring/device/order areas, remains in scope. The Android POS client and the existing API interface it consumes remain compatibility-protected. Infrastructure changes may route the same public API traffic to multiple identical backend instances, but they do not redefine the Android integration.

The detailed source-level findings are recorded in `AUDIT-v2.md`. The target design, implementation sequence and verification strategy are in `architecture.md`.

## Broadcast SMS recipient-level results

A cooperative administrator must be able to inspect the recipients selected for a broadcast without seeing internal database identifiers. The broadcast result identifies each recipient using the farmer name, farmer code when available, and phone number, and reports whether that recipient was queued or failed. Overall `total`, `queued`, and `failed` counts must reconcile with the per-recipient entries. A queued SMS is not proof of provider delivery; the API and interface must not label queue acceptance as sent or delivered. Raw MongoDB ObjectIds must not be included in admin-facing recipient details.


## 2026-12 addendum: feed collection attribution and printable receipts

- Feed sales continue to use the existing `/feed/purchase` command, `Transaction` records, shared `purchaseId`, receipt number, inventory decrement, ledger writes, and post-commit SMS queue. Do not introduce a second feed-purchase model or route for printing.
- Add `collectedBy` as a trimmed, required human-readable name for the person physically receiving the feed on new feed purchases. Preserve it on every transaction line belonging to the same `purchaseId` so the aggregate receipt and historical detail agree. Legacy records may have no value.
- `collectedBy` is not the sale operator. Keep authenticated `adminId`, `admin_id`, and `createdBy` semantics unchanged; do not infer `collectedBy` from a Porter relationship.
- Extend the existing feed receipt result with a deterministic, compact 32-column printable representation containing cooperative, receipt number, issue time, farmer, every grouped product line, total, payment method and collected-by name. Keep product name, quantity/unit, unit price and line total together on one row where they fit (for example: `Dairy Meal 2 bag @1,800=3,600`); wrap long product names without dropping transaction details. Keep the existing `receipt.sms` field byte-for-byte backward-compatible.
- An idempotent replay of an already-committed purchase must return/reconstruct the original receipt document and `purchaseId`, without another stock decrement, ledger movement, or SMS enqueue.
- Printing is a client-side effect after commit; it must never be part of the financial transaction or a reason to repeat the purchase.
- Preserve direct Celcom SMS delivery. The Android-hosted gateway is a separate legacy relay and is not required for Celcom queue delivery; do not remove the Celcom provider, Celcom worker, SMS outbox, or broadcast notifications.

### Compact receipt acceptance
- Milk and feed printable receipts target 32 characters per line and avoid redundant labels, blank lines and repeated item-detail rows.
- A normal feed product is printed on one row with its name, quantity/unit, unit price and line total; long names wrap without losing detail.
- Cash receipts do not imply a wallet change; balance-funded receipts show the resulting wallet balance.
- Tests prove `collectedBy` persists across all lines in a multi-product purchase and is distinct from `createdBy`.
- Printable output contains every line in the shared purchase and reconciles line totals to the completed purchase total.
- Duplicate/idempotent requests return the same receipt identity without changing stock, balances, ledger rows or SMS queue count.
- Existing `receipt.sms`, Celcom delivery route, and post-commit queue behavior remain unchanged.


## 2026-12 addendum: offline milk acceptance, SMS ownership and feed accounting hardening

### Offline milk collection and sync
- Support ordinary milk collection recorded while the Android POS is offline: the terminal persists the milk transaction and its sync outbox row atomically in local SQLite before reporting local save success. Missed/backdated milk collection entry is not supported offline.
- Preserve client id, captured collection time, Nairobi business date/shift, rate snapshot/version id, farmer identity, litres, actor/device identity, local status, retry metadata, server reference and notification status as separate fields.
- Local transaction lifecycle distinguishes `PENDING`, `SYNCING`, `SYNCED`, `REJECTED` and `RETRY_REQUIRED`. Transport timeouts and ambiguous responses never become rejection; rejected records are retained with their error and never auto-retried as new transactions.
- The client synchronizes on reconnect, app reopen, foreground return and startup through a single-flight drain using stable cooperative-scoped idempotency keys and bounded exponential backoff.
- Authenticated porters can fetch the cooperative's offline bootstrap snapshot (active farmers, zones, current milk rate) and current milk rate from dedicated read routes. Cached values are presentation/bootstrap aids only; backend rate, stock, ledger, balance, tenant ownership and device authorization remain authoritative.
- `POST /pos/milk` and offline sync reconcile writes atomically. Explicit `collectionDate`/`collectionShift` metadata is audit input and must agree with the captured Nairobi collection timestamp; invalid or mismatched metadata is rejected. The server rate for that collection date remains authoritative.
- Duplicate idempotency submissions return the originally accepted receipt and status without repeating ledger, stock or SMS effects.
- Celcom receipt SMS is queued by the backend only after the milk transaction commits. The POS never sends SMS directly, does not require SMS provisioning to collect milk, and does not repeat SMS on duplicate/retry synchronization. Post-commit SMS queue failure is reported as unknown/not queued and never reverses an accepted collection. Existing device authentication, approval and revocation remain enforced on write/sync routes.

### Feed purchases, receipts and closing day
- Feed purchases require a trimmed, bounded (<=200 character) client idempotency key. Multi-line purchases derive deterministic per-line keys from that key, line index and product id so retries and replays remain idempotent.
- Cooperative settings expose `feedClosingDay` (integer 1-28, default 22), computed with `Africa/Nairobi` business dates. Each feed transaction snapshots its inclusive feed period (start, closing end, exclusive end and period key) and settlement recovery consumes that frozen period. Closed periods are immutable; late offline charges retain the original period disclosure and allocate recovery once to the earliest open settlement. See **2026-12 feed accounting reconciliation model** below. Milk earnings and milk payouts remain calendar-month.
- A committed feed purchase stores a receipt snapshot including cooperative, receipt number, farmer identity, issue timestamp, items, quantities/units, unit prices, line totals, total, payment method, collected-by recipient, transaction reference and resulting wallet balance where relevant. `/pos`-style duplicate replays return the stored receipt as `REPRINT` without repeating stock decrement, ledger entries or SMS.
- Cash feed sales create no wallet movement; new balance-funded sales are recorded as deferred debt (`feedAccountingModel: DEFERRED_DEBT`) with the farmer wallet unchanged at purchase and no insufficient-balance rejection at purchase time. Partial repayment happens only through the settlement recovery allocation. Historical balance rows without the marker remain legacy wallet-debit sales and retain their original wallet debit.
- Printing is a read-only client effect performed only after backend acceptance. The web admin feed-purchase screen opens a browser print dialog for the printable receipt and labels reprints; print failure or reprint never repeats or reverses the saved purchase. Physical feed printer hardware/driver/host access remains unverified, so no device-specific SDK or transport is claimed.

## 2026-12 addendum: canonical receipt contract

- Committed milk collection and feed purchase responses must expose one additive canonical `dairyhub.receipt/v1` document alongside the existing `receipt.sms` and `receipt.printable` fields. The document is built from the same committed/authoritative values already used for receipt formatting; it must not trigger a second financial calculation.
- The contract identifies receipt type (`milk_collection`, `feed_purchase` or `batch_statement`), receipt number, transaction/purchase reference, issue metadata, cooperative and farmer identity, authoritative financial fields/items, payment/collection context, and original/reprint copy variants.
- Both `ORIGINAL` and `REPRINT` rendered text variants come from the backend receipt boundary so clients do not rewrite financial text or invent reprint labels. Existing printable/SMS output and idempotent replay semantics remain backward compatible.
- Printing is a client-side, read-only delivery concern. Job IDs, queue serialization, transport failures, uncertain delivery and diagnostics do not alter financial transactions, stock, ledger, balances or SMS status. Clients must not claim physical printing from byte submission alone.

### 4.3.1 Platform-developer milk-rate reconciliation

A platform developer can reconcile a cooperative's completed milk collections when a rate increase is made effective after the affected collection dates. This capability exists only in the Developer Portal and uses the developer API-key boundary; it is not a cooperative-staff workflow.

- The developer selects the cooperative, a target milk RateVersion, and an explicit inclusive collectionDate range. Only a positive difference between the target rate and the source rate can be credited.
- Preview considers completed milk transactions only, using each transaction's stored litres, original payout and source rate version. Target payout uses the same two-decimal monetary rounding as normal milk entry.
- Previously posted rate-reconciliation credits are deducted from the remaining top-up. Repeated or overlapping runs must never credit the same transaction twice for the same target rate version.
- Apply posts positive wallet credits as MANUAL_ADJUSTMENT ledger movements, updates Farmer.currentBalance / lastLedgerId atomically, and records transaction-level adjustment evidence linked to the reconciliation and farmer ledger credit.
- Original milk transactions, original MILK_CREDIT ledger entries, receipt numbers, porter totals and collection volumes are not rewritten. Reconciliation does not send SMS, issue receipts or change the effective rate version.
- Every run records cooperative, target rate/version, inclusive date range, reason, developer identity, timestamps, preview totals, applied totals and status. Preview data is revalidated before application; stale previews are rejected.
- Each farmer's ledger update and associated adjustment items commit in one MongoDB transaction. Partial runs report completed and failed farmer groups and can be safely previewed again for remaining amounts.
- Positive MANUAL_ADJUSTMENT movements participate in existing settlement calculations in the period they are posted. This workflow does not automatically claw back money after a rate decrease.

Acceptance criteria:
- MILK-RATE-REC-01: only developer-authenticated routes can preview or apply.
- MILK-RATE-REC-02: preview is read-only with respect to farmer balances and ledger data.
- MILK-RATE-REC-03: apply is idempotent per cooperative, completed milk transaction and target rate version.
- MILK-RATE-REC-04: original milk transaction and MILK_CREDIT history remain unchanged.
- MILK-RATE-REC-05: farmer balance and ledger movement update atomically with optimistic concurrency protection.
- MILK-RATE-REC-06: reconciliation never queues SMS or creates receipt events.
- MILK-RATE-REC-07: source rates, target rate, date range, developer actor, reason and totals remain auditable.

## Platform developer: permanent milk transaction purge

A platform developer needs a controlled way to permanently remove a milk transaction that was created by mistake and should never have existed. This is a data-removal operation, not a correction, reversal, void, or cooperative workflow. It is available only inside the platform Developer Portal and only through the existing developer-authenticated `/api/dev` route boundary. Cooperative administrators, accountants, managers, porters, POS users, and farmer-facing screens must not see or invoke it.

The operator must identify one exact transaction by its immutable transaction ID or exact receipt number. Farmer codes and names are not valid purge selectors. The tool must show a read-only impact preview before the operator can proceed. The preview identifies the cooperative, farmer, porter, collection date/shift, receipt, litres, payout, linked ledger movements, resulting farmer balance, porter-total changes, SMS state, batch relationships, and accounting-period dependencies. The operator must enter a reason and re-confirm the exact receipt number before execution.

The purge removes the selected completed milk transaction and its directly linked milk-credit/correction-reversal ledger rows, reverses the corresponding farmer balance projection and porter aggregate counters, and preserves every linked OutboundSms job and SmsUsageLedger record as historical evidence. A linked job still in `queued` state is changed to `cancelled` so the worker cannot send a receipt for a purged transaction; its message, metadata, retry/provider response history and usage rows remain. A job already `processing` blocks until its in-flight provider request resolves. Sent, delivered, failed, cancelled, expired and unknown jobs, together with provider billing/delivery evidence, do not block purge and are never deleted. Every linked job receives a `metadata.purgeDisposition` marker; failed historical jobs with that marker are excluded from manual retry and automatic low-credit recovery so a receipt cannot be re-sent after purge. Existing message, provider response, provider ID, usage, delivery and status evidence remains unchanged for non-queued jobs. It must not delete a farmer or porter, alter unrelated transactions, rewind receipt or device sequence counters, or erase provider billing and delivery evidence. A permanent developer audit record remains after the operational transaction is removed.

**Hard safety gates:**
- The record must be one completed milk transaction with coherent farmer, porter and cooperative relationships. Ambiguous, missing, non-milk, pending or failed targets are rejected.
- All ledger rows linked to the transaction must be accounted for: exactly one original `MILK_CREDIT`, with only valid transaction-linked `REVERSAL` rows in addition. Their signed total must reconcile to the transaction payout.
- Later wallet activity alone does not block purge. The service replays the farmer's complete ledger in deterministic `(timestamp, _id)` order, treating `FEED_CASH_SALE` as a reporting event rather than a wallet movement, removes the target-linked movements, applies any verified transaction-specific rate-adjustment reduction, and recomputes running balances for every surviving row from the first affected point onward. Signed ledger amounts and row identity remain unchanged except for a verified shared milk-rate adjustment credit. The farmer's current balance and last-ledger pointer are updated to the replayed result; non-wallet cash-sale rows do not become `lastLedgerId`. Historical receipt snapshots on unrelated transactions are retained as historical evidence. A pre-existing running-balance chain mismatch, non-replayable ledger, invalid amount, missing row, or farmer projection that cannot be reconciled remains a blocker. The purge does not use a destructive delete to repair unrelated accounting drift.
- A generated or otherwise active settlement snapshot for the affected cooperative accounting month, a settlement for the farmer/month, a settlement/payment ledger dependency, or any confirmed/externally initiated payout blocks purge. A locked, settling, partially settled, settled or closed period is never purged.
- A milk-rate reconciliation adjustment is not automatically a blocker. The service must find every transaction-level adjustment record and its shared `MANUAL_ADJUSTMENT` ledger row, prove the row amount equals the sum of those adjustment records, reduce the shared row by the selected transaction's exact adjustment amount (or remove it only when no other adjustment remains), delete only the selected adjustment records, and replay the ledger. Any mismatch or ambiguous/shared dependency blocks purge. A multi-entry missed-collection batch is blocked as an individual target because its shared receipt/SMS summarises multiple entries.
- A linked SMS job in `processing` blocks purge until the in-flight provider request resolves. A linked `queued` job is conditionally changed to `cancelled` inside the purge transaction; cancellation must race safely with the worker claim so a job cannot be sent after purge. All linked jobs receive a purge-disposition marker that prevents historical failed jobs from being re-queued. Preserve every OutboundSms row and its message/provider/retry history, and preserve every SmsUsageLedger row. Sent, delivered, failed, cancelled, expired and unknown states, as well as provider-usage/billing evidence, are historical records rather than purge blockers. Never delete or rewrite SMS content, provider response, provider message ID, delivery state or usage/billing evidence.
- Porter totals must be sufficient and internally consistent to apply the exact three-decimal volume delta. Ledger running balances may be recalculated from their signed movements; the preview must disclose the number of ledger rows whose running balances will change, the previous and projected farmer balances, any rate-adjustment ledger reduction, and any pre-existing chain discrepancy that must be resolved before execution. A farmer projection that does not match the existing final ledger state remains a blocker.

Preview is read-only and returns explicit blockers, not a misleading green result. Execution re-reads and revalidates all dependencies inside one MongoDB transaction, rejects a changed/expired preview, performs all operational deletions, SMS queue-state cancellations and counter changes atomically, and writes the mandatory developer audit record in that same commit. Any failure, concurrency conflict, or audit-write failure rolls the entire operation back.

Acceptance criteria:
- `MILK-PURGE-01`: only developer-authenticated endpoints can preview or execute a purge.
- `MILK-PURGE-02`: lookup accepts exactly one transaction ID or exact receipt number; it never resolves a farmer code.
- `MILK-PURGE-03`: preview is read-only and lists all impacted records and explicit blockers.
- `MILK-PURGE-04`: execution requires a fresh preview fingerprint, a reason, and exact receipt-number confirmation.
- `MILK-PURGE-05`: transaction, linked ledger rows, farmer balance projection, porter totals, queued-SMS cancellations (without deleting SMS or usage rows) and audit record commit atomically.
- `MILK-PURGE-06`: later wallet activity is rebased, not treated as a blocker; pre-existing ledger-chain mismatches, unreconcilable farmer projections, invalid ledger movements, porter-total underflow, settlement/payment dependencies, ambiguous rate-adjustment links, multi-entry batch relationships or an actively processing SMS cause a refusal. Queued SMS is cancelled in place; historical SMS/provider-usage records never block or disappear; purge-marked failed jobs cannot be manually or automatically retried.
- `MILK-PURGE-07`: existing cooperative farmer-milk correction behavior remains unchanged and available for genuine deliveries with wrong details.
- `MILK-PURGE-08`: audit evidence remains after purge; unrelated farmer, porter, transaction, receipt-counter, device-sequence, every linked and unrelated SMS job, all provider-usage/billing evidence and settlement records are preserved. A queued linked job changes only to `cancelled`; every linked job receives a purge reference that prevents later retry.
The permanent audit tombstone also retains the purged request idempotency key and, when present, the POS device ID/sequence pair. Online POS, offline sync, manual entry and singleton manual-batch retries must reject a matching replay so the deleted operational transaction cannot be recreated by an old queued request.


## 2026-12 remediation: canonical sync receipts, nullable balances and SMS recovery

### Canonical `/sync/batch` and POS milk response
- Every accepted milk transaction persists authoritative `rate` and a canonical receipt snapshot built from committed transaction/farmer/cooperative/wallet state using the shared `formatMilkReceipt`. `/sync/batch` success and duplicate results return equivalent canonical receipt data: receipt number, `dairyhub.receipt/v1` document, original/reprint copies/printable text, farmer identity/display fields, cooperative identity, authoritative litres/rate/payout and wallet balance after when available.
- Wallet balance unavailable is returned as null/unavailable rather than invented as zero. Existing result statuses, conflicts, SMS status and `/pos/milk` response fields remain backward compatible.

### Durable SMS delivery intent and crash recovery
- Milk acceptance persists `sms_receipt_intent` atomically with the transaction (pending/not_requested, deterministic `milk_receipt:<txId>` idempotency key, recipient and farmer-facing message). Post-commit queueing uses this intent; crash before or during queueing is recovered idempotently on replay/retry without duplicating farmer SMS. Legacy duplicate responses remain `not_duplicated`, and farmer SMS never contains queue/retry/internal details.
- `searchFarmersService` and `getOfflineBootstrapService` preserve missing balances as null while preserving authoritative zero; mobile cache merges rely on that distinction.

## 2026-12 feed accounting reconciliation model

Status: **implemented and verified (2026-12-31)**. This section supersedes earlier claims in this document that balance feed sales debit the farmer wallet immediately, that insufficient balance is rejected at purchase, that outstanding feed debt equals a negative wallet, or that the settlement transfer is always `T = -S`. Implementation spans M1–M6 plus the deferred feed-debt correction: guarded wallet posting and effective-dated closing-day policy, immutable feed sale lines and `FeedRecoveryAllocation` subledger, deferred balance purchases, v2 settlement entitlement/carry with deferred recovery conservation, atomic lock, full payment reservation/confirm/fail/cancel/reversal lifecycle with closed-settlement payments, dual-control liability write-offs/reinstatements, accounting report APIs plus v2 locked bank/summary exports, and dry-run-only legacy reconciliation tooling. Backend tests pass (38 suites, 229 tests, including the milestone lifecycle integration suite); migration execution on production data remains gated on reviewed dry-run exceptions.

### Required distinctions
The product must keep these values separate in storage, APIs, reports and exports:
- **Live wallet (`W`)**: farmer money position from wallet-affecting ledger movements only. New deferred balance feed never changes `W` at purchase; cash feed never changes it. Only milk credits, other deductions/adjustments, legacy `FEED_DEBIT` rows, reversal credits and the single `SETTLEMENT` transfer change `W`. A negative wallet can be a legacy/other farmer deficit, not the deferred feed-debt ledger.
- **Feed accounting model**: explicit `feedAccountingModel` on new balance feed transactions is `DEFERRED_DEBT`; cash is `CASH_SALE`; historical balance rows without the marker remain `LEGACY_WALLET_DEBIT` and are never rewritten.
- **Feed charge and recovery allocation**: an immutable feed sale fact attributed to its original Nairobi business date and frozen feed period. A deferred balance charge creates an `ORIGINAL` `PLANNED` allocation to the settlement of its frozen feed period (or `LATE_RECOVERY` to the earliest open settlement if that period is already locked/closed). An allocation changes a settlement entitlement but never creates a wallet ledger row. Cash feed has zero recovery.
- **Milk earnings**: milk credits and milk-side adjustments for the calendar collection month. Feed purchases never edit milk transaction, milk credit or milk earnings records.
- **Settlement entitlement (`E_m`)**: signed milk-month calculation `opening carry + milk earnings + adjustments - net feed recovery allocated to this settlement - other deductions`. `opening carry` is only the prior negative debt carry, never the prior positive settled entitlement.
- **Settlement amount (`S_m`) and wallet transfer (`T_m`)**: `S_m = max(E_m, 0)`. `deferredFeedRecovery` is the net `DEFERRED_DEBT` recovery claimed at this lock. `T_m = -(S_m + deferredFeedRecovery)` is the single `SETTLEMENT` wallet ledger transfer. `T_m` is not a cash payment. `max(-E_m, 0)` is debt carry to the next settlement.
- **Cooperative payable liability (`L`)**: unpaid posted settlement amount owed to the farmer. Locking a settlement increases `L` by `S_m` only (not by deferred feed recovery); only confirmed cash/bank payment reduces `L`. Pending payments reserve part of `L` but do not reduce it. Failed/cancelled instructions release the reservation and do not change `L`.
- **Confirmed cash payment and pending instruction**: confirmed payment is cumulative money actually paid; pending is an unconfirmed reservation. Only confirmed payment reduces `L` and counts as paid. Cash payment never changes `W`.
- **Outstanding feed debt**: deferred-debt allocation subledger balance (`deferredOutstandingAmount`), separate from wallet balance and ledger history. API buckets distinguish deferred allocated, deferred recovered, deferred reversed and deferred outstanding from legacy allocated/recovered amounts; legacy feed debt is not added to deferred outstanding because it was already debited from the wallet.
- **Feed recovery conservation**: the deferred recovery embedded in `T_m` leaves the wallet lower by the same amount; if milk credits are insufficient the wallet goes negative and the negative entitlement carries as `debtCarry`. The liability `L` remains `S_m`, not `S_m + deferredFeedRecovery`.

### Accounting rules
1. A feed purchase line creates one immutable feed sale/charge fact. A new balance-funded line (no cash) is stored with `paymentMethod='balance'`, `feedAccountingModel='DEFERRED_DEBT'`, `balanceAdjusted=false`, no wallet ledger row, wallet before=after, and one visible debt/planned recovery allocation. A cash line creates no wallet row and no allocation. Historical balance rows without the marker retain their legacy wallet debit and legacy return capability; original rows are never rewritten.
2. Business date and posting time are separate. The business date is the original Nairobi sale date (including an offline capture date). Syncing an offline sale later must not move it to the sync date's feed period. Offline sync preserves the original business date and frozen feed period and is idempotent across retries: repeated or concurrent sync must not duplicate the feed transaction, debt allocation or recovery; the deterministic key is `feed_purchase:<first transaction id>`.
3. Feed periods use the frozen closing day. With closing day 22, 25 Nov and 21 Dec belong to 23 Nov–22 Dec; 24 Dec belongs to 23 Dec–22 Jan. The period ending in a month is intended for that month's milk settlement. If that settlement is already locked/closed when the sale is accepted, the original feed period and intended settlement remain on the charge for reporting, and a `LATE_RECOVERY` allocation assigns recovery once to the earliest open settlement.
4. Settlement lock claims each net balance allocation at most once and marks it `APPLIED`. It posts one idempotent `SETTLEMENT` wallet transfer `T_m = -(S_m + deferredFeedRecovery_m)`. Legacy wallet-debit allocations are excluded from `deferredFeedRecovery_m` because their wallet debit happened at purchase; only deferred-debt recovery is added. The single transfer is not capped by `W`; the resulting wallet movement reproduces the debt carry. There is never a second feed debit and no synthetic wallet row is created for report balancing.
5. Payment lifecycle: `PENDING` reserves capacity, `CONFIRMED` moves the reservation into confirmed cash and reduces liability, and `CANCELLED`/`FAILED` releases only the reservation. `CONFIRMED -> REVERSED` restores unpaid liability and reduces net confirmed cash without changing `W`; a payment is reversed in full and cannot be mutated by replay. Write-offs reduce only unreserved liability and never change `W` or confirmed cash. Reservation capacity is `S_m - amountPaid - activePending - writtenOff`; therefore `amountPaid + activePending + writtenOff <= S_m` at every committed state. `SETTLEMENT` ledger rows are wallet transfers, never proof of cash payment. `SETTLED` on a settlement means its calculation/allocation is frozen and its wallet transfer/liability opening is complete; it never means cash paid. `CLOSED` is a batch state that freezes periods/allocations but does not extinguish unpaid liability or prevent confirmed/pending payments or payment reversals against that original settlement.
6. Closed settlements are immutable for allocation and calculation, but closing does not mean paid. An unpaid `L` can remain after close and across later periods. A late offline charge or post-close reversal never edits a closed settlement, milk earnings or confirmed payments; it creates a linked adjustment allocation in the next open settlement while retaining the original feed period for disclosure. Only negative `E_m` carries into the next settlement's opening; a positive `E_m` is fully moved to `S_m`/`L` and leaves carry zero.
7. Changing `feedClosingDay` affects only sales first accepted under the new policy. Offline sales resolve the effective closing-day policy for their original business date (or record a reconciliation exception if policy history is unavailable); the current setting at sync time must not silently reclassify an earlier sale. Overlapping periods remain distinct frozen period buckets.
8. All monetary events carry stable idempotency keys and unique allocation links. There must be one wallet journal row per wallet movement, one live feed charge per sale line, at most one original recovery allocation per charge, at most one settlement transfer per settlement, and one confirmed transition per payment. Cash sales, deferred sales and pending payments post no wallet row; recovery allocations post no wallet row.
9. Manual "feeds" deductions must not bypass this model. Inventory feed handouts use the feed sale/purchase path so stock, receipt and feed period stay linked; ledger-only corrections use an explicit adjustment reason and never pretend to be a feed sale.
10. Legacy feed returns/refunds remain immutable `FeedReturn` audit facts linked to the original legacy Transaction and sale line (`originalTransactionId` plus immutable `originalLineId`), with cumulative line-level quantity/value/credit caps and no mutation of original sales or earlier returns. **Deferred-debt-origin returns are rejected with HTTP `409` and code `FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED`; no deferred debt is reversed through the legacy return/refund workflow.** The farmer-facing return UI is removed; only read-only legacy return audit remains available to operators.
11. Write-offs are explicit approved noncash liability adjustments, capped at unreserved unpaid liability (`unpaid - activePending`). They are recorded separately from Payment confirmations and reversals, never touch the wallet, and remain visible in reports. No code path may silently net a write-off against a new settlement or wallet balance.

### Conservation and reporting requirements
At every committed settlement boundary, for each farmer, using flows from a declared baseline (`W0` live wallet, `L0` unpaid liability by settlement), `R` = net non-settlement wallet credits/debits, `S` = newly locked settlement amounts, `D` = deferred-debt recovery claimed in this settlement's lock (`deferredFeedRecovery`), `K` = confirmed payments less confirmed payment reversals, and `X` = net approved noncash liability write-offs:
- `W = W0 + R - S - D` (wallet transfer magnitude is `S + D`) and `L = L0 + S - K - X`.
- Therefore `W + K + L + X = W0 + L0 + R - D`; the settlement transfer moves both the net payout and deferred recovery out of the wallet while only `S` opens liability.
- `L0 + sum(new S) = K + X + ending L`; pending instructions are a reservation inside `L`, not cash or an extra payment. Per settlement, `L_m = S_m - amountPaid_m - writtenOffNet_m`, and `0 <= amountPaid_m + activePending_m + writtenOffNet_m <= S_m`.
- Total posted settlement amounts, including opening balances/historical adjustments carried into the declared baseline as well as newly locked settlements, equal confirmed payments net of payment reversals plus outstanding unpaid liability plus net approved write-offs: `total posted S (opening/historical + new) = K + ending L + X`. Opening balances or historical adjustments incorporated into a posted settlement amount must remain in this total and must not be omitted, double-counted or netted silently against wallet activity.
- A confirmed payment reversal subtracts from `K`, increases `L` and never changes `W`; an approved write-off adds to `X`, decreases `L`, and never changes `W` or `K`.
- New deferred balance-feed charges have zero purchase-time wallet movement and one original allocation; legacy balance-feed charges keep their historical single wallet debit and one legacy allocation; cash sales and cash refunds affect only feed-sales/refund reporting with no wallet row or allocation. No artificial wallet entry is created to make reports balance.
- Historical/cutover baselines use actual recorded source facts: legacy `SETTLEMENT` wallet transfers set the legacy settlement's recognized `S`, confirmed cash comes from `Payment` records, and all differences/over-reservations/missing links are explicit migration exceptions. Missing `amountPaid` is never treated as full payable.

Reports and APIs must label live wallet, calendar milk month, feed period, settlement entitlement, settlement amount, deferred feed recovery, total wallet transfer, cooperative payable liability, confirmed cash paid, pending instruction, outstanding deferred feed debt, and legacy feed recovery separately. A single "net payout" with conflicting bases is not acceptable. Settlement and payment screens must never render `SETTLED` as cash paid or substitute payable for missing confirmed payment. Milk/bank payout exports use the locked settlement amount and confirmed payment data; a month-only analysis must be labelled separately and cannot be a bank instruction.

### Acceptance scenarios (KES, closing day 22)
These require exact reconciliation, not merely display labels. Deferred balance feed leaves the wallet unchanged at purchase and is recovered once at settlement lock through the combined `SETTLEMENT` transfer:
- **A — deferred balance purchase 25 Nov (2,000):** wallet unchanged at purchase and debt 2,000 allocated to Dec; Dec milk 3,000 gives entitlement 1,000, settlement amount 1,000, `deferredFeedRecovery` 2,000, single transfer -3,000, wallet 0, liability 1,000; confirmed payment 1,000 clears liability.
- **B — deferred balance purchases 21 Dec (2,000) and 24 Dec (2,000):** Dec21 belongs to Nov23–Dec22, Dec24 to Dec23–Jan22; both wallets unchanged. Dec milk 5,000 gives settlement 3,000, deferred recovery 2,000, transfer -5,000, wallet 0. Jan milk 4,000 gives settlement 2,000, deferred recovery 2,000, transfer -4,000, wallet 0. Feed is recovered once across Dec/Jan, not twice in December.
- **C — cash purchase 10 Dec (1,500):** no wallet ledger movement, no recovery allocation and no settlement recovery; feed-period revenue/quantity report 1,500; wallet unchanged and milk earnings unaffected.
- **D — offline deferred purchase captured 21 Dec (1,500), synced 24 Dec while Dec open:** business date/period stay Nov23–Dec22, wallet unchanged at sync, allocation created for Dec once; Dec entitlement reduces by 1,500 and the combined transfer recovers it.
- **H — late offline deferred purchase (5,000, captured 21 Dec, synced 15 Jan after Dec closed):** Dec records remain paid/closed; wallet remains 0 at sync (no purchase/wallet debit); original feed period stays Dec; `LATE_RECOVERY` allocated to Jan once. Jan milk 3,000 plus 5,000 recovery transfer produces entitlement -2,000, settlement 0, debt carry 2,000, wallet -2,000. Feb milk 2,500 with opening carry -2,000 gives entitlement 500, transfer -500, liability 500, confirmed payment 500, wallet 0. Feed recovered once and Dec untouched.
- **E — partial payment:** settlement amount 4,000; single transfer opens liability 4,000 (plus deferred recovery where applicable); confirmed payment 2,500 reduces liability to 1,500; pending 500 reserves 500 inside that 1,500 without reducing it. Confirmed paid 2,500; unreserved outstanding liability 1,000; total unpaid liability 1,500.
- **F — negative entitlement:** 1,000 milk and 2,000 deferred feed in the same due period gives entitlement -1,000, settlement 0, debt carry 1,000, deferred recovery 2,000, transfer -2,000, wallet -1,000, no liability/payment. **J — three-period carry:** Dec milk 2,000, Dec10 deferred feed 1,000 (Dec), Dec24 deferred feed 5,000 (Jan); Dec settlement 1,000, deferred recovery 1,000, transfer -2,000, wallet 0, paid 1,000. Jan milk 1,000, recovery 5,000 gives entitlement -4,000, settlement 0, debt carry 4,000, wallet -4,000. Feb milk 5,000 offsets carry, yields settlement/transfer/payment 1,000 and wallet 0. Total milk 8,000 - feed 6,000 = cash paid 2,000; feed recovered once (1,000 Dec + 5,000 Jan).
- **G — legacy post-close reversal:** reversing a historical legacy balance sale after Dec closed credits the wallet once and creates a recovery-credit allocation to the next open settlement; Dec settlement/payment remains unchanged. This legacy workflow is audit-compatible; deferred-origin returns are rejected.
- **I — liability across three periods:** Dec milk 2,000 → Dec transfer 2,000 and liability 2,000; partial confirmed payment 500 leaves liability 1,500 even after Dec closes. Jan milk 1,000 → Jan transfer 1,000 adds liability 1,000; 400 confirmed leaves Jan liability 600. Feb payment 800 clears remaining Dec liability; 600 clears Jan; Feb milk 1,200 → Feb transfer 1,200 and liability 1,200, paid in full. By February end cumulative confirmed cash equals 4,200, total liabilities zero, wallet zero, and cash may have been paid across later payout periods without changing any settlement entitlement.
- **Required operator example:** wallet before purchase KES 11,749; Dec 30 deferred feed purchase KES 350 leaves wallet unchanged at 11,749 and creates 350 outstanding feed debt allocated to January 2027; December settlement excludes it; January milk KES 1,000 gives entitlement KES 650, deferred recovery KES 350, single January `SETTLEMENT` transfer -KES 1,000, wallet ends at KES 11,749, debt recovered exactly once; February recovery is zero.

### Additional lifecycle and API/SMS requirements
- Payment record PENDING, confirm CONFIRMED, fail FAILED, cancel CANCELLED and reverse REVERSED each target an immutable Payment ID; repeating the same terminal command is idempotent, while a conflicting terminal action returns a conflict without changing counters. A reversal applies only to a CONFIRMED payment in full and never mutates wallet `W`.
- Payments and payment reversals remain valid against a settlement after its batch is CLOSED; the original settlement number, target month and liability history remain intact. Confirmed payment reversals restore liability; pending fail/cancel never changes liability.
- Legacy balance/cash return rules remain for historical audit compatibility; deferred-debt-origin returns return `409 FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED`. Historical cutover requires reconciling every candidate settlement against linked `SETTLEMENT` ledger rows and `Payment` records; unmatched/duplicate/overpaid/over-reserved records go to explicit exception queues; no legacy `SETTLED` settlement is assumed paid and no missing `amountPaid` becomes full payable.
- Farmer APIs: `/farmers` list returns operational identity/wallet/deferred-debt/recovery-period/last-collection fields; `/farmers/:id/history` returns profile/identity, financial wallet vs deferred-debt buckets, production, wallet statement and wallet-only ledger history, deferred feed debt with allocations, feed purchases with items/prices/totals/collectors/recorders/device/sync metadata and frozen feed periods, milk collections with collector/recorder/date/shift/litres/reference/sync metadata, and audit/sync metadata. Missing metadata is returned as null/empty and must not be fabricated.
- Offline sync `/pos/sync` returns complete `results`, `conflicts` and `duplicates` including resolved SMS queue status per result. `syncOfflineTransactions` attaches SMS state after commit. Feed purchase SMS accepts only from a persisted pending receipt intent (`allowLegacySend:false`); deterministic OutboundSms key for a feed purchase is `feed_purchase:<first transaction id>`; `sms_receipt_intent` transitions `pending -> queued|disabled|not_requested`. Retrying sync never sends duplicate SMS.
- SMS wording distinguishes committed/synced transaction success from queue acceptance; a queued message is never reported as delivered. Deferred-debt feed receipts state the wallet is unchanged, the outstanding feed debt and the recovery settlement period; legacy wallet-debit receipts retain their historical `PAID: BALANCE` / `WALLET KES` wording only when describing the historical debit. Messages use real receipt/reference data. Queue failure or unknown provider state is reported as unknown/not queued, never delivered.
