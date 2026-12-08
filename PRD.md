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

The existing domain workflows and business rules are not being redesigned by this project.

## 2. Problem statement

The current backend is a Node.js/Express application with Socket.IO attached to the same HTTP server. Some runtime state is held inside individual Node processes:

- Socket.IO uses its default in-memory adapter.
- Gateway records and successful token checks are cached in process-local Map instances.
- The SMS worker is started by application bootstrap and keeps its rate-limit and credit-block state in memory.

Running multiple backend instances without addressing these behaviours can produce inconsistent authorization decisions, incomplete real-time broadcasts and duplicated worker activity.

A load balancer alone does not solve those application-level problems. Redis alone does not distribute incoming HTTP requests. Both components need a defined contract.

## 3. Goals

1. Allow multiple backend API instances to serve the same application behind a provider-neutral Layer 7 load balancer.
2. Preserve authenticated Socket.IO connectivity through the load balancer.
3. Deliver Socket.IO broadcasts across backend instances.
4. Remove unsafe dependence on process-local authorization caches.
5. Make shared cache behaviour consistent across instances.
6. Keep SMS worker execution and rate limiting from multiplying merely because API instances are added.
7. Make Redis outages, instance draining and recovery observable and predictable.
8. Prove the design with integration tests that run two backend instances.

## 4. Non-goals

This work does not:

- Change the hosting provider or produce a provider-specific deployment plan.
- Reconfigure, replace or optimize MongoDB.
- Change database schemas or durable business records.
- Move the SMS queue or durable jobs into Redis.
- Replace the existing authentication model or redesign cooperative business workflows.
- Rebuild the frontend.
- Introduce Redis Cluster, Redis Sentinel or sharded Pub/Sub without a demonstrated need.
- Treat Redis Pub/Sub as durable event storage.

## 5. Requirements

### FR-01: Load-balanced HTTP traffic

The load balancer must distribute HTTP/API requests among healthy backend instances and stop assigning new requests to instances that are unhealthy or draining.

### FR-02: Socket.IO transport support

The load balancer must support WebSocket upgrades on the Socket.IO path, preserve upgraded connections, and use appropriate idle timeouts.

When HTTP long-polling is enabled as a transport or fallback, all requests belonging to one Socket.IO polling session must be routed to the backend instance that created that session.

### FR-03: Cross-instance Socket.IO delivery

A Socket.IO event emitted by one healthy backend instance must reach eligible clients connected to other instances. The default process-local adapter is not sufficient.

### FR-04: Socket authentication and authorization

Socket connections must authenticate using the application's established identity token. Clients must not be able to choose arbitrary privileged rooms. Room membership must be derived and authorized on the server.

### FR-05: Shared cache consistency

Any cache used by multiple instances must have a defined key namespace, TTL, invalidation behaviour and failure policy.

A cached positive gateway-token decision must not remain an authorization source after token revocation or rotation.

### FR-06: Single-owner worker behaviour

Increasing the number of API instances must not automatically increase the number of active SMS workers or multiply the global SMS rate limit.

Worker ownership must be explicit. If active-active workers are ever required, global rate limiting and credit-block coordination must be designed separately.

### FR-07: Health and graceful removal

The system must distinguish process liveness, API readiness and real-time delivery health. An instance must be removable from new traffic before its sockets and in-flight work are terminated.

### FR-08: Redis outage and recovery

If Redis is unavailable:

- API operations that do not require Redis should remain available where their other dependencies permit.
- Cache misses must use the authoritative data source.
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
3. WebSocket connections upgrade successfully through the load balancer.
4. If polling is enabled, session affinity prevents cross-instance polling requests.
5. A client connected to instance A receives an authorized event emitted by instance B.
6. A client cannot join another cooperative's room or a privileged admin room by supplying a room name.
7. Gateway revocation and token rotation are enforced across instances without relying on stale local authorization caches.
8. API instance count does not multiply SMS sending throughput or worker ownership.
9. Redis outage produces a visible real-time degraded state while independent API routes remain usable.
10. Redis recovery restores cross-instance event delivery, and clients can reconcile state missed during the outage.
11. Graceful instance removal closes sockets and Redis connections in a controlled order.

## 8. Open decisions and blockers

1. **Correct frontend repository:** the actual Dairy Hub frontend repository has not yet been identified in the accessible GitHub repositories. The discovered jolla3/maziwa-smart React application is an older MaziwaSmart client and does not align cleanly with the current jolla3/backened Socket.IO namespaces and API routes. Its transport code is recorded as evidence, not accepted as the Dairy Hub client contract.
2. **Final client transport policy:** decide whether the real frontend uses WebSocket-only or WebSocket with working polling fallback. If polling is supported, sticky sessions are mandatory.
3. **Socket event contract:** confirm the active namespaces, event names, payloads and room ownership from the actual frontend/backend pair.
4. **Worker ownership:** confirm the intended single-worker process model before API instances are multiplied.
5. **Load balancer implementation:** select the provider/product only after the routing and health contract is agreed.

## 9. Definition of done

The architecture documents agree with one another, the frontend transport contract is verified against the correct repository, the open decisions are resolved or explicitly accepted, and the two-instance test plan is executable. No application code is included in this PRD.
