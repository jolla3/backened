# Dairy Cooperative Backend — Audit v2

**Repository:** `jolla3/backened`  
**Audited ref:** `main` — `b30735995d3d6f68eb11ef6d6529474969de097d`  
**Audit date:** 7 December 2026  
**Scope:** backend source, routes, controllers, services, models, analytics, reports, worker and scheduler code.  
**Status:** source-level audit v2. No application code was changed and no local integration test suite was executed as part of this source review.

---

## 1. Executive assessment

The first audit was not sufficiently comprehensive. It focused too heavily on security and financial primitives and did not adequately inspect the business-facing modules that management relies on every day: dashboards, POS monitoring, feed budgets, inventory, operational monitoring, settlement reports, exports, and cooperative operating details.

The second pass identifies a broader and more serious pattern: **the same underlying milk, feed, ledger, settlement and device records are interpreted differently by different modules**. A transaction can contribute to one dashboard but not another; a cash feed sale can appear in transaction history but not ledger-based financial reports; a report can label a carried-forward wallet amount as the month's net payable; and a dashboard can report healthy zeroes after an internal query failed.

The audit is an investigation of the existing product, not a redesign exercise. Inspect every existing module and trace its current UI/API/storage contract; identify what is working, broken, incomplete, inconsistent or slow; explain the source-level cause with exact evidence; and recommend the smallest correction that preserves the current workflow and stored data. Do not add a new module, settings object, existing cash-sale accounting path, inventory costing method, feature-flag system or replacement workflow merely because the current implementation is imperfect. First establish whether the existing UI, model, collection, service or endpoint already represents the capability. Preserve established POS and other existing workflows. Repair the implementation of existing policy rather than asking the product owner to redesign it.

## 2. Confidence and audit boundaries

### 2.1 What has been inspected

The audit inspected the current `main` source tree and traced the major route → controller → service → model paths for authentication, cooperative profile/settings, farmers, porters, milk, pricing, zones, inventory, feed purchases, deductions, POS, offline sync, devices, gateway/SMS, dashboard layers, intelligence analytics, operational monitoring, settlements, monthly payments, reports, exports, developer operations and SMS accounting.

### 2.2 What has not been established

- The frontend is not in this repository. This audit can identify API response and persistence mismatches that explain display problems, but it cannot verify the actual Settings or dashboard component rendering.
- No production database snapshots, tenant configuration examples, screenshots, or real cooperative operating policies were available. No assumption is made about which optional capabilities each cooperative uses.
- No live integration test was run against MongoDB, provider APIs, SMS gateways or deployed infrastructure. Source defects are distinguished from runtime-only concerns.
- The backend inventory did not reveal a clearly named feed-budget model or route. The product owner confirms that the budget/settings workflow already exists in the product. This is an investigation gap: trace the existing UI fields, API calls, persistence location and read path before calling it missing or proposing a new model.

### 2.3 Finding classifications

| Label | Meaning |
|---|---|
| **CONFIRMED** | A defect or mismatch is directly visible in the source contract or implementation. |
| **RISK** | The implementation permits an unsafe or unreliable outcome; impact depends on usage or runtime conditions. |
| **INCOMPLETE** | A module exists but lacks an essential workflow, response contract, persistence path or lifecycle. |
| **MISSING** | No backend model/route/service implementation was found in the audited source inventory. |
| **PERFORMANCE** | The logic is functionally present but has avoidable query, memory or scaling costs. |
| **CLARIFY** | Source code cannot determine the intended business rule. A product decision is needed before changing behaviour. |
| **VERIFY** | Requires execution against test data, a deployed environment or an external integration to confirm impact. |

---

## 3. Cooperative settings and operating details

**Classification: CONFIRMED persistence/API mismatch to investigate.**

The existing Settings screens and their fields are the product contract. Do not invent new operating fields or ask the product owner to restate the screen. The backend model stores cooperative profile details such as name, registration number, location/county/address, contact phone/email/manager, website, sender name, status and `allowNegativeBalances`. The cooperative update service maps only a subset. The current backend snapshot does not show a dedicated operating-details object, so trace where the existing UI fields are expected to be saved and why they are not returned or persisted.

Confirmed gaps:

- `Cooperative` does not define a structured operating schedule or a general per-cooperative feature configuration.
- The cooperative update mapper accepts only selected profile fields. Values outside its whitelist are ignored rather than persisted.
- The developer-side cooperative update whitelist is also limited to identity/contact fields and does not define operating-hours or module configuration.
- `allowNegativeBalances` exists on the cooperative model, while feed purchase logic reads `cooperative.allowFarmerDebt`; the stored policy and the consuming service do not agree.
- `senderName` exists, but the regular cooperative profile update mapper does not map it.

Relevant source:
- [`models/cooperative.js`](https://github.com/jolla3/backened/blob/main/models/cooperative.js)
- [`routes/cooperativeRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/cooperativeRoutes.js)
- [`controllers/cooperativeController.js`](https://github.com/jolla3/backened/blob/main/controllers/cooperativeController.js)
- [`services/cooperativeService.js`](https://github.com/jolla3/backened/blob/main/services/cooperativeService.js)
- [`services/developerService.js`](https://github.com/jolla3/backened/blob/main/services/developerService.js)

**Investigation/fix direction:** take the existing Settings fields as fixed input. Trace the current request names, route/controller mapping, model paths, validation, database write and subsequent read/response. Correct the broken mapping or persistence path in place. Do not add a new settings schema or rename fields unless source evidence proves there is no compatible storage location.

---

## 4. Dashboard, analytics and intelligence

**Severity: P0 for misleading financial/operational values; P1 for performance.**

The dashboard has multiple layers (`summary`, `financial`, `analytics`, `devices`, `alerts`, `inventory`, CEO statistics, intelligence, system overview and tasks). These layers do not consistently share the same metric definitions, status filters, date boundaries or failure semantics.

### 4.1 Dashboard error handling hides failures

**CONFIRMED.** Several dashboard layers catch errors and return default arrays or zero-valued objects. The outer `safeLayer()` then treats the returned object as a successful result and sets `degraded: false`. Consequently, the overall dashboard can report a healthy response even where a lower layer failed. `services/analytics.js`, `financialLayer.js`, `analyticsLayer.js`, `alertLayer.js`, `inventoryLayer.js`, `summaryLayer.js` and `systemLayer.js` have their own fallback behaviour.

**Correction:** use a typed result envelope per module: `status: OK | PARTIAL | DEGRADED | NOT_CONFIGURED`, `data`, `errorCode`, `asOf`, `period`, and source freshness. A successful empty result must be distinguishable from a failed calculation.

Sources: [`services/dashboardService.js`](https://github.com/jolla3/backened/blob/main/services/dashboardService.js), [`services/dashboardLayers/financialLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/financialLayer.js), [`services/dashboardLayers/analyticsLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/analyticsLayer.js), [`services/dashboardLayers/alertLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/alertLayer.js).

### 4.2 Alert calculations are wired to the wrong fields

**CONFIRMED.**

- Production-drop alert reads `summary.milkChange`, while the summary payload nests the change under `summary.milk.change`.
- High-debt alert queries `Farmer.balance`, while the farmer schema stores `currentBalance`; this alert will not reliably identify debtors.
- Device offline alert ignores approved devices with no transaction history because it only adds an alert when a last transaction exists and is older than 24 hours.
- Farmer inactivity aggregation does not consistently filter to completed milk transactions.
- Inventory aggregation can count soft-deleted products because aggregation pipelines do not receive Mongoose `find` middleware filters unless the pipeline explicitly excludes them.

Sources: [`services/dashboardLayers/alertLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/alertLayer.js), [`services/dashboardLayers/summaryLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/summaryLayer.js), [`models/farmer.js`](https://github.com/jolla3/backened/blob/main/models/farmer.js), [`models/inventory.js`](https://github.com/jolla3/backened/blob/main/models/inventory.js).

### 4.3 Metrics differ between modules

**CONFIRMED.**

- `services/monitoring/dashboard.js` labels values as average litres/payout per farmer, but applies `$avg` to transaction rows. This is an average per transaction, not per farmer.
- `analytics/operationalKPIs.js` and `analytics/engines/operationsEngine.js` calculate weekly daily averages using only days with recorded activity. Days with zero deliveries are omitted, inflating the average when collection is intermittent.
- `analytics/engines/trendEngine.js` refuses to calculate any trend until it has at least 14 daily records, including the 7-day trend, and averages only observed dates.
- `analytics/engines/zoneIntelligence.js` groups production by `farmer.branch_id` but labels the result as zone performance. It does not use the transaction's zone or Zone records.
- `services/analytics.js` calculates the selected period for some charts, but top/bottom farmer lists are called without a period argument and can represent all-time data.
- Dashboard and analytics paths include pending/failed transactions in several calculations while other layers count only completed rows.
- Device counts use different definitions: registered, approved, recently active and transaction-producing are not always separated.

**Correction:** establish a metric dictionary. For each KPI specify its source, formula, eligible statuses, entity-level denominator, timezone, period semantics, optional-feature dependency and `asOf` freshness. All dashboard, monitoring and report modules must reuse those definitions or shared aggregation functions.

Sources: [`services/monitoring/dashboard.js`](https://github.com/jolla3/backened/blob/main/services/monitoring/dashboard.js), [`analytics/operationalKPIs.js`](https://github.com/jolla3/backened/blob/main/analytics/operationalKPIs.js), [`analytics/engines/operationsEngine.js`](https://github.com/jolla3/backened/blob/main/analytics/engines/operationsEngine.js), [`analytics/engines/trendEngine.js`](https://github.com/jolla3/backened/blob/main/analytics/engines/trendEngine.js), [`analytics/zoneIntelligence.js`](https://github.com/jolla3/backened/blob/main/analytics/zoneIntelligence.js), [`services/analytics.js`](https://github.com/jolla3/backened/blob/main/services/analytics.js).

### 4.4 Time and period semantics are inconsistent

**CONFIRMED.** Some calculations use `collectionDate` in Kenya business time; others use server-local `Date` boundaries, UTC `$hour`, `$week`, `$dateToString`, or timestamps without explicit timezone. The same day can be grouped differently around midnight. Periods also differ between rolling 7/30 days, calendar month, month-to-date and inclusive end-of-day bounds.

**Correction:** standardise on `Africa/Nairobi` for cooperative business dates, persist event timestamps in UTC, and use half-open intervals `[start, nextStart)`. Expose the effective period and timezone in every report/analytics response. Distinguish business event date from server ingestion timestamp.

### 4.5 Dashboard intelligence loads unbounded data into application memory

**PERFORMANCE.** `analytics/analyticsContext.js` loads all farmers, all milk and feed transactions, all ledger entries, all inventory, devices, porters, rates and settlements into memory, then constructs maps and performs further aggregations. This is an unbounded cost for each intelligence request and duplicates reads such as active/all farmers. This is not a good scaling path.

**Correction:** move calculations to bounded indexed aggregations, paginate detail data, cache only measured expensive immutable/slow-changing summaries, and introduce materialised daily summaries only after benchmark evidence justifies them.

### 4.6 Health scoring uses configuration assumptions that need checking

**CONFIRMED calculation/configuration mismatch to investigate.**

- `healthEngine.js` sets cash score to zero when cash is not tracked.
- It gives a 50/100 inventory score when there are no inventory items.
- The system overview health score includes device availability. Verify that this matches the existing cooperative setup and POS workflow before changing the formula.
- Cash position calculation currently reports `cashTracked:false`; there is no demonstrated cash-account model behind it.

**Investigation/fix direction:** use the existing product configuration and established POS/device workflow as the source of truth. Correct the formula only where it disagrees with that existing configuration. Do not introduce new optional-module states or settings as part of this repair.

Sources: [`analytics/engines/healthEngine.js`](https://github.com/jolla3/backened/blob/main/analytics/engines/healthEngine.js), [`analytics/engines/cashPositionEngine.js`](https://github.com/jolla3/backened/blob/main/analytics/engines/cashPositionEngine.js), [`services/dashboardLayers/systemLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/systemLayer.js).

### 4.7 Forecasts, recommendations and anomaly signals need validation

**RISK/VERIFY.** Forecasts use observed days rather than fully populated calendar days, include incomplete transaction states in some paths, and use hardcoded assumptions such as feed demand derived from milk volume. Trend confidence is fixed or based on simple variance without backtesting. Narrative text can state that all liabilities are accurately tracked or that a module is healthy based on default values. Opportunity and decision engines should not present estimates as actual revenue or operational facts.

**Correction:** label forecast vs actual, surface inputs and confidence, backtest against historical periods, reject insufficient/partial data, and avoid strong narrative claims when a data layer is degraded.

---

## 5. POS operations and POS monitoring

**Severity: P0 security; P1 correctness and completeness.**

**Product-surface interpretation:** these findings concern the POS domain, which has both Android/device-facing operations and administrator-facing monitoring. The audit did not have the Android source or browser source in this repository, so a finding about a route being public does not, by itself, prove which client owns that route. Before changing route authentication or request/response handling, map each route to its actual browser and Android callers. Keep Android-consumed login, farmer search, milk-collection and sync contracts unchanged. Administrator POS monitoring and its APIs remain in scope for correction, including appropriate administrator authorization. Do not treat the whole POS module as out of scope or as newly optional.

### 5.1 POS routes have public analytics endpoints

**CONFIRMED.** `routes/posRoutes.js` does not protect daily summary, porter performance, farmers collected by porter or chart data. When cooperative context is absent, related services can query broadly. These endpoints expose operational and farmer information and must be protected or deliberately designed as limited public receipt-verification endpoints.

Source: [`routes/posRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/posRoutes.js).

### 5.2 POS metric and filter defects

**CONFIRMED.**

- The chart controller accepts `metric=payout`, but the service aggregates litres instead of payout for the selected series.
- `sortBy` accepts litres or payout in the controller, but ranking logic does not consistently honour the selected field.
- Daily summary and several porter/farmer analytics do not consistently restrict to `status:'completed'`.
- POS time/date aggregation uses local dates or timezone-naive `$hour` grouping.
- A fallback milk-rate calculation uses a hardcoded value when payout is missing rather than resolving the transaction's actual rate version.
- Farmer search response omits `currentBalance` from its database projection but then reads it, causing the returned balance to default to zero.
- Legacy farmer-history summary uses a transaction count in a field that is meant to represent total litres.

Source: [`services/posService.js`](https://github.com/jolla3/backened/blob/main/services/posService.js), [`controllers/posController.js`](https://github.com/jolla3/backened/blob/main/controllers/posController.js).

### 5.3 POS monitoring needs a complete operational contract

The backend has daily/weekly summaries, porter ranking, farmer history, zone performance, chart data, offline sync and device links. These are not yet consistent enough to be trusted as a single monitoring surface. The audit should validate each endpoint against known completed transaction fixtures and a selected reporting period, including empty/zero days, pending sync, duplicate uploads, corrections and offline replay.

---

## 6. Device management and device visibility

**Severity: P0 cooperative isolation/permissions; P1 completeness and observability.**

Device management is an administrator-facing Version 2 capability even though devices originate from and communicate through the Android POS product. Correct the administrator listing, lifecycle, monitoring and management experience. Protect the Android device protocol and the established credentials/request contract; do not solve an admin display or workflow defect by requiring an Android change.

### 6.1 Device listing fields do not match the Device model

**CONFIRMED.** `deviceLayer.js` reads `device.name`, `device.location` and `device.type`; the model defines `deviceName`, `platform`, `hardware_id`, `uuid`, approval/revocation and timestamps. The display falls back to generic names and “Not set” values. Registration accepts `deviceModel`, `manufacturer` and `androidVersion`, but these are absent from the Device schema and are discarded under strict schema behaviour. Gateway has some related fields, but they are not consistently surfaced by device management.

Sources: [`services/dashboardLayers/deviceLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/deviceLayer.js), [`models/device.js`](https://github.com/jolla3/backened/blob/main/models/device.js), [`services/deviceService.js`](https://github.com/jolla3/backened/blob/main/services/deviceService.js), [`models/SmsGateway.js`](https://github.com/jolla3/backened/blob/main/models/SmsGateway.js).

### 6.2 Device health and lifecycle figures are misleading

**CONFIRMED.**

- Devices with no transactions receive a health score of 90 and `healthy` status; never-connected devices are not modelled separately.
- `pendingDevices` counts pending transactions rather than devices pending approval.
- `autoSyncEnabled` is always returned as `true`.
- `last_seen` defaults to registration time and normal `deviceMiddleware` does not update it, while system overview uses it as a source of online state.
- DeviceLayer performs multiple queries per device and those queries are not consistently cooperative-scoped.
- Dashboard uses most recent device transaction rather than an explicit device heartbeat/last-seen state; both can matter but are different facts.
- Device routes provide register, approve and revoke, but no dedicated list/detail/update/heartbeat API for device administration; dashboard data is being used as a substitute.

Sources: [`services/dashboardLayers/deviceLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/deviceLayer.js), [`middlewares/deviceMiddleware.js`](https://github.com/jolla3/backened/blob/main/middlewares/deviceMiddleware.js), [`routes/deviceRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/deviceRoutes.js).

### 6.3 Device security and workflow defects

**CONFIRMED/RISK.**

- `deviceMiddleware` verifies a JWT and device UUID but does not assert that the device's `cooperativeId` matches the JWT's `cooperativeId`.
- Re-registering an existing UUID finds it globally and updates metadata without confirming ownership.
- `deviceRoutes` checks role `'admin'` in lowercase while user roles are uppercase (`ADMIN`), preventing normal admin approval/revocation.
- Approval is saved before gateway provisioning succeeds; provisioning failure can leave an approved device without a working gateway record.

**Correction:** implement a device lifecycle (`REGISTERED → PENDING_APPROVAL → APPROVED → ACTIVE/STALE → REVOKED`), explicit heartbeat and sync timestamps, scoped listing/detail endpoints, metadata schema parity, batched device monitoring and ownership checks at every operation.

---

## 7. Feed budgets, feed purchases and feed revenue trends

**Severity: P0/P1 depending on financial reporting.**

### 7.1 Existing feed-budget/settings workflow

**INVESTIGATION REQUIRED; do not create a replacement.** The product owner confirms this workflow already exists in the product/settings. A dedicated model or clearly named route was not found in the backend inventory reviewed so far. Trace the actual UI/API fields and identify whether values are stored in an existing cooperative/settings document, another collection or an existing service path. If storage already exists, repair its read/write contract. Only report a genuinely missing persistence path after checking all existing settings storage. Do not invent a new budget module or policy during this audit.

### 7.2 Feed trend and stock-risk defects

**CONFIRMED.**

- Feed category matching uses lowercase `'feed'`, while the inventory enum is `'Feed'`; stock-risk and inventory-velocity calculations can return no feed items.
- Feed trends and top-product analytics do not consistently filter completed transactions.
- Daily feed trends use timezone-naive grouping and local date boundaries.
- Feed stock-risk and inventory velocity execute an aggregation per product (N+1 query pattern).
- Some trend outputs use fixed/placeholder trend values rather than calculating a real comparison.

Sources: [`analytics/feedAnalytics.js`](https://github.com/jolla3/backened/blob/main/analytics/feedAnalytics.js), [`analytics/inventoryVelocity.js`](https://github.com/jolla3/backened/blob/main/analytics/inventoryVelocity.js), [`models/inventory.js`](https://github.com/jolla3/backened/blob/main/models/inventory.js).

### 7.3 Feed purchase contract defects

**CONFIRMED.**

- The feed-purchase controller does not pass `clientIdempotencyKey` to the service; the service generates a random fallback, so a retry after timeout can create another purchase.
- The cooperative stores `allowNegativeBalances`, while purchase logic reads `allowFarmerDebt`; the cooperative policy is ignored.
- Product category is accepted from the client and is not checked against the inventory product's category.
- Stock is read, compared and saved, not atomically decremented with a sufficient-stock condition. Concurrent purchases can oversell.
- For a multi-product purchase, the aggregate `FEED_DEBIT` ledger entry points to only the first transaction line. Reports that join ledger transaction ID to product ID attribute the full basket to one product.
- SMS is queued before the caller commits the business transaction; a later abort can leave an SMS receipt for a purchase that did not commit.
- Search helper calculates a current-month milk-minus-feed value and clamps it to zero; this is not the same as the authoritative farmer ledger balance, and it does not exclude inactive farmers.

Sources: [`controllers/feedPurchaseController.js`](https://github.com/jolla3/backened/blob/main/controllers/feedPurchaseController.js), [`services/feedPurchaseService.js`](https://github.com/jolla3/backened/blob/main/services/feedPurchaseService.js), [`models/cooperative.js`](https://github.com/jolla3/backened/blob/main/models/cooperative.js).

### 7.4 Feed revenue is not consistently represented

**CONFIRMED reporting gap.** Cash feed purchases create Transaction records but the cash branch does not create a `FEED_CASH_SALE` ledger entry. Ledger-based monthly financial reports and executive KPIs therefore cannot see cash feed revenue through the same source as balance-based feed sales. Separately, the monthly operational report's feed `productBreakdown` groups product quantity/count but does not calculate `totalCost`; the graph builder expects `totalCost` for product revenue contribution, so that chart receives zero revenue. The financial report's product attribution is also distorted by one-ledger-entry-per-basket linked to only the first line item.

**Investigation/fix direction:** do not introduce a separate cooperative existing cash-sale accounting path. Trace the existing cash-sale transaction, its current storage and every consumer (dashboard, farmer history, accounting summaries, reports and exports). Reconcile those consumers with the existing accounting design. Do not duplicate financial records.

Sources: [`services/feedPurchaseService.js`](https://github.com/jolla3/backened/blob/main/services/feedPurchaseService.js), [`services/reports/operationalService.js`](https://github.com/jolla3/backened/blob/main/services/reports/operationalService.js), [`services/reports/graphBuilder.js`](https://github.com/jolla3/backened/blob/main/services/reports/graphBuilder.js), [`services/reports/financialService.js`](https://github.com/jolla3/backened/blob/main/services/reports/financialService.js).

---

## 8. Inventory management and stock monitoring

**Severity: P0 tenant isolation and stock correctness; P1 missing movement history.**

Confirmed findings:

- Inventory CRUD includes list, create, deduct and soft delete. No inventory movement/history model or movement endpoint was found.
- There is no explicit restock/receive-stock workflow with supplier, quantity, unit cost, user, time and reference.
- Stock deduction and deletion load by product ID without cooperative scoping. A user who knows another cooperative's item ID could attempt to modify it.
- Stock deduction and feed purchase both use read-modify-save stock changes rather than a single guarded atomic update.
- Manual price/stock changes via the pricing endpoint do not produce a stock-movement audit record.
- Mongoose `pre(/^find/)` exclusion of soft-deleted products does not protect `aggregate()` pipelines. Multiple inventory aggregations need explicit `stock >= 0` / `deleted != true` filters.
- `getInventory()` returns all stock >=0 but considers low stock only where `threshold > 0`; the dashboard inventory layer counts `stock <= threshold` including zero thresholds, so the same product can be flagged differently.
- Preserve the existing current-product-price behaviour. Verify that each completed sale stores the price/line total used at the time so historical sales are not recalculated using a later edited product price. Do not introduce weighted-average or batch costing as part of this repair.

Sources: [`models/inventory.js`](https://github.com/jolla3/backened/blob/main/models/inventory.js), [`services/inventoryService.js`](https://github.com/jolla3/backened/blob/main/services/inventoryService.js), [`services/pricingService.js`](https://github.com/jolla3/backened/blob/main/services/pricingService.js), [`services/dashboardLayers/inventoryLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/inventoryLayer.js), [`analytics/engines/inventoryEngine.js`](https://github.com/jolla3/backened/blob/main/analytics/engines/inventoryEngine.js).

**Investigation/fix direction:** preserve the existing product, stock and current-price behaviour. First repair tenant scoping, guarded stock changes, threshold calculations and existing stock update paths. Inspect whether current product/transaction records already hold the history required by existing screens. Add movement history only if a confirmed existing workflow cannot be supported by current storage; do not add a broader stock-policy redesign.

---

## 9. Milk collection, corrections and cumulative totals

**Severity: P0 financial consistency; P1 usability and audit history.**

Confirmed findings:

- The project already has a denormalized farmer-balance accumulator: `Farmer.currentBalance` / `lastLedgerId`, maintained through `utils/ledgerUtils.updateFarmerBalance()`, plus `recalculateAllFarmerBalances()` to reconcile it from ledger entries. Manual milk entry reads that accumulator before appending the new ledger movement. This is not, by itself, proof that the architecture is wrong and is not a recommendation to replace the accumulator with a fresh ledger query on every write. The audit concern is narrower: verify that every writer updates the accumulator in the same transaction, handles a failed/concurrent update, and keeps the accumulator aligned with the ledger. `milkCorrectionService` has a latest-ledger read and an unconditional fallback write if its guarded update fails; that fallback needs particular review.
- Milk correction writes `transaction.metadata` / correction history, but `models/transaction.js` has no `metadata` schema field. With strict schema behaviour the correction metadata is not persisted on the transaction.
- The correction service updates porter totals by porter ID without re-checking cooperative ownership.
- Manual milk daily/monthly summaries do not consistently filter to completed transactions.
- The correction listing includes completed and pending entries. The correction service only rejects failed entries; correcting pending records can post a reversal although a pending transaction may not have created an original credit. Business status semantics need verification.
- Some milk reporting modules recalculate operational milk value using current or joined rate data; reports should use the historical transaction rate version/payout snapshot and explain any missing rate-version fallback.

Sources: [`services/milkService.js`](https://github.com/jolla3/backened/blob/main/services/milkService.js), [`services/milkCorrectionService.js`](https://github.com/jolla3/backened/blob/main/services/milkCorrectionService.js), [`models/transaction.js`](https://github.com/jolla3/backened/blob/main/models/transaction.js), [`services/cumulativeMilkService.js`](https://github.com/jolla3/backened/blob/main/services/cumulativeMilkService.js).

---

## 10. Farmer, porter, zone and pricing management

### 10.1 Farmers

- Farmer delete is a hard delete, despite financial/transaction history referencing the farmer. Use deactivation/archival to preserve historical joins and statements.
- `farmer_code` has a non-unique cooperative index; duplicate codes within a cooperative are possible and can make code lookup ambiguous.
- Some lookups fetch by ID/code then perform cooperative validation after retrieval rather than including cooperative ID in the query.
- Update field whitelist is a good foundation, but status changes and bank-detail changes should have permissions and audit events.

### 10.2 Porters

- Porter PIN is stored as a plaintext string (select-false is not hashing). Hash it like a password and add rate limiting/lockout.
- `phone` and `pin` use global unique indexes instead of cooperative-scoped uniqueness; this can prevent separate cooperatives from independently using the same phone/PIN value.
- `updatePorter` accepts raw request data via `$set`, allowing mass assignment of ownership or sensitive fields.
- Porter performance endpoints include transactions without consistent completed-status filters and timezone boundaries.
- Hard-deleting porters risks losing historical labels; deactivation is safer.

### 10.3 Zones

- Zone `name` has global `unique:true`, which conflicts with multi-tenant use where two cooperatives may both call a zone “North”. A compound cooperative/name uniqueness rule is more appropriate.
- `Zone.code` is indexed but not defined in the schema.
- `updateZone` accepts raw `$set:data`, including fields that should not be client-controlled such as cooperative ownership.
- Zone intelligence currently groups by Farmer `branch_id`, not the Zone model or transaction zone.

### 10.4 Pricing

- Milk rate history is versioned and cooperative-scoped, which is useful. Verify future effective dates and overlapping effective periods are handled consistently by all transaction entry points.
- Inventory price changes overwrite current product price; there is no populated `pricingHistory` model (`models/pricingHistory.js` is an empty file in the audited tree).
- Historical feed margin/revenue reporting needs transaction-time unit-price snapshots, not current product price.

Sources: [`models/farmer.js`](https://github.com/jolla3/backened/blob/main/models/farmer.js), [`services/farmerService.js`](https://github.com/jolla3/backened/blob/main/services/farmerService.js), [`models/porter.js`](https://github.com/jolla3/backened/blob/main/models/porter.js), [`services/porterService.js`](https://github.com/jolla3/backened/blob/main/services/porterService.js), [`models/zone.js`](https://github.com/jolla3/backened/blob/main/models/zone.js), [`services/zoneService.js`](https://github.com/jolla3/backened/blob/main/services/zoneService.js), [`services/pricingService.js`](https://github.com/jolla3/backened/blob/main/services/pricingService.js), [`models/pricingHistory.js`](https://github.com/jolla3/backened/blob/main/models/pricingHistory.js).

---

## 11. Offline sync and transaction consistency

**Severity: P0.**

The POS/offline routes are also a compatibility boundary for the Android client. Their current callers and exact request/response contracts must be captured before implementation. Internal transaction, ledger, stock, ownership and replay handling can be corrected, but an existing Android client must continue to send the same requests and receive the same established response shape and status/error semantics. If shared processing is consolidated, retain a boundary adapter for each established client route. Do not introduce a replacement sync endpoint or new Android-required payload/header/authentication field.

Two offline paths exist: `/api/sync/batch` and `/api/sync/deltas` use `syncService.reconcileDeltas()`, while `/api/pos/sync` uses `transactionService.syncOfflineTransactions()`. They do not enforce the same transaction validation, ledger reconciliation and ownership checks.

Confirmed/previously established findings:

- `deviceMiddleware` does not bind the authenticated user token's cooperative to the authenticated device's cooperative.
- Duplicate detection queries globally unique `Transaction.idempotency_key` without consistently using cooperative scope. The field has a global unique index, creating cross-tenant collision/availability risk.
- Reconciliation creates some transaction data before all referenced entities have been validated; a conflict can be recorded while an earlier write remains in the active session if the controller commits the batch.
- Farmer/porter/inventory lookups are not consistently cooperative-scoped.
- Feed sync accepts client-supplied values in places rather than using authoritative product pricing and guarded stock updates.
- Created-by identity can be sourced from client delta data rather than authenticated server context.
- Feed sync and POS sync paths do not consistently create the same ledger movements.

**Correction:** define one canonical offline command envelope with device identity, authenticated actor, cooperative, client-generated immutable operation ID, event timestamp, server receipt timestamp, schema version and explicit conflict result. Validate the complete delta before writes; use one transaction for business record + ledger + inventory movement + outbox; guarantee replay idempotency per cooperative; keep raw device evidence separate from accepted accounting records.

Sources: [`routes/syncRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/syncRoutes.js), [`services/syncService.js`](https://github.com/jolla3/backened/blob/main/services/syncService.js), [`services/transactionService.js`](https://github.com/jolla3/backened/blob/main/services/transactionService.js), [`models/transaction.js`](https://github.com/jolla3/backened/blob/main/models/transaction.js), [`middlewares/deviceMiddleware.js`](https://github.com/jolla3/backened/blob/main/middlewares/deviceMiddleware.js).

---

## 12. Settlements, farmer balances and payment lifecycle

**Severity: P0 financial.**

### 12.1 Settlement schema/service mismatch

**CONFIRMED.** Settlement service reads/writes fields including `periodNet`, `closingBalance`, `amountPayable`, `amountOwedToCoop`, `payableToFarmer` and `amountOwedByFarmer`; the Settlement schema primarily declares `netPayable`, `totalPayable`, `closingOutstandingBalance` and related snapshot fields, not every alias written by the service. `SettlementBatch` declares `totalNetPayable` and `totalPayable`, while service writes `totalPayableToFarmers` and `totalOwedByFarmers`. Unknown fields can be discarded by strict schema behaviour.

**Correction:** choose one canonical settlement schema and remove aliases or formally define them with clear semantics. Keep period-only net, opening carry, closing wallet balance, amount currently payable, amount owed to cooperative and actual confirmed cash paid as distinct values.

Sources: [`models/settlement.js`](https://github.com/jolla3/backened/blob/main/models/settlement.js), [`models/SettlementBatch.js`](https://github.com/jolla3/backened/blob/main/models/SettlementBatch.js), [`services/settlementService.js`](https://github.com/jolla3/backened/blob/main/services/settlementService.js).

### 12.2 Settlement report figures mix incompatible concepts

**CONFIRMED.** Report's `totalNetPayable` tries `amountPayable`, then `totalPayable`, then `payableToFarmer`, then `netPayable`. Model `totalPayable` includes the opening carry-forward plus period net, so the report may call a carried wallet position the month's net payable. `totalFeedDeductions` sums `totalDeductions`, which includes non-feed deductions. `totalPendingAmount` repeats the same field precedence issue.

Source: [`services/reports/settlementService.js`](https://github.com/jolla3/backened/blob/main/services/reports/settlementService.js).

### 12.3 Payment service exists but is not wired to public settlement routes

**CONFIRMED INCOMPLETE.** `recordPayment()` and `confirmPayment()` exist in `services/settlementService.js`, but the current settlement controller does not export them and settlement routes do not expose payment-recording or payment-confirmation endpoints. `Payment` model exists but the public payment lifecycle is incomplete.

Further issues:

- `recordPayment()` creates a `PENDING` Payment and updates settlement `amountPaid` / `paymentStatus` immediately before confirmation.
- Concurrent payment requests can both read the same `amountPaid` and over-record because the read/update flow is not guarded atomically.
- Payment idempotency is globally unique, not cooperative-scoped.
- Audit enum/helper does not reliably support or persist all attempted payment audit action names.

Sources: [`services/settlementService.js`](https://github.com/jolla3/backened/blob/main/services/settlementService.js), [`controllers/settlementController.js`](https://github.com/jolla3/backened/blob/main/controllers/settlementController.js), [`routes/settlementRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/settlementRoutes.js), [`models/payment.js`](https://github.com/jolla3/backened/blob/main/models/payment.js), [`models/auditLog.js`](https://github.com/jolla3/backened/blob/main/models/auditLog.js).

### 12.4 Positive existing correction

The latest main branch includes a balance-concurrency guard (`createFarmerBalanceSnapshot`) and a dedicated test in `__tests__/settlementBalanceConcurrency.test.js`. Preserve this work. The v2 remediation should extend the same discipline to the remaining financial write paths rather than replacing the existing concurrency protection.

---

## 13. Reports, charts and exports

**Severity: P0/P1 because management decisions depend on report accuracy.**

### 13.1 Monthly operational report includes non-completed transactions

**CONFIRMED.** `operationalService.fetchOperationalData()` base `$match` selects cooperative and date range but does not restrict `status:'completed'`. Its milk overview, feed activity, weekly trends and product breakdown can include pending/failed records. A separate farmer participation query does filter completed, creating internal inconsistencies in one report.

Source: [`services/reports/operationalService.js`](https://github.com/jolla3/backened/blob/main/services/reports/operationalService.js).

### 13.2 Feed product contribution chart has no revenue input

**CONFIRMED.** Operational report `productBreakdown` groups feed quantity and transaction count but does not calculate `totalCost`; `graphBuilder` builds product revenue contribution using `p.totalCost`, so revenue/percentage values become zero even when feed sales exist.

Sources: [`services/reports/operationalService.js`](https://github.com/jolla3/backened/blob/main/services/reports/operationalService.js), [`services/reports/graphBuilder.js`](https://github.com/jolla3/backened/blob/main/services/reports/graphBuilder.js).

### 13.3 Settlement gauge uses incompatible totals

The report graph computes `totalPaid / totalNetPayable`, but the settlement report currently derives `totalNetPayable` from a field precedence that can choose total payable including opening balance. The gauge is therefore unreliable until settlement summary semantics are corrected.

### 13.4 Balance distribution chart is a placeholder

**CONFIRMED MISSING OUTPUT.** `graphBuilder` declares a “Farmer Balance Distribution” histogram but always returns `data: []`. The report exposes a chart that has no implemented data.

Source: [`services/reports/graphBuilder.js`](https://github.com/jolla3/backened/blob/main/services/reports/graphBuilder.js).

### 13.5 Audit exceptions are all-time, not report-period scoped

**CONFIRMED.** `fetchAuditData(year, month, cooperativeId)` computes transaction/ledger/settlement counts for the selected month, but orphan milk/feed/settlement ledger checks do not include the month range. A monthly report can show historic all-time exceptions without saying they are lifetime exceptions.

Source: [`services/reports/auditService.js`](https://github.com/jolla3/backened/blob/main/services/reports/auditService.js).

### 13.6 Monthly forecast is naive and status-unfiltered

**CONFIRMED/RISK.** The forecast aggregates milk rows from six months before the requested period, has no completed-status filter, groups by UTC year/month, and averages only months with records. It needs calendar-month zero filling, Nairobi business boundaries and backtesting before presenting a strong confidence claim.

Source: [`services/reports/forecastService.js`](https://github.com/jolla3/backened/blob/main/services/reports/forecastService.js).

### 13.7 CSV and Excel behaviour needs explicit scope

- `flattenReportForCsv()` returns a single summary row, intentionally omitting nested details. This is acceptable only if a one-row executive CSV is the product requirement; if the export button promises detailed rows, it is incomplete.
- Monitoring CSV generator should escape commas, quotes and newlines; naive joins can emit invalid CSV.
- Monthly payment Excel has a separate ledger-based calculation, which is a useful source-of-truth direction. It must be reconciled against settlement generation and clearly distinguish period net payout from opening/closing wallet position.
- Test Excel output structure, formulas, numeric formats, worksheet names and bank export privacy. Existing metadata worksheet removal test should be preserved.

Sources: [`controllers/reportController.js`](https://github.com/jolla3/backened/blob/main/controllers/reportController.js), [`services/monitoring/export.js`](https://github.com/jolla3/backened/blob/main/services/monitoring/export.js), [`services/monthlyPaymentService.js`](https://github.com/jolla3/backened/blob/main/services/monthlyPaymentService.js), [`utils/excel`](https://github.com/jolla3/backened/tree/main/utils/excel).

---

## 14. Operational monitoring and tasks

**Severity: P1.**

Monitoring provides dashboard, graphs, zones, farmers, porters, sessions, forecast, alerts, export, daily farmers and daily inventory. It is authenticated but has no fine-grained role/capability checks. Many calculations do not filter completed statuses or use Nairobi time consistently.

Specific findings:

- `monitoring/helpers.js` uses local `Date` boundaries and timezone-naive `$hour` grouping; the module uses ESM `import`/`export` syntax while the repository is otherwise CommonJS and `package.json` does not declare `type: module`. Runtime compatibility must be checked against the actual Node version.
- `monitoring/dashboard.js` labels averages as per-farmer but applies `$avg` to transaction rows. Its `lateDeliveries` `$match` stage places aggregation expressions outside `$expr`, likely breaking or invalidating that facet.
- `monitoring/graphs.js`, farmer/porter/zone/session analytics and exports do not consistently filter completed records or use Nairobi grouping.
- Monitoring alerts include all statuses in several checks; results can be false positives/negatives.
- System overview counts transaction dates and failed timestamps with different time bases; counts `rejected` status although the Transaction enum has no `rejected`; success rate can be 100% when there are zero transactions; issue builder is passed today's transaction count as yesterday's count.
- `Task` model/service support generated, complete and escalate workflows, but current routes expose dashboard task reads only; task mutation routes are not mounted in the route inventory.
- Task generation/retrieval swallows errors and returns empty lists, making unavailable tasks indistinguishable from no tasks.

Sources: [`routes/monitoring.js`](https://github.com/jolla3/backened/blob/main/routes/monitoring.js), [`services/monitoring/helpers.js`](https://github.com/jolla3/backened/blob/main/services/monitoring/helpers.js), [`services/monitoring/dashboard.js`](https://github.com/jolla3/backened/blob/main/services/monitoring/dashboard.js), [`services/monitoring/graphs.js`](https://github.com/jolla3/backened/blob/main/services/monitoring/graphs.js), [`services/monitoring/alerts.js`](https://github.com/jolla3/backened/blob/main/services/monitoring/alerts.js), [`services/dashboardLayers/systemLayer.js`](https://github.com/jolla3/backened/blob/main/services/dashboardLayers/systemLayer.js), [`services/taskService.js`](https://github.com/jolla3/backened/blob/main/services/taskService.js), [`models/task.js`](https://github.com/jolla3/backened/blob/main/models/task.js).

**Important architectural distinction:** current System Overview is primarily a cooperative operational KPI dashboard. It is not a full backend runtime monitor. It does not reliably expose API health, Mongo availability/latency, queue backlog age, worker process liveness, SMS provider health, scheduled-job failures or recent error rates. Add runtime observability as a separate operations view; do not confuse it with cooperative performance metrics.

---

## 15. SMS, gateway and provider accounting (optional capability)

**Severity: P0 security; P1 reliability. This capability must be opt-in per cooperative.**

Confirmed findings:

- Application startup starts the SMS worker unconditionally. Cooperative-level module enablement is not represented.
- Notification endpoints allow any authenticated user to send individual/broadcast messages; role and cooperative feature-enable checks are missing.
- Gateway token rotation, confirmation and admin retry require JWT authentication but lack strict admin capability and cooperative ownership checks.
- Gateway secrets have plaintext fields (`plainSecret`, `stagedPlainSecret`) retained in MongoDB alongside hashes.
- Provisioning middleware logs request authorization details in debug output; sensitive headers must never be logged.
- `smsService.queueSMS()` looks up an existing idempotency key without cooperative scope, even though the model index is compound by cooperative and idempotency key.
- The SMS retry route calls a service method that is not exported by `smsService` in the current snapshot.
- Gateway revocation requeues processing jobs; uncertain provider acceptance can produce duplicate delivery unless reconciled with provider state.
- Worker rate limits are process-local; multiple app replicas can multiply provider send rate.
- Worker shutdown clears timers but does not prove all in-flight operations are awaited; app shutdown should close HTTP server, worker, scheduler and Mongo connection in order.
- `package.json` worker script points to non-existent `src/workers/smsWorkerProcess.js`; current worker file is `workers/smsWorker.js` and scheduler is `scheduler/smsWorkerScheduler.js`.
- SMS accounting date boundaries use local time; provider usage/costs need Kenya timezone/UTC consistency and cooperative-safe visibility.

Sources: [`app.js`](https://github.com/jolla3/backened/blob/main/app.js), [`routes/notificationRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/notificationRoutes.js), [`routes/gatewayRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/gatewayRoutes.js), [`services/gatewayService.js`](https://github.com/jolla3/backened/blob/main/services/gatewayService.js), [`middlewares/gatewayAuth.js`](https://github.com/jolla3/backened/blob/main/middlewares/gatewayAuth.js), [`models/SmsGateway.js`](https://github.com/jolla3/backened/blob/main/models/SmsGateway.js), [`services/smsService.js`](https://github.com/jolla3/backened/blob/main/services/smsService.js), [`workers/smsWorker.js`](https://github.com/jolla3/backened/blob/main/workers/smsWorker.js), [`package.json`](https://github.com/jolla3/backened/blob/main/package.json).

**Target behaviour:** per-cooperative feature toggle and provider configuration; transactional outbox intent committed with the business operation; worker sends only committed intents; explicit delivery state machine; shared rate limiting; no blind replay of unknown delivery; gateway identity scoped to device and cooperative; secret encryption/removal; permissioned administrative routes.

---

## 16. Authentication, authorisation and tenant isolation

**Severity: P0.**

Confirmed findings:

- Public registration accepts privileged roles (`SUPER_ADMIN`, `ADMIN`, `MANAGER`, `ACCOUNTANT`) from caller-supplied data; role must be server-controlled or invitation-gated.
- Auth service assigns users with missing cooperative ID to the first cooperative found in the database; this can assign a user to an arbitrary tenant.
- Ordinary login does not consistently reject an inactive cooperative or inactive user after token issuance; JWT middleware verifies token but does not re-check status/token revocation.
- POS summary/porter/chart endpoints are not authenticated.
- Device middleware does not bind the device cooperative to the authenticated user's cooperative.
- Inventory deduct/delete services do not scope product queries to the cooperative.
- Porter/zone updates accept raw client objects and can mutate ownership fields.
- Notifications permit any authenticated user to broadcast.
- Monitoring permits all authenticated users to access exports and management detail.
- Deductions are auth-only despite financial impact.
- Gateway admin operations are auth-only, not capability-checked.
- Socket.IO allows arbitrary room joins without authenticated handshake; clients may join admin room names.
- CORS is broad by default; configure allowed origins explicitly for browser clients.
- Developer auth routes exist but are not mounted in `routes/index.js`; `/dev` routes are mounted and protected but no login route is exposed by that router structure.
- Accounting routes exist but are not mounted under their own prefix; similar routes are present under developer routes. Confirm intended surface.
- Cooperative info route is exposed under auth router without auth middleware at that route; controller expects user context, so it may fail rather than correctly serve the intended contract.

**Correction:** author a role/capability matrix for every route and operation. Enforce cooperative ownership in database filters in addition to route middleware. Establish tenant-aware unique keys where uniqueness should be per-cooperative. Add active user/cooperative checks and token revocation/version. Authenticate WebSocket handshakes and authorise room membership.

Sources: [`routes/index.js`](https://github.com/jolla3/backened/blob/main/routes/index.js), [`routes/authRoutes.js`](https://github.com/jolla3/backened/blob/main/routes/authRoutes.js), [`services/authService.js`](https://github.com/jolla3/backened/blob/main/services/authService.js), [`middlewares/authMiddleware.js`](https://github.com/jolla3/backened/blob/main/middlewares/authMiddleware.js), [`websocket/index.js`](https://github.com/jolla3/backened/blob/main/websocket/index.js), plus module-specific sources linked above.

---

## 17. Financial source of truth, auditability and database design

**Severity: P0.**

- The existing balance accumulator is `Farmer.currentBalance` with `lastLedgerId`, and `ledgerUtils.updateFarmerBalance()` is the shared projection update helper. Ledger entries provide the auditable movement history and `recalculateAllFarmerBalances()` can rebuild the accumulator. Do not replace this existing design by default.
- Verify every balance-writing service uses the established accumulator/helper correctly, within the same transaction as its ledger write, and handles concurrency conflicts. Some paths read the accumulator while others read the latest ledger row; assess that against the existing accumulator contract rather than automatically calling it an architectural defect.
- Ledger schema has no idempotency key field/index although settlement service attempts to use one.
- Transaction and Payment idempotency keys are globally unique rather than cooperative-scoped.
- Audit action enum/helper can silently drop important audit records.
- Money uses JavaScript `Number` across ledger and transaction amounts. Migrate consistently to integer minor units or Decimal128 with one conversion boundary; do not partially migrate.
- Soft-delete and historical data retention are inconsistent for farmer, porter, zone and inventory records.
- `models/monitoring.js` appears legacy/orphaned; `models/pricingHistory.js` is empty. Confirm intended use or remove safely after reference analysis.

---

## 18. Route, module and repository inventory

The audited route modules are:

`accountingRoutes`, `authRoutes`, `cooperativeRoutes`, `dashboardRoutes`, `deductionRoutes`, `developerAuthRoutes`, `developerRoutes`, `deviceRoutes`, `farmerRoutes`, `feedPurchaseRoutes`, `gatewayRoutes`, `inventoryRoutes`, `milkRoutes`, `monitoring`, `notificationRoutes`, `porterRoutes`, `posRoutes`, `pricingRoutes`, `qrRoutes`, `reportRoutes`, `settlementRoutes`, `syncRoutes`, `userRoutes`, `zoneRoutes`.

Core model groups include:

- Identity and tenant: `User`, `Developer`, `Cooperative`.
- Farm operations: `Farmer`, `Porter`, `Zone`, `Transaction`, `RateVersion`, `Inventory`.
- Accounting: `Ledger`, `Settlement`, `SettlementBatch`, `Payment`, `ledgerTypes`.
- Device/communication: `Device`, `SmsGateway`, `OutboundSms`, SMS usage/rate/provider/balance/log models.
- Workflow/support: `Task`, `NotificationQueue`, `AuditLog`, `Counter`, `Monitoring`.

Core service/controller groups include farmer/porter/milk/pricing/zone/inventory/feed/deduction/transaction/sync/POS/device/gateway/settlement/payment/report/dashboard/monitoring/cooperative/user/auth/developer/notification/SMS/accounting.

Repository-level items:

- `package.json` declares no Node engine range; runtime support must be pinned and tested.
- `npm run worker` points to a missing source path.
- `models/pricingHistory.js` is empty and `models/monitoring.js` appears unused/legacy.
- No README, `.env.example`, Dockerfile, deployment manifest or working docker-compose service definition was found in the audited root; `docker-compose.yml` exists but is commented out.
- Current tests include Excel metadata export and settlement balance concurrency coverage, but the repository does not demonstrate automated coverage for every business module identified here.

---

## 19. Existing workflows requiring deeper tracing

These are audit targets, not approval to create new modules or schemas:

1. **Feed budgets:** locate the existing settings/UI fields, route or service, persistence record and consumers; repair that flow.
2. **Inventory:** trace current stock creation, update, price, low-stock and deletion behaviour; preserve the current product-price rule and existing storage unless source evidence shows a required workflow cannot work.
3. **Devices/POS:** trace existing registration, listing, display, approval, heartbeat, sync and monitoring behaviour; repair fields and permissions already expected by the product.
4. **Payments:** expose or repair the existing payment lifecycle if it is part of the current product workflow; do not create a parallel payment model.
5. **Settings/operating details:** trace existing fields end to end and correct their read/write persistence.
6. **Runtime monitoring:** improve existing visibility only where current product operations require it.
7. **Tasks and reports:** trace existing UI routes and expected actions/outputs before adding anything new.

---

## 20. Product-owner direction incorporated

- Settings, users and operating details are existing product screens. Keep their current fields; investigate why the read/write/storage path is broken.
- Feed-budget/settings workflow already exists. Trace its existing contract and persistence before making any missing-feature claim.
- Do not create a separate cooperative cashbook. Follow the existing cash-sale record through current accounting, dashboard and report consumers.
- Current product prices are the intended pricing behaviour. Preserve them and verify historical sale snapshots; do not introduce weighted-average or batch costing.
- POS is an existing module with two separate surfaces. Preserve the Android client's established workflows and API contract; improve the administrator web POS monitoring, device management, order/transaction visibility, reports and admin APIs.
- Map POS routes to actual Android and browser consumers before changing them; a route prefix does not establish ownership. Admin-side APIs are in scope; Android-consumed route paths and wire contracts are protected.
- Preserve the existing farmer balance accumulator. Verify transactional updates, concurrency handling and ledger reconciliation; do not replace it with repeated latest-ledger reads.

No further product clarification is required for these points. Resolve outstanding uncertainty through repository tracing and deterministic tests wherever possible.
---

## 21. Remediation order

### Gate 0 — complete source tracing

Trace the existing Settings, feed-budget, cash-sale, product-price, POS and balance-accumulator contracts. Do not introduce new business policy where the existing product behaviour is already established.

### Gate 1 — correctness and tenant safety (P0)

1. Fix cross-tenant access/mass-assignment paths and role gaps.
2. Repair the existing farmer balance accumulator update path, idempotency and transaction/ledger atomicity; do not replace the accumulator.
3. Align settlement schemas, batch schemas, reports and payment lifecycle.
4. Canonicalise offline/POS sync validation and replay protection.
5. Fix feed purchase stock/idempotency and cash-vs-balance accounting contract.
6. Correct dashboard and operational report filters and failure reporting.

### Gate 2 — management surfaces (P1)

1. Device listing/detail/lifecycle and accurate display contract.
2. Existing feed-budget settings/persistence and read/write flow.
3. Inventory movement/restock/audit workflow.
4. Dashboard/monitoring metric consistency and correct use of existing cooperative settings.
5. Settlement, feed, inventory, POS and financial reports; export tests.
6. existing Settings/operating-details read-write persistence.
7. Existing SMS/gateway worker lifecycle and outbox.

### Gate 3 — performance, observability and scale (P1/P2)

1. Replace unbounded analytics loads and N+1 paths.
2. Add indexes based on explain plans and real cooperative query patterns.
3. Add runtime health/queue/worker/provider observability.
4. Pin Node support and deployment config; fix worker entry point and graceful shutdown.
5. Expand integration/contract tests and reproducible local test environment.

---

## 22. Acceptance gate for calling the audit closed

The audit should not be marked complete merely because every folder has been opened. Each item must have:

- exact source path and responsible module;
- classification and severity;
- reproducible evidence or reason it is a product gap;
- affected routes/responses/reports;
- agreed business definition where needed;
- expected correction and regression test;
- verified current behaviour after test execution.

The source-level v2 review is substantially broader than v1, but production correctness remains unverified until integration tests and fixtures are executed. No feature implementation should start until the PRD, architecture and clarified business rules have been updated from this audit.

## 23. POS product-surface and compatibility boundary

Version 2 retains the complete POS product capability. The protection boundary is the Android client integration, not the POS domain as a whole.

### Android POS client: compatibility-protected

The Android application uses established workflows including sign-in/session handling, farmer search, milk collection, device communication and offline synchronisation. Preserve:

- the configured public API host and existing Android-consumed endpoint paths;
- HTTP methods, authentication/token conventions, headers, request fields and response envelopes;
- status/error semantics, business meanings, idempotency and replay behaviour;
- the Android application's current source and workflows.

Do not edit or rebuild the Android client, change its configured API URL, rename/remove/move its existing endpoints, introduce new client requirements or redesign its flows. The load balancer may route a request to another identical backend instance; that internal routing must not change the public contract.

### Administrator web POS: included in Version 2

The administrator browser POS interface, including the web `/pos` monitoring area, remains in scope. Version 2 may repair and extend:

- POS monitoring summaries, charts, selected-period filters, farmer/porter/zone performance and exceptions;
- device listing/detail, persisted metadata, approval, assignment, status, last-seen/heartbeat, sync history and revocation;
- order/transaction monitoring, lookup, filtering, detail and lifecycle visibility using existing records;
- administrator POS/device/order dashboards, reports, exports and the API/browser screens that support them.

Administrator-facing endpoints may be corrected or extended with appropriate administrator authorization and cooperative isolation. Do not infer that an endpoint is Android-facing only because it is under a POS route prefix.

### Route-to-consumer rule

Before changing a POS-related route, create a route-to-consumer map from actual browser API usage and the established Android API contract. Classify it as Android/device-facing, administrator-facing, shared, or platform-level.

- Android/device-facing routes: preserve the existing external contract.
- Administrator-facing endpoints: in scope for admin-side correction and evolution.
- Shared services: internal implementation may be corrected only behind compatibility-preserving adapters for protected clients.
- Shared data: the administrator interface reads the existing records produced through established device/POS flows; do not invent a parallel POS protocol, device store or order lifecycle.
- POS is not made optional by this distinction. Do not add a new POS feature flag or suppress administrator POS capabilities based on an invented enablement state.

This clarification does not change the source findings in Sections 5, 6 and 11. It defines how those findings may be implemented without confusing the Android client with the administrator product surface.
