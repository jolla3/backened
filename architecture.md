# Dairy Cooperative Backend — Architecture (v2)

**Repository:** `jolla3/backened`  
**Reviewed source baseline:** `main` at `b30735995d3d6f68eb11ef6d6529474969de097d`  
**Architecture direction:** modular monolith with explicit domain contracts, transaction boundaries and cooperative capability configuration.  
**Status:** target architecture and v2 correction plan. This is not a claim that the target has already been implemented.

---

## 1. Executive architecture decision

Keep the existing Node.js / Express / Mongoose modular monolith. The central problem is not that the backend needs microservices. The central problem is that multiple modules calculate the same business facts differently, model/service contracts have drifted, optional capabilities are treated as universal, and route/service boundaries do not consistently enforce cooperative scope.

The v2 architecture should strengthen the existing modules before adding infrastructure:

1. Define canonical domain contracts and a cooperative request context.
2. Establish one path for milk/feed transaction acceptance, ledger movement and stock movement.
3. Make dashboard, monitoring and reports consumers of shared calculations rather than independent implementations.
4. Make all configurable capabilities explicit per cooperative.
5. Complete incomplete APIs and persistence paths before expanding the analytics surface.
6. Measure database/query bottlenecks before adding caches, precomputed aggregates or separate services.

Do not introduce Kafka, Redis as a financial source of truth, microservices, Kubernetes or event sourcing as default solutions. MongoDB transactions and a transactional outbox are sufficient for the current product boundaries.

## 2. Existing stack and runtime inventory

| Concern | Current implementation | v2 direction |
|---|---|---|
| Runtime | Node.js; `package.json` does not declare supported engine | Pin supported Node LTS range and test deployment runtime |
| HTTP | Express 5 | Keep; standardise middleware, response envelope and validation |
| Persistence | Mongoose 9 / MongoDB driver 7 | Keep MongoDB; establish schema parity and transaction boundaries |
| Authentication | JWT, bcryptjs | Add active-user/cooperative checks, token version/revocation and capability-based authorization |
| Validation | Joi in selected controllers | Standardise request validation at route boundary |
| Realtime | Socket.IO | Authenticate handshake and authorise room membership |
| Cache/queue | ioredis dependency; Mongo OutboundSms queue | Mongo remains durable source of truth; Redis is limited to Socket.IO Pub/Sub for cross-instance delivery; no generic cache, sessions or worker locks |
| SMS | Mongo-backed OutboundSms + worker + gateway | Optional, capability-gated, transactional outbox and provider-state reconciliation |
| Scheduler | node-cron / scheduler modules | Idempotent jobs with run history and explicit health |
| Analytics | Multiple analytics modules and dashboard layers | Shared metric contracts, bounded queries and common period helpers |
| Export | ExcelJS, JSON2CSV, PDF libraries | Shared report datasets + tested renderers |
| Tests | Jest, Supertest, mongodb-memory-server; limited visible test files | Expand domain integration/contract tests with deterministic fixtures |

Known runtime issues to address:

- `npm run worker` points to `src/workers/smsWorkerProcess.js`, which does not exist in the audited tree. Actual worker code is under `workers/smsWorker.js` and started by `scheduler/smsWorkerScheduler.js`.
- `services/monitoring/helpers.js` uses ESM syntax within a CommonJS repository. Pin the Node version and resolve module format explicitly.
- `models/pricingHistory.js` is empty; `models/monitoring.js` appears legacy/unused and must be checked for references before removal.
- Root runtime/deployment documentation and environment examples are missing/incomplete. Do not read or expose `.env` values during documentation work.

## 3. Target module boundaries

Retain a modular monolith, but enforce dependency direction. Controllers should not own financial rules; reports should not recalculate business facts ad hoc; dashboard layers should not silently swallow errors.

```text
src/ (current repository is root-based; this is a logical target, not a forced folder migration)
  platform/
    auth/                identity, sessions, role/capability policy
    tenancy/             CooperativeContext, tenant query helpers
    settings/            profile, operating details, module capabilities
    audit/               immutable audit records and change history
    observability/       API, worker, database and job health
  domains/
    farmers/              profile, activation, farmer statements
    porters/              profile, authentication, assignments
    milk/                 collection, rates, corrections, cumulative milk
    pos/                  device commands, receipt verification, POS monitoring
    inventory/            products, movements, stock projections, valuation
    feed/                 purchases, revenue, budgets (if confirmed)
    ledger/               balance projection, movements, reconciliation
    settlements/          period calculation, batches, overrides
    payments/             pending/confirmed/failed payment lifecycle
    reports/              shared report datasets and exports
    monitoring/           operational monitoring and alerts
    communications/       outbox, SMS provider, optional gateway delivery
    tasks/                 assignment, status and escalation
  shared/
    database/              sessions, transactions, index policy
    dates/                 Africa/Nairobi period helpers
    money/                 money representation and rounding
    api/                   response envelope, error mapping
    validation/            shared schemas
    testing/                fixtures and contract helpers
```

This is a logical boundary map. Do not perform a sweeping physical folder move as part of the first remediation batch. First make current modules conform to the boundaries; relocate files only when a focused change requires it.

## 4. Cooperative context and capability model

### 4.1 Request context

At the authenticated request boundary, resolve and validate:

- `userId`;
- `cooperativeId`;
- `role`;
- explicit capabilities/permissions;
- account/cooperative active status;
- optional `deviceId` and device approval/ownership state;
- request correlation ID.

Service methods performing tenant-owned operations should accept a trusted context object or explicit cooperative ID. They should not accept a cooperative ID supplied only by a request body.

Every database query touching tenant data must include cooperative scope in the query itself. Fetch-by-ID followed by a later ownership check should be replaced with scoped lookup wherever feasible.

### 4.2 Cooperative settings contract

Introduce or extend a structured settings contract only where the existing product UI and stored fields demonstrate the need. The current Settings and Operating Details screens are the authority for field names and meaning. Do not invent replacement settings fields or move existing values merely to make the model look cleaner.

A possible shape for genuinely optional integrations is:

```js
{
  profile: { /* existing identity, registration, location and contacts */ },
  operatingDetails: { /* exact existing UI fields only */ },
  financialPolicy: {
    allowNegativeBalances: false
  },
  capabilities: {
    sms: { enabled: false, provider: null },
    smsGateway: { enabled: false },
    cashTracking: { enabled: false },
    inventory: { enabled: true },
    feedBudgets: { enabled: false }
  },
  businessTimeZone: "Africa/Nairobi"
}
```

This is an illustration, not approval to create a replacement settings schema. First trace the current frontend request names, route/controller mapper, Mongoose fields, persistence write and read response. Preserve existing cooperative values and enablement behaviour during any migration.

**POS is deliberately not added as a new optional capability flag here.** The established POS product workflows remain part of the application. Device presence, approval, last-seen, sync and health are operational lifecycle facts, not proof that the POS product should be hidden behind a newly invented feature toggle. Do not add `posDevices.enabled` or change existing POS enablement behaviour without source evidence and explicit product direction.

### 4.3 Capability states

For integrations that are genuinely optional under the existing product rules, responses should distinguish:

- `NOT_ENABLED`: the cooperative has not enabled that optional integration;
- `NOT_CONFIGURED`: enabled, but setup is incomplete;
- `OK`: enabled, configured and functioning;
- `DEGRADED`: some operation failed or data is stale;
- `ERROR`: the requested action failed.

These states must not be applied to suppress established POS administration screens. A device can be `NEVER_CONNECTED`, `PENDING_APPROVAL`, `ACTIVE`, `STALE` or `REVOKED` based on actual lifecycle evidence. Do not convert missing telemetry into a healthy state or treat the POS module itself as disabled.

## 5. Canonical data model and source-of-truth rules

### 5.1 Core models

| Domain | Current models | Required design rule |
|---|---|---|
| Identity/tenant | User, Developer, Cooperative | Cooperative boundary enforced at query and service level |
| Farmers/porters/zones | Farmer, Porter, Zone | Deactivation preserves historical references; uniqueness should be cooperative-scoped where intended |
| Milk/feed transactions | Transaction, RateVersion | Immutable accepted event facts; status and idempotency semantics explicit |
| Inventory | Inventory | Product master separate from immutable InventoryMovement records |
| Finance | Ledger, Payment, Settlement, SettlementBatch | Ledger authoritative; payment and settlement lifecycles distinct |
| Devices | Device, SmsGateway | Device identity and gateway identity linked, separately permissioned |
| Messaging | OutboundSms, SmsUsageLedger, provider/rate/balance models | Transactional outbox and provider delivery states |
| Tasks/audit | Task, AuditLog | Task lifecycle and immutable security/financial audit |

### 5.2 Transaction contract

The Transaction model currently combines milk and feed line items. Keep a unified collection if operationally useful, but define a canonical command contract:

```js
{
  operationId: "client-generated-idempotency-key",
  cooperativeId: ObjectId,
  actorId: ObjectId,
  deviceId: ObjectId | null,
  type: "milk" | "feed",
  status: "accepted" | "pending" | "failed" | "reversed",
  businessDate: "YYYY-MM-DD",      // Africa/Nairobi calendar date
  occurredAt: Date,                 // UTC event time
  receivedAt: Date,                 // UTC server receipt time
  lineItems: [],                    // feed basket, if applicable
  amountSnapshot: {},               // rate/unit-price calculation snapshot
  source: "manual" | "pos" | "offline",
  audit: {}
}
```

This illustrates required semantics; it need not be adopted literally without compatibility mapping. The key rule is that date, actor, status, cooperative, idempotency and rate/price snapshots must be consistent for every entry path.

### 5.3 Ledger contract

- Ledger is the authoritative farmer wallet history.
- `Farmer.currentBalance` and `lastLedgerId` are projections only.
- Every balance mutation is a ledger movement and is committed in the same MongoDB transaction as the business operation.
- Every financial movement has a stable cooperative-scoped idempotency key and immutable reference.
- Running balance updates use optimistic concurrency with an exact snapshot and fail on conflict; never silently force-update after losing the concurrency check.
- The deployed persistence runtime is Mongoose 9. Schema `pre` middleware must use synchronous, promise-based or async semantics; do not declare or call the legacy `next` callback. Shared Ledger validation is exercised for both USER and DEVELOPER actors without a database connection.
- For Mongoose 9, `Model.create(documents, { session })` is not sufficient when `documents` contains multiple records: explicitly pass `{ session, ordered: true }`. Apply this to batched ledger entries and transaction-level adjustment evidence. Ordered inserts run sequentially; any failure must abort the enclosing farmer/purchase transaction so ledger entries, balance projections and evidence cannot diverge.
- Settlement period activity, opening balance, closing balance, amount payable, amount owed by farmer and actual payment are distinct properties.
- Money representation must be consistent across all writes, aggregations, exports and formulas. Choose integer minor units or Decimal128 once; do not mix Number and decimal formats halfway.

### 5.4 Inventory movement contract

Add an immutable `InventoryMovement` (or equivalent) record:

- `cooperativeId`, `productId`, `movementType`;
- quantity delta and unit;
- stock before/after;
- source transaction/purchase/reference;
- actor and timestamp;
- unit cost/selling price snapshot where applicable;
- reversal/correction reference.

Use an atomic guarded update for stock projection. Negative stock must be prohibited unless the cooperative has an explicitly approved policy (default should be no oversell). Aggregations must explicitly exclude soft-deleted products.

### 5.5 Settlement/payment model parity

Before new payment routes are added, align `Settlement` and `SettlementBatch` schemas with every field read/written by service/report code. Remove duplicate aliases where possible. Do not let unknown fields be silently discarded and then read back as zero/default.

Payment lifecycle:

```text
CREATED/PENDING -> CONFIRMED
                  -> FAILED
                  -> CANCELLED
```

The settlement amount paid is calculated from confirmed payments only, under a concurrency-safe update. If business rules require an instruction to reserve a payable amount before confirmation, model the reservation separately from actual paid amount.

## 6. Canonical business workflows

### 6.1 Milk collection

1. Resolve trusted user/device and cooperative context.
2. Validate cooperative, farmer, porter, zone, active rate version and collection session/date.
3. Enforce cooperative-scoped idempotency and duplicate rule.
4. Calculate payout from the historical effective rate.
5. In one MongoDB transaction create accepted transaction, ledger credit, balance projection update and SMS outbox intent only if SMS is enabled.
6. Commit and return receipt data. Worker processes notification intent after commit.
7. Correction creates a reversal/adjustment ledger entry and immutable correction audit history; it does not rewrite past ledger movements.

#### Multi-date missed collection batch

- Authenticated administrator workflow: `POST /api/milk/manual/batch`. The existing `POST /api/milk/manual` contract remains unchanged for individual entries.
- The request contains one cooperative-scoped farmer, one porter, and 1–62 rows of `{ collectionDate, collectionShift, litres }`. Rows must use valid non-future Nairobi business dates, AM/PM shifts, positive quantities to two decimal places, unique date/shift pairs, and a maximum inclusive span of 31 days.
- Validate the entire request and duplicate keys before writes. Use each row's rate version effective on its collection date. Create an individual completed milk transaction and `MILK_CREDIT` ledger row per date/shift, maintaining sequential running balances within the MongoDB session.
- Commit all transactions, ledger credits, farmer balance projection, porter totals and the one cumulative `OutboundSms` job in the same MongoDB transaction. Any validation, duplicate, balance-conflict or outbox failure aborts the whole batch.
- Keep `entryMethod: manual` for the existing schema/query contract. Optional `manualBatchId` and `manualBatchSize` fields group the independent transaction rows without changing Android or POS fields.
- Queue one idempotent cumulative SMS per batch, only when the farmer has a phone and cooperative SMS is enabled. The message states period, entry count, total litres, total earned and resulting wallet balance. Single-entry SMS behavior is unchanged.
- Return per-row receipt references and totals plus a canonical `batch_statement` receipt document and original/reprint printable date/shift breakdown. Printing is a client action and does not affect SMS queueing or accounting.

### 6.2 Feed purchase

1. Validate farmer and products within the cooperative.
2. Resolve each line's server-authoritative product, category, unit and price.
3. Check stock and atomically decrement it; create stock movement and feed transaction line per product.
4. Calculate the basket total from server snapshots.
5. For balance method, write one ledger debit tied to the purchase with product-line allocation metadata; the financial report must be able to allocate each line accurately.
6. For cash method, write the agreed cash/revenue accounting record (decision pending) and inventory movements.
7. Commit transaction + ledger/cash entry + stock movements + outbox intent together.
8. Replay with the same operation ID returns the original purchase result without another stock or balance mutation.

### 6.3 Offline synchronization

Offline/device synchronisation is an existing Android-facing workflow and its client contract is protected.

- Preserve the currently deployed Android sync route paths, methods, authentication, request/payload shape, response envelope, status/error semantics and idempotency conventions. Do not replace the Android route with a new generic endpoint or require an Android release.
- Trace the two existing offline paths and their actual consumers before changing either one. A `/api/pos` or `/api/sync` prefix alone is not evidence of which client calls it.
- If shared internal processing is consolidated, retain a compatibility adapter at each existing client boundary. The adapter must translate to the canonical internal command without changing the external request or response contract.
- Validate each batch before writes, or use explicit per-item transactions with documented partial-success semantics. Do not report conflict while silently committing partial financial state.
- Device, actor, farmer, porter, zone, rate, inventory and cooperative references must be scoped and validated.
- Server calculates money, price and stock; the client submits evidence, not authoritative financial outputs.
- Persist accepted raw evidence separately from applied transaction records only where required for dispute analysis.
- Preserve existing client-generated operation identifiers and replay behaviour. Return the established per-operation result shape to the Android client.

### 6.4 Settlement and payment

1. Build opening balance from ledger history before period start.
2. Aggregate eligible period movements using explicit settleable ledger types and Nairobi period boundaries.
3. Calculate period net and closing wallet position separately.
4. Snapshot inputs and validate farmer cached balance against the expected ledger position.
5. Generate settlement/batch with stable idempotency and no money movement until approved settlement stage.
6. Apply the settlement ledger event in one transaction using optimistic balance snapshot.
7. Record payment as pending; confirm/fail/cancel through explicit routes; only confirmed amounts count as cash paid.
8. Reports must reconcile batch, settlement, ledger and Payment records.

### 6.5 SMS / gateway outbox

Monthly summary notifications use the existing outbox (`type: monthly_summary`). The service includes the selected `YYYY-MM` period in the farmer-facing message, formats litres and KES amounts to two decimals, and passes `monthly_summary:{cooperativeId}:{farmerId}:{period}` as the queue idempotency key. The entered litres, gross payout and deductions remain administrator-supplied; net is gross payout minus deductions. A repeated request for the same farmer and month is suppressed by the outbox.

The business transaction writes an OutboundSms/outbox record inside the same MongoDB transaction. A dedicated worker claims only committed jobs, observes cooperative feature settings, and records provider response. Unknown delivery state is not blindly retried without provider reconciliation. Gateway routing is only available where enabled and provisioned.

### 6.6 Administrator broadcast audience resolution

`POST /api/notifications/broadcast` accepts an optional `audience` value: `all` or `milk_deliverers_this_month`. Missing values default to `all` for existing callers. For the milk-deliverer audience, the notification service obtains distinct `farmer_id` values from the current cooperative's completed `type: 'milk'` transactions whose `collectionDate` falls from the first day of the current `Africa/Nairobi` calendar month through today's Nairobi business date. It then resolves active farmer records with non-empty phone numbers and queues one job per farmer through the existing SMS queue path. Pending and failed transactions never qualify. The service, not the browser cache, is authoritative for recipient selection.

## 7. Analytics and dashboard architecture

### 7.1 One metric dictionary

Create shared metric definitions used by dashboard, monitoring, reports and forecast. At minimum:

- completed milk litres and payouts by day/week/month;
- active farmers as distinct farmers with completed deliveries in the selected period;
- averages per farmer versus per transaction (separately named);
- porter/zone totals with completed status and correct tenant association;
- ledger movement by canonical type;
- farmer payable/debt based on latest ledger balance;
- feed sales revenue/quantity by cash vs balance, product and period;
- inventory on-hand, movement totals, threshold alerts and estimated stockout days;
- settlement period net, opening/closing wallet position and confirmed payments.

Each metric definition declares source, filter, formula, denominator, timezone, period and capability dependency.

### 7.2 Dashboard response envelope

Suggested shape:

```json
{
  "asOf": "2026-12-07T11:00:00.000Z",
  "period": {
    "start": "2026-12-07T00:00:00.000Z",
    "nextStart": "2026-12-08T00:00:00.000Z",
    "timeZone": "Africa/Nairobi"
  },
  "status": "PARTIAL",
  "sections": {
    "milk": { "status": "OK", "data": {} },
    "feed": { "status": "NOT_ENABLED", "data": null },
    "devices": { "status": "NOT_ENABLED", "data": null },
    "finance": { "status": "OK", "data": {} }
  },
  "errors": []
}
```

A successful zero is represented as `status: OK` with a zero value. A failure is `DEGRADED`/`ERROR`, not zero. An optional disabled module is `NOT_ENABLED`.

### 7.3 Query strategy

- Use bounded date filters and cooperative compound indexes.
- Avoid full-history `.find().lean()` into application memory for every dashboard call.
- Replace per-device/per-product aggregations with batched pipelines.
- Fetch latest farmer balances with an indexed aggregation; consider a projection collection only after measuring the query at realistic volume.
- Use deterministic daily summaries/materialised views only where query benchmarks prove repeated heavy work.
- Use explain plans and performance tests before adding indexes or caches.

### 7.4 Forecasting and AI advisory

Forecasts must identify training/input period, zero-fill missing business days, disclose confidence basis, and be backtested. Heuristic outputs must be clearly marked estimates. Narrative/AI output must not convert unavailable/partial data into assertions about revenue, risk or cooperative health.

## 8. Security and authorization architecture

- Middleware resolves `UserContext` and verifies user active status, cooperative active status and token version.
- The route/action matrix must distinguish administrator-browser routes from device/Android client routes. Administrator POS endpoints use administrator identity, role and cooperative permissions; device-facing requests retain their established authentication contract.
- Security fixes must not introduce new Android-required headers, login steps, token formats or payload fields. Enforce device/cooperative ownership server-side using the identity and device evidence already present in the established request.
- Before modifying any POS-related route, trace its actual caller. Preserve Android-consumed route definitions and wire contracts; administrator-facing endpoints remain in scope for repair, extension and stricter authorization.
- Role/capability matrix covers every route and sensitive service method.
- Tenant-owned database queries always include cooperative ID.
- Request body cannot set cooperative ID, role, createdBy, running balance, price, payment status, or device ownership.
- Unique keys are tenant-aware when the product rule is per-cooperative: farmer code, porter phone/PIN, zone name, transaction idempotency, payment idempotency, outbound SMS idempotency.
- Public receipt verification returns a deliberately minimised DTO.
- Socket.IO handshake validates JWT and room join checks server-derived cooperative/role; client cannot select arbitrary admin room strings.
- Gateway credentials are hashed for verification; transient plain token retrieval is not retained in long-lived plaintext fields. Never log authorization headers or secrets.
- Rate limit login, PIN auth, registration, receipt verification and bulk notification actions.
- Audit permission-sensitive updates and financial actions with actor, reason, request ID and before/after values.

## 9. Reporting architecture

Reports should have one shared dataset/calculation layer. Exporters (JSON/CSV/Excel/PDF) render the same normalized report object; they should not recalculate figures independently.

Every report output includes:

- cooperative and reporting period;
- timezone and boundary semantics;
- inclusion/status rules;
- whether amounts are operational values, ledger movements, wallet position, payable or confirmed cash paid;
- data freshness/degraded flags;
- source and calculation version.

Report suite:

1. monthly operational report;
2. daily/weekly/monthly milk and administrator-facing POS monitoring, including device and order visibility;
3. feed revenue and product trend;
4. feed budget vs actual (if budget scope confirmed);
5. inventory balance and movement;
6. financial ledger and farmer statement;
7. settlements and confirmed payments;
8. reconciliation/audit exceptions;
9. bank and monthly payout exports.

CSV must use a real encoder (quotes, commas, newlines and UTF-8). Excel tests validate not only sheet names but totals, formats, formulas and privacy boundaries. A one-row CSV is acceptable only if explicitly named an executive summary export.

## 10. Monitoring and observability

Separate two concerns:

### Cooperative operations monitoring

Milk volumes, farmer participation, porters, zones, feed, inventory, settlements, tasks and optional device health.

### Platform runtime monitoring

API liveness/readiness, database connectivity/latency, error rates, slow requests, queue depth/oldest job age, worker process heartbeat, scheduled job status, provider health and resource usage.

Do not report a database/worker failure as a cooperative's low milk productivity. Do not report “100% success” when no transactions exist; use `NO_DATA`/`NOT_APPLICABLE`.

## 11. POS client compatibility and administrator management boundary

There are two separate POS product surfaces. They share the cooperative domain and stored operational data, but they do not share the same change boundary.

### 11.1 Android POS client: preserve its established interface

The Android client owns established sign-in/session, farmer search, milk collection, device communication and offline synchronisation workflows. Its current server-facing integration is a compatibility boundary.

- Preserve its configured public API host, existing endpoint paths, methods, authentication/token conventions, headers, request and response payloads, status/error meanings, idempotency rules and transaction semantics.
- Do not rename, remove, move, split, consolidate or repurpose Android-consumed routes as part of Version 2.
- Do not change Android source, the configured API URL or the client workflow. No Android build/release is required.
- Infrastructure may route the same request to any healthy instance of the same backend release. Internal upstream routing is not an API contract change.
- Backend internal implementation changes that could affect an Android operation require characterization against the existing contract before they are accepted. No new client requirement is an acceptable workaround for a backend defect.

### 11.2 Administrator web POS: part of Version 2

The browser application's POS administration/monitoring page is distinct from the Android client and remains in scope. Administrator-facing improvements include:

- POS monitoring cards, graphs, selected-period summaries, ranking, status filters, exception visibility and data freshness;
- device list/detail, correct metadata display, pending approval, assignment, status, heartbeat/last-seen, sync history and revocation;
- order/transaction monitoring, search, filters, detail and existing status/lifecycle visibility;
- administrator POS/device/order reports and exports;
- cooperative-scoped, role-protected APIs and browser workflows required by these screens.

Use existing models and records first. Trace whether the current product stores an order separately or represents it through existing transaction records before proposing a model or lifecycle change.

### 11.3 Route ownership must be proven, not guessed

Build a route-to-consumer inventory from the actual browser API calls and the Android client's established request contract. Classify each route as Android/device-facing, administrator-facing, shared read-only or platform-level. A route prefix is not sufficient evidence.

- Android/device-facing routes are compatibility-protected.
- Administrator-facing POS/device/order endpoints may be repaired or extended, with authorization and tenant isolation.
- Shared services may be improved only behind adapters that preserve the protected client contract.
- Do not change a device protocol to fix an administrator display problem. Fix the administrator projection/DTO and its admin read path instead.

## 12. Multi-instance backend, load balancing and realtime architecture

### 12.1 Deployment topology

The backend remains one Node.js/Express modular monolith and one API contract. The target deployment may run multiple independent copies of the same backend release behind the project-owned load balancer:

```text
Existing public API host
          |
Project load balancer
      /        \
   API A      API B       (same release and route contract)
      \        /
    MongoDB (durable business source of truth)

    Redis: Socket.IO Pub/Sub only
    One explicitly owned SMS worker
```

The load balancer is a separate project component in front of the backend instances; do not assume the hosting provider's managed routing is the project load balancer. All existing API clients use the same stable public API host and backend route contract. The load balancer changes only internal upstream selection.

### 12.2 Load-balancer contract

- Preserve one public host and TLS identity. For Android/device-facing routes, preserve existing paths, methods, headers, authentication, payloads, response bodies, status codes and error semantics. Administrator/browser APIs may be corrected or extended as part of Version 2 with coordinated frontend changes; the load balancer itself must not introduce or require those API changes.
- Do not split Android POS and browser/admin traffic into new client-specific API services.
- Route only to healthy, non-draining instances running the same compatible application release.
- Preserve WebSocket upgrades. Use session affinity only if a verified existing Socket.IO client uses HTTP polling through the load balancer.
- Configure trusted proxy handling for the actual proxy chain; do not trust arbitrary forwarded headers.
- Never automatically replay POST, PUT, PATCH or DELETE after an ambiguous upstream failure. The application may have committed the operation even when the response was lost.

### 12.3 Redis and Socket.IO

Redis is introduced for one defined purpose in this phase: the Socket.IO Redis adapter's cross-instance Pub/Sub.

- MongoDB remains authoritative for cooperative data, transactions, farmer ledger, settlements, payments, inventory, devices, gateway records and durable SMS jobs.
- Do not use Redis as a financial source of truth, durable queue, browser session store, generic application cache, distributed worker lock or replacement for MongoDB.
- Authenticate the Socket.IO handshake using the established user identity token. Preserve the current stateless eight-hour user JWT contract; do not introduce refresh-token routes or Redis-backed sessions as part of this work.
- Derive room membership on the server from verified identity, cooperative and role. Never honour arbitrary client-selected privileged room names.
- Inventory the actual browser Socket.IO consumers and backend publishers/audiences before defining event rooms or changing event names/payloads. Do not invent publishers or audiences.
- Redis outage must produce an explicit realtime-degraded state. Ordinary HTTP/API operations that do not depend on Redis remain available when their other dependencies permit.
- Pub/Sub events missed during an outage are not durable or replayed. Clients reload authoritative state through the API after reconnecting.
- Do not claim cross-instance realtime health for a mixed pool of old in-memory-adapter and new Redis-adapter instances.

### 12.4 SMS worker ownership and provider rate limits

API replica count must not change SMS delivery throughput.

- Separate API-only startup from worker startup. API instances must not each start an SMS worker or low-credit recovery loop.
- Run one explicitly owned worker process for the existing Mongo-backed queue. Keep durable job state in MongoDB.
- Preserve conditional job claiming, cooperative-scoped idempotency and the existing queued/processing/sent/failed/unknown semantics.
- Keep provider rate limiting and credit-block behaviour correct under the configured concurrency. A process-local limiter is not a valid global limit if multiple workers can send concurrently.
- Do not blindly retry an UNKNOWN provider outcome. Reconcile with provider evidence before any retry.
- Worker shutdown must account for in-flight provider calls and leave uncertain delivery in an explicit UNKNOWN state rather than silently resending it.

### 12.5 Application lifecycle, readiness and draining

- Make server, Socket.IO, Redis publisher/subscriber clients, scheduler and worker startup explicit and independently owned.
- Expose separate liveness, API readiness and realtime readiness. Redis Pub/Sub degradation must not be mislabeled as total API failure where normal API routes remain available.
- Mark an instance draining and remove it from new load-balancer traffic before disconnecting sockets or terminating in-flight requests.
- Close the HTTP listener, Socket.IO, Redis clients, worker and MongoDB resources once, in a defined order, with a bounded shutdown deadline.
- Report instance identity, readiness, Redis adapter state, worker heartbeat, queue age, request latency/error rate and drain progress without exposing secrets.

## 13. Tests and verification strategy

### Domain tests

- Cooperative context and ownership enforcement for every domain.
- Role/capability table including negative tests for every sensitive route.
- Milk create/correct/reversal, duplicate and historical rate version.
- Feed multi-item purchase, stock race, cash vs balance, failed transaction rollback, SMS outbox atomicity.
- Sync replay, partial conflict semantics, tenant mismatch and offline timestamps.
- Settlement generation and concurrency, field persistence, opening/period/closing values, override, payment state and duplicate payment prevention.
- Inventory movement roll-forward, restock, threshold and soft-delete exclusion.
- Device lifecycle, never-seen, stale heartbeat, metadata persistence and cross-cooperative rejection.
- Administrator POS monitoring, order/transaction views, device management and their route-level role/tenant checks.
- Android POS request/response compatibility tests that confirm existing endpoints and payloads remain unchanged without building or modifying the Android client.

### Analytics/report tests

- Same fixture data queried through dashboard, monitoring, report and export must produce matching canonical totals.
- Pending/failed/unknown transactions are excluded from completed operational values.
- Nairobi midnight, month-end and DST-independent date fixtures.
- Zero-activity days included in average calculations.
- Per-farmer average uses distinct farmer denominator.
- Feed product revenue chart receives real per-product line totals.
- Settlement report keeps period net separate from opening/closing carry-forward and confirmed payments.
- `NOT_ENABLED`, `NOT_CONFIGURED`, `DEGRADED`, `OK` and genuine zero states.

### Operational verification

- Pin Node version and test the actual entrypoint/module format.
- Test worker start/stop and graceful shutdown with in-flight work.
- Test Mongo transaction behaviour using replica-set-capable test database.
- Run `npm test`, type/lint commands if present, and route smoke tests against deterministic local configuration. No test result is claimed by this document.

## 14. Implementation sequence

The implementation is the full Version 2 backend, not only the scale-out slice. Work in coherent code batches and reserve the dedicated verification/debug pass for the completed Version 2 changes rather than repeatedly running the entire legacy test suite after each small edit.

1. **Pre-code trace:** map each existing module, UI/API consumer, route, model and persistence path. In particular, classify Android POS routes separately from administrator POS monitoring/device/order routes. Resolve any product rule that code cannot establish.
2. **First coding batch — SMS and gateway:** repair the existing SMS worker entry point and ownership, gateway authorization freshness, cooperative-scoped queue idempotency, permissions, secret handling, delivery-state safety, provider rate limits and graceful worker stop. Preserve existing provider behaviour and Mongo-backed queue semantics.
3. **Security and tenant isolation:** complete the route/action permission matrix, active user/cooperative checks, tenant-scoped queries, safe registration, device/cooperative binding without changing Android request formats, mass-assignment protections and Socket.IO room authorization.
4. **Core operations and ledger:** repair existing farmer, porter, zone, milk, correction and cumulative-total paths. Preserve `Farmer.currentBalance`, `lastLedgerId` and `ledgerUtils.updateFarmerBalance()`; enforce atomic/idempotent writes and reconciliation.
5. **Feed and inventory:** repair feed purchase cash/balance accounting, idempotency, stock concurrency, product-line attribution and existing feed-budget/settings persistence. Preserve current product-price behaviour and historical sale snapshots.
6. **Settlements and payments:** align existing schemas, period/opening/closing semantics, payment lifecycle, concurrency, reports and bank exports.
7. **Management and intelligence:** repair dashboard metrics and failure states, POS administrator monitoring, device administration, order visibility, operational monitoring/tasks, reports/charts/exports and existing Settings/Operating Details.
8. **Scale-out and lifecycle:** separate API and worker roles, implement Socket.IO Redis Pub/Sub, health/readiness/draining and project load-balancer compatibility. Do not change Android API contracts.
9. **Dedicated Version 2 verification/debug pass:** run focused new Version 2 tests and integration checks against deterministic data and two independent backend processes where applicable. Do not claim the legacy suite passes unless it is actually run; no code or production readiness is implied by the documents alone.

## 15. Architecture critique: what not to overbuild

- **Do not** rewrite the backend framework or convert to microservices.
- **Do not** introduce Kafka or event sourcing to fix missing atomic transaction boundaries.
- **Do not** use Redis as a financial ledger or authoritative queue state.
- **Do not** add blanket caching before query plans and latency are measured.
- **Do not** rebuild every dashboard card as a separate endpoint.
- **Do not** create a general-purpose feature-flag platform; cooperative capabilities can start as a small, typed settings object.
- **Do not** create a second cash ledger until the cash-sales accounting rule is agreed.
- **Do not** implement operating-hours fields without inspecting the real Settings UI and confirming their meaning.
- **Do not** mark optional modules as required or use their absence to reduce health score.

The correct v2 approach is deliberately boring: one source of truth, one set of metric definitions, strict tenant ownership, atomic business commands, honest module status, stable Android POS contracts, useful administrator POS management and tests proving the same numbers across every surface.

## 16. Version 3 roadmap extension

The integrated V2 backend is the base. Roadmap work remains additive and keeps every Android POS contract unchanged.

### 16.1 Dashboard and report enrichment

- `/dashboard/summary` gains structured `feed`, `settlements` and `inventory` blocks using the queries already present in `summaryLayer`. No new dashboard route duplicates those values.
- `GET /reports/month-over-month` returns the selected month next to the previous month using the same operational, financial and settlement builders. It stays a separate read because computing a second period inside `/reports/monthly` doubled that response time; the comparison carries its own period metadata and `null` changes where no previous value exists.
- Financial report data adds month `MILK_CREDIT` totals per farmer and a cooperative payout total. Report farmer rows expose actual payout where a ledger credit exists.

### 16.2 Import Center

- `models/importJob.js` stores cooperative-scoped job metadata, mapping, row decisions, summary, initiator and commit result.
- `services/importers/fileParser.js` parses bounded CSV/XLSX buffers.
- `services/importers/farmerHandler.js` implements field aliases, auto-mapping, validation, duplicate/conflict detection, create-only commit and explicit bank-field approval.
- `controllers/importController.js` and `routes/importRoutes.js` expose template, preview, history, detail, commit and error-report endpoints under `/api/imports`.
- `routes/index.js` mounts imports for `SUPER_ADMIN` and `ADMIN`. `express.json` remains globally limited; the import router applies its own bounded limit for base64 uploads.
- `AuditLog` gains import actions so successful and failed jobs leave an audit record without storing sensitive row content.

### 16.3 Non-negotiable import rules

1. Cooperative ownership comes from the authenticated user.
2. Farmer creation reuses `farmerService.createFarmer`; no second farmer model or financial path.
3. Existing farmers are skipped by default; bank updates require approved field names per row.
4. Retries return the stored result and the unique farmer-code index prevents duplicate creation.
5. No balance, ledger, transaction, settlement, payment or receipt write is reachable from the importer.
6. Bank statement and payment imports are excluded until a reconciliation workflow exists.

## Broadcast SMS result contract

`notificationService.sendBroadcast` resolves recipients from authoritative farmer records before queueing. Return one human-readable result entry per resolved recipient: `name`, optional `farmerCode`, `phone`, and `status` (`queued` or `failed`), with a safe failure reason where one exists. Keep raw farmer ObjectIds and database internals out of the response `details` array. `total`, `queued`, and `failed` must reconcile with the returned entries. Queue acceptance is not provider delivery; API and UI wording must retain that distinction. This is a response contract, not a persistent schema or SMS worker change.


## 2026-12 feed receipt and collector attribution contract

### Authoritative data
Reuse the existing `Transaction` model. Feed line items remain individual `type: 'feed'` transactions grouped by the existing `purchaseId` and common `receipt_num`. Add `collectedBy` (string, trimmed, length-bounded) to the schema and persist the same value on each line created by one purchase. Keep this separate from authenticated `adminId`/`admin_id` and `createdBy`, which identify the staff account that recorded the sale. Do not automatically map it to `porter_id`. Existing historical feed transactions remain valid with `collectedBy: null`.

### Receipt response and idempotency
Extend `formatFeedReceipt` to return both the unchanged `sms` representation and a deterministic compact thermal `printable` representation. The printable document is an aggregate over the complete grouped purchase, not a single line item. Target 32 columns: render each ordinary product as one row containing product name, quantity/unit, unit price and line total (for example `Dairy Meal 2 bag @1,800=3,600`); wrap only when a long product name requires it. Keep receipt number, timestamp, cooperative, farmer/code, grand total, payment method and collected-by name. Show the resulting wallet balance for balance-funded purchases, but omit it for cash purchases because cash does not change the farmer wallet. Return the receipt document from `/feed/purchase` only after the existing Mongo transaction commits. A duplicate-key replay should rebuild the same print document from existing transaction lines rather than returning `receipt: null` or creating new financial effects.

### SMS/provider separation
`services/smsService.js` queues normal receipt messages with `deliveryRoute: 'celcom'`; `workers/smsWorker.js` instantiates `CelcomSmsProvider` and claims/sends the direct Celcom queue. This is independent of the Android SIM gateway path (`deliveryRoute: 'gateway'`). Keep Celcom intact. Treat server gateway endpoints/models as legacy until all other clients and pending gateway jobs are checked; Android runtime removal alone does not authorize deleting backend legacy support.

### Compact thermal layout
Milk and feed printable text targets a 32-column thermal slip. Milk output contains a concise receipt/date line, farmer identity, litres, month total, earned amount and wallet balance. Feed output places quantity/unit, unit price and line total together with each product name on one row where possible; long names wrap, never silently truncate. Use one separator around the transaction summary rather than a heading for each numeric field. Keep the SMS string independent and unchanged.

### Transaction safety and tests
The printable receipt is a read-only projection of committed transaction data. A failed print must not roll back the purchase or cause a re-purchase. A repeated purchase request must not decrement stock, add ledger entries, or queue duplicate SMS. Cover cash and balance methods, multi-line purchases, line-width limits, long product names, legacy records without `collectedBy`, and idempotent replay.


## 17. 2026-12 workstreams: durable offline milk, post-commit SMS and feed hardening

### Offline milk transaction contract
- Backend endpoints: `GET /api/pos/offline-data` and `GET /api/pos/current-rate` are portal/porter-authenticated cooperative-scoped reads for bootstrap only. Writes and sync remain device-authenticated (`POST /api/pos/milk`, `POST /api/sync/batch`, `POST /api/sync/deltas`).
- Milk transaction audit fields: `clientId`, `collectionDate`, `collectionShift`, `collectionTime`/`collectionDate` alignment, `clientRateSnapshot`, `clientRateVersionId`, and stored server `rate_version_id`. Invalid/mismatched audit metadata is rejected; financial calculations always use the resolved server rate.
- Backend commits milk transaction, ledger/balance and stock changes atomically. Only after commit does `transactionService` queue the Celcom receipt job using deterministic idempotency key `milk_receipt:<transactionId>`. Sync/delta responses attach `smsQueueStatus` (queued, already queued/not duplicated, unknown, not requested); duplicate submissions return `not_duplicated` without SMS repetition. SMS queue failures are caught after commit and never abort an accepted transaction.
- Local persistence lives in the Android client (`local_milk_transactions` + `sync_outbox` + cached bootstrap data) with explicit single-flight draining and retained rejected records; server remains source of truth.

### Feed idempotency and period snapshots
- `services/feedPurchaseService.js` validates `clientIdempotencyKey`, queries cooperative-scoped prior rows on the base key, creates per-line `Transaction` rows with deterministic keys (`base`, `base:<index>:<productId>`), checks authoritative stock via atomic inventory updates, writes balance wallet debit or cash-sale ledger (`FEED_CASH_SALE`, no wallet change), and stores `receiptSnapshot` plus `feedPeriod`.
- `utils/feedPeriodUtils.js` computes inclusive Nairobi closing-day periods (default 22, range 1-28) with half-open boundaries and day-level period keys; `models/cooperative.js` / `services/cooperativeService.js` validate and audit `feedClosingDay`. Historical transactions keep their snapshotted period.
- Duplicate purchase replay loads the existing purchase and related lines, returns the stored receipt snapshot (or deterministic fallback for legacy rows) with `reprint: true`, `duplicate: true`, settlement/reference metadata, and performs no stock, ledger, or SMS writes.
- `utils/receiptFormatter.js` emits both the preserved compact SMS form and the 32-column `printable` aggregate with ORIGINAL/REPRINT copy, receipt number, transaction reference, items, totals, payment method, collector and conditional wallet balance.
- Controller queues feed receipt SMS only after transaction commit; duplicates/replays never re-queue SMS. Web admin printing uses a browser print window after acceptance; feed printer hardware compatibility is not verified.

## 18. Canonical receipt contract and printing boundary (2026-12)

- `utils/receiptFormatter.js` remains the pure presentation boundary. `formatMilkReceipt`, `formatMilkBatchReceipt` and `formatFeedReceipt` now also return a `document` (`schemaVersion: dairyhub.receipt/v1`) and `copies: { original, reprint }` built from the same authoritative arguments as the preserved `sms` and `printable` strings.
- Document fields: `receiptType` (`milk_collection`/`feed_purchase`/`batch_statement`), `receiptNumber`, `transactionReference`, `issuedAt` where supplied, cooperative short name, farmer name/code, currency, type-specific milk, batch or feed fields, and the backend-selected base `copy`. Milk document carries litres, cumulative litres, payout, wallet balance, collection date/shift. Batch statement carries the date/shift entries, totals, wallet balance and covered period. Feed document carries items (name, quantity, unit, unitPrice, lineTotal), total, payment method, collected-by and conditional wallet balance. Values are copied from authoritative transaction/snapshot inputs, never recalculated by clients.
- `copies.original` and `copies.reprint` contain backend-rendered 32-column thermal text with `COPY: ORIGINAL` or `COPY: REPRINT`. `printable` remains the default text for backward compatibility (reprint text for duplicate feed replay). `sms` is unchanged.
- Controllers return `receipt.document` and `receipt.copies` additively on committed milk/feed responses. Legacy clients can continue using `receipt.printable`.
- No print job, printer transport or failure is stored as a financial write. Clients own local job queues and diagnostics; printing never causes a transaction retry or reversal.

### Android farmer-history contract

- `GET /api/pos/farmer/id/:farmerId/history?limit=&offset=` is the preferred device-authenticated history route. The legacy farmer-code route remains supported.
- Both controllers pass an explicit options object containing `limit`, `offset` and token-derived `cooperativeId`; the ID route additionally sets `byId: true`. The service resolves the farmer using the requested identifier and verifies cooperative ownership.
- The operational transaction query applies `$skip` and `$limit`, sorts by collection business date then server timestamp, and returns `pagination: { limit, offset, total, hasMore }`.
- Each transaction exposes stable `id`, `receiptNum`, `timestamp`, `collectionDate`, `collectionShift`, `status`, `litres`, `porter` and `zone` fields. Financial history and balances remain sourced from the ledger.

### Porter AM/PM shift summary

- `GET /api/pos/porter/my-shift-summary?date=YYYY-MM-DD&shift=AM|PM` is device-authenticated. Porter identity and cooperative scope come from the verified token, not query parameters.
- The query includes only completed milk transactions for the authenticated porter, exact `collectionDate`, and exact `collectionShift`.
- The response contains the individual farmer/receipt/quantity rows, total litres, total stored payout, and a printer-ready summary. Empty shifts return no printable document.
- This is a read-only report. It does not close a shift, mutate transactions, send SMS, or include locally queued/unconfirmed entries.

## Addendum — Platform-developer milk-rate reconciliation

### Ownership and access

Milk-rate reconciliation is a platform operation, not a cooperative administration action. Expose it under the existing /dev router guarded by developerAuth. Tenant-owned data reads and writes must include the selected cooperativeId in every query. Do not route this capability through cooperative JWT pricing permissions or the Android POS surface.

### Data and calculation

Keep Transaction and its original MILK_CREDIT ledger movement as accepted historical facts. Add a reconciliation run model and transaction-level adjustment model. The run stores cooperative, target RateVersion, inclusive business-date range, reason, developer actor, preview hash, status and totals. Each adjustment item stores its source transaction, farmer, source/target rate snapshots, original and target payout, amount credited, reconciliation and associated farmer ledger ID.

Add a unique compound index on cooperative + transaction + target rate version. This is the durable idempotency boundary: a transaction can receive one reconciliation credit for a given target version. For later rate increases, calculate the remaining amount against the original transaction payout minus all prior rate-reconciliation credits, not just the most recent run.

The preview service validates the cooperative, target milk rate version, date range and completed milk transactions; resolves each stored source rate version; treats unresolved versions as ineligible rather than guessing; computes target payout using the normal two-decimal milk payout rule; subtracts prior reconciliation credits; and returns affected transactions/farmers, litres, source-rate breakdown, original and target payouts, remaining credit and excluded-row counts. It hashes the ordered source transaction IDs and all rate/amount inputs so apply can reject a stale preview.

### Apply transaction boundary

Mark a preview as applying with a conditional state transition. Recompute and compare its snapshot hash before writing. Process one farmer group per MongoDB transaction rather than opening one large transaction over an entire cooperative period. Within each farmer transaction:
- Reload the farmer by both ID and cooperative.
- Insert a positive MANUAL_ADJUSTMENT ledger movement with a reconciliation/farmer idempotency key and developer actor metadata.
- Update Farmer.currentBalance and lastLedgerId through updateFarmerBalance() with an exact prior-balance condition; abort if the guarded update fails.
- Insert one adjustment item per transaction, each linked to the aggregate farmer ledger credit. The unique adjustment index prevents duplicate credit when separate runs overlap.
- Commit the farmer's ledger and adjustment items together.

The run records completed/failed farmer groups and final COMPLETED/PARTIAL/FAILED status. Retry is performed by creating a fresh preview; already credited transactions show zero remaining. Never rewrite source transactions, original milk ledger rows or porter aggregates.

### Actor and audit

The current ledger schema requires createdBy to reference a cooperative User, while developer actions authenticate as a platform Developer. Do not falsely attribute this credit to a cooperative user. Extend ledger actor metadata to represent a developer actor while preserving existing user-created rows. Add milk-rate reconciliation actions to platform audit logs. Rate changes must retain the optional operator reason on RateVersion and emit a MILK_RATE_UPDATED audit event with actor, cooperative, before/after rates and effective date.

### Money and settlement

Preserve current milk payout rounding to two decimal places. Rates are whole-KES inputs in the existing UI, but fractional litres legitimately produce calculated amounts such as 0.5 L × KES 3/L = KES 1.50; do not round calculated credits to whole shillings. Positive MANUAL_ADJUSTMENT is already included in SETTLEABLE_TYPES, so the credit enters settlement period activity when posted. No SMS, receipt or Android client change is part of reconciliation.

### Deliberately excluded

No automatic source-history rewrite, SMS, notification, porter volume update, Android API change, automatic negative clawback, new worker, microservice or event-sourcing layer. Keep the existing Node/Express/Mongoose modular monolith.

## Platform developer workflow: permanent milk transaction purge

### Ownership and endpoints

This is a platform maintenance operation, not a cooperative feature. Implement it behind the existing `router.use(developerAuth)` in `routes/developerRoutes.js`; do not add it to `milkRoutes`, cooperative services, normal farmer services, or Android POS endpoints. The expected admin-only contract is:

- `POST /api/dev/milk-transaction-purges/preview` with exactly one of `{ transactionId }` or `{ receiptNumber }`.
- `POST /api/dev/milk-transaction-purges/:transactionId/execute` with `{ previewHash, receiptNumber, confirmReceiptNumber, reason }`.

The controller obtains the developer actor from `req.user`, and IP/user-agent from the request. It does not accept actor, cooperative, farmer, payout, balance, or porter identity from the client. The service owns all target resolution and dependency checks.

### Preview and dependency model

`milkTransactionPurgeService` resolves one exact `Transaction` in a single cooperative, requires `type: milk` and `status: completed`, then validates that its `farmer_id` and `porter_id` exist in that same cooperative. The preview contains a bounded, human-readable impact summary and a deterministic fingerprint over the target, linked ledger rows, farmer balance/last-ledger projection, porter totals, relevant settlement records/batch status, milk-rate adjustment evidence, manual-batch siblings, outbound SMS jobs and SMS usage records. The preview must not mutate data.

The original manual and POS collection paths create a `MILK_CREDIT` linked by `transactionId`; the farmer milk-correction path can additionally create signed `REVERSAL` rows linked to the same transaction. The service requires exactly one original credit, permits only valid linked reversals, and checks that their signed sum equals the transaction's current payout. Later farmer wallet activity is not itself a blocker. The service loads the complete farmer ledger in deterministic `(timestamp, _id)` order, derives the opening balance from the first persisted movement, treats `FEED_CASH_SALE` as a non-wallet revenue event that does not own `Farmer.lastLedgerId`, and validates that every signed wallet movement is finite, removes the selected transaction's linked movements, and recomputes the running balance for every surviving row. It verifies the existing farmer `currentBalance`/`lastLedgerId` projection against the existing final ledger row before allowing a replay. A missing/extra linked entry, unsupported linked ledger type, payout mismatch, pre-existing running-balance chain mismatch, malformed ledger movement or farmer projection mismatch remains a blocker. Purge must not silently repair a separate accounting inconsistency. The preview reports the count and old/new balances for all rows that will be rewritten. Other transaction rows and historical receipt snapshots are not rewritten.

The transaction's collection business date determines the Nairobi accounting year/month. A non-failed/non-cancelled settlement batch for that cooperative/month, a settlement snapshot for that farmer/month, payment records or settlement ledger dependencies block purge. Milk-rate reconciliation is transaction-aware: each `MilkRateAdjustment` references a shared farmer-level `MANUAL_ADJUSTMENT` ledger row. Before purging, the service loads every adjustment sharing that ledger row and proves the row's amount equals the sum of those adjustment records. It removes only the selected transaction's adjustment record(s), reduces the shared ledger amount by their exact sum, or deletes the aggregate ledger row only when no adjustment records remain; the ledger replay then updates subsequent balances. An inconsistent amount, missing row or ambiguous link blocks purge. Reconciliation-level summaries and audit records remain as historical evidence. A multi-entry `manualBatchId` is not individually purgeable because its one summary receipt and SMS cover several independent deliveries; a single-row batch can be handled as one transaction.

SMS jobs are found through their persisted receipt/transaction/batch metadata. Preserve every `OutboundSms` row and every `SmsUsageLedger` row, including message text, metadata, retry history, provider response/message ID, status, cost and delivery evidence. A job in `processing` blocks while its provider request is in flight. A job in `queued` is changed to `cancelled` in place inside the purge transaction; the write is conditional on `status: queued`, so a concurrent worker claim wins or the purge rolls back. The worker claims only `queued`, so a cancelled job cannot be sent after purge. Jobs already `sent`, `delivered`, `undelivered`, `failed`, `cancelled`, `expired` or `unknown`, and provider usage/billing rows, do not block purge and are retained unchanged. Every linked job receives a `metadata.purgeDisposition` marker; automatic low-credit recovery and administrator retry must exclude marked jobs so a failed historical receipt cannot be re-sent later. Preserve non-queued job status, message, retry/provider response and provider message ID. Never delete SMS history or imply that an SMS already sent can be recalled. QR/receipt fields stored on the transaction disappear with that transaction. Do not rewind receipt counters, server sequence counters or device sequence state.

Porter correction logic currently adjusts litres but does not decrement the transaction count. The purge uses the transaction's current litres and requires sufficient persisted `totals.litresCollected` and `totals.transactionsCount` before applying a guarded decrement. A mismatch is a blocker, not a reason to run a broad aggregate repair.

### Atomic execution and audit

Execution runs in a MongoDB session transaction. It re-resolves the same target and rebuilds the entire preview fingerprint within the session; a changed fingerprint or any blocker rejects the operation. The client must confirm the exact receipt number and supply a meaningful reason. Guard the farmer's existing balance/last-ledger projection and porter totals optimistically. Delete only the exact target transaction and its validated linked ledger rows/adjustment evidence; reduce or delete the selected shared rate-adjustment ledger movements; then update every surviving ledger row whose recomputed `runningBalance` differs. Set `Farmer.currentBalance` and `lastLedgerId` to the replayed final state through the canonical balance-update path. Do not alter unrelated transaction rows, historical wallet snapshots on receipts, external payment/provider records or settlement records. The ledger rebase, adjustment reduction, farmer projection, porter totals, transaction deletion and audit insertion all commit atomically.

Append `MILK_TRANSACTION_PURGED` to the developer audit action enum. Insert the audit record inside the same transaction and make it mandatory: record developer actor, target transaction ID, receipt, cooperative/farmer/porter IDs, reason, timestamp, deleted ledger IDs, cancelled queued-SMS job IDs, retained SMS job/usage IDs and before/after balance/porter aggregates. Do not copy sensitive phone numbers or message content into the audit. If the audit write fails, abort the purge. The audit record is the retained evidence; the operational transaction and its validated direct accounting rows are removed.

### Build order and verification

1. Add the requirements and this design before implementation.
2. Implement the purge service and pure ledger-replay/dependency helpers; test missing/ambiguous IDs, wrong transaction type/status, tenant mismatch, missing credit, extra linked ledger type, amount mismatch, later credits/debits, interleaved ledger rows, pre-existing chain mismatch, shared rate-adjustment credits, stale farmer projection, porter underflow, settlement snapshots/locks/payments, multi-row batches, every SMS state, queued-job cancellation, in-flight worker claim races, retained-job retry exclusion, low-credit recovery exclusion and provider-usage evidence retention.
3. Test successful tail deletion, corrected milk transaction deletion with a linked reversal, exact counter restoration, no sequence-counter rewind, mandatory audit rollback, stale-preview rejection, optimistic concurrency conflict and full transaction rollback on injected failure.
4. Add controller/routes only inside the developer boundary and verify missing/wrong developer key is rejected.
5. Add the Developer Portal preview/confirmation UI using its dedicated `developerService` Axios client and `X-Developer-Key`; verify no cooperative JWT or normal `/milk` UI can invoke the operation.
6. Run targeted backend tests and the frontend production build. Do not delete the historical Peter Karani record as part of implementation or test against production data. A real purge requires a separate, reviewed execution after the feature and its safety checks are deployed.
### Purged-request replay protection

The transaction is deleted, so its ordinary unique `idempotency_key` index no longer prevents an offline retry from recreating it. The mandatory `MILK_TRANSACTION_PURGED` audit metadata therefore retains the old idempotency key plus the POS device ID/sequence when available. `utils/purgedTransactionGuard.js` checks that tombstone before the normal duplicate lookup in online POS, offline delta reconciliation, manual single entry and manual batch entry. Offline reconciliation converts only `PURGED_TRANSACTION_REPLAY` into a per-delta conflict; database errors are not swallowed. This audit metadata is a minimal replay tombstone, not an operational transaction record.


Porter collection volume is persisted and displayed with three-decimal precision. The purge uses three-decimal arithmetic for porter litres and two-decimal arithmetic only for monetary ledger amounts. A recorded volume such as `20.567` litres must be reversed as `20.567`, not rounded to `20.57`.

## 2026-12 remediation contracts

### Canonical milk receipt snapshot
- New shared contract helper builds and persists a canonical milk receipt snapshot (`receiptSnapshot`) on the Transaction during the same MongoDB transaction as ledger/balance/stock writes. It uses committed transaction fields, farmer/cooperative identity, authoritative server `rate`, payout, wallet balance after (nullable) and cumulative monthly litres via the shared formatter.
- `reconcileDeltas` returns canonical result items for both `success` and `duplicate`: canonical `data` includes receipt reference, farmer/cooperative display identity, authoritative litres/rate/payout, nullable wallet balance and `receipt` (`receiptNum`, `printable`, `copies`, `document`). Duplicate replay uses the stored snapshot so first acceptance and replay contracts are equivalent. `recordMilkTransaction` uses the same snapshot for `/pos/milk` and duplicate responses.
- `formatMilkReceipt` accepts nullable wallet balance honestly (`walletBalance: null`, unavailable thermal/SMS wording); numeric zero remains a valid displayed balance.

### SMS intent state machine
- Milk transactions carry `sms_receipt_intent` committed with the transaction: `{status, idempotency_key, recipient, message, job_id?, queued_at?, last_error?}`. Post-commit `queueMilkReceiptSmsForTransaction` reads/uses the intent, calls backend SMS queueing with deterministic `milk_receipt:<txId>`, and conditionally updates only from `pending`. Non-disabled failures leave the intent pending/retryable and return `unknown`.
- Duplicate replay recovers only a pending intent; already queued/disabled/not_requested or legacy rows return `not_duplicated` without sending. `attachSmsStatusToSyncResults` applies the same recovery and reports SMS status separately from canonical receipt acceptance.
- `posService.searchFarmersService` and `getOfflineBootstrapService` project `currentBalance` as finite number or null, preserving authoritative 0.
