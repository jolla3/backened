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

Android POS is an existing client of this backend. Its current API host, endpoint paths, methods, authentication, payloads, response semantics and operating behaviour must be preserved. Its requests are included in the load-balanced backend API and may be routed to any healthy instance of the same backend application. Do not edit the Android client, change its configured API URL or require a new Android build.

The existing domain workflows and API contracts are not being redesigned by this project.

## 2. Problem statement

The current backend is a Node.js/Express application with Socket.IO attached to the same HTTP server. Some runtime state is held inside individual Node processes:

- Socket.IO uses its default in-memory adapter.
- Gateway records and successful token checks are cached in process-local Map instances.
- The SMS worker is started by application bootstrap and keeps its rate-limit and credit-block state in memory.

Running multiple backend instances without addressing these behaviours can produce inconsistent authorization decisions, incomplete real-time broadcasts and duplicated worker activity.

A load balancer alone does not solve those application-level problems. Redis alone does not distribute incoming HTTP requests. Both components need a defined contract.

## 3. Goals

1. Run all existing backend API traffic, including browser/portal and Android POS requests, across multiple backend instances behind the project load balancer.
2. Preserve the existing public API host, endpoint paths, methods, authentication and wire contracts for every existing client.
3. Keep one backend application/API contract; do not split browser and POS traffic into separate client-specific API services. Keep the Android client unchanged and do not require a rebuild.
4. Deliver authenticated Socket.IO broadcasts across instances for verified existing clients that need them.
5. Remove unsafe reliance on process-local positive authorization caches.
6. Use project-owned Redis only for required Socket.IO Pub/Sub in this phase; do not add a generic shared application cache.
7. Keep SMS worker ownership and provider rate limiting independent of API replica count.
8. Make Redis outages, instance draining and recovery observable and predictable.
9. Prove the design with two independent backend instances and regression tests for existing clients, including POS API workflows.

## 4. Non-goals

This work does not:

- Change the hosting provider or produce a provider-specific deployment plan.
- Reconfigure, replace or optimize MongoDB.
- Change database schemas or durable business records.
- Move the SMS queue or durable jobs into Redis.
- Replace the existing authentication model or redesign cooperative business workflows.
- Edit or rebuild the Android POS client, change its configured API URL, or change existing server-side POS endpoint paths, methods, authentication or payload contracts. POS API requests remain part of the load-balanced backend traffic.
- Add a generic Redis shared-cache layer, Redis-backed browser sessions, distributed worker locks or global Redis rate limiting.
- Introduce Redis Cluster, Redis Sentinel or sharded Pub/Sub without a demonstrated need.
- Treat Redis Pub/Sub as durable event storage.

## 5. Requirements

### FR-01: Transparent HTTP load balancing

The project load balancer distributes all existing API requests among healthy instances of the same backend application. It is a separate load-balancing component in front of backend instances; it does not require a second browser-only API service or a different application API.

- Preserve the existing public API host, endpoint paths, methods, headers, authentication, payloads, responses and status/error semantics for web, portal, Android POS and other existing API clients.
- Change only internal upstream selection and health-based target routing. Keep the public host stable so installed Android clients do not need an endpoint update or rebuild.
- Keep existing POS endpoints in the same backend route contract and test them through the load balancer. Do not create a separate POS API or special client path.
- Do not automatically replay POST, PUT, PATCH or DELETE requests after an ambiguous upstream failure. Preserve existing application idempotency behaviour; do not add new client headers or change request contracts.

### FR-02: Socket.IO transport compatibility

The backend attaches Socket.IO to the same HTTP server as the API. Verify the existing client(s), public socket path, namespace, transports, authentication and reconnect behaviour before changing routing. Preserve the current socket contract.

- Preserve Socket.IO on the same public API host through the project load balancer, including WebSocket upgrades.
- If any existing client uses HTTP polling through the load balancer, requests for one session must continue reaching the instance that created that session.
- Do not add a new client-side transport, URL or authentication requirement without an explicit reviewed contract change.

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
3. Existing Socket.IO clients connect through the stable public API host and the load balancer correctly preserves WebSocket upgrades.
4. If polling is enabled, session affinity keeps requests for a session on its owning instance.
5. A client connected to instance A receives an authorized event emitted by instance B.
6. A client cannot join another cooperative's room or a privileged admin room by supplying a room name.
7. Gateway revocation and token rotation are enforced across instances without relying on stale local authorization caches.
8. API instance count does not multiply SMS sending throughput or worker ownership.
9. Redis outage produces a visible real-time degraded state while independent API routes remain usable.
10. Redis recovery restores cross-instance event delivery, and clients can reconcile state missed during the outage.
11. Graceful instance removal closes sockets and Redis connections in a controlled order without double-closing the HTTP listener.
12. An ambiguous upstream failure after a committed write does not cause the load balancer to replay the mutation automatically.
13. Existing POS endpoints and client contracts work through both API instances and the load balancer; the Android app URL and source remain unchanged and no Android build is required.

## 8. Open decisions and blockers

1. **Socket.IO contract:** verify the existing socket clients, public path, namespace, transport, authentication, expiry and reconnect behaviour.
2. **Backend event contract:** inventory actual backend publisher call-sites and intended audiences before defining room names; do not infer publishers from client listeners alone.
3. **Worker ownership:** confirm the single-worker process model and a working worker-only entry point before API replicas are multiplied.
4. **Load-balancer target:** confirm the existing public API host, upstream instances and trusted proxy chain. Preserve every current route, including POS routes, without changing client configuration.
5. **Redis topology:** confirm the project-owned Redis resource, server version, internal connectivity, credentials, ACLs and TLS. Use the standard adapter unless evidence requires another mode.
6. **JWT freshness:** retain the existing eight-hour stateless JWT contract. No refresh-token endpoint or Redis session is introduced. Disconnect sockets at JWT expiry.
7. **Production secrets:** verify placeholder-style JWT/HMAC/initial-admin values and rotate defaults safely, accounting for existing JWT expiry and re-authentication.
8. **SMS rate safety:** reconcile the deployed SMS concurrency setting with the worker's in-memory rate limiter; prove the configured provider rate is respected under concurrent jobs.

## 9. Definition of done

The architecture documents agree, all existing API clients (including POS) retain their current contracts through the load balancer, Socket.IO authentication and event audiences are verified, two-instance and failure tests pass, gateway authorization remains fresh across instances, exactly one SMS worker owns delivery, the provider rate limit is proven under concurrency, and rollback is rehearsed. The Android app is not modified or rebuilt.


## Broadcast SMS recipient-level results

A cooperative administrator must be able to inspect the recipients selected for a broadcast without seeing internal database identifiers. The broadcast result must identify each recipient using the farmer name, farmer code when available, and phone number, and report whether that recipient was queued or failed. The overall result must keep total, queued, and failed counts consistent with the per-recipient entries. A queued SMS is not proof of provider delivery; the interface and API must not label queue acceptance as sent or delivered. Raw MongoDB ObjectIds must not be included in the admin-facing recipient details.
