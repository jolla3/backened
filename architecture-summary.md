# Architecture Summary: Dairy Hub safe scale-out

**Status:** Draft proposal  
**Read this first:** This is the compact context file. The complete requirements, architecture, operational audit, migration procedure and test matrix are linked below.

- [PRD.md](./PRD.md): users, goals, scope, preservation requirements and acceptance criteria.
- [architecture.md](./architecture.md): target load-balancer/Redis design and principal technical decisions.
- [backend-impact-register.md](./backend-impact-register.md): exact existing auth, gateway-cache, socket, Redis and worker behaviours that must not be forgotten.
- [scale-out-migration-runbook.md](./scale-out-migration-runbook.md): staged implementation, live cutover, monitoring and rollback.
- [scale-out-test-matrix.md](./scale-out-test-matrix.md): regression and failure tests.

## Goal

Run multiple backend API instances behind the HTTP load balancer while preserving business rules, security and SMS delivery safety. The Android POS is a deployed client: its public host, endpoint paths and wire contract must remain unchanged, and its existing separate traffic path must not be merged or repointed.

## Target topology

    Existing general HTTP clients
    Same public hostname and endpoint paths
                   |
          HTTP load balancer
             /         \
          API A       API B
             \         /
              Shared Redis
       Pub/Sub for verified socket consumers
       Selective non-authoritative cache

    Android POS (existing installed build)
                   |
       Existing separate POS traffic path
             (unchanged)
                   |
       Current backend route/pool

    One explicitly owned SMS worker
    Existing durable store remains authoritative

## Android POS contract: hard gate

- The production POS is Android. Changing server endpoint definitions can require a POS menu/client change and a new compile.
- Do not change its configured host/base URL, endpoint paths, methods, headers, authentication, request/response shapes or status-code semantics.
- The HTTP balancer changes internal upstream selection only. No Android recompile or client rollout is part of this project.
- POS traffic has its own path according to the product owner. Keep it separate and unchanged until its live routing configuration is recorded and separately approved.
- The earlier inspection of jolla3/maziwa-smart was the wrong repository and is withdrawn. It supplies no evidence about the Android POS or its socket contract.

## Non-negotiable preservation rules

- No financial/cooperative records move into Redis.
- Existing eight-hour stateless user JWT behaviour is not silently changed.
- Gateway tokens remain separate from user JWTs.
- Gateway revoke/rotate must take effect across all API instances.
- Never migrate the current raw-token-keyed gateway cache into Redis.
- UNKNOWN SMS outcomes remain UNKNOWN until safely reconciled; do not auto-retry uncertain provider outcomes.
- Preserve conditional SMS job claims, idempotency and provider rate-limit rules.
- API replica count must not multiply SMS worker count or global send rate.
- Socket events are notifications; durable API data is the source of truth.
- Redis outage must be visible. Pub/Sub messages missed during outage are not replayed.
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

- Actual Android POS source/build, configured endpoint map and POS-specific traffic route.
- Verified inventory of actual deployed Socket.IO consumers and backend event publishers/call sites; do not assume the POS is a socket consumer.
- Redis server version and standard versus sharded adapter choice.
- Explicit realtime behaviour while Redis is unavailable.
- A tested single-owner SMS worker entry point.
- Any change to current stateless JWT freshness/revocation policy.

## Release gate

Follow the migration runbook and test matrix. No production cutover until two independent API processes pass the tests, gateway authorization is safe across nodes, exactly one SMS worker owns delivery, Redis failure/recovery is observable, and rollback is rehearsed.

**Scope boundary:** Render and MongoDB infrastructure are excluded. This documentation-only update does not change application code or production infrastructure.
