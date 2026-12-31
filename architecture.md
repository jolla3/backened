# Dairy Cooperative Backend — Architecture (v2)

**Repository:** `jolla3/backened`  
**Reviewed source baseline:** `main` at `b30735995d3d6f68eb11ef6d6529474969de097d`  
**Architecture direction:** modular monolith with explicit domain contracts, transaction boundaries and cooperative capability configuration.  
**Status:** implementation architecture with the 2026-12 feed accounting reconciliation implemented on the delivery branch. Production migration is dry-run/read-only tooling only and remains gated on operator review.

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
Extend `formatFeedReceipt` to return both the unchanged `sms` representation and a deterministic compact thermal `printable` representation. The printable document is an aggregate over the complete grouped purchase, not a single line item. Target 32 columns: render each ordinary product as one row containing product name, quantity/unit, unit price and line total (for example `Dairy Meal 2 bag @1,800=3,600`); wrap only when a long product name requires it. Keep receipt number, timestamp, cooperative, farmer/code, grand total, payment method and collected-by name. For new deferred balance purchases show the unchanged wallet, outstanding deferred feed debt and recovery settlement period; omit wallet/wallet-result wording for cash purchases because cash does not change the farmer wallet. Historical legacy balance receipts retain balance-wallet wording only when factually describing the legacy wallet debit. Return the receipt document from `/feed/purchase` only after the existing Mongo transaction commits. A duplicate-key replay should rebuild the same print document from existing transaction lines rather than returning `receipt: null` or creating new financial effects.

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
- `services/feedPurchaseService.js` validates `clientIdempotencyKey`, queries cooperative-scoped prior rows on the base key, creates per-line `Transaction` rows with deterministic keys (`base`, `base:<index>:<productId>`), checks authoritative stock via atomic inventory updates, writes a deferred balance feed charge (`feedAccountingModel: 'DEFERRED_DEBT'`, no purchase-time wallet row, wallet before=after, `balanceAdjusted: false`) or a cash sale (`CASH_SALE`, no wallet row), allocates recovery through the non-wallet `FeedRecoveryAllocation` subledger, and stores `receiptSnapshot` plus `feedPeriod`. Historical rows without the marker remain `LEGACY_WALLET_DEBIT` and are not rewritten.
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

## 2026-12 feed accounting reconciliation architecture (implemented)

This section records the pre-fix source audit and the implemented model for feed purchases, feed periods, milk settlements and payments. It supersedes the earlier claim in section 17 that the monthly settlement engine is unchanged for feed accounting. The model is additive to the existing Ledger/Farmer projection; it does not introduce a second general cash ledger.

**Implementation status (verified 2026-12-31):** M1–M6 plus deferred feed debt conservation are implemented. Wallet writers use per-farmer serialized posting with `Ledger.postingSeq`, guarded `Farmer.currentBalance/lastLedgerId` updates and `runWalletTransaction` retries. Online/offline feed acceptance snapshots Nairobi business dates and effective-dated closing-day policy, creates immutable `Transaction` sale lines plus non-wallet `FeedRecoveryAllocation` records, and uses guarded `SettlementBatch` period locks. `FeedReturn` supports idempotent line-level partial returns with cumulative caps, cash refunds without wallet rows and balance credits with one `REVERSAL_CREDIT` allocation. `settlementService` implements v2 entitlement/carry, one `SETTLEMENT` transfer, liability opening, atomic payment reservations, confirm/cancel/fail/reverse transitions and dual-control `LiabilityAdjustment` write-offs/reinstatements, including payments/reversals on closed batches. Accounting report APIs and v2 bank/summary exports are implemented in `services/reports/accountingReportService.js` and report controllers/routes. `services/migrationReconciliationService.js` plus dry-run-only `scripts/reconcileLegacyAccounting.js` inventory legacy exceptions without mutating production data. Backend verification: `npx jest --runInBand --silent` passes 38 suites / 229 tests, including `__tests__/milestone6AccountingLifecycle.integration.test.js` (A–J, deferred-debt KES 11,749/350 scenario, partial legacy returns, concurrency, closed-settlement lifecycle, legacy exceptions and reconciliation fixtures). The historical defect table below documents the baseline that was corrected, not current behavior.

### Source-audited current flow and confirmed defects

Current online `feedPurchaseService.purchaseFeed` stamps `feedPeriod` on each `Transaction`, posts balance lines as negative `FEED_DEBIT` ledger rows and cash lines as positive `FEED_CASH_SALE` rows with unchanged running balance, and updates the wallet. Offline `syncService.reconcileDeltas` computes `feedPeriod` from the original timestamp but writes ledger `timestamp: new Date()`. Both settlement services read ledger rows by `Ledger.timestamp`: `settlementMath.getPeriodBounds` builds UTC calendar months, `settlementService.getOpeningBalanceFromAmounts` and `monthlyPaymentService.loadOpeningBalancesByFarmer` sum every ledger amount before the period start, and `loadPeriodTotalsByFarmer` filters settleable types in the UTC month window. `settleBatch` records `amountPayable` from that period position but posts `min(amountPayable, farmerCurrentBalance)` as the `SETTLEMENT` ledger amount. Payments are recorded separately and only confirmed ones update `Settlement.amountPaid`.

| # | Confirmed defect | Source evidence | Impact |
|---|---|---|---|
| 1 | Feed-period snapshot is not carried into ledger/settlement; settlement attributes by ledger posting timestamp and UTC calendar bounds. | `feedPurchaseService.js` writes ledger metadata without `feedPeriod`; `syncService.js` computes `feedPeriod` on Transaction only; `settlementMath.js` `getPeriodBounds`; `settlementService.js` `loadPeriodTotalsByFarmer`. | Dec24 feed is treated as November/December-period or January depending on posting month, not its frozen Dec23–Jan22 feed period; UTC midnight boundary shifts Nairobi 00:00–02:59 collections to the previous month. |
| 2 | Offline original business date is lost in the wallet/settlement timestamp. | `syncService.js` derives `feedPeriod` from captured timestamp but writes ledger `timestamp: new Date()` at sync. | A Dec21 offline sale synced Dec24 lands in the Dec24 posting window and can miss/defer the December payout. |
| 3 | Cash feed contaminates the wallet ledger and carry-forward opening balance is unfiltered by type. | `feedPurchaseService.js`/`syncService.js` create positive `FEED_CASH_SALE` with unchanged `runningBalance`; `settlementService.getOpeningBalanceFromAmounts` and `monthlyPaymentService.loadOpeningBalancesByFarmer` sum all ledger amounts. | A cash sale can inflate a later opening balance and be paid to the farmer as wallet value even though cash purchase did not change the wallet; wallet statements do not reconcile to signed amounts. |
| 4 | `REVERSAL` is settleable by declaration but ignored in period net. | `ledgerTypes.js` includes `REVERSAL` in `SETTLEABLE_TYPES`; `settlementMath.computePeriodSettlement` only sums `SIGNED_TYPES` (`MANUAL_ADJUSTMENT`) into adjustments and `DEBIT_TYPES` into deductions. | Milk correction/reversal economics disappear from the settlement calculation. |
| 5 | Settlement and monthly payment/bank export use different payable definitions. | `settlementService.generateSettlements` includes opening + period net; `monthlyPaymentService.calculateMonthlyPayments` deliberately pays `max(periodNet, 0)` without opening, while still reporting opening/closing for audit. | Same farmer/month can show one settlement amount and a different “Net Payout” bank amount; exports are not tied to an authorized settlement. |
| 6 | Settlement payout is capped by live wallet while the stored payable and payment ceiling remain larger. | `settlementService.settleBatch` computes `amountPayable`, sets `payout = min(amountPayable, farmerCurrentBalance)`, stores original `amountPayable`, posts only `payout`; `recordPayment` allows payments up to `amountPayable`. | Later-period wallet activity can suppress the ledger transfer without reducing the receivable; the cooperative can then record/confirm cash payments up to the unreduced payable although that value was never cleared from the wallet. |
| 7 | Feed/sync wallet concurrency is not guarded by the canonical optimistic condition. | `feedPurchaseService.js` reads latest ledger then calls `updateFarmerBalance(farmer._id, running, lastEntry._id, session)` with no `{ currentBalance }`; `syncService.js` checks/updates from `farmerDoc.currentBalance` without a condition; `ledgerUtils.updateFarmerBalance` supports an optional condition but it is omitted. | Concurrent milk/feed posts can overwrite `Farmer.currentBalance`/`lastLedgerId` and create non-sequential running balances. |
| 8 | Manual feed deduction is a second feed path outside purchase, stock and period accounting. | `farmerDeductionService.createManualDeduction` reads `Inventory.price` read-only, writes one generic `FEED_DEBIT` with `timestamp: new Date()`, creates no Transaction/feedPeriod/receipt/purchaseId and does not decrement stock. | The same physical feed handout can be recorded without stock movement or feed-period attribution, or recorded twice through purchase plus manual deduction. |
| 9 | Offline sync resolves feed period with the cooperative's current closing day at sync time. | `syncService.js` calls `getFeedPeriodForDate(purchaseTimestamp, cooperative.feedClosingDay)` after loading the current cooperative at sync; the sale's captured policy version is not persisted by the client contract. | Changing `feedClosingDay` while a device is offline reclassifies the old sale using the new policy, contrary to historical-period immutability. |
| 10 | No feed reversal workflow exists; only milk correction writes `REVERSAL`. | Route/service search finds no feed reversal/cancel/refund endpoint; `milkCorrectionService` is the only producer of signed `REVERSAL` rows with linked metadata. | Closed-period/feed sale reversal cannot be executed safely or audited; implementing a reversal must not mutate the original sale, stock silently, or closed settlements. |
| 11 | Pending payments are not reserved against the settlement ceiling. | `recordPayment` checks only `settlement.amountPaid + newAmount <= payable`; it does not subtract other `PENDING` Payment rows. `Payment.status` permits `FAILED`/`CANCELLED`, but no service/route transitions or releases them. | Multiple pending instructions can exceed payable; one bank file may overpay, while failed instructions cannot be released through a supported workflow. |
| 12 | `SETTLEMENT` ledger rows are commented/semantically treated as actual payment, and reports equate `SETTLED` with paid. | `settleBatch` writes negative `SETTLEMENT` wallet row and status `SETTLED`; `Payment` confirmation later changes only `Settlement.amountPaid`. Report code falls back from missing `amountPaid` to full payable for `SETTLED`. | Wallet reclassification is reported as cash paid; outstanding cooperative payable liability and paid amount can be wrong. |
| 13 | Batch close is not tied to settlement payment. | `closeBatch` requires only batch status `SETTLED`, which is reached by wallet transfers; it never checks confirmed payments or remaining liability. | A closed settlement can still owe the farmer unpaid cash, and later handling has no liability/carry display. |

Confirmed reporting defect in the same trace: `services/reports/settlementService.js` and frontend `SettlementTab.jsx` substitute full payable for missing `amountPaid` when status is `SETTLED` (`s.amountPaid != null ? ... : payableOf(s)` / `s.amountPaid ?? (SETTLED ? payableOf(s) : 0)`). That must be removed when the UI contract below is implemented.

### Target accounting model

The model is three linked views over one set of accepted facts, not three independent money engines:

1. **Live wallet journal (existing `Ledger`).** Only wallet-affecting movements belong here. Each row has immutable signed `amount`, `runningBalance`, a monotonically ordered posting reference (`postedAt` + `_id` under the farmer's serialized write), idempotency key, source reference and business date. Types: milk credit, legacy `FEED_DEBIT` for historical balance sales, loan/interest/penalty, bonus, signed manual adjustment, signed reversal, settlement transfer. New deferred balance feed has no wallet journal row; a cash feed sale is not a wallet journal row, or legacy `FEED_CASH_SALE` rows are explicitly marked `affectsWallet: false` and excluded from every wallet sum and `lastLedgerId`. `Farmer.currentBalance` is only a cached projection of the final wallet row and is updated in the same MongoDB transaction using the optimistic `currentBalance` condition.
2. **Feed charge/allocation subledger (logical `FeedCharge`, one per sale/reversal line).** Every feed Transaction line produces an immutable sale fact with cooperative, farmer, purchase/transaction/line reference, product, quantity, unit price, total, payment method, business date (Nairobi), `postedAt`, frozen `feedPeriod` snapshot (`closingDay`, `businessDate`, `periodStart`, `periodEnd`, `periodEndExclusive`, `periodKey`), and `recoverable = paymentMethod === 'balance' ? total : 0`. A new deferred balance charge has `feedAccountingModel: 'DEFERRED_DEBT'` and creates no wallet row at purchase; its recovery is later embedded in the settlement transfer. Historical balance charges without the marker are `LEGACY_WALLET_DEBIT` and retain their one-to-one `FEED_DEBIT` wallet row; none creates a second wallet debit. A cash charge links no wallet row and has recovery due zero but remains in feed revenue/quantity period reporting. A reversal links `originalChargeId`, inherits the original feed-period snapshot for analytical disclosure, records its own business date/posting time and has a bounded total not exceeding the remaining original amount; only balance-original reversals post a wallet credit.
3. **Settlement/recovery ledger (existing `Settlement` + `FeedRecoveryAllocation` records).** A settlement belongs to a calendar milk month `[YYYY-MM-01 00:00 Africa/Nairobi, next month)` and stores its exact milk earnings/charges. A feed charge's original allocation targets the milk settlement for the month containing its frozen period end (closing day 22: Nov23–Dec22 → December settlement; Dec23–Jan22 → January settlement). If that period is locked/closed when the event is accepted, original `feedPeriod` stays unchanged for reporting and one `LATE_RECOVERY` allocation targets the earliest open settlement. Allocations are append-only planned facts (`PLANNED -> APPLIED`); lock claims them once under a period guard, and a reversal before application creates a separate offsetting `REVERSAL_CREDIT` allocation rather than editing the original allocation. A reversal after application targets the earliest future unlocked settlement. Unique idempotency/source keys plus conditional claim updates prevent duplicate allocation/application; no allocation writes a wallet row.

**Critical source finding — existing `SETTLEMENT` semantics.** `settlementService.settleBatch` writes a negative `SETTLEMENT` wallet ledger row for `payout` and changes the settlement to `SETTLED`; it does not pay cash. `recordPayment` creates a `PENDING` Payment and does not alter the wallet; `confirmPayment` changes it to `CONFIRMED` and increments `Settlement.amountPaid`. Therefore the existing `SETTLEMENT` row is a wallet-to-disbursement transfer, not proof of payment. Its comment "when settlement is actually paid" is semantically wrong, and `SettlementTab`/report code that substitutes `amountPayable` when `amountPaid` is missing compounds that error. Additional confirmed lifecycle defects are: `recordPayment` checks only confirmed paid + new pending against payable, so multiple pending instructions can over-reserve; the `FAILED`/`CANCELLED` states have no transition service, route or reservation-release operation; `closeBatch` requires only `SETTLED` (wallet transfer), not full confirmed payment, so a closed settlement may still have an unpaid liability; and the live-wallet payout cap separates actual transfer from stored payable.

**Corrected settlement calculation and liability split:**

```
openingSettlementPosition = -priorDebtCarried      // ≤ 0; positive prior entitlement never carries
periodMilkEarnings        = MILK_CREDIT + BONUS + milk-side signed adjustments
                            for the calendar milk month (never feed)
feedRecoveryDue           = net balance FeedCharge allocations claimed by this settlement
                            (including LATE_RECOVERY and reversal-credit adjustments; cash = 0)
otherDeductionsDue        = non-feed deductions assigned to this settlement month
settlementEntitlement(E)  = openingSettlementPosition + periodMilkEarnings
                            - feedRecoveryDue - otherDeductionsDue
settlementAmount(S)       = max(E, 0)
debtCarried(D)            = max(-E, 0)             // opening next period = -D
```

The opening is **not** the prior settlement's gross positive closing position. A positive prior entitlement is discharged into the settlement amount/liability and leaves carry zero; only `min(E, 0)` carries. Conflating the two would count a prior payout again as an opening credit. The opening cannot be derived by summing arbitrary ledger rows either; migration must establish a proved baseline.

At settlement lock, claimed recovery allocations are frozen and marked applied to the entitlement (no wallet row). Claiming computes `deferredFeedRecovery` from applied `DEFERRED_DEBT` recovery (net deferred recovery claimed; legacy wallet-debit allocations are excluded because their wallet debit already happened at purchase). The same atomic operation posts one idempotent wallet transfer `T = -(S + deferredFeedRecovery)` and creates cooperative payable liability `L_m = S` on the settlement/liability subledger. The transfer clears the deferred recovery from the wallet while only `S` becomes a settlement payable; it is not a cash payment. The transfer is **not capped by live wallet `W`**: if milk credits are less than the deferred recovery, `W` goes negative and the negative entitlement carries as `debtCarry`. No second feed debit or synthetic wallet row is created.

Payment records are the cash-settlement subledger for `L`:

- `recordPayment` creates `PENDING` with amount `p` and atomically reserves `p`; `W` does not change and `L` as an unpaid balance does not change. Available capacity is `S - amountPaid - activePending - writtenOffNet`; the committed invariant is `amountPaid + activePending + writtenOffNet <= S`.
- Confirming that exact instruction transitions `PENDING -> CONFIRMED` once, increases confirmed cash `K` by `p`, decreases `L` by `p`, converts `p` from `pendingReserved` into `amountPaid`, and leaves their sum unchanged. It does not touch `W` or the milk/feed ledger.
- Cancelling or failing an instruction transitions only `PENDING -> CANCELLED|FAILED`, releases `p` from `pendingReserved`, and changes neither `W`, `K` nor `L`. A confirmed payment may be fully reversed once via `CONFIRMED -> REVERSED`: it subtracts `p` from `amountPaid`, subtracts `p` from net confirmed cash `K`, and restores `p` to `L`; it never touches `W`.
- Approved write-offs create a `LiabilityAdjustment {kind: WRITE_OFF}` and increase `writtenOffNet` by `p` only when `p <= L - activePending`; they reduce `L` and never change `W`, `amountPaid` or `K`. A `REINSTATEMENT` adjustment, if enabled, reverses that discharge and increases unreserved `L` under dual control. Per settlement, `L_m = S_m - amountPaid_m - writtenOffNet_m`.
- A closed settlement (Settlement status `SETTLED`, batch status `CLOSED`) keeps its frozen entitlement/allocations, but unpaid `L` remains collectible/payable across later payout periods. New payments, confirms, cancels/fails of existing pending instructions, confirmations, reversals and write-offs are allowed against that settlement without reopening it. Reports show `L_m`, `activePending_m`, `unreserved_m = L_m - activePending_m`, and `writtenOff_m`. A missing `amountPaid` is unavailable, never full payable.

Cash feed creates no settlement recovery, wallet row, or liability. A recovery allocation changes only `E`; it does not create another wallet debit. For ledger-level proof from a declared baseline (`W0`, `L0`) with `R` = net non-settlement wallet credits/debits, `S_new` = newly locked settlement amounts, `D_new` = deferred-debt recovery claimed at those locks (`deferredFeedRecovery`), `K_net` = confirmed payments less confirmed payment reversals, and `X_net` = net noncash liability write-offs:

```
W_t  = W0 + R − S_new − D_new     // settlement transfer magnitude is S_new + D_new
L_t  = L0 + S_new − K_net − X_net
W_t + K_net + L_t + X_net = W0 + L0 + R − D_new
L0 + sum(S_new) = K_net + X_net + L_t
```

When baseline is zero and there are no write-offs this reduces to `W + K + L = cumulative net wallet credits`. Pending is only a reservation inside `L`, never in `K` or the conservation equation. Payment reversals decrease `K_net` and increase `L_t`; write-offs increase `X_net` and decrease `L_t`; neither touches `W`.

Total posted settlement amounts, including opening balances/historical adjustments included in the declared baseline and any newly locked settlement amounts, reconcile exactly to confirmed payments net of reversals plus outstanding unpaid liability plus net approved write-offs:

```
total posted S (opening/historical + new) = K_net + L_t + X_net
```

Opening balances or historical adjustments folded into a posted settlement amount are part of `total posted S`; they must be retained explicitly in the computation and must not be dropped, double-counted or silently netted against wallet movements.

Deferred feed debt is tracked in the allocation subledger as `deferredOutstandingAmount = max(0, planned net deferred delta)` and is separate from wallet balance; legacy wallet-debit allocations are reported in separate `legacy*` buckets. At a deferred settlement boundary the single transfer `-(S + deferredFeedRecovery)` leaves any unfunded deferred recovery as negative `W` matched by `debtCarry`; the negative wallet and carry describe the same deficit and are never added together. Pending payments remain reservations, not liabilities or cash.

### Closing-day policy, late events and reversals

- `feedClosingDay` is an effective-dated cooperative policy. Each sale freezes its policy version/closingDay/bounds at capture/acceptance. An offline client sends its captured business date and period-policy reference; the server validates the reference against effective-dated history. If history is absent, the event is flagged as an explicit reconciliation exception rather than resolved with the current setting. Online sales use server time and current policy.
- A setting change applies only to new sales. It may create overlapping frozen period buckets; each bucket still maps by its own period-end month and each charge is allocated once. No historical Transaction, FeedCharge, Ledger row, Settlement or receipt is rewritten.
- **Late offline feed after original close:** capture delays never move the original business date or feed period. On sync, the deferred purchase path leaves the wallet unchanged, creates the immutable feed charge with its original Nairobi business date/frozen period and idempotent debt allocation, and detects that the intended settlement is locked/closed. It then writes one `FeedRecoveryAllocation { kind: LATE_RECOVERY, chargeId, originalFeedPeriodKey, intendedSettlementMonth, appliedSettlementMonth: earliestOpen, amount }`. The allocation changes the assigned open settlement's entitlement only and never changes the closed settlement. At open-settlement lock, the allocation is claimed/applied once; the single settlement transfer includes `deferredFeedRecovery`. If recovery exceeds that month's milk, entitlement is negative, settlement amount/liability are zero, the transfer still applies `deferredFeedRecovery`, and the wallet deficit equals `debtCarry` for the following period. If no open settlement record exists yet, the allocation targets the earliest future unlocked milk month rather than posting immediately to cash.
- **Negative entitlement and multi-period carry:** negative `E` carries as `opening = -D`. A positive entitlement is fully discharged to settlement amount/liability and leaves no carry. A deferred purchase never debits the wallet; deferred recovery is applied as `deferredFeedRecovery` inside the single settlement transfer, which may leave a negative wallet equal to `debtCarry`. Future milk offsets the opening carry and allocated recovery through the normal entitlement formula; only residual positive `E` produces new settlement amount/liability. Do not add a second feed wallet debit and do not stop carrying unused debt after one period.
- **Payment/liability across closed periods:** closing a settlement freezes allocations/entitlement only. Any unpaid `L` survives close and later payout periods; confirmed cash payments can occur later against that original settlement. Pending instructions reserve capacity within `L`, fail/cancel releases it, and no later settlement netting silently extinguishes old `L`.
- **Legacy feed return/reversal and cash refund:** deferred-debt-origin returns are rejected with `409 FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED` and create no mutation; the legacy workflow below is retained only for historical legacy sales/audit and has no farmer-facing UI. For legacy sales, a controller/service command authenticated to an authorised role is keyed by cooperative + original feed Transaction + immutable original sale line (`originalTransactionId`, `originalLineId`) + request idempotency key. Partial returns at transaction-line level are supported. It loads the original feed line and cumulative successful `FeedReturn` rows linked to that exact original transaction and line in the same MongoDB session; cumulative returned quantity cannot exceed the original sold line quantity, cumulative returned value cannot exceed the original sold line value, and cumulative recovery credits/wallet credits cannot exceed the recoverable amount attributable to that original line (zero for cash, original line amount for balance). One transaction creates the immutable `FeedReturn {originalTransactionId, originalLineId, productId, quantity, amount, disposition/restockQuantity, refundMethod, cashRefundAmount, walletCreditAmount, reason, actor, postedAt, idempotencyKey}`, restores stock for restocked quantity through a guarded product update (or explicitly records write-off disposition; never an unchecked increment), writes the audit log, and updates accounting facts atomically. Each return record is linked to the original transaction and line; earlier returns and original sale rows are never edited or deleted. Any command that would exceed a line-level cumulative quantity, value or recoverable-credit cap is rejected atomically.
  - **Balance-funded original:** one wallet credit (`FEED_REVERSAL_CREDIT +amount`) updates the ledger/running balance/Farmer projection; `cashRefundAmount=0`. `amount` is the partial line value being returned and the cumulative wallet credit is capped by the original line's remaining recoverable amount. Create exactly one signed `REVERSAL_CREDIT` allocation for that partial return: if the original allocation is still `PLANNED`, target its same settlement month (net recovery corrects before lock); if it is `APPLIED`, target the earliest future unlocked settlement. This is the only allocation event for the return; no second wallet row is created. If the original settlement was paid and batch CLOSED, it remains untouched and the recovery credit increases a future settlement entitlement once, never above the line's recoverable cap.
  - **Cash-funded original:** `cashRefundAmount=amount` (cumulative cash refunds capped at the original cash line value), `walletCreditAmount=0`; create no Ledger row and no recovery allocation. Feed revenue reporting is completed Transaction feed sales minus posted `FeedReturn.cashRefundAmount`, and cash refunds are reported separately from settlement cash payments. If cash was not physically refunded, do not post the return fact. Original sale/receipt rows are never edited or deleted. Milk records are never touched.
  - If a partial return would create a credit beyond any future entitlement, it remains one signed `REVERSAL_CREDIT` allocation in the earliest future unlocked period, bounded by the original line's remaining recoverable amount; it does not post a second wallet movement or directly extinguish an old closed settlement's liability.

### Concurrency, idempotency and invariants

1. **Wallet chain:** serialize wallet-affecting writes per farmer within the MongoDB transaction; read the latest wallet row in session, compute the next running balance, and update `Farmer` with `condition: { currentBalance: previousBalance, lastLedgerId: previousLedgerId, cooperativeId }` through `ledgerUtils.updateFarmerBalance`; every caller must abort/retry when the guarded update returns no previous document. `updateFarmerBalance` returns `returnDocument: 'before'`, so a null result is the conflict signal. Multi-line balance purchases compute all line balances sequentially and perform one guarded projection update. Add a per-farmer posting ordinal (`Ledger.postingSeq`, monotonically assigned on the Farmer guard or a linked chain) so replay/order does not depend on replica wall clocks. A stale condition aborts/retries the transaction or marks only that sync delta conflicted; it must not overwrite a projection.
2. **Purchase/sync acceptance:** Transaction, stock decrement/return, feed facts, wallet ledger row(s), receipt snapshot and audit/outbox facts commit in one MongoDB session. Existing per-purchase and per-line idempotency keys remain; replay returns the stored receipt and never repeats stock, wallet, charge or SMS effects. Sync should isolate per-delta retryable conflicts so one balance race does not roll back unrelated accepted deltas. The current feed and sync writers omit the guard and must not operate until fixed.
3. **Period guard and allocation vs settlement lock:** Allocation/reversal and settlement lock both write the same period guard row before proceeding. Reuse `SettlementBatch` as the per-cooperative/year/month guard by adding an `OPEN` placeholder status and `allocationRevision`: quickly upsert the target batch row if absent, and each plan/apply operation conditionally increments/checks `allocationRevision` only while its status is not locked. Corrections offset prior allocations with new records; allocations are never edited or cancelled in place. Settlement lock transitions that row to `SETTLING` and reads allocations in the same transaction; MongoDB write conflict or a stale guard forces retry and the late event is redirected to the earliest open month. Thus a charge cannot insert a planned allocation into a month whose lock already read allocations. Allocating changes only entitlement; it never writes a wallet row. Unique indexes on allocation source keys ensure one original allocation and one credit per `FeedReturn`. At lock, conditionally claim each `PLANNED` allocation (`status: PLANNED -> APPLIED`, set `appliedSettlementId`) inside the same transaction as the settlement snapshot, one deterministic `SETTLEMENT` transfer `-(S + deferredFeedRecovery)`, and opening liability `S`. Retrying a lock on a settlement already `SETTLED` returns the stored snapshot/transfer and never re-claims allocations or reposts liability. Locked settlements and closed batches are immutable; corrections append allocations.
4. **Payments and write-offs:** all capacity-changing operations use one Settlement document conditional update plus a Payment/Adjustment document in one MongoDB session. Fields `amountPaid` (existing confirmed-paid cache), `pendingReserved` (new atomic reservation counter), and `writtenOffNet` (new atomic noncash discharge counter) satisfy `amountPaid + pendingReserved + writtenOffNet <= settlementAmount`. Pending creation checks that inequality atomically and increments `pendingReserved`; confirm decrements `pendingReserved` and increments `amountPaid` conditional on Payment status `PENDING`; cancel/fail decrements `pendingReserved` conditional on `PENDING`; payment reversal decrements `amountPaid` conditional on Payment status `CONFIRMED`; write-off increments `writtenOffNet` only if pending capacity remains. Because every reservation update writes the Settlement row, snapshot isolation cannot cause write skew: concurrent reservations serialize on that row and the losing transaction conflicts/retries and re-evaluates capacity. Retrying the same Payment ID command checks terminal state and returns idempotent success without a second counter mutation; a conflicting terminal action returns 409. Payment/Payment-reversal/write-off records never change `W`.
5. **Reconciliation invariants:** (a) live wallet running balance equals previous running balance ± one journal amount for every wallet row and equals `Farmer.currentBalance`; (b) feed sale total = cash feed + balance feed charges; (c) every new deferred balance charge has zero purchase-time wallet movement and at most one original allocation, every legacy balance charge retains its one historical wallet debit and at most one legacy allocation, and every legacy balance return appears once as a wallet credit plus one matching recovery-credit allocation; (d) every settlement wallet transfer equals `-(settlementAmount + deferredFeedRecovery)`; `L = S - amountPaid - writtenOffNet`; `0 <= amountPaid + pendingReserved + writtenOffNet <= S`; (e) `W + K_net + L + X_net = W0 + L0 + R_net - D_new` from the declared baseline, and `L0 + sum(new S) = K_net + X_net + L`; (f) closed period snapshots never change under late charges, reversals, payment timing, closed-settlement payments/reversals/write-offs or closing-day edits. Settlement carry next period is `min(E,0)` only; positive `E` never carries.

### Canonical multi-period reconciliation proofs

- **H — late offline deferred charge after close (Dec→Jan→Feb, 5,000):** Dec milk 4,000 settles/transfers/pays 4,000 and closes. Offline Dec21 feed is synced Jan15: wallet unchanged at 0, charge retains original Dec period, `LATE_RECOVERY` allocated to Jan only. Jan milk 3,000 yields `E=-2,000`, `S=0`, `deferredFeedRecovery=5,000`, transfer −5,000, wallet −2,000, carry 2,000. Feb milk 2,500 with opening −2,000 yields `E=500`, transfer −500, liability 500, confirmed payment 500, wallet 0. Feed recovered once and Dec records unchanged.
- **I — transfers vs liabilities vs payments (Dec→Jan→Feb, no feed):** Dec milk 2,000 transfer creates liability 2,000; 500 confirmed leaves 1,500 after Dec closes. Jan transfer 1,000 adds liability; 400 confirmed leaves 600 on Jan. Feb confirms 800 against remaining Dec, 600 against Jan, then Feb transfer 1,200 and payment 1,200. Cumulative cash 4,200 = milk 4,200; ending wallet/liability 0; pending reservations never reduce liability.
- **J — deferred negative carry (Dec→Jan→Feb):** Dec milk 2,000; Dec10 deferred feed 1,000 (Dec allocation), Dec24 deferred feed 5,000 (Jan allocation): wallet unchanged at purchases. Dec `E=1,000`, `S=1,000`, `deferredFeedRecovery=1,000`, transfer −2,000, wallet 0, payment 1,000. Jan milk 1,000 → `E=1,000−5,000=-4,000`, S=0, carry 4,000, `deferredFeedRecovery=5,000`, transfer −5,000, wallet −4,000. Feb milk 5,000 → `E=5,000−4,000=1,000`, transfer −1,000, wallet 0. Cash 2,000 = milk 8,000 − feed 6,000; feed allocations exactly 1,000+5,000.
- For H–J (zero opening baseline, no write-offs or payment reversals), `W + K + L = net wallet credits` and `sum(S) = K + L`; the general baseline/write-off/reversal equation is below, and pending never enters either equation.

### Migration and cutover safeguards (not authorized for execution here)

- **No rewrite rule:** never rewrite historical Ledger amounts/running balances or reopen closed settlements. Additive schema/API fields and new collections/indexes only; preserve existing models/services behind flags until shadow reads tie. Stop new `FEED_CASH_SALE` ledger writes; keep legacy rows non-wallet and keep `Farmer.currentBalance` based only on verified wallet movements.
- **Dry-run exception inventory before any write:** classify ledger rows into wallet-affecting versus non-wallet (`FEED_CASH_SALE`); list settlements/ledger links, missing/duplicate `SETTLEMENT` rows and `ledgerEntryId` mismatches, old `amountPayable` greater than transfer magnitude, missing or scalar-only `amountPaid`, Payment sums that differ, over-reserved/multiple PENDING, confirmed beyond recognized transfer, malformed running chains, legacy feed rows without a provable frozen period, manual feed deductions with no Transaction/stock link, and closed batches with unpaid legacy liability. Exception buckets are not guessed or netted.
- **Historical recognizable liability baseline:** for an existing `SETTLEMENT` row linked unambiguously to a Settlement, the recognized legacy `S_legacy` is the total magnitude of its negative wallet transfer rows, never the old possibly capped/inflated `amountPayable`. Confirmed cash `K_legacy` is the sum of `Payment {status: CONFIRMED}` amounts for that settlement; pending `P_legacy` is the sum of `PENDING` Payment amounts. `L_legacy = S_legacy - K_legacy`; if `K_legacy > S_legacy` or `P_legacy > L_legacy`, mark an overpaid/over-reserved exception and block new payment mutations until finance resolves it (no auto-cancel or negative liability). If no Payment evidence exists but scalar `amountPaid` is nonzero, or confirmed rows sum differently from `amountPaid`, create a mismatch exception; do not trust the scalar alone or the report's full-payable fallback. If `amountPaid` is missing and Payment rows agree on a sum, baseline uses the Payment sum; if both are absent/zero, confirmed paid is zero. A legacy `SETTLED` settlement with no transfer/S=0 has no opened liability and must not be inferred paid.
- **Baseline opening and carry:** set v2 baseline on each touched settlement (`accountingVersion: 2`, frozen `settlementAmount = S_legacy`, `amountPaid` verified from Payment records, `pendingReserved = P_legacy`, `writtenOffNet = existing approved evidence or 0`, immutable source audit ref). Existing v2-later settlements use normal lock snapshots. First v2 settlement opening debt carry is 0 unless a previously closed v2 settlement produced `D`; legacy negative wallet remains in `W0` and must not also be copied into `openingDebtCarry`. Backfill feed recovery allocations only where a completed balance-feed Transaction has a provable frozen `feedPeriod` and evidence its recovery was not already included in a legacy settlement; otherwise flag unallocated legacy feed exposure rather than double-recovering. Verify `W0` from the actual wallet ledger chain equals `Farmer.currentBalance` (excluding cash rows); mismatch blocks cutover.
- **Shadow and rollout:** run old/new reads in parallel for all complete milk/feed periods and all baseline settlements; require per-farmer/per-settlement zero unexplained differences in W, S, L, K, pending reserve, writeoffs and feed allocations. Start with payment and feed-allocation writes disabled or in capture/audit-only mode; reconcile opening baselines and clear exceptions; dry-run replay/idempotency and rollback (absence of v2 snapshots remains authoritative) without deleting records. Only then enable new writes. Historical Ledger/Settlement monetary fields and closed status are never mutated by cutover.
- **Rollback:** feature flag removes v2 write routes/read projections; legacy rows continue unchanged, v2-added records remain immutable audit evidence unless formally reversed by approved compensating records. Do not drop collections or erase Payment/return/adjustment facts.

### Final implementation-readiness decisions

These decisions resolve the remaining design questions and are implemented in the source; migration execution against existing production data remains a separately authorized dry-run/review activity.

#### Settlement and payment lifecycle

- **Settlement states:** `GENERATED` = calculated draft; `MISMATCH`/`OVERRIDE_REQUESTED` = reconciliation holds; `SETTLED` = locked/frozen with allocations claimed, optional wallet transfer `-S`, liability `S` opened, and immutable calculation snapshot. A zero/negative entitlement also becomes `SETTLED` with no transfer and `debtCarry`; it does not create liability or payment. `CLOSED` exists only on the Batch and freezes allocation/reversal targets and period activity; `SETTLED` settlements in a closed batch remain payable and mutable only through Payment/Payment-reversal/LiabilityAdjustment facts, never by editing the snapshot.
- **Batch states:** existing `GENERATING -> GENERATED -> APPROVED -> SETTLING -> SETTLED -> CLOSED` plus partial/mismatch retry; add `OPEN` placeholder used by the period guard before generation. A batch may close while any settlement still has unpaid `L` or active pending instructions. Closing never requires full payment and never cancels pending instructions.
- **Payment states:** `PENDING -> CONFIRMED | FAILED | CANCELLED`; `CONFIRMED -> REVERSED`. Terminal transitions execute once inside the same MongoDB transaction as the Settlement counter update and audit write. Repeating the same command on its terminal state returns the original result (idempotent replay); a conflicting terminal command returns 409 without touching counter/state. `PENDING -> FAILED|CANCELLED` release `pendingReserved` only. `CONFIRMED -> REVERSED` is a full reversal of that Payment record, decrements `amountPaid`, restores liability, decrements net confirmed cash and never changes `W`.
- **Closed-settlement payments:** Payment/confirm/cancel/fail/reverse and write-off commands target the original settlement ID and are allowed after batch `CLOSED` while recognized `L`/pending state permits. They use original settlement/batch IDs for audit and `confirmedAt`/command time for cash-period reporting; they do not reopen the batch, change feed allocations or create new settlement entitlement. `Payment.batchId` stays the original settlement batch. Reports show aged liability by original settlement alongside payments made in later periods.
- **Write-offs:** only approved `WRITE_OFF` adjustments against unreserved liability (`amount <= L - pendingReserved`) are allowed; each is an immutable `LiabilityAdjustment` with actor/reason/dual-control approval and idempotency key. They increase `writtenOffNet`, reduce `L`, and do not change `K`, payment status as cash progress, or `W`. `REINSTATEMENT` is permitted only as an explicit compensating adjustment increasing unreserved `L`, capped by the original discharge. Write-offs never net across settlements.

#### Record mapping and minimal model changes

| Accounting truth | Existing source | Decision / unavoidable addition |
|---|---|---|
| Feed sale line, original business date/period, product/quantity/price, payment method | `Transaction` (`type: 'feed'`, `paymentMethod`, `cost`, `product_id`, `quantity`, `feedPeriod` snapshot, `timestamp_server`, `purchaseId`, `receiptSnapshot`, idempotency key) | Reuse as the immutable feed-charge/sale fact. Do **not** add a duplicate `FeedCharge` collection or copy sale totals into another ledger. Legacy rows missing provable `feedPeriod` are migration exceptions. |
| Wallet journal and running projection | `Ledger`, `Farmer.currentBalance/lastLedgerId`, `ledgerUtils.updateFarmerBalance` | Reuse. No wallet row for deferred balance purchase, allocation, cash sale, cash refund, pending/confirmed/reversed payment or write-off. Add `Ledger.postingSeq` and optional `FEED_REVERSAL_CREDIT` type; central wallet-type helper excludes `FEED_CASH_SALE`. Stop writing new `FEED_CASH_SALE`; derive cash revenue from Transaction minus FeedReturn. |
| Recovery allocation/claim and entitlement effect | No existing per-charge allocation/claim model (`Settlement.deductions` is only a snapshot summary) | New `FeedRecoveryAllocation` collection is unavoidable: cooperative/farmer IDs, source Transaction or FeedReturn ID, `feedAccountingModel`, kind `ORIGINAL|LATE_RECOVERY|REVERSAL_CREDIT`, signed entitlement delta, original feed period key, intended/applied year-month, `appliedSettlementId`, status `PLANNED|APPLIED`, idempotency/source unique key, timestamps/actor. Source/kind/amount are immutable; corrections use a new offsetting record. |
| Feed return/refund and stock return evidence | No return model; `Transaction` is sale-only; `Inventory` only has mutable `stock` | New `FeedReturn` collection is unavoidable: original Transaction/purchase/product link, quantity, amount, restock vs write-off quantity, `refundMethod`, `cashRefundAmount`, `walletCreditAmount`, original period disclosure, actor/reason/idempotency key/timestamp. It is the auditable return movement; no separate cash-refund wallet record. |
| Settlement calculation, lock snapshot | `Settlement` existing snapshot fields (`grossMilkEarnings`, `deductions`, `openingBalance`, `amountPayable`, `status`, `ledgerEntryId`, etc.) | Add explicit v2 fields: `accountingVersion`, `openingDebtCarry`, `milkEarnings`, `feedRecovery`, `otherDeductions`, `settlementEntitlement`, `settlementAmount`, `debtCarry`, `appliedAllocationIds`, `lockedAt`, `pendingReserved`, `writtenOffNet`. Reuse existing `status` (`SETTLED` = locked) and `amountPaid` (confirmed paid net reversals). Keep legacy `amountPayable`/aliases read-only for old reports; never use them as canonical v2 S. Do not store duplicate `liabilityOpened`/`unpaidLiability`; derive `L = settlementAmount - amountPaid - writtenOffNet`. |
| Payment lifecycle and reservations | `Payment` (`amount`, `status`, `confirmedBy/At`, `failureReason`, `idempotencyKey`, `settlementId`, `batchId`) plus Settlement `amountPaid` | Reuse Payment as instruction/cash truth. Add status `REVERSED`, fields `cancelledBy/At`, `failedBy/At`, `reversedBy/At/reason/reference` as needed; add `Settlement.pendingReserved` as the atomic reservation projection (unavoidable to prevent concurrent over-reservation), reconciled to sum pending Payment. No separate reservation collection; no second confirmed-paid scalar. |
| Write-off/reinstatement | No existing model | New `LiabilityAdjustment` collection is unavoidable if write-offs are offered: cooperative/settlement, kind `WRITE_OFF|REINSTATEMENT`, amount, reason, requester/approver, idempotency key, timestamps, resulting settlement counter check. Do not encode write-off as a Payment (no cash) or Ledger entry (no wallet movement). |
| Period locking/claim serialization | `SettlementBatch` unique per cooperative/year/month and status lock | Reuse with `OPEN` placeholder status and `allocationRevision`; both allocation changes and settlement lock conditionally mutate it. No new period collection. |

#### Concurrency and idempotency proofs (implementation prerequisites)

- **Payment reservation proof:** every `PENDING` creation executes one conditional Settlement update equivalent to `findOneAndUpdate({_id, cooperativeId, $expr: {$lte: [{$add: ['$amountPaid','$pendingReserved','$writtenOffNet']}, {$subtract:['$settlementAmount', amount]}]}}, {$inc:{pendingReserved: amount}})` in a session, then inserts the Payment and audit before commit. Two concurrent requests update the same Settlement revision; MongoDB accepts one/commits sequential revisions and aborts/write-conflicts the other; on retry the second sees the new `pendingReserved` and rejects if capacity is gone. This closes the current read-check-create race where both requests see the same `amountPaid`.
- **Payment terminal idempotency proof:** each command (confirm/cancel/fail/reverse) first uses a status-conditional Payment update inside one transaction (`PENDING -> CONFIRMED`, `PENDING -> CANCELLED|FAILED`, `CONFIRMED -> REVERSED`) and in the same transaction updates the Settlement counter and writes audit. A duplicate request either observes the target terminal status and returns stored result without changing counters, or conflicts with the concurrent writer, retries, and then observes the winner. No code path outside this command changes counters. The existing `confirmPayment` correctly targets `PENDING -> CONFIRMED`, but its pre-check ignores other pending reservations and its audit is outside the transaction; both must change.
- **Lock vs allocation proof:** feed allocation/reversal and settlement lock write the same period guard document. A lock changes `OPEN/GENERATED/APPROVED -> SETTLING`, then claims allocations. An allocation cannot commit into a month that lock has already read because one of the two transactions gets a write conflict and retries; after lock commit the allocator sees locked status and redirects to the earliest open month. This resolves the absence of a period guard in `feedPurchaseService`/`syncService`, which today do not call `assertPeriodOpen`.
- **Wallet projection proof:** all wallet-affecting writers use the guarded Farmer update and abort on null before-document; today `feedPurchaseService.purchaseFeed`, `syncService.reconcileDeltas`, `transactionService` and some milk paths omit or ignore the condition. Adding `Ledger.postingSeq` plus guarded `currentBalance/lastLedgerId` makes concurrent acceptance serialize per farmer and prevents running-balance forks; replay checks Transaction/ledger/return idempotency keys inside the same transaction. Snapshot isolation alone is insufficient where code reads a balance and writes a different document without touching a common guard.
- **Current source support:** MongoDB sessions/transactions (`TX_OPTS`), unique idempotency indexes, `SettlementBatch` conditional lock, Payment status transition, and `updateFarmerBalance` condition support exist and are reusable. Support is **partial**: payment reservation/writeoff counters, Payment REVERSED/cancel/fail routes, period OPEN guard, feed return/allocation records, and guarded feed/sync writes are not present today; tests must cover concurrent requests and retry after write conflict before rollout.

#### Resolved product choices

1. Feed period maps to the payout settlement for the month containing the frozen period end (`periodEnd` closing date); all later unlocked handling is as above.
2. New deferred balance feed purchases never debit the wallet and are never rejected for insufficient wallet balance; they create traceable deferred debt and a recovery allocation. At lock, the single `SETTLEMENT` transfer is `-(S + deferredFeedRecovery)` and is not capped by `W`; any resulting negative wallet equals the carried debt and is not an artificial extra debit. Historical legacy balance rows preserve their original wallet debit. No hidden wallet cap or silent reserve.
3. `feedClosingDay` is effective-dated. Online sales use server acceptance policy; offline sales must supply/validate the captured policy version/history or become explicit reconciliation exceptions. Changes affect only new sales; overlapping frozen period buckets are allowed and each charge allocates once.
4. Inventory/manual feed handouts go through the feed sale/return workflow; non-inventory financial adjustments use explicit non-feed adjustment reasons and never claim feed period/stock.
5. Deferred-debt-origin returns are rejected with `409 FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED`; the legacy `FeedReturn` contract remains only for historical legacy sales/audit and has no farmer-facing return UI. Reversal permissions require an authorized role and idempotency key; no direct ledger/transaction edit.
6. Payment reservation, cancel/fail, full confirmed payment reversal, write-off and reinstatement are explicit backend services/routes with permission checks and audit; closing a batch is allowed with unpaid liability and does not cancel payments.
7. Bank instructions use the locked v2 settlement basis; the existing month-only analysis remains a separately labelled analysis export and cannot be presented as settlement payout until explicitly migrated.
8. Historical exceptions (missing links, overpayment, over-reservation, unprovable feed period, projection mismatch) block affected operations and require reviewed resolution; no automatic write-off or inferred full payment.


## Deferred feed debt, farmer DTO and SMS sync contract (2026-12-31)

This addendum is authoritative where earlier sections describe purchase-time balance feed wallet debits, insufficient-balance rejection, `T = -S`, feed-debt-equals-negative-wallet, or farmer-facing feed returns.

### Model and idempotency
- New balance feed purchases and offline sync set `feedAccountingModel: 'DEFERRED_DEBT'`, keep `paymentMethod: 'balance'` for allocation eligibility, set `balanceAdjusted: false`, create no `FEED_DEBIT` wallet ledger row and leave wallet before = after. A non-wallet `FeedRecoveryAllocation` (`ORIGINAL` for the frozen period's settlement or `LATE_RECOVERY` for the earliest open settlement) records debt and target period. Cash purchases remain `CASH_SALE`. Historical balance rows without the marker are classified `LEGACY_WALLET_DEBIT` from their original Transaction state and are never rewritten or re-debited.
- Offline sync preserves the captured original business date and frozen feed period; retries/concurrent repeats are idempotent and must not duplicate debt, allocation or recovery. Feed purchase deduplication uses deterministic key `feed_purchase:<first transaction id>`. `/pos/sync` returns full `results`, `conflicts` and `duplicates`, and SMS status is attached after commit from persisted state.
- `feedDebtService.summarizeFeedAllocations` exposes separate buckets: overall allocated/recovered/reversed/outstanding plus deferred (`deferredAllocatedAmount`, `deferredRecoveredAmount`, `deferredReversedAmount`, `deferredOutstandingAmount`) and legacy (`legacyAllocatedAmount`, `legacyRecoveredAmount`). Operator-facing outstanding feed debt uses deferred buckets only; legacy allocations remain auditable.
- Settlement lock claims planned allocations once. `deferredFeedRecovery` equals applied `DEFERRED_DEBT` charge recovery claimed at that lock (reversal credits reduce net recovery); legacy allocations are excluded from this add-on because their debit occurred historically. The single `SETTLEMENT` transfer is `-(settlementAmount + deferredFeedRecovery)`; settlement `liability` opens with `settlementAmount`. Settlements and reports expose `deferredFeedRecovery`; accounting reconciliation includes it explicitly.
- Closed periods are immutable. The 2026-12-22 closed accounting period is not changed by a Dec 30 purchase: Dec 23–Jan 22 feed debt belongs to January 2027 settlement; the purchase leaves the wallet unchanged and January recovery is applied once. For the required example: pre-purchase wallet 11,749; Dec 30 purchase 350 → wallet 11,749, deferred outstanding 350, Jan target; December settlement excludes it; January milk 1,000 → entitlement 650, settlementAmount 650, deferredFeedRecovery 350, transfer -1,000, wallet 11,749, debt recovered 350 once; February recovery 0.
- Deferred-origin feed returns are rejected with HTTP `409` and `code: 'FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED'`; legacy returns remain for historical legacy sales and audit only.

### Farmer APIs and operator semantics
- `GET /farmers` returns per-farmer identity/status, wallet balance/status, deferred outstanding feed debt, next recovery period, deferred recovered amount, latest collection business time and bank details where stored.
- `GET /farmers/:id/history` returns `profile`/`identity`, `financial` (wallet vs deferred debt buckets, lifetime/month/period figures), `production`, wallet statement and wallet-only `ledgerHistory`, `feedDebt` with allocations and recovery periods, `feedPurchases` grouped by purchase with items/unit price/line totals/total, collectors/recorders/device/entry method/sync key/frozen feed period and debt/recovery status, `milkCollections` with date, shift, litres, receipt reference, collected by, recorded by, device/seq/entry method/local and server timestamps/idempotency key/status/correction state, and `audit` metadata. Missing metadata is null/empty and is displayed as “Not recorded”, never fabricated.

### SMS and notification semantics
- SMS/notification wording distinguishes committed transaction sync success from SMS queue acceptance; queued is never reported as delivered. Feed purchase receipt SMS queues only from a persisted pending `sms_receipt_intent` with `allowLegacySend: false`; states transition `pending -> queued | disabled | not_requested`. `OutboundSms` uses deterministic key `feed_purchase:<first transaction id>`, suppressing duplicate SMS across retries/replays/crash recovery. SMS provider remains backend-owned and uses real detail/reference values.
- Deferred-debt receipt text must state wallet unchanged, outstanding feed debt and the recovery settlement period, without claiming an immediate wallet payment. Legacy receipts retain historical balance wording only when factually describing the legacy wallet debit. Queue failure/unknown provider state is reported as unknown/not queued, never delivered. Backend faults are logged without exposing credentials.
