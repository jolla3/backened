# Architecture: Load balancing and Redis for Dairy Hub

**Status:** Draft proposal; no application code changed  
**Backend repository:** jolla3/backened  
**Audited revision:** b30735995d3d6f68eb11ef6d6529474969de097d  
**Frontend verification:** Candidate inspected; actual Dairy Hub repository still unconfirmed

## 1. Purpose and boundaries

This document defines the provider-neutral architecture required for the existing Dairy Hub backend to run as multiple cooperating API instances.

The scope is limited to external HTTP/WebSocket load balancing, Redis Pub/Sub integration for Socket.IO, shared cache and invalidation policy, socket authentication and room authorization, health/reconnection/graceful draining, process-local state that affects horizontal scaling, and two-instance verification tests.

Hosting-provider selection and MongoDB infrastructure are deliberately outside this design. The existing durable data store and domain models remain unchanged.

## 2. Verified current baseline

The backend repository was inspected at the audited revision stated above.

| Area | Verified state | Consequence |
|---|---|---|
| Runtime | Node.js, Express 5.2.1 | HTTP API runs inside a Node process |
| HTTP server | app.js creates http.createServer(app) | HTTP and Socket.IO share one listener |
| Socket.IO | 4.8.3 | Redis adapter is available but not currently installed |
| Redis client | ioredis 5.10.0 | Redis client library already exists |
| Socket adapter | default in-memory adapter; socket.io-adapter 2.5.6 in lockfile | Cross-instance broadcasts are not currently coordinated |
| Redis module | config/redis.js constructs an ioredis client | It is not wired into the application bootstrap or Socket.IO setup inspected |
| Gateway cache | cache/gatewayCache.js uses a five-minute process-local Map | Cache invalidation is local to one instance |
| Token cache | services/gatewayService.js uses a five-minute process-local Map | A successful token decision can remain cached on another instance |
| Socket rooms | websocket/index.js accepts a client-supplied room name | Privileged room membership is not authorized |
| Worker | app.js starts the SMS worker on application startup | Each API instance would start another worker |
| Health | No dedicated live/ready/realtime health endpoints were found in the inspected backend tree | Health contract must be introduced |
| Proxy trust | No Express trust proxy setting was found in app.js | Client IP/protocol handling must be made explicit behind a proxy |

### Source evidence

- [app.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/app.js)
- [package.json](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/package.json)
- [package-lock.json](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/package-lock.json)
- [websocket/index.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/websocket/index.js)
- [config/redis.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/config/redis.js)
- [cache/gatewayCache.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/cache/gatewayCache.js)
- [services/gatewayService.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/services/gatewayService.js)
- [middlewares/gatewayAuth.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/middlewares/gatewayAuth.js)
- [workers/smsWorker.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/workers/smsWorker.js)
- [services/smsService.js](https://github.com/jolla3/backened/blob/b30735995d3d6f68eb11ef6d6529474969de097d/services/smsService.js)

## 3. Current process-local state audit

### 3.1 State that must be fixed before horizontal scaling

| Location | State | Risk | Proposed treatment |
|---|---|---|---|
| websocket/index.js | Socket.IO in-memory adapter | Events do not fan out between instances | Install the official Redis adapter |
| websocket/index.js | Arbitrary join(room) listener | Client can attempt to join privileged rooms | Remove client-selected room joins; assign rooms after server-side authorization |
| cache/gatewayCache.js | Cached gateway document | Other instances retain stale state | Remove local authorization cache; use authoritative checks. Cache only non-security metadata if justified |
| services/gatewayService.js | Positive token-verification cache | Revoked/rotated token may remain accepted elsewhere | Do not use a cached positive decision as authorization authority |
| app.js / workers/smsWorker.js | Worker started by every application process | SMS throughput, rate limiter and credit-block behaviour multiply per instance | Separate worker ownership from API instance count |

### 3.2 State that is not automatically a scaling defect

- Temporary Map and Set values built inside one request or calculation are local working data, not shared state.
- utils/sms/SmsQueue.js contains an in-memory queue, but it was not found imported by the main notification and SMS request paths inspected. Do not migrate it without proving it is active.
- scheduler/jobRecovery.js contains process-local scheduler flags, but its start call is commented out in app.js. If it is re-enabled, it must have one owner or a distributed scheduling policy.
- The current SMS claim path uses a conditional database update to move a queued job into processing. That helps avoid two workers claiming the same queued row, but it does not coordinate global provider rate limits or the worker's local credit-block state.

## 4. Target topology

The load balancer is a separate network component. Redis is a shared coordination service. Neither belongs inside the Express request handler as a substitute for the backend's domain logic.

    Clients
       |
    Layer 7 Load Balancer
       | HTTP + WebSocket Upgrade
       +---------------------+
       |                     |
    API instance A        API instance B
    Express + Socket.IO   Express + Socket.IO
       |                     |
       +------ Shared Redis -+
               Pub/Sub adapter
               Shared cache
               Selective coordination

    Existing durable store remains unchanged.
    One explicitly owned SMS worker is not multiplied with API replicas.

Redis does not replace durable business records. The existing data store remains authoritative for cooperative entities, transactions, ledger entries, settlements, gateway state and queued SMS jobs.

## 5. Load balancer contract

### 5.1 Routing

- Route normal API requests to a pool of healthy API instances.
- Route the Socket.IO path to the same API pool.
- Support the WebSocket Upgrade and Connection headers correctly.
- Preserve the original host, scheme and client-address information using standard forwarded headers.
- Configure the backend to trust forwarded headers only from the known proxy/load-balancer network or hops. Do not blindly trust arbitrary forwarded headers.
- Use a WebSocket idle timeout longer than the Socket.IO heartbeat interval plus an appropriate safety margin.
- Stop sending new requests to an instance as soon as it is marked draining or unhealthy.

Do not select a load-balancing algorithm solely by habit. The final choice should account for ordinary HTTP request duration and the number/duration of persistent WebSocket connections.

### 5.2 Session affinity and transport policy

Socket.IO's polling transport uses multiple HTTP requests for one logical connection. When polling is allowed, those requests must reach the same server instance. The Redis adapter does not remove this requirement.

The recommended target is:

- WebSocket as the preferred transport.
- Polling as an intentional fallback, if confirmed as a product requirement.
- Sticky sessions enabled at the load balancer whenever polling is enabled.
- A cookie-based affinity mechanism where the selected load balancer supports it reliably.

If the product explicitly chooses WebSocket-only, sticky sessions are not needed for Socket.IO. That choice removes polling fallback, so it must be tested on networks where WebSocket connections may fail.

### 5.3 Forwarded headers

Configure Express proxy trust against the actual known proxy topology. Avoid app.set('trust proxy', true) unless the entire path is controlled and the trust assumptions have been validated. The value must not allow a direct client to forge source IP or protocol metadata.

## 6. Frontend transport audit and compatibility blocker

The accessible repository jolla3/maziwa-smart was inspected as a candidate only. Its default branch is master, and the relevant source snapshot is b6c7e3ff8e11fe1a3881ed7a38baaa81155948a9.

It is **not confirmed as the Dairy Hub frontend**. Its package is named maziwasmart, its README describes the older MaziwaSmart React application, and its socket/API assumptions do not line up with the current jolla3/backened backend. The separate jolla3/maziwa-smart-2.0-frontend repository is only a scaffold and is not the Dairy Hub client.

The candidate's socket usage is:

| Frontend file | Namespace/target | Transport configuration |
|---|---|---|
| src/components/PrivateComponents/AuthContext.js | Root namespace | ['websocket', 'polling'] |
| src/components/SUPERaDMIN/hook/useAdminSocket.js | Root namespace | ['websocket', 'polling'] |
| src/components/globals/CHAT/chatroom/hooks/useSocket.js | Root namespace | ['websocket', 'polling'] |
| src/components/SUPERaDMIN/pages/DashboardPage.jsx | /monitor namespace | ['websocket'] |

The candidate declares socket.io-client 4.8.3. In Socket.IO 4.8+, tryAllTransports defaults to false. Therefore, listing WebSocket first and polling second does not by itself guarantee that polling will be attempted after a WebSocket failure. The inspected candidate does not set tryAllTransports: true or implement the documented fallback change in its connection-error handlers.

There is also a namespace mismatch worth verifying: the current backend registers a default-namespace io.on('connection') handler only. It does not register io.of('/monitor'). The candidate's dashboard connects to /monitor. Do not silently treat this candidate as the active client contract.

Source links:

- [Candidate frontend package.json](https://github.com/jolla3/maziwa-smart/blob/b6c7e3ff8e11fe1a3881ed7a38baaa81155948a9/package.json)
- [Candidate AuthContext.js](https://github.com/jolla3/maziwa-smart/blob/b6c7e3ff8e11fe1a3881ed7a38baaa81155948a9/src/components/PrivateComponents/AuthContext.js)
- [Candidate useAdminSocket.js](https://github.com/jolla3/maziwa-smart/blob/b6c7e3ff8e11fe1a3881ed7a38baaa81155948a9/src/components/SUPERaDMIN/hook/useAdminSocket.js)
- [Candidate chat useSocket.js](https://github.com/jolla3/maziwa-smart/blob/b6c7e3ff8e11fe1a3881ed7a38baaa81155948a9/src/components/globals/CHAT/chatroom/hooks/useSocket.js)
- [Candidate DashboardPage.jsx](https://github.com/jolla3/maziwa-smart/blob/b6c7e3ff8e11fe1a3881ed7a38baaa81155948a9/src/components/SUPERaDMIN/pages/DashboardPage.jsx)
- [Socket.IO client transport options](https://socket.io/docs/v4/client-options/)
- [Socket.IO multi-node guidance](https://socket.io/docs/v4/using-multiple-nodes/)

**Blocking action:** identify the actual Dairy Hub frontend repository and re-run this transport/namespace audit before frontend code or final transport-specific decisions are made.

## 7. Redis integration

### 7.1 Redis responsibilities

Use Redis for these limited roles:

1. **Socket.IO Pub/Sub:** cross-instance broadcast and socket-server coordination.
2. **Shared cache:** explicitly selected, non-authoritative data with a documented TTL and invalidation policy.
3. **Distributed coordination:** only for a requirement that genuinely must be shared, such as a future active-active worker lease or a global rate limit.

Do not store canonical farmer, ledger, payment, settlement, inventory or transaction records in Redis.

### 7.2 Socket.IO adapter

Add the official @socket.io/redis-adapter package at a version compatible with the locked Socket.IO 4.8.3 runtime.

Create distinct Redis connections for:

- Publisher client.
- Subscriber client.
- Normal Redis commands/cache operations.

With ioredis, the publisher/subscriber clients can be derived as independent connections using the supported duplicate-connection pattern. Do not issue ordinary cache commands through the subscriber connection.

Install the adapter before the HTTP server begins accepting connections. Track publisher and subscriber readiness and reconnection state. A Redis outage must be visible as real-time degradation.

The standard Redis adapter uses Pub/Sub and does not persist the broadcast packets. A client that misses an event while disconnected must reload current state through the API. Redis Streams or another durable event mechanism is not part of this phase.

### 7.3 Cache policy

Prefer a shared Redis key over copying the same cache entry into process-local maps.

Every key must use an application and environment prefix, for example:

- dairyhub:production:...
- dairyhub:staging:...

Define a TTL for each cache family. Invalidate or refresh shared keys after a successful write. Avoid serializing live Mongoose documents as the cache contract; use explicit plain-data DTOs if a cache is justified.

For gateway authentication:

- Do not trust a five-minute positive token result as the authorization authority.
- Do not rely on Pub/Sub invalidation to enforce revocation, because Pub/Sub messages are not replayed to disconnected subscribers.
- Prefer authoritative verification for sensitive gateway authentication decisions.
- If a future optimized design is proposed, it must prove revocation consistency even when a backend instance misses an invalidation message.

### 7.4 Security

- Keep Redis on a private network, not exposed to browsers or untrusted clients.
- Require authentication and least-privilege ACLs.
- Use TLS when traffic crosses an untrusted network.
- Separate environment namespaces and credentials.
- Restrict Pub/Sub channel access.
- Do not treat database numbers as a security boundary for Pub/Sub channels.

## 8. Socket authentication and room model

### 8.1 Handshake authentication

Authenticate the Socket.IO handshake using the existing application's token format and verification rules. On successful verification, place the trusted identity and authorization context in socket.data.

The server must reject missing, invalid, expired or unauthorized credentials before the client can receive protected events.

### 8.2 Room assignment

Remove arbitrary client-supplied room names. The server derives room membership from the authenticated principal and verified cooperative relationship.

Proposed room naming convention:

- coop:<cooperativeId>:admins
- coop:<cooperativeId>:staff:<role>
- user:<userId>

These are naming examples, not permission grants. Each join must be authorized server-side. A global admin room must not be available to every authenticated user.

### 8.3 Event contract

Before implementation, inventory the actual emitted and received events, payload shapes, namespace names and room semantics from the confirmed frontend/backend pair. Preserve the existing product event contract unless a specific security defect requires a change.

## 9. Worker ownership

The current app.js starts the SMS worker as part of API startup. Each additional API instance would therefore create another worker instance.

The worker has process-local rate-limit tokens, credit-block state, cooldown state, active-job tracking and timers. The database's conditional job claim prevents simultaneous claims of the same queued row, but it does not enforce a global provider rate limit or shared credit-block state.

**Proposed policy:** API instances do not start SMS workers. Keep one explicitly owned worker process for this phase. If high availability later requires multiple eligible workers, add a distributed lease and a shared rate-limit/credit-block design as a separate requirement.

The package script currently references src/workers/smsWorkerProcess.js, while the inspected repository tree exposes workers/smsWorker.js and no matching src/workers/smsWorkerProcess.js. Treat the standalone worker entry point as unverified; do not rely on that script without correcting and testing it.

If the currently disabled scheduler/jobRecovery.js is re-enabled, it must also have an explicit single-owner or distributed scheduling policy.

## 10. Health, reconnection and graceful draining

### 10.1 Health signals

Expose distinct signals:

- **Liveness:** process can respond; it should not fail solely because Redis is unavailable.
- **API readiness:** instance is safe to receive ordinary API requests, based on the existing required dependencies and startup state.
- **Realtime readiness:** Socket.IO and both Redis adapter connections are healthy enough for cross-instance delivery.

A Redis Pub/Sub failure should degrade realtime readiness without automatically removing a healthy API instance from the HTTP pool.

### 10.2 Redis recovery

- Configure ioredis retry/reconnect behaviour explicitly.
- Track publisher and subscriber separately.
- Expose last-connected/last-error state without exposing credentials.
- Confirm subscriptions are restored before declaring cross-instance delivery healthy.
- After recovery, clients must refetch state because missed Pub/Sub packets are not replayed.

### 10.3 Graceful instance removal

1. Mark the instance draining and fail its readiness check.
2. Stop assigning new requests/connections to it.
3. Allow in-flight HTTP work to finish within a bounded drain period.
4. Notify or disconnect remaining Socket.IO clients using a controlled server-shutdown path.
5. Close the Socket.IO server.
6. Stop only the worker owned by that process.
7. Quit/disconnect Redis publisher, subscriber and command clients.
8. Close the HTTP listener and exit.

The implementation must explicitly close Socket.IO and Redis resources. Closing only the underlying HTTP server is not a complete Socket.IO shutdown.

## 11. Two-instance verification plan

| Test | Setup | Expected result |
|---|---|---|
| API distribution | Two backend instances behind the test load balancer | Requests reach both instances |
| Unhealthy removal | Fail one instance's readiness | Load balancer stops routing new work to it |
| WebSocket upgrade | Connect client through the load balancer | Upgrade succeeds and remains open |
| Polling affinity | Enable polling and issue repeated requests for one session | Every request reaches the originating instance |
| Cross-node room broadcast | Client A connects to server A; event emitted on B | Authorized client A receives the event |
| Room authorization | User attempts to join another cooperative/admin room | Server rejects or ignores unauthorized request |
| Gateway revoke | Authenticate through A, revoke token/state, authenticate through B | B rejects the revoked credentials |
| Worker ownership | Start two API instances | Only the designated worker sends SMS |
| Redis unavailable | Stop Redis while both API nodes are running | HTTP remains usable where possible; real-time health becomes degraded |
| Redis restored | Restart Redis and reconnect clients | Cross-node delivery resumes; clients can refresh missed state |
| Graceful drain | Remove instance A while clients are connected | New traffic stops; clients reconnect and resynchronize |

## 12. Decision log

| Decision | Current proposal | Status |
|---|---|---|
| Load balancer | External Layer 7, WebSocket-aware, health-aware | Proposed |
| Sticky sessions | Required whenever polling is enabled | Conditional requirement |
| Socket.IO adapter | Official Redis adapter | Proposed |
| Redis client | Existing ioredis package with separate publisher/subscriber/command connections | Proposed |
| Gateway authorization cache | Do not trust local positive caches for security decisions | Required correction |
| SMS worker | Single explicit owner, not per API replica | Proposed |
| Redis Streams | Not needed unless durable event replay is proven necessary | Deferred |
| Frontend transport | WebSocket primary; polling fallback only after actual frontend verification | Open |
| Provider/product selection | Not part of this architecture decision | Out of scope |

## 13. External references

- [Socket.IO client transport options](https://socket.io/docs/v4/client-options/)
- [Socket.IO Redis adapter](https://socket.io/docs/v4/redis-adapter/)
- [Socket.IO multi-node deployment](https://socket.io/docs/v4/using-multiple-nodes/)
- [Express behind proxies](https://expressjs.com/en/guide/behind-proxies/)
- [Redis Pub/Sub delivery semantics](https://redis.io/docs/latest/develop/interact/pubsub/)

These references describe product behaviour. The repository links in section 2 remain the evidence for the current implementation.
