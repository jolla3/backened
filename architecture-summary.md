# Architecture Summary: Dairy Hub safe scale-out

**Status:** Draft proposal  
**Read this first:** This is the compact context file. The complete requirements, architecture, operational audit, migration procedure and test matrix are linked below.

- [PRD.md](./PRD.md): users, goals, scope, preservation requirements and acceptance criteria.
- [architecture.md](./architecture.md): target load-balancer/Redis design and principal technical decisions.
- [backend-impact-register.md](./backend-impact-register.md): exact existing auth, gateway-cache, socket, Redis and worker behaviours that must not be forgotten.
- [scale-out-migration-runbook.md](./scale-out-migration-runbook.md): staged implementation, live cutover, monitoring and rollback.
- [scale-out-test-matrix.md](./scale-out-test-matrix.md): regression and failure tests.

## Goal

Run all existing backend API traffic, including browser/portal and Android POS requests, across multiple instances of the same backend application. Preserve the current public API host, POS endpoints, auth and payload contracts; no Android client change or rebuild is required.

## Deployment model

One backend application/release runs on multiple independently running API instances. The project load balancer routes the existing public API host to those instances. This is not a separate browser API service and does not split POS from portal/web endpoints. The load balancer is not Render's managed load balancing.

## Target topology

    Existing public API host (web/portal + Android POS)
                       |
             Project load balancer
                 /       \
              API A     API B
          same backend application
                 \       /
          Project-owned Redis
           Socket.IO Pub/Sub only

       One explicitly owned SMS worker
       Existing durable store remains authoritative

## Android POS compatibility

- Keep the existing Android POS client unchanged: no source edits, API URL change, endpoint migration or app rebuild.
- Its existing API requests are routed through the same project load balancer to the same backend application instances.
- Preserve all existing POS paths, methods, authentication and payloads; cover representative POS workflows in the two-instance regression tests.
- Dairy Hub web's /pos page is POS monitoring and remains part of the browser application; it is distinct from the Android POS client.

## Non-negotiable preservation rules

- Redis is used only for Socket.IO Pub/Sub in v1; no generic shared cache, Redis session, distributed worker lock or global rate limiter.
- No financial/cooperative records move into Redis.
- Existing eight-hour stateless user JWT behaviour is not silently changed.
- Gateway tokens remain separate from user JWTs.
- Gateway revoke/rotate must take effect across all API instances.
- Never migrate the current raw-token-keyed gateway cache into Redis.
- UNKNOWN SMS outcomes remain UNKNOWN until safely reconciled; do not auto-retry uncertain provider outcomes.
- Preserve conditional SMS job claims, idempotency and provider rate-limit rules.
- API replica count must not multiply SMS worker count or global send rate.
- Socket events are notifications; durable API data is the source of truth.
- Redis outage must be visible as realtime degradation. Pub/Sub messages missed during outage are not replayed. API availability is independent when ordinary routes do not require Redis.
- No mixed old in-memory/new Redis-adapter socket pool may be declared cluster healthy.
- Do not use FLUSHDB or change durable business records during rollback.

## Verified blockers

- Socket.IO uses the in-memory adapter and accepts arbitrary client-selected room names.
- No handshake JWT auth is present in the inspected Socket.IO module.
- Gateway document and successful-token caches are process-local, with five-minute TTL.
- Device revoke/token rotation invalidates only the current process's positive token cache.
- Redis config exists but is not wired into app startup or awaited for readiness.
- app.js starts the SMS worker and low-credit recovery during API startup.
- Worker rate limit, credit-block, batch and timer state are local.
- Worker shutdown does not wait for active batch completion.
- The declared worker script points to a path absent from the inspected source tree.
- app shutdown does not explicitly close Socket.IO or Redis clients.
- No dedicated liveness/API readiness/realtime health contract was found.

## Open blockers

- Verified browser Socket.IO consumer and backend event publisher/audience inventory.
- Redis server version and adapter compatibility; start with the standard adapter unless evidence requires otherwise.
- Explicit realtime behaviour while Redis is unavailable.
- A tested single-owner SMS worker entry point.
- Browser socket JWT expiry behavior and verified event audience/room rules. Keep the existing eight-hour stateless token; no refresh-token flow or Redis session.

## Release gate

Follow the migration runbook and test matrix. No production cutover until two independent API processes pass the tests, gateway authorization is safe across nodes, exactly one SMS worker owns delivery, Redis failure/recovery is observable, and rollback is rehearsed.

**Scope boundary:** Render currently hosts the existing backend. Its managed routing is not the project load balancer. The exact placement of the project load balancer and API instances remains a deployment choice. This documentation-only update does not change application code or production infrastructure.


## Notification result contract

- Broadcast details are readable recipient records: farmer name, optional farmer code, phone and per-recipient queue status. Do not return/render MongoDB ObjectIds in the admin-facing `details` list.
- `queued` means accepted into the SMS queue, not delivered to the handset. Keep total/queued/failed counts aligned with per-recipient statuses.
