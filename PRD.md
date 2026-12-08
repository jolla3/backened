# PRD: Dairy Hub multi-instance API and real-time coordination

**Status:** Draft for architecture review  
**Scope:** Load balancing, Redis coordination and multi-instance readiness  
**Backend baseline:** jolla3/backened, main at b30735995d3d6f68eb11ef6d6529474969de097d (4 December 2026)  
**Product name:** Dairy Hub, as identified by the product owner

> This is a focused infrastructure PRD, not a replacement for the complete Dairy Hub product requirements. It describes how the existing cooperative application should behave when its backend runs as multiple instances.

## 1. Product context

Dairy Hub is an existing cooperative operations application. The inspected backend exposes capabilities around cooperative users, farmers, milk transactions, inventory, deductions, settlements, notifications, devices and SMS gateways.

The people and systems affected by this infrastructure slice are:

- **Cooperative administrators and staff:** use the application to operate and monitor cooperative workflows.
- **Registered devices and SMS gateways:** authenticate to the backend and exchange operational data.
- **Application operators:** maintain backend availability, real-time delivery and safe instance replacement.

The Android POS is explicitly outside this infrastructure change. Its current client, API endpoints, authentication, payloads and existing traffic handling remain untouched. This work does not require inspecting the POS source, changing its endpoint configuration, running an Android build or validating a new POS release. The general load-balancer change must not alter the existing POS route or make POS operation depend on the new pool.

The existing domain workflows and API contracts are not being redesigned by this project.

## 2. Problem statement

The current backend is a Node.js/Express application with Socket.IO attached to the same HTTP server. Some runtime state is held inside individual Node processes:

- Socket.IO uses its default in-memory adapter.
- Gateway records and successful token checks are cached in process-local Map instances.
- The SMS worker is started by application bootstrap and keeps its rate-limit and credit-block state in memory.

Running multiple backend instances without addressing these behaviours can produce inconsistent authorization decisions, incomplete real-time broadcasts and duplicated worker activity.

A load balancer alone does not solve those application-level problems. Redis alone does not distribute incoming HTTP requests. Both components need a defined contract.

## 3. Goals

1. Run the selected general/browser API traffic across multiple backend API instances behind a provider-neutral Layer 7 load balancer.
2. Preserve the existing browser-visible public API origin, endpoint paths and wire contract.
3. Leave the Android POS client, its current API usage and its existing traffic handling completely unchanged and outside this rollout.
4. Deliver authenticated Socket.IO broadcasts across backend instances only for verified browser consumers that need them.
5. Remove unsafe dependence on process-local positive authorization caches.
6. Use Redis only for the required Socket.IO Pub/Sub adapter in this phase; do not introduce a generic shared application cache.
7. Keep SMS worker ownership and provider rate limiting independent of API replica count.
8. Make Redis outages, instance draining and recovery observable and predictable.
9. Prove the design with two independent backend instances and browser/API regression tests.

## 4. Non-goals

This work does not:

- Change the hosting provider or produce a provider-specific deployment plan.
- Reconfigure, replace or optimize MongoDB.
- Change database schemas or durable business records.
- Move the SMS queue or durable jobs into Redis.
- Replace the existing authentication model or redesign cooperative business workflows.
- Inspect, modify, reconfigure, compile or rebuild the Android POS client, or change its existing endpoint/traffic handling.
- Add a generic Redis shared-cache layer, Redis-backed browser sessions, distributed worker locks or global Redis rate limiting.
- Introduce Redis Cluster, Redis Sentinel or sharded Pub/Sub without a demonstrated need.
- Treat Redis Pub/Sub as durable event storage.

## 5. Requirements

### FR-01: Transparent HTTP load balancing

The load balancer must distribute only the selected general/browser API traffic among healthy backend instances while preserving its existing public client contract. The Android POS remains outside this change and continues using its current endpoints and traffic handling without modification.

- Preserve the existing browser-visible API origin, path mapping, methods, headers, authentication, payloads, responses and status/error semantics.
- Change only internal upstream selection and health-based routing for the selected general/browser pool.
- Do not redirect, reconfigure or reroute the Android POS as part of this work. If the current ingress arrangement cannot isolate the selected traffic without altering POS handling, stop the rollout rather than changing the POS path.
- The load balancer must not automatically replay POST, PUT, PATCH or DELETE requests after an ambiguous upstream failure. Preserve existing application idempotency behaviour; do not add new client headers or change request contracts.

### FR-02: Socket.IO transport compatibility

The backend currently attaches Socket.IO to its HTTP server. The browser client in Dairy Hub web is the consumer under review. Verify its deployed origin, path, namespace, transport, authentication and reconnect behaviour before changing socket routing. The Android POS is not part of this socket audit or this rollout.

Preserve the browser's existing socket contract. If the verified browser client uses polling through the selected load-balancer pool, requests for one session must continue reaching the instance that created that session.

### FR-03: Cross-instance Socket.IO delivery

A Socket.IO event emitted by one healthy backend instance must reach eligible clients connected to other instances. The default process-local adapter is not sufficient.

### FR-04: Socket authentication and authorization

Socket connections must authenticate using the application's established identity token. Clients must not be able to choose arbitrary privileged rooms. Room membership must be derived and authorized on the server.

### FR-05: No generic shared cache in v1

Redis is used only for Socket.IO Pub/Sub in this phase. Do not add a generic shared application cache or move gateway authorization decisions into Redis. Gateway/device state that affects authorization must be checked against the authoritative source; a process-local positive token decision must not remain valid after revocation or rotation.

### FR-06: Single-owner worker behaviour

Increasing the number of API instances must not automatically increase the number of active SMS workers or multiply the global SMS rate limit.

Worker ownership must be explicit. If active-active workers are ever required, global rate limiting and credit-block coordination must be designed separately.

### FR-07: Health and graceful removal

The system must distinguish process liveness, API readiness and real-time delivery health. An instance must be removable from new traffic before its sockets and in-flight work are terminated.

### FR-08: Redis outage and recovery

If Redis is unavailable:

- API operations that do not require Redis should remain available where their other dependencies permit.
- Cross-instance real-time delivery must be reported as degraded, not falsely healthy.
- Clients must be able to reload current state through the API after reconnecting.
- Redis reconnection must restore cross-instance delivery without requiring a full application restart, subject to the chosen adapter/client behaviour.

## 6. Quality requirements

- **Security:** no arbitrary client-selected privileged rooms; Redis is private and authenticated; forwarded headers are trusted only from known proxies.
- **Consistency:** Redis is not the source of truth for financial or cooperative records.
- **Recoverability:** real-time events may be missed during Pub/Sub outages, so the API remains the source for state resynchronization.
- **Observability:** record instance identity, readiness, Redis publisher/subscriber state, Socket.IO connection health and draining state.
- **Testability:** architecture decisions must be verifiable with two independent backend instances and a shared Redis service.

## 7. Acceptance criteria

The infrastructure slice is ready for implementation review when all of the following can be demonstrated:

1. HTTP requests are served by both backend instances.
2. Unhealthy and draining instances stop receiving new requests.
3. If the verified browser Socket.IO route traverses this load balancer, WebSocket upgrades succeed while preserving the existing browser transport contract.
4. If polling is enabled, session affinity prevents cross-instance polling requests.
5. A client connected to instance A receives an authorized event emitted by instance B.
6. A client cannot join another cooperative's room or a privileged admin room by supplying a room name.
7. Gateway revocation and token rotation are enforced across instances without relying on stale local authorization caches.
8. API instance count does not multiply SMS sending throughput or worker ownership.
9. Redis outage produces a visible real-time degraded state while independent API routes remain usable.
10. Redis recovery restores cross-instance event delivery, and clients can reconcile state missed during the outage.
11. Graceful instance removal closes sockets and Redis connections in a controlled order without double-closing the HTTP listener.
12. An ambiguous upstream failure after a committed write does not cause the load balancer to replay the mutation automatically.
13. The Android POS and its existing API/traffic handling are absent from the change set; no Android build is required.

## 8. Open decisions and blockers

1. **Browser Socket.IO deployment:** verify the actual browser socket origin, path, namespace, transport, authentication, expiry and reconnect behaviour.
2. **Backend event contract:** inventory the browser event publishers/call sites and identify each event's intended audience before defining room names.
3. **Worker ownership:** confirm the single-worker process model and a working worker-only entry point before API replicas are multiplied.
4. **Load-balancer target:** confirm the exact general/browser ingress and trusted proxy chain; do not change the POS ingress or endpoint handling.
5. **Redis topology:** confirm server version, credentials and connectivity; use the standard adapter unless evidence requires a different mode.
6. **JWT freshness:** retain the existing eight-hour stateless JWT contract. No refresh-token endpoint or Redis session is introduced. Define socket disconnection at token expiry.

## 9. Definition of done

The architecture documents agree with one another, the browser API/socket contract and event audiences are verified, the selected general pool passes two-instance and failure tests, gateway authorization remains fresh across instances, exactly one SMS worker owns delivery, and rollback is rehearsed. The Android POS and its existing API/traffic handling are untouched and are not a build or rollout dependency.
