# Dairy POS — Remediation and Implementation Plan

**Prepared:** 16 December 2026  
**Plan status:** Proposed; documentation only. No implementation has started.  
**Source baselines:** Backend `main` `5d317bdfa2eafc8e39cb04a0be8d63ee0c5e7226`; mobile `feature/v2-pos-foundation` `544a86222bdaef46b61207ac52432857704e7a1b`.  
**Detailed findings:** [`POS-SYSTEM-AUDIT.md`](POS-SYSTEM-AUDIT.md)

## 1. Goal

Make the existing Android milk-collection workflow safe to use with intermittent connectivity and a physical Android POS terminal. Preserve the existing Android-facing API contract, transaction/ledger authority, local queue data, and deployed package identity. Integrate the physical printer only after the actual device and vendor SDK are identified.

The sequence is intentionally dependency-driven. Printer polish comes after durable capture, actor identity, financial parity and authoritative receipt reconciliation.

## 2. Non-negotiable constraints

1. Backend remains authoritative for cooperative, farmer, porter, rate, payout, ledger balance, accepted transaction and server receipt.
2. Preserve Android API paths, methods, headers, authentication, request shapes, response compatibility and idempotency behavior. Add optional response fields only when they are backward compatible.
3. Do not discard, re-key or silently rewrite existing SQLite queue rows. Every local schema change needs a versioned migration and recovery test.
4. An HTTP 2xx batch response is not blanket acceptance. Every submitted idempotency key must end in a known per-record state or remain visibly unresolved.
5. A local `OFFLINE-*` receipt is provisional. Only a server-issued receipt number can be shown as accepted/verified.
6. Print state is separate from transaction state. A printer failure must not undo a committed collection.
7. No vendor library, Bluetooth UUID, USB protocol, native module or device capability is to be guessed.

## 3. Ordered workstreams

### Phase 0 — Contract and baseline tests

**Purpose:** lock the existing behavior before changing it.

- Add backend contract tests for online milk response, batch `results`/`conflicts`, duplicate replay, device approval/revocation, actor binding, and post-commit failure.
- Add deterministic tests for Nairobi day/month boundaries and AM/PM shift.
- Add mobile unit tests for local insert confirmation, queue states, sync response mapping, receipt replacement, and online error classification.
- Record the installed `npx tsc --version`. Resolve the TypeScript `ignoreDeprecations: "6.0"` mismatch using a value supported by the installed compiler and current Expo template; do not upgrade TypeScript as an unrelated dependency sweep.
- Keep existing 15 lint warnings visible as baseline; clean them in focused groups, not with broad automated rewrites.

**Exit gate:** all baseline commands are reproducible; the mobile typecheck runs far enough to report actual project diagnostics.

### Phase 1 — Make local capture fail-safe

**Mobile ownership:** `lib/database.ts`, `app/_layout.tsx`, `context/AppContext.tsx`, `hooks/useDevice.ts`, `hooks/useMilkTransaction.ts`.

- Cache a single in-flight `openDatabaseAsync` promise.
- Introduce an explicit `uninitialized | initializing | ready | failed` database state.
- Make schema creation/migration failure fail initialization; do not hide it behind a zero pending count.
- Replace silent queue/metadata read fallbacks with typed errors or explicit unavailable states.
- Make sequence allocation transactional and persisted; never substitute `Date.now()` for a failed device sequence.
- Use an insert result (`changes`/row identity) to distinguish an inserted row from an ignored duplicate.
- Gate collection until the DB and stable installation ID are ready.
- Introduce a versioned migration mechanism before adding server receipt columns.

**Exit gate:** on app start, a DB failure is visible and collection is disabled; an accepted offline save survives process death; no test can produce “Saved offline” without a row; old rows survive migration.

### Phase 2 — Classify online submission outcomes

**Mobile ownership:** `hooks/useMilkTransaction.ts`, `services/posService.ts`, `services/api.ts`.

Classify outcomes explicitly:

| Outcome | Client behavior |
|---|---|
| Definitive validation/auth/device rejection | Show the rejection. Do not create a queued transaction. |
| Transport failure before the server can receive the request | Persist the original operation as pending. |
| Timeout/connection loss with unknown server commit state | Reconcile/retry with the same idempotency key. Do not mint a new logical operation. |
| Server-confirmed success or duplicate | Render authoritative response and receipt. |
| Malformed/unrecognized response | Keep outcome unresolved; do not claim success or create a second operation. |

**Exit gate:** tests prove that a `400`, `401`, unrelated `403`, network failure, timeout-after-commit and duplicate response each produce the intended state.

### Phase 3 — Bind transactions to authenticated identity

**Backend ownership:** `middlewares/deviceMiddleware.js`, `controllers/posController.js`, `services/transactionService.js`, `services/syncService.js`, and the existing auth models/services.

- Derive the porter actor from authenticated request context, not from an arbitrary request-body `porter_id`.
- For porter sessions, reject a submitted porter identity that differs from the authenticated porter; preserve any explicitly supported administrator/repair path through a distinct permissioned rule.
- Re-check current actor active status, role and token version for device-protected operations, or use an equivalent existing shared auth validator.
- Keep cooperative and device ownership checks.
- Preserve current Android headers and payloads; do not invent hardware attestation or a new device-secret protocol as a shortcut.

**Exit gate:** tests reject cross-porter attribution, deactivated porters and stale token versions while valid approved-device collection continues with the unchanged client contract.

### Phase 4 — Unify online and offline financial rules

**Backend ownership:** `services/transactionService.js`, `services/syncService.js`, `utils/dateUtils.js`, fraud configuration and ledger helpers.

- Define the business date and shift explicitly in `Africa/Nairobi`; never use server-local `getHours()` or UTC date slicing for cooperative business-day semantics.
- Apply the same 1–100 litre per-transaction and 500 litre per-farmer/day policy to online and offline rows, using one shared validator.
- Calculate current farmer position from the authoritative ledger in both paths; do not use a potentially stale projection as the financial source of truth.
- Define validation outcomes versus operational errors. Permanent business rejection is a conflict; transient DB/rate-service failures abort/retry the batch.
- Keep the batch transaction semantics explicit: row-level deterministic validation conflicts may coexist with successful rows; unexpected processing/storage failure aborts the transaction. Preserve idempotency for every row.
- Ensure a post-commit report/receipt enrichment error cannot convert a committed transaction into an HTTP failure that invites a second capture.

**Exit gate:** online and offline tests for the same logical delivery produce the same business date, shift, rate, payout, balance movement and daily-limit decision; failed batches leave no partial financial writes; replay remains idempotent.

### Phase 5 — Complete receipt reconciliation

**Mobile ownership:** `lib/database.ts`, `services/syncService.ts`, `components/milk/ReceiptPreview.tsx`.  
**Backend ownership:** `controllers/posController.js`, `services/transactionService.js`, `utils/receiptFormatter.js`, `services/receiptService.js`, `services/qrService.js`.

- Define one canonical receipt DTO with transaction ID, server receipt number, server acceptance timestamp, farmer identity, litres, cooperative, and the approved financial/display fields.
- Return server transaction/receipt information from batch results and persist it locally in the same local update that marks a row synced.
- Replace the provisional local reference after successful reconciliation; preserve the local reference as audit metadata rather than as the final receipt number.
- Display the transaction timestamp, not the current screen-render time.
- Wire the existing thermal receipt builder only after its output format and transport are tested.
- Decide whether payout belongs in a publicly scannable QR payload. HMAC authenticity is not encryption.

**Exit gate:** online and offline receipts converge on the same server receipt identity; an offline provisional reference is never presented as verified; all displayed timestamps and data match the backend record.

### Phase 6 — Device lifecycle and operator visibility

**Mobile ownership:** `context/AuthContext.tsx`, `services/deviceService.ts`, `services/api.ts`, `hooks/useGatewayProvisioning.ts`.  
**Backend ownership:** `models/device.js`, `services/deviceService.js`, device controllers/middleware and the admin API.

- Surface registration failure and pending approval explicitly after login/session restore.
- Do not log out a valid porter solely because a device is pending/revoked; represent account-auth and device lifecycle separately.
- Give gateway provisioning one lifecycle owner.
- Make device health mutually meaningful: never-connected, recent/online, stale and revoked must be derived from appropriate heartbeat/sync evidence.
- Trace and fix branch assignment persistence only after confirming the administrator workflow and data contract.
- Keep admin device monitoring changes on admin-facing endpoints; do not change the Android protocol to fix admin displays.

**Exit gate:** device state is accurate after registration, approval, revocation, heartbeat loss and sync; account session behavior is tested independently.

### Phase 7 — Physical POS printer integration

**Mobile ownership:** `POS-HARDWARE-INTEGRATION.md`, the printer adapter and native Android integration.

Do not start until the actual manufacturer/model, Android build, printer transport and official SDK documentation/artifacts have been obtained and inspected. Implement one tested adapter for the received hardware, not a speculative multi-vendor abstraction.

**Exit gate:** the received terminal prints online and reconciled offline receipts, reports paper/connection failures, handles permission/reconnect cases, and never duplicates a print automatically after an ambiguous printer response.

## 4. Priority and dependency map

| Priority | Work | Depends on |
|---|---|---|
| P0 | DB readiness and durable queue | None |
| P0 | Submission outcome classification | Stable idempotency + DB behavior |
| P0 | Authenticated porter binding | Backend auth/context tests |
| P0 | Nairobi + financial parity + batch error semantics | Shared validators/ledger/date policy |
| P0 | Server receipt persistence | Batch DTO + local migration |
| P1 | Registration/device lifecycle and health | Auth/device model decisions |
| P1 | Canonical thermal receipt path | Receipt DTO |
| P1 | Physical printer SDK | Actual terminal + vendor documentation |
| P2 | Broader UX polish and expanded operational reporting | Stable underlying states |

Parallel work is appropriate only after the ownership and contracts above are fixed. Do not split dependent money/identity work across agents without one agreed API/data contract.

## 5. Challenge the plan before coding

### What would break if implemented naively?

- **Removing all catches from SQLite helpers** would surface errors but could crash screens unpredictably. Replace silent fallbacks with typed availability/error states and handle them at the boundary.
- **Retrying every failed online POST** could duplicate a committed transaction or queue an invalid request. Preserve its idempotency key and distinguish definitive rejection from unknown commit state.
- **Making every sync row its own independent Mongo transaction immediately** could change the established batch response semantics and create partial financial posting that the client does not expect. First formalize the current mixed contract and test it; change transaction boundaries only with an explicit product decision.
- **Binding porter to JWT without checking token type/role** could break supported admin/device workflows. Define allowed actor types before changing middleware.
- **Adding receipt columns without a migration** risks losing existing queue history. Migrate, back up and verify old rows.
- **Starting printer work before the device arrives** invites a guessed SDK, ABI mismatch and a second native rebuild. Wait for the actual SDK package and terminal details.
- **Changing `/api/pos/*` because it sounds mobile-only** could break the administrator web product. Trace actual route consumers first.

### What is overkill?

- No new microservices, Kafka, Kubernetes, Redis queue, or replacement database is needed to fix the identified POS defects.
- No full offline farmer database should be introduced until the product explicitly requires offline farmer search and a safe refresh/conflict policy is defined.
- No generic cross-vendor printer framework is justified before the first terminal model is known.
- No sweeping UI redesign or dependency refresh belongs in this remediation pass.
- No hardware serial spoofing or homemade device attestation should be added.

## 6. Release acceptance checklist

- [ ] DB boot failure blocks collection and is visible.
- [ ] An offline transaction is durable before it is acknowledged to the porter.
- [ ] Sequence and idempotency values survive restart and retries.
- [ ] Definitive online rejections are not queued as successful captures.
- [ ] Authenticated porter identity is the recorded actor.
- [ ] Online and offline date, shift, rate, limits and ledger balance agree.
- [ ] Batch outcomes are deterministic and transient failures remain retryable.
- [ ] A committed transaction cannot be reported as rejected because optional enrichment failed.
- [ ] Sync persists the server receipt number and timestamp.
- [ ] Provisional receipts are visibly unverified until server acceptance.
- [ ] Device pending/revoked state does not silently erase a valid account session.
- [ ] The actual POS terminal prints the approved receipt without duplicate-print behavior.
- [ ] Existing Android routes, payloads, package identity and queue rows remain compatible.

**Implementation remains gated on completing the phases in order and reviewing any proposed contract or migration change before code is written.**
