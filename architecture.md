# Architecture: Load balancing and Redis for Dairy Hub

**Status:** Draft proposal; no application code changed  
**Backend repository:** jolla3/backened  
**Audited revision:** b30735995d3d6f68eb11ef6d6529474969de097d  
**Client compatibility:** all existing API clients, including Android POS, use the same backend API contract through the load balancer; no Android source, configured URL or build change is required

## 1. Purpose and boundaries

This document defines the provider-neutral architecture required for the existing Dairy Hub backend to run as multiple cooperating API instances.

The scope covers load balancing for the existing backend API used by browser/portal and Android POS clients, Redis Pub/Sub for cross-instance Socket.IO delivery, socket authentication and room authorization, gateway authorization freshness, health/reconnection/graceful draining, SMS worker separation, and two-instance verification. Existing POS endpoints are included in the API regression boundary but must not be changed. Generic shared caching, distributed locks and provider-specific hosting assumptions are excluded.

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

    Existing public API host (browser/portal + Android POS)
                         |
                Project load balancer
                   /         \
                API A       API B
            same backend release/routes
                   \         /
              Project-owned Redis
             Socket.IO Pub/Sub only

        One explicitly owned SMS worker process
        Existing durable store remains authoritative

The project load balancer is a separate component in front of multiple instances of the same backend application. It is not Render's managed load balancing and does not require separate browser and POS API services. Keep one public API host and one API contract. Existing POS HTTP endpoints are part of the same backend API and are routed to the same healthy instance pool.

Redis does not replace durable business records. The existing data store remains authoritative for cooperative entities, transactions, ledger entries, settlements, gateway state and queued SMS jobs.

**Compatibility rule:** preserve the existing public API host, paths, methods, headers, authentication, request/response shapes and status/error semantics for every client, including Android POS. The load balancer changes internal upstream selection only.

## 5. HTTP load balancer contract

### 5.1 Existing API ingress and endpoint preservation

- Place the project load balancer in front of the existing public API host and route all existing API traffic to healthy instances of the same backend application.
- Preserve the current public hostname/base URL and TLS identity so installed clients, including Android POS, require no URL change or rebuild.
- Preserve every route, path, method, header, authentication rule, request/response shape and status/error semantic. Do not create separate browser-only and POS API services.
- Change only internal upstream selection and health-based target membership.
- Stop sending new requests to an instance as soon as it is marked draining or unhealthy. Maintain existing POS workflows through both instances.

### 5.2 Socket.IO routing

Socket.IO is attached to the same HTTP server as the existing API. Preserve its current public path and transport contract behind the load balancer.

- Support WebSocket upgrades through the load balancer.
- If any existing Socket.IO client uses HTTP long-polling, session affinity is required; the Redis adapter does not remove it.
- Set heartbeat-compatible idle timeouts and verify reconnect behaviour.
- Do not assume Android POS uses Socket.IO; verify actual consumers before defining client-specific socket requirements. POS HTTP endpoints remain included in ordinary API routing.

### 5.3 Forwarded headers

Configure Express proxy trust against the actual known proxy topology. Avoid app.set('trust proxy', true) unless the entire path is controlled and the trust assumptions have been validated. The value must not allow a direct client to forge source IP or protocol metadata.

### 5.4 Mutation retry safety

Do not configure the load balancer to automatically replay POST, PUT, PATCH or DELETE requests after an ambiguous upstream failure. A backend may have committed a write before the response was lost. Preserve existing application idempotency keys and transaction semantics; do not add mandatory client headers or change payloads. Verify this with a test that commits a write on API A, drops the response, and proves the load balancer does not replay that mutation to API B.

## 6. Android POS compatibility (preserved contract)

Android POS is an existing client of this backend. Its current configured API host, routes, authentication, request/response payloads and behaviour must remain unchanged. The project load balancer transparently routes these same requests to healthy instances of the same backend application.

Do not modify Android source, update the configured API URL, change endpoint contracts or require an Android/npm build. Include existing POS endpoints in backend regression tests through the load balancer. This is not a separate POS service or a POS client migration.

The browser application's /pos page is POS monitoring and remains part of the browser application; it is distinct from the Android POS client.

## 7. Redis integration

### 7.1 Redis responsibility in v1

Redis is introduced only for Socket.IO cross-instance Pub/Sub after existing Socket.IO consumers and backend event publishers are verified. Use a project-owned Redis resource and its internal authenticated connection URL; do not point multi-instance clients at localhost. Redis is not a generic shared cache, session store, business-data store, worker lock service or global rate limiter in this phase.

Do not move canonical farmer, ledger, payment, settlement, inventory, transaction, gateway or SMS-job data into Redis. Do not introduce Redis Streams, Cluster, Sentinel or sharded Pub/Sub without a separately demonstrated requirement.

### 7.2 Socket.IO adapter

Add the official `@socket.io/redis-adapter` at a version compatible with the locked Socket.IO 4.8.3 runtime after confirming the Redis server version.

Use two independent Redis connections for the adapter: publisher and subscriber. With ioredis, derive the subscriber from a duplicated client using the supported pattern. Do not add a third command/cache connection when no command-based Redis feature is in scope.

Attach the adapter before accepting socket connections. Track publisher and subscriber readiness/reconnection independently. Redis outage must be visible as realtime degradation. API readiness must not fail solely because Redis is unavailable when ordinary API routes do not depend on Redis.

The standard adapter uses Pub/Sub and does not persist broadcast packets. A client that misses an event while disconnected must reload current state through the authoritative API. Redis Streams or another durable event mechanism is not part of this phase.

### 7.3 Gateway authorization is not a Redis cache use case

- Do not trust the current process-local five-minute positive gateway-token result as authorization authority.
- Do not copy the raw-token-keyed cache into Redis or rely on Pub/Sub invalidation for revocation.
- Read current gateway/device approval, revocation and token state from the authoritative data source for security decisions.
- Do not introduce a shared gateway metadata cache in this phase.

### 7.4 Redis security

- Keep Redis private and unavailable to browsers or untrusted clients.
- Require authentication and least-privilege Pub/Sub ACLs.
- Use TLS when traffic crosses an untrusted network.
- Use an application/environment channel prefix. Redis Pub/Sub channels are not isolated by database number.
- Do not log Redis URLs, credentials, tokens or sensitive event payloads.

## 8. Socket authentication and room model

### 8.1 Existing JWT contract and freshness

The current cooperative-user JWT is stateless and expires after eight hours. Keep the same signing/verification rules and claims across API instances. Do not introduce a refresh-token endpoint, Redis session store or new token format as part of scale-out.

The Socket.IO handshake must verify the existing user JWT signature and expiry using the same configuration as HTTP authentication. Reject missing, invalid or expired tokens before delivering protected events. Record the token expiry from `exp` and disconnect the socket when that expiry is reached; a connected socket must not outlive its authorization token. After expiry, the browser must use the existing login flow rather than attempting an undocumented token refresh.

Production deployment review also found placeholder-style JWT/HMAC and initial-administrator configuration values. Verify each value without exposing it in logs or documentation. Replace defaults with high-entropy managed secrets before production scale-out. JWT signing-secret rotation invalidates existing tokens; plan the cutover and re-authentication window explicitly rather than changing the value casually.

The existing HTTP middleware is stateless and does not provide immediate user-role/session revocation on every request. Do not claim that socket handshake verification creates immediate revocation. Any policy requiring immediate account/role revocation is a separate authentication change, not a hidden Redis feature.

The Developer Portal uses its separate `X-Developer-Key` HTTP mechanism. No developer-key Socket.IO authentication or developer room is added because the audited browser source does not show a developer socket subscription.

### 8.2 Room assignment and event audience

Remove arbitrary client-supplied room names. The server derives membership from verified identity and authorization context. However, do not rename or replace the existing global `admin` audience until every publisher/call site and its intended recipients have been inventoried. Distinguish cooperative-admin events from platform-admin events before defining room names.

Room names are implementation details, not permissions. Each protected audience must be authorized server-side; no browser-supplied room string can grant membership. Preserve existing event names and payloads unless a verified security defect requires a reviewed contract change.

### 8.3 Event contract gate

Before enabling Redis fan-out, inventory the browser's six subscribed event names, every backend emitter/call site, payload shape, namespace and intended audience. Verify the event actually has a browser consumer. Do not build generic event infrastructure for hypothetical clients.

## 9. Worker ownership

The current app.js starts the SMS worker and low-credit recovery as part of API startup. Each additional API instance would therefore create another worker instance and duplicate process-local rate-limit/credit state.

The worker has process-local rate-limit tokens, credit-block state, cooldown state, active-job tracking and timers. The database's conditional job claim prevents simultaneous claims of the same queued row, but it does not enforce a global provider rate limit or shared credit-block state.

**Proposed policy:** API instances do not start SMS workers or perform worker-owned low-credit recovery. Run exactly one designated worker process (desired replica count one) separately from API replicas, with an operational alert if more than one becomes active. Do not add a Redis lease or distributed credit-block state. If active-active worker availability is required later, design it as a separate requirement.

The inspected Render configuration sets SMS_CONCURRENCY to 50; workers/smsWorker.js reads this variable for its p-limit concurrency. Its _waitForRateLimit() uses a process-local token bucket but is called concurrently by batch tasks. Multiple tasks can calculate the same wait and then send together, so this is not a concurrency-safe guarantee of the configured per-second provider rate. Serialize rate-limit admission or use a tested concurrency-safe limiter, and add a test proving provider sends never exceed the configured rate under concurrent batch processing.

The package script currently references src/workers/smsWorkerProcess.js, while the inspected repository tree exposes workers/smsWorker.js and no matching src/workers/smsWorkerProcess.js. Treat the standalone worker entry point as unverified; do not rely on that script without correcting and testing it.

If the currently disabled scheduler/jobRecovery.js is re-enabled, it must also have an explicit single-owner or distributed scheduling policy.

## 10. Health, reconnection and graceful draining

### 10.1 Health signals

Expose distinct signals:

- **Liveness:** process can respond; it should not fail solely because Redis is unavailable.
- **API readiness:** instance is safe to receive ordinary API requests, based on the existing required dependencies and startup state.
- **Realtime readiness:** Socket.IO and both Redis adapter connections are healthy enough for cross-instance delivery.

A Redis Pub/Sub failure should degrade realtime readiness without automatically removing a healthy API instance from the HTTP pool. API startup/readiness must not wait indefinitely for Redis: start the ordinary API when its existing required dependencies are ready, keep realtime marked degraded until both adapter connections are ready, and never report cross-instance delivery as healthy prematurely.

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
5. Stop only the worker owned by that process, if this process has the worker role.
6. Close Socket.IO using one shutdown owner (`io.close()` also closes its underlying HTTP server); do not race it with a second independent close of the same listener.
7. Quit/disconnect the Redis publisher and subscriber clients.
8. Exit after the bounded drain completes.

The implementation must explicitly close Socket.IO and Redis resources. Closing only the underlying HTTP server is not a complete Socket.IO shutdown.

## 11. Two-instance verification plan

| Test | Setup | Expected result |
|---|---|---|
| API distribution | Two backend instances behind the test load balancer | Requests reach both instances |
| Unhealthy removal | Fail one instance's readiness | Load balancer stops routing new work to it |
| WebSocket upgrade | Connect existing Socket.IO clients through the stable API host and project load balancer | Existing upgrade succeeds and remains open |
| Polling affinity | Only if a verified consumer uses polling through this load balancer: issue repeated requests for one session | Every request reaches the originating instance |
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
| Load balancer | Project-managed Layer 7 balancer in front of multiple instances of the same backend application; all existing API clients use the same stable host | Proposed |
| Sticky sessions | Required only when a verified polling consumer traverses a particular LB pool | Conditional requirement |
| Socket.IO adapter | Official Redis adapter if multiple Socket.IO instances serve verified consumers | Conditional proposal |
| Redis client | Existing ioredis package with publisher/subscriber connections only | Proposed |
| Gateway authorization | Authoritative gateway/device/token state for security decisions; no Redis cache | Required correction |
| SMS worker | Single explicit owner, not per API replica | Proposed |
| Redis Streams | Not needed unless durable event replay is proven necessary | Deferred |
| Browser Socket.IO route | Verify deployed origin/path/transport before load-balancer configuration | Open |
| Generic shared cache / Redis locks | Not required in v1 | Out of scope |
| Android POS | Existing API host, routes and payload contracts preserved through the balancer; no client source/build change | Compatibility requirement |
| Provider/product selection | Not part of this architecture decision | Out of scope |

## 13. External references

- [Socket.IO client transport options](https://socket.io/docs/v4/client-options/)
- [Socket.IO Redis adapter](https://socket.io/docs/v4/redis-adapter/)
- [Socket.IO multi-node deployment](https://socket.io/docs/v4/using-multiple-nodes/)
- [Express behind proxies](https://expressjs.com/en/guide/behind-proxies/)
- [Redis Pub/Sub delivery semantics](https://redis.io/docs/latest/develop/interact/pubsub/)

These references describe product behaviour. The repository links in section 2 remain the evidence for the current implementation.


## Broadcast SMS result contract

`notificationService.sendBroadcast` already resolves farmer records before queueing. Preserve that authoritative backend lookup and return a human-readable result entry per resolved recipient: `name`, optional `farmerCode`, `phone`, and `status` (`queued` or `failed`), with a safe failure reason where one exists. Keep raw farmer ObjectIds and database internals out of the response `details` array. `total`, `queued`, and `failed` must reconcile with the returned entries. The queue result describes acceptance into the SMS queue only, not provider delivery; UI labels must retain that distinction. This is an API response correction, not a persistent schema or worker change.
