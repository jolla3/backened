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

The production POS is an **Android application**. It uses backend endpoint configuration already present in the deployed client. Changing server endpoint definitions or the client-facing API contract can require an Android menu/configuration change and a new compiled build.

The product owner also states that POS traffic has its own path. Its exact routing components still need to be recorded from the live deployment, but this project must not merge, repoint or alter that path by assumption.

The existing domain workflows, API contract and POS behaviour are not being redesigned by this project.

## 2. Problem statement

The current backend is a Node.js/Express application with Socket.IO attached to the same HTTP server. Some runtime state is held inside individual Node processes:

- Socket.IO uses its default in-memory adapter.
- Gateway records and successful token checks are cached in process-local Map instances.
- The SMS worker is started by application bootstrap and keeps its rate-limit and credit-block state in memory.

Running multiple backend instances without addressing these behaviours can produce inconsistent authorization decisions, incomplete real-time broadcasts and duplicated worker activity.

A load balancer alone does not solve those application-level problems. Redis alone does not distribute incoming HTTP requests. Both components need a defined contract.

## 3. Goals

1. Run multiple backend API instances behind a provider-neutral Layer 7 HTTP load balancer.
2. Preserve the existing public API host, endpoint paths and Android POS wire contract.
3. Keep the separately handled POS traffic path unchanged.
4. Deliver authenticated Socket.IO broadcasts across backend instances where actual deployed consumers require it.
5. Remove unsafe dependence on process-local authorization caches.
6. Make shared cache behaviour consistent across instances.
7. Keep SMS worker execution and rate limiting from multiplying merely because API instances are added.
8. Make Redis outages, instance draining and recovery observable and predictable.
9. Prove the design with two independent backend instances and the already-deployed Android POS build.

## 4. Non-goals

This work does not:

- Change the hosting provider or produce a provider-specific deployment plan.
- Reconfigure, replace or optimize MongoDB.
- Change database schemas or durable business records.
- Move the SMS queue or durable jobs into Redis.
- Replace the existing authentication model or redesign cooperative business workflows.
- Modify, reconfigure, recompile or rebuild the Android POS client.
- Change the Android POS public hostname/base URL, paths, methods, headers, authentication, request/response shapes or status-code semantics.
- Merge the separately handled POS traffic path into the general HTTP pool.
- Introduce Redis Cluster, Redis Sentinel or sharded Pub/Sub without a demonstrated need.
- Treat Redis Pub/Sub as durable event storage.

## 5. Requirements

### FR-01: Transparent HTTP load balancing

The load balancer must distribute requests among healthy backend instances while preserving the existing client-facing endpoint contract.

- Keep the same public hostname/base URL used by the Android POS.
- Keep every existing POS endpoint path and method unchanged.
- Preserve request headers, authentication, payload formats, response formats and status-code semantics.
- Do not redirect the Android POS to a new hostname, port, base path or endpoint.
- Change only internal upstream selection and health-based routing.
- Do not merge the POS traffic path into another pool if it is separately routed today.

### FR-02: Socket.IO transport compatibility

The backend currently attaches Socket.IO to its HTTP server, but the deployed client(s) and their socket routes have not yet been verified. Do not assume the Android POS uses Socket.IO or that socket traffic traverses this HTTP load-balancer pool.

Any socket routing, WebSocket upgrade, polling-affinity or client-compatibility decision must be based on the actual deployed consumer(s). Preserve existing socket paths, namespaces, events, payloads and authentication. If a verified client uses polling through a particular load-balancer pool, requests for one session must continue reaching the instance that created that session.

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
12. The currently deployed Android POS build works without a menu/configuration change, recompile, APK rebuild or client rollout.
13. The POS-specific traffic route remains unchanged.

## 8. Open decisions and blockers

1. **Android POS source and deployed build:** the production POS is confirmed Android. Its source repository, deployed build/version, configured base URL/menu entries and endpoint map still need to be identified and recorded.
2. **POS traffic routing:** the product owner states that POS traffic has its own path. Record its current routing/load-balancer configuration and preserve it. Do not merge it with the general HTTP pool by assumption.
3. **Socket.IO consumers:** identify the actual deployed clients, if any, that use Socket.IO. Confirm namespaces, paths, transports, auth, events, payloads, rooms and reconnect behaviour from those sources. Do not assume the Android POS uses Socket.IO.
4. **Backend event contract:** complete the backend event publisher/call-site inventory and match it to actual deployed consumers.
5. **Worker ownership:** confirm the intended single-worker process model before API instances are multiplied.
6. **Load balancer implementation:** select the provider/product only after the routing, health and POS-preservation contract is agreed.
7. **Redis version/topology and outage policy:** confirm Redis server version and choose standard versus sharded adapter only after the actual topology and socket requirements are known.

The earlier inspection of jolla3/maziwa-smart was the wrong repository selection. It is withdrawn from the evidence set and must not be used to infer anything about the Android POS.

## 9. Definition of done

The architecture documents agree with one another, the deployed Android POS build and endpoint contract are verified, the existing POS traffic route is preserved, actual Socket.IO consumers are verified where applicable, the open decisions are resolved or explicitly accepted, and the two-instance test plan is executable. No application code or Android client change is included in this PRD.
