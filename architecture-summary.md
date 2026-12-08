# Architecture Summary: Dairy Hub safe scale-out

**Status:** Draft proposal  
**Read this first:** This is the compact context file. The complete requirements, architecture, operational audit, migration procedure and test matrix are linked below.

- [PRD.md](./PRD.md): users, goals, scope, preservation requirements and acceptance criteria.
- [architecture.md](./architecture.md): target load-balancer/Redis design and principal technical decisions.
- [backend-impact-register.md](./backend-impact-register.md): exact existing auth, gateway-cache, socket, Redis and worker behaviours that must not be forgotten.
- [scale-out-migration-runbook.md](./scale-out-migration-runbook.md): staged implementation, live cutover, monitoring and rollback.
- [scale-out-test-matrix.md](./scale-out-test-matrix.md): regression and failure tests.

## Goal

Run the selected general/browser API traffic across multiple backend instances while preserving business rules, authorization and SMS delivery safety. The Android POS and its existing API/traffic handling are out of scope and remain untouched; no POS source inspection or Android build is required.

## Target topology

    Existing general/browser API origin
                   |
          HTTP load balancer
             /         \
          API A       API B
             \         /
         Shared Redis
      Socket.IO Pub/Sub only

    Android POS API/traffic handling
       unchanged; outside this rollout

    One explicitly owned SMS worker
    Existing durable store remains authoritative

## Android POS boundary

- Android POS is out of scope. Do not inspect or modify its source, build, API endpoints, authentication or current traffic handling.
- Do not run an Android/npm build. No POS update, endpoint migration or client rollout is required.
- Keep the existing POS API and ingress behavior as deployed. The new load balancer serves only the selected general/browser traffic.
- Dairy Hub web's `/pos` page is POS monitoring and remains part of the browser application; it is not the Android POS client.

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

**Scope boundary:** Render and MongoDB infrastructure are excluded. This documentation-only update does not change application code or production infrastructure.
