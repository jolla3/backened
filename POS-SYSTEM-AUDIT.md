# Dairy POS — Cross-System Implementation Audit

**Review date:** 16 December 2026  
**Status:** Read-only source review. No application code or database schema was changed.  
**Backend baseline:** `jolla3/backened`, `main` at `5d317bdfa2eafc8e39cb04a0be8d63ee0c5e7226`  
**Mobile baseline:** `jolla3/DairyPOS`, `feature/v2-pos-foundation` at `544a86222bdaef46b61207ac52432857704e7a1b`

## 1. Executive assessment

Dairy POS has a working Android-first collection foundation: porter sign-in, farmer search, milk capture, an SQLite pending queue, device registration, API integration, and per-record offline batch reconciliation. The backend remains authoritative for cooperative scope, farmer balances, milk rates, transaction IDs, and server receipt numbers.

The integration is **not yet ready to be treated as production-safe for live collection and built-in printing**. The main risks are not missing screens. They are the boundaries between local persistence, server acceptance, authenticated porter identity, Nairobi business dates, offline financial posting, and receipt confirmation.

The current mobile sync implementation has already moved beyond an older documented defect: it reconciles each result/conflict by idempotency key. The remaining receipt defect is that a successful sync changes the local row to `synced` but does not store the server result or replace the provisional `OFFLINE-*` receipt reference.

## 2. Product and system boundary

Dairy POS is the Android-first field client used by cooperative porters to record milk deliveries at collection points. Dairy Hub remains the system of record and the administrator web product.

| Responsibility | Authority |
|---|---|
| Porter/user authentication and cooperative membership | Backend |
| Device enrolment, approval and revocation | Backend |
| Farmer identity and current balance | Backend |
| Active milk rate and authoritative payout | Backend |
| Transaction acceptance, idempotency and receipt number | Backend |
| Pending offline capture and retry queue | Android app, until server reconciliation |
| Physical printer transport and hardware status | Android device adapter, once vendor SDK is known |
| POS administration, device management and management reporting | Dairy Hub web product |

The two POS surfaces must not be confused. Fixing an administrator web display must not change the Android client's existing routes, headers, request envelope, response contract, or package identity.

## 3. Verified architecture and contracts

### Mobile

- Expo SDK 54, React Native 0.81, React 19 and TypeScript.
- SQLite stores `offline_transactions` and `app_meta`; it is not a local farmer directory or a second balance ledger.
- The client sends online milk records through the existing POS endpoint and sends offline batches to `POST /api/sync/batch` using `{ batch: [...] }`.
- Device identity is an installation-generated ID stored in AsyncStorage and sent through `X-Device-ID`. It is not hardware attestation.
- The printer service is currently a placeholder. It does not communicate with a physical printer.

### Backend

- Express/Mongoose owns POS transaction and receipt state.
- `deviceMiddleware` verifies the JWT, requires a cooperative claim, resolves an approved non-revoked device by UUID within that cooperative, and attaches the decoded token/device to the request.
- `/api/pos/milk` handles online milk collection; `/api/sync/batch` performs offline reconciliation.
- Reconciliation is idempotent within cooperative scope and returns `results` and `conflicts`.
- `Device`, `Transaction`, `Ledger`, and `Farmer` remain the existing models. No parallel POS order store is required by this audit.

## 4. Findings

Severity indicates implementation priority, not a claim that an exploit or data loss has already occurred.

### P0 — Must resolve before live collection is trusted

#### P0.1 Local database readiness and failure semantics

**Evidence:** `DairyPOS/lib/database.ts`, `app/_layout.tsx`, `context/AppContext.tsx`.

- `getDB()` caches the resolved database handle, but not the in-flight open promise. Concurrent first calls can attempt multiple opens.
- `initDatabase()` catches table-creation errors and returns without exposing a failed-ready state.
- Root bootstrap sets its one-shot guard before asynchronous initialization and hides the splash screen even when DB initialization failed.
- `AppContext` queries the pending count on mount without waiting for DB readiness.
- `getPendingCount()` returns `0` on open/query failure; `getPendingTxs()` returns `[]`; metadata helpers also hide some failures. An unreadable queue can therefore look empty.
- `getNextDeviceSeq()` falls back to `Date.now()` when persistence fails. That is not a persisted monotonic device sequence.
- `insertOfflineTx()` uses `INSERT OR IGNORE` but does not inspect whether SQLite inserted a row or ignored a duplicate.

**Consequence:** the UI can confuse “queue unavailable” with “nothing pending”, and the app can claim a save without proving that a new durable row exists.

**Required direction:** one shared DB-open promise, explicit initialization/readiness state, versioned migrations, errors that remain visible to the caller, and a confirmed insert result before showing “Saved offline”. Existing rows must be preserved.

#### P0.2 Online errors are over-broadly converted into offline captures

**Evidence:** `DairyPOS/hooks/useMilkTransaction.ts`.

When online submission throws, the hook special-cases only the exact `403` messages `Device not approved` and `Device pending approval`. Other failures fall through to offline persistence, including validation/authentication errors and other device authorization errors.

**Consequence:** invalid or unauthorized requests can be presented as successful offline captures and will fail later during sync. An ambiguous timeout after server commit also needs reconciliation, not a new logical transaction.

**Required direction:** classify failures into definitive rejection, retryable transport/server failure, and unknown commit outcome. Keep the original idempotency key for every retry or reconciliation attempt. Do not queue a definitive validation or authorization rejection.

#### P0.3 Authenticated actor and submitted porter are not fully bound

**Evidence:** `backened/controllers/posController.js`, `services/transactionService.js`, `services/syncService.js`, `middlewares/deviceMiddleware.js`.

- The online controller accepts `porter_id` from the transaction payload and forwards it to the service. The service verifies a porter belongs to the cooperative, but the reviewed path does not prove that this porter is the authenticated actor.
- Offline reconciliation similarly validates that a submitted porter exists in the cooperative, but does not bind that identity to the authenticated device-session actor.
- Device middleware checks JWT signature/expiry, cooperative claim, and device approval/revocation. It does not reload the actor to re-check active status, current token version, or role on each device-protected request.

**Consequence:** tenant-scoped identity checks exist, but actor-to-transaction binding and token freshness are incomplete. Cooperative membership alone is not proof that the logged-in porter performed a collection.

**Required direction:** derive the actor from authenticated context and enforce the permitted actor/role relationship. Keep the existing client contract; do not add a new required Android header or field merely to solve this.

#### P0.4 Online and offline business rules diverge

**Evidence:** `backened/services/transactionService.js`, `services/syncService.js`, `config/fraudConfig.js`, `utils/dateUtils.js`; `DairyPOS/hooks/useMilkTransaction.ts`.

- Online collection derives `collectionDate` with `getKenyaDateString()`, but derives the shift with `Date.getHours()`, which uses the backend process timezone rather than an explicit `Africa/Nairobi` timezone.
- The online daily fraud check uses process-local midnight and `timestamp_server`; it is not explicitly aligned to the Nairobi business date.
- Offline reconciliation derives the fallback date with `toISOString().split('T')[0]`, which is a UTC date, and defaults the shift to `AM` unless the delta explicitly supplies `PM`.
- The configured online policy is 1–100 litres per transaction and 500 litres per farmer per day. The reviewed offline basic validation rejects negative values but does not apply the same full online limit policy.
- Online balance calculation uses the latest ledger position. Offline reconciliation starts from `farmerDoc.currentBalance`, a cached projection, so the two posting paths can diverge if that projection is stale.

**Consequence:** the same delivery can be evaluated against different business dates, shifts, fraud limits, and starting balances depending on whether it was online or queued.

**Required direction:** one explicit Nairobi business-date/shift policy, one shared milk validation policy, and one ledger-authoritative balance calculation path for both online and offline collection.

#### P0.5 Synced offline rows do not retain the authoritative receipt

**Evidence:** `DairyPOS/services/syncService.ts`, `lib/database.ts`; `backened/services/syncService.js`.

The mobile reconciler correctly maps backend results and conflicts by `idempotency_key`. It marks `success` and `duplicate` records as synced and marks conflicts failed. However, `markSynced()` only updates status and clears `last_error`; it discards the returned `result.data`, including the backend transaction/receipt information. The local schema has no dedicated server transaction ID, server receipt number, or server acceptance timestamp. The originally stored `OFFLINE-*` value can remain after server acceptance.

**Consequence:** the app can know a row synced while still displaying a provisional local receipt reference. That reference must never be confused with a server-issued receipt.

**Required direction:** add a versioned local migration for authoritative server fields, persist the server response atomically with the status transition, and render provisional and server-verified receipts distinctly.

#### P0.6 Batch response semantics need to be made explicit

**Evidence:** `backened/controllers/syncController.js`, `services/syncService.js`; `DairyPOS/services/syncService.ts`.

- The backend uses one MongoDB transaction for the submitted batch.
- Deterministic validation failures are accumulated in `conflicts`, while valid rows may be written and returned in `results`.
- Some operational failures, including insufficient balance or stock after transaction creation, throw and abort the whole batch.
- A rate lookup exception is currently converted into a row conflict (`rate_error: ...`). The mobile app treats a conflict as failed and stops automatically retrying that row.
- The mobile client leaves missing/unknown per-record outcomes unresolved, which is safer than marking them synced.
- A thrown HTTP/batch failure is retried; after the configured retry threshold, mobile rows become failed.

**Consequence:** the contract mixes permanent business rejection and potentially transient system failure. The all-or-nothing transaction behavior for unexpected failures is reasonable, but the response and retry semantics must explicitly distinguish it from row-level validation conflicts.

**Required direction:** document and test the exact contract: permanent row rejection → conflict; successful/duplicate row → result; transient/system failure → abort/retry the batch using the same keys. Never return a permanent conflict for a transient infrastructure error.

#### P0.7 A committed online transaction can still produce an error response

**Evidence:** `backened/services/transactionService.js`.

The online transaction commits and ends the MongoDB session before it performs the monthly cumulative-milk query and receipt formatting. The monthly query is not protected by the same best-effort error handling used for SMS/QR work.

**Consequence:** a post-commit read/formatting failure can make the HTTP request look unsuccessful even though the transaction and ledger have committed. A mobile client may then attempt offline capture for a transaction the server already accepted.

**Required direction:** separate committed transaction success from best-effort post-commit enrichment. Return a minimal authoritative success DTO from committed data; treat optional enrichment failure as a receipt/SMS warning, not a transaction rejection.

### P1 — Resolve before device operations are considered complete

#### P1.1 Device registration and session handling

**Evidence:** `DairyPOS/context/AuthContext.tsx`, `services/deviceService.ts`, `services/api.ts`, `app/_layout.tsx`, `hooks/useGatewayProvisioning.ts`.

- Device registration errors are caught and suppressed in the authentication flow, so a successful porter login does not prove that registration succeeded.
- Device-specific `403` responses for pending/not-approved/revoked states can trigger the API interceptor's logout path, even though the porter JWT may still be valid.
- Gateway provisioning is mounted from more than one root in the current app tree, creating duplicate ownership/timer/polling risk.
- A device ID is generated and stored per installation; it is not proof of a physical hardware serial or hardware-backed identity.

**Required direction:** expose registration/approval status to the operator, keep device lifecycle errors separate from account logout, and give gateway provisioning one lifecycle owner.

#### P1.2 Device health and branch metadata

**Evidence:** `backened/services/deviceService.js`, `models/device.js`, `middlewares/deviceMiddleware.js`.

- `online` is inferred from `last_seen` within 24 hours, while `neverConnected` is inferred from missing heartbeat and last-sync timestamps. A newly created device receives `last_seen` immediately, so both flags can be true.
- Middleware reads `device.branch_id`, but the reviewed `Device` schema and registration path do not define/persist branch assignment.

**Required direction:** make health states mutually meaningful and evidence-based; verify the admin assignment path before treating branch as a persisted device attribute.

#### P1.3 Receipt and printer path is not integrated end-to-end

**Evidence:** `backened/controllers/posController.js`, `services/transactionService.js`, `utils/receiptFormatter.js`, `services/receiptService.js`; `DairyPOS/components/milk/ReceiptPreview.tsx`, `services/printerService.ts`.

- The POS controller reads `result.receipt.thermalReceipt`, but the transaction path calls `formatMilkReceipt()`, which produces text/preview/SMS content rather than the thermal buffer.
- A separate thermal receipt builder exists in `receiptService.js`, but the reviewed transaction flow does not call it.
- The mobile `printerService` reports the printer as unavailable and displays a “No printer configured yet” message. It is a placeholder, not a vendor integration.
- `ReceiptPreview` uses the current device time instead of consistently rendering the original collection/acceptance timestamp.
- No physical printer model, vendor SDK, sample project or hardware protocol has yet been supplied.

**Required direction:** first agree the canonical receipt DTO and server/local statuses; then integrate only the SDK proven to match the received hardware. Printing failure must not reverse or misstate transaction acceptance.

#### P1.4 QR payload data is signed, not confidential

**Evidence:** `backened/services/qrService.js`.

The QR contains farmer code, litres, payout and timestamp. HMAC signing detects tampering but does not encrypt the payload. The verification response deliberately omits payout, but anyone who scans/decodes the QR can read the included payout.

**Required direction:** make an explicit data-minimization decision. If payout is not intended for public/porter visibility, remove it from the QR payload and adjust signature verification/tests. Signing is not a privacy control.

## 5. Test and validation baseline

Commands were run by the project owner on 16 December 2026.

| Area | Command | Result |
|---|---|---|
| Backend targeted POS/device/sync suite | `npm test -- --runInBand __tests__/batch3PosDevicesSync.test.js` | **Pass:** 1 suite, 10 tests. The generated coverage table reported 38.28% statements, 34.36% branches, 25.92% functions and 40.42% lines for the collected files. This is not a claim of full backend coverage. |
| Mobile lint | `npm run lint` | **Pass with warnings:** 0 errors, 15 warnings (unused values and hook dependency warnings among them). |
| Mobile TypeScript | `npx tsc --noEmit` | **Blocked:** TS5103, invalid `compilerOptions.ignoreDeprecations: "6.0"` in `tsconfig.json`. The package declares TypeScript `~5.9.2`; confirm the installed compiler version before changing the config. |
| Mobile automated tests | Repository `package.json` and tree | No mobile test script or test/spec files were present in the reviewed branch. |

The backend test suite is useful baseline evidence, not proof of all offline, financial, authorization, date-boundary, printer, or post-commit scenarios.

## 6. Log evidence and limits

A previous Metro session showed a `getPendingCount`/`NativeDatabase.prepareAsync` rejection. The supplied Android logcat excerpt did not reliably attribute the SQLite messages to the Dairy POS application process. Treat this as an observed symptom, not a confirmed native SQLite root cause. Reproduce with app-PID-filtered logs after the app has loaded the project in the development client.

The administrator web POS route-to-consumer map was not exhaustively re-audited here. The actual printer model and vendor SDK are unknown. No conclusion about a particular printer protocol or SDK is justified yet.

## 7. Documents and implementation order

- Product requirements: [`PRD.md`](PRD.md)
- Backend architecture and boundaries: [`architecture.md`](architecture.md)
- Short architecture outline: [`architecture-summary.md`](architecture-summary.md)
- Ordered work and acceptance gates: [`POS-IMPROVEMENT-PLAN.md`](POS-IMPROVEMENT-PLAN.md)
- Mobile hardware decision record: [`DairyPOS POS-HARDWARE-INTEGRATION.md`](https://github.com/jolla3/DairyPOS/blob/docs/pos-hardware-integration/POS-HARDWARE-INTEGRATION.md)

This audit records the current source behavior. It does not authorize a route redesign, replacement local database, new microservice, or guessed printer integration.
