# Backend scale-out impact register

**Purpose:** Preserve the small but important details in the existing Dairy Hub backend that can be affected by adding a load balancer and Redis.  
**Repository:** jolla3/backened  
**Audited revision:** b30735995d3d6f68eb11ef6d6529474969de097d (4 December 2026)  
**Status:** Source-backed review; implementation, Android POS endpoint verification and final deployed socket-consumer contract still pending.

This register supplements PRD.md and architecture.md. It is deliberately focused on existing runtime behaviour and risks, not every unrelated CRUD endpoint.

## 1. Baseline and startup

### Verified

- package.json declares Express 5.2.1, Socket.IO 4.8.3 and ioredis 5.10.0.
- package-lock.json contains socket.io-adapter 2.5.6.
- package-lock.json does not contain @socket.io/redis-adapter.
- app.js constructs one HTTP server with http.createServer(app) and attaches Socket.IO to it.
- initWebSocket(server) runs during module initialization, before startServer connects the existing data dependency.
- app.js invokes startServer() at module load. Importing the module therefore triggers startup side effects.
- The app starts its SMS worker and runs low-credit job recovery before server.listen().
- app.js does not explicitly close Socket.IO or Redis clients during shutdown.
- There are no dedicated /health/live, /health/ready or /health/realtime endpoints in the inspected route tree.

### Required design consequence

Split construction from startup and shutdown. Build the Express app without opening listeners as a module-import side effect. Initialize Redis and attach the adapter before accepting socket connections. Make API and worker roles explicit so two API instances do not accidentally start two workers. Test two real separate processes, not two requires of the same module in one Node process.

## 2. User authentication and session semantics

### Verified

- authService.js signs JWTs with an eight-hour expiry.
- The signed claims include user id, role, email, cooperativeId and adminId for the admin role.
- authMiddleware.js verifies the JWT signature and attaches id, role and cooperativeId to req.user.
- The inspected HTTP middleware does not look up the user or check a central server-side session/revocation store on every request.
- The backend package does not declare express-session.

### Required preservation

- The user authentication model is currently stateless JWT, not a Redis session.
- All API instances must use the same JWT verification secret and compatible verification settings.
- Instance clock drift must not create inconsistent expiry decisions.
- Do not add a Redis session store merely because Redis is being added.
- Socket handshake authentication must follow the same token claims and eight-hour expiry policy.
- A socket must not retain protected access after its JWT expires.
- User role/cooperative changes are not checked against the database by the inspected middleware on every request. Any decision to introduce immediate user revocation is a separate policy change, not a hidden side effect of this infrastructure work.

## 3. Gateway authorization: critical cross-instance risk

### Current implementation

- gatewayAuth.js reads a gateway document from cache/gatewayCache.js, or loads it from the existing durable store and caches it.
- gatewayCache.js uses a process-local Map with a five-minute TTL and caches a populated gateway/device document.
- gatewayService.js has a second process-local Map containing successful token verification results, also with a five-minute TTL.
- The successful-token cache key is constructed from gatewayId plus the raw presented token. Invalid token results are not cached.
- A local cleanup timer runs every 60 seconds.
- gatewayAuth.js checks device.approved, device.revoked and gateway status using the cached gateway/device object, then calls verifyGatewayToken.
- verifyGatewayToken can return a cached positive result before reading the current gateway record.

### Mutation/invalidation paths inspected

- Device revocation in deviceService.js updates the device and calls revokeGatewayForDevice.
- revokeGatewayForDevice updates gateway status and secret material, then invalidates only the local tokenCache.
- rotateToken and confirmRotation also invalidate only the local tokenCache.
- Controller paths for provision confirmation, heartbeat and token confirmation clear the local gatewayCache.
- Those local Map invalidations do not notify any other backend process.

### Concrete failure scenario

1. Gateway authenticates on instance B.
2. B now has a positive cached token result and a cached gateway/device document.
3. An administrator revokes the device or rotates its token through instance A.
4. A updates durable state and invalidates only its own process-local cache.
5. B can still return its cached positive token result and evaluate stale gateway/device state until its cache expires.

The stale window can be up to the remaining five-minute TTL. This is not merely a cache-performance issue. It is a security issue.

### Required handling

- Do not copy the tokenCache directly into Redis: the current key contains the raw bearer token.
- Prefer authoritative gateway/token/device verification for security decisions.
- Do not rely only on Redis Pub/Sub invalidation to enforce revocation; a subscriber that misses the message will not receive it later.
- If metadata is cached, define a safe allow-listed DTO. Never serialize full Mongoose gateway documents containing secret fields.
- Explicitly list invalidation triggers for approval, revoke, gateway re-provision, revokeGatewayForDevice, token stage/rotation/confirmation, heartbeat/status updates and provisioning confirmation.
- Regression test a warmed cache on B followed by revocation/rotation on A, then immediate auth attempt on B.

## 4. Socket.IO: current implementation and security gaps

### Verified

- websocket/index.js attaches Socket.IO to the HTTP server.
- The Socket.IO CORS configuration uses origin '*' and GET/POST.
- It registers only a default-namespace connection handler.
- It accepts socket.on('join', room) and passes the client-supplied room directly to socket.join(room).
- It exports emitToAdmin(event, data), which emits to a global room named admin.
- No Socket.IO handshake JWT middleware is present in the inspected websocket/index.js.
- The complete list of emitToAdmin callers, additional event publishers and actual deployed socket consumers is not yet verified.

### Why this must be fixed before Redis fan-out

A client can request membership in any room name, including admin. Redis adapter fan-out would distribute that room's messages across the cluster; it would scale the security bug rather than fix it.

### Required handling

- Authenticate the Socket.IO handshake with the existing user JWT.
- Store verified identity and authorization context in socket.data.
- Remove arbitrary client-selected room names.
- Derive rooms server-side from user, role and verified cooperative membership.
- Replace global admin room with a cooperative-scoped room model.
- Check server authorization for every protected room.
- Enforce JWT expiry for connected sockets.
- Confirm every event name, payload and emitter call site against the real deployed socket consumers before changing room/event contracts.
- Keep event payloads free of tokens, secrets and cross-cooperative data.
- Treat CORS/origin validation separately from authentication.

## 5. Android POS compatibility and endpoint freeze

### Product-owner facts

- The production POS is an Android application.
- Server-side endpoint changes can require changing the Android menu/client configuration and compiling a new POS build.
- The product owner states POS traffic has its own path. The exact current route and upstream mapping still need to be recorded.
- The existing endpoint contract and POS traffic path are not approved for change in this infrastructure slice.

### Audit correction

The earlier inspection of jolla3/maziwa-smart was an incorrect repository selection. It is withdrawn from the Dairy Hub evidence set. Its React code, socket.io-client version, transport ordering, /monitor namespace and event usage are not evidence about the Android POS and must not be used in architecture decisions.

### Required compatibility evidence

Before implementation, inspect the real Android POS source and deployed build/configuration, then record:

- deployed build/version and current configured API base URL
- scheme, host, port and any base path
- endpoint paths, methods, required headers and authentication
- request and response schemas, status codes and error envelopes
- retry and timeout behaviour
- actual POS route/load-balancer mapping
- whether the Android application uses Socket.IO or another real-time transport

### Non-negotiable design consequence

The infrastructure rollout must work with the already-installed Android POS build. Preserve the public host and every client-facing endpoint detail. Only internal upstream routing may change. Do not require a menu edit, new header, URL migration, API response change, Android recompile, APK rebuild or client rollout.

Keep the POS's separately handled traffic path separate. Do not silently place it in the new general HTTP pool.

The backend's Socket.IO implementation is a separate concern. Only verify and change it against actual deployed socket consumers; do not assume the Android POS uses it.

## 6. Load balancer details that affect existing code

- Route only the traffic assigned to this HTTP load balancer; do not merge the separately handled POS route into this pool.
- Preserve the current Socket.IO route separately unless source/runtime evidence confirms it traverses this HTTP load balancer; if it does, preserve its path and upgrade behaviour.
- Keep the load balancer idle timeout above the configured Socket.IO heartbeat window plus a margin.
- If a verified socket consumer uses polling through this same pool, sticky sessions are required. The Redis adapter does not remove affinity requirements.
- Cookie affinity needs verification against actual browser origin, SameSite/Secure behaviour and credential configuration. IP affinity is less reliable behind NAT/shared mobile egress.
- app.js does not configure Express trust proxy.
- gatewayController.rotateToken records req.ip or the connection remote address. Behind a proxy this can log the proxy address unless trust proxy is correctly set.
- Trust only known proxy hops/addresses. Do not blindly trust arbitrary X-Forwarded-For or X-Forwarded-Proto supplied by clients.
- Select the balancing algorithm from the workload of the actual HTTP pool. Consider persistent sockets only if they are proven to traverse that pool.

## 7. Redis details

### Current state

- config/index.js exposes REDIS_URL.
- config/redis.js constructs one ioredis client directly from process.env.REDIS_URL.
- The module is not imported in the inspected app.js startup or websocket/index.js.
- Its try/catch catches synchronous constructor failures. Connection errors occur asynchronously and are logged through an error listener.
- App startup does not await Redis readiness.
- The module does not provide separate publisher, subscriber and ordinary command-client lifecycle.

### Required design

- Use separate publisher, subscriber and command/cache clients.
- Track ready, reconnecting, error and end states separately.
- Attach the selected Socket.IO adapter before accepting socket connections.
- Do not use the subscriber connection for ordinary cache commands.
- Add bounded startup/readiness behaviour and explicit close/quit handling.
- Keep Redis private, authenticated and least-privileged, with TLS where required.
- Use application/environment channel prefixes. Redis Pub/Sub channels are not isolated by Redis database number.
- Do not share sensitive Pub/Sub channels with unrelated applications.
- Do not log Redis URLs, tokens or secrets.

### Adapter compatibility

The official Socket.IO Redis adapter compatibility documentation states that adapter 7.x and later support Socket.IO 4.3.1 and later. Current Socket.IO 4.8.3 is within that supported range, but the exact adapter package release/peer dependencies must be pinned and checked before installation.

The official docs recommend evaluating the sharded adapter for new development. Sharded Pub/Sub requires Redis 7.0 and ioredis 5.9.0 or later. Current ioredis 5.10.0 meets the client minimum, but the Redis server version is unknown. Adapter mode remains a decision after Redis version and expected traffic are verified.

### Failure semantics

- Redis Pub/Sub is at-most-once: disconnected subscribers miss messages permanently.
- The standard Redis adapter does not persist packets and does not support Socket.IO connection state recovery.
- If Redis disconnects, packets can still reach sockets on the emitting local process, but other server processes do not receive cluster broadcasts.
- Redis reconnection restores future fan-out; it does not replay missed events.
- Clients must fetch authoritative current state through the API after reconnecting.
- Report realtime as degraded while cross-instance fan-out is unavailable.
- Do not let a Redis outage silently fail open for authorization, distributed locks or global rate limits.
- The API may remain available for routes that do not depend on Redis.

## 8. SMS worker: exact semantics to protect

### Current startup and local state

- app.js calls recoverLowCreditJobs at every application startup.
- app.js then calls startSmsWorker before opening the HTTP listener.
- Each API replica would therefore start its own worker if this remains unchanged.
- Each worker has its own token-bucket rate limiter, concurrency limiter, creditBlocked flag, cooldown, active job set, current batch and poll/balance timers.
- Current defaults are one SMS per second and concurrency one per worker; these are not global across processes.
- Two workers can collectively send faster than one, and one worker's credit-block state does not block another worker.

### Existing recovery semantics

- claimJobsForWorker uses a conditional findOneAndUpdate to move a queued job to processing. Preserve it; it is the current duplicate-claim protection.
- recoverStuckJobs runs in the worker poll loop. It moves stale processing jobs to UNKNOWN, not queued, because provider acceptance may be uncertain.
- recoverLowCreditJobs is called at API startup. It requeues only eligible failed low-credit jobs without providerMessageId and resets selected retry metadata.
- scheduler/jobRecovery.js exists but app.js has its start code commented out. Do not assume its cron is active or accidentally start a copy on every API instance.
- UNKNOWN jobs must not be auto-retried by this infrastructure change.

### Worker entry point and shutdown

- package.json declares a worker script at src/workers/smsWorkerProcess.js.
- The inspected repository tree contains workers/smsWorker.js and does not contain the referenced src path.
- workers/smsWorker.js exports a class/getInstance, but this does not prove a working standalone process command exists.
- stop() marks the worker shutting down and clears timers but does not wait for the active polling loop/current batch to finish.
- app.js awaits stopSmsWorker, then calls server.close and exits. This is not a proven safe drain of provider calls.

### Required treatment

- One explicitly owned SMS worker for this phase; API replicas must not start it.
- Correct/test a real worker-only entry point.
- Run low-credit startup recovery under one designated owner, not every API process.
- Preserve conditional claims, idempotency and UNKNOWN semantics.
- Stop new polling, wait for in-flight provider outcomes under a bounded deadline, then classify uncertain outcomes safely as UNKNOWN.
- Do not add multi-worker Redis locks/rate limiting until active-active workers are a real requirement.

### Legacy queue

utils/sms/SmsQueue.js contains an in-memory queue, isProcessing flag and provider cache. It was not found imported in the inspected active notification/SMS request paths. Its complete import inventory remains a check before implementation. Do not migrate it without proving it is active.

## 9. Shutdown, health and observability

### Current shutdown gap

app.js stops the SMS worker and calls server.close. It does not explicitly close Socket.IO or Redis clients. Socket.IO documentation states io.close() closes Socket.IO clients and also closes the underlying HTTP server; closing only the HTTP server is not sufficient to immediately disconnect WebSocket clients.

### Proposed health separation

- /health/live: process liveness.
- /health/ready: safe to receive ordinary HTTP API traffic.
- /health/realtime: Socket.IO adapter and both Redis Pub/Sub connections healthy for cluster delivery.

Redis outage should normally degrade realtime health without ejecting otherwise healthy API instances. Routes that depend on Redis must still fail safely.

### Required telemetry

Record stable instance id, app revision, API latency/errors, active sockets by namespace/transport, socket error/disconnect reasons, polling session-unknown errors, Redis publisher/subscriber state and reconnect counts, realtime degraded duration, worker count, SMS rate, credit-block status, job status transitions, drain start/completion and forced shutdowns.

Never log JWTs, gateway credentials, Redis URLs or sensitive event payloads.

## 10. Live-rollout hazard and rollback

An old process using the in-memory Socket.IO adapter does not subscribe to the Redis adapter's Pub/Sub channels. New Redis-enabled nodes cannot deliver to sockets connected to old nodes, and old nodes cannot broadcast to new nodes.

Do not declare cluster delivery healthy while old and new socket servers are mixed in one active socket pool. Isolate/drain old sockets or perform a controlled socket cutover after all participating nodes run compatible adapter and authorization code.

Rollback should route realtime traffic to one known-good compatible backend generation or a homogeneous pool. Do not remove the adapter from one node while Redis-enabled nodes remain in the same socket pool. Keep one worker owner. Preserve all durable job states and business records. Never FLUSHDB or delete unrelated Redis keys.

## 11. Adjacent security hygiene finding

A credential-shaped value was found in commented legacy SMS configuration. Its validity and whether it was ever active were not established. No value is reproduced here. Treat it as potentially exposed: verify with the provider, remove it from source/history as appropriate, and rotate it if valid. This is adjacent hygiene, not a Redis design requirement, but should be resolved independently before a production infrastructure release.

## 12. Scope and audit limitations

The source inspection confirms the behaviours above. The complete event-emitter call-site inventory and the actual Android POS source/build/endpoint map and deployed socket-consumer inventory remain open. Do not infer that an emitter helper is unused merely because its call sites were not yet verified. Before implementation, search the entire checked-out backend and the confirmed deployed socket consumers for socket creation, emits, joins, rooms, namespaces and event names.

Render and MongoDB infrastructure are out of scope. No app code or infrastructure is changed by this register.
