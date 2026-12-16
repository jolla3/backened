# Backend scale-out impact register

**Purpose:** Preserve the small but important details in the existing Dairy Hub backend that can be affected by adding a load balancer and Redis.  
**Repository:** jolla3/backened  
**Audited revision:** b30735995d3d6f68eb11ef6d6529474969de097d (4 December 2026)  
**Status:** Source-backed review; implementation and final existing Socket.IO consumer/event contract still pending. Android client source/build remains untouched; its backend API endpoints are included in this project's compatibility requirements.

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
- Socket handshake authentication must follow the same existing token verification rules and eight-hour expiry.
- Disconnect a socket when its JWT expires; do not add a refresh-token flow or Redis session.
- The current stateless JWT model does not provide immediate user/role revocation on every request; any stronger revocation requirement is a separate authentication change.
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

## 5. Android POS compatibility (preserved contract)

The Android POS client is not being modified or rebuilt. Its existing API host, endpoint paths, authentication, request/response contracts and workflows must remain unchanged. The same POS HTTP requests are included in the load-balanced backend API and can reach any healthy instance of the same backend application. No separate POS API service is required.

The backend route definitions remain the source for POS API compatibility tests. Do not inspect or edit Android client source, change its configured API URL or introduce new required headers, cookies or payload fields. The browser application's POS monitoring screen remains distinct from the Android POS client.

## 6. Load balancer details that affect existing code

- Route all existing API traffic for the current public API host through the project load balancer to multiple instances of the same backend application, including existing POS endpoints.
- Preserve the current Socket.IO path and WebSocket upgrade through the same public host; use polling affinity if any existing client uses polling.
- Keep the load balancer idle timeout above the configured Socket.IO heartbeat window plus a margin.
- If a verified socket consumer uses polling through this same pool, sticky sessions are required. The Redis adapter does not remove affinity requirements.
- Cookie affinity needs verification against the actual browser origin, SameSite/Secure behaviour and credential configuration. IP affinity is less reliable behind NAT/shared egress.
- Do not automatically replay POST, PUT, PATCH or DELETE requests after ambiguous upstream failures. A backend may have committed before the response was lost; preserve existing idempotency semantics and test this failure case.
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
- App startup does not await Redis readiness. Ordinary API startup must not wait indefinitely for Redis; realtime readiness stays degraded until publisher and subscriber recover.
- The module does not provide separate publisher, subscriber and ordinary command-client lifecycle.

### Required design

- Use separate publisher and subscriber clients only; no generic shared cache or command-based Redis feature is in scope.
- Track ready, reconnecting, error and end states separately.
- Attach the selected Socket.IO adapter before accepting socket connections.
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

## 12. Realtime publisher audit note

The reviewed backend contains websocket/index.js with a global emitToAdmin(event, data) helper, but an active caller was not confirmed in the controller/service/analytics modules reviewed. The socket connection handler currently accepts arbitrary client-supplied room names and has no handshake JWT verification. Complete the existing client/publisher inventory before choosing room names or asserting that any frontend event is currently published.

## 13. Render deployment observations (read-only)

- Existing service: dairyCooperative, repository jolla3/backened, branch main, running commit b30735995d3d6f68eb11ef6d6529474969de097d at the time of review.
- Current Render start command is node app.js; configured instance count is one; no health-check path is configured.
- Render is hosting the current backend. Its managed routing is not the project load balancer described here. The project load balancer fronts multiple instances of the same backend application and preserves one public API contract.
- A Render Key Value resource exists in Oregon. The backend's configured REDIS_URL currently points to localhost and config/redis.js is not wired into Socket.IO startup. Verify that the existing Key Value resource is project-owned and use its internal authenticated URL if so; otherwise provision a dedicated resource. Never use localhost as the shared cross-instance endpoint.
- The live service currently exposes SMS_CONCURRENCY=50, which workers/smsWorker.js reads for its concurrent batch limit. Its current token-bucket wait helper is not safe under concurrent calls and needs a tested correction before relying on the provider rate limit.
- Production environment review found placeholder-style JWT/HMAC and initial-admin values. Values are intentionally not reproduced here. Verify each configuration and rotate defaults safely; coordinate JWT secret rotation with existing token expiry.

## 14. Scope and audit limitations

The source inspection confirms the behaviours above. websocket/index.js defines and exports emitToAdmin, but an active publisher call-site was not confirmed in the controller/service/analytics modules reviewed. The current room join remains client-selected and unauthenticated. Complete the existing Socket.IO consumer and backend publisher inventory before defining protected rooms or claiming current events are delivered. Do not invent event names or audiences.

No application code or live infrastructure was changed by this register.
