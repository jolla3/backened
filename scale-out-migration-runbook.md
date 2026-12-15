# Dairy Hub scale-out migration runbook

**Status:** Proposed release procedure. Do not execute against production until the architecture and test gates are approved.  
**Scope:** Multi-instance load balancing, Redis and Socket.IO only.

## 1. Rules before touching the live system

- Treat the current service as a live system with users and devices connected.
- Do not change cooperative business rules, financial calculations, data schemas or SMS retry semantics in this migration.
- Do not scale API replicas before worker ownership is separated.
- Do not make a half-upgraded Socket.IO pool appear healthy.
- Do not use FLUSHDB, delete unknown Redis keys or clear unrelated data.
- Do not log tokens, secret values, Redis URLs or sensitive event payloads.
- Do not edit or rebuild the Android POS client or change its configured API URL. Preserve its existing endpoint contracts while routing its API traffic through the same backend load balancer.
- Every stage has a test gate. A failed gate stops progression.

## 2. Gate 0: freeze the existing API baseline and scope

Before implementation:

1. Record the backend baseline commit and locked dependency versions.
2. Record the current public API host used by web/portal and Android POS clients; the load balancer must preserve that host and all route contracts.
3. Verify the existing Socket.IO client origin, path, namespace, transport, JWT handshake and reconnect behaviour from deployed configuration where available.
4. Inventory actual backend Socket.IO publisher call-sites and event audiences. Do not assume client subscriptions prove a backend publisher exists.
5. Record API errors/latency, connected sockets, SMS rate, worker activity and queued/processing/UNKNOWN SMS counts.
6. Record gateway revoke/rotate behaviour and test it on the single-instance baseline.
7. Confirm the project-owned Redis resource, server version, internal connectivity, credentials, ACLs and TLS requirements.
8. Confirm every API instance uses the same JWT verification secret/settings and synchronized clocks.
9. Confirm the project load balancer's trusted proxy chain, public host/path preservation and upstream selection.
10. Verify all production JWT/HMAC/initial-admin secrets are non-default; plan secret rotation without logging or publishing their values.
11. Test the configured SMS concurrency/rate-limit combination under concurrent batch execution.

**POS compatibility:** do not edit or rebuild the Android POS client. Its current configured API host, endpoint paths, authentication and payloads remain unchanged; representative POS API workflows must pass through the load balancer to both backend instances.

**Gate:** all existing client API contracts (including POS), Socket.IO consumers/publishers, gateway revoke/rotate behaviour, worker metrics, production secret policy and project Redis connectivity assumptions are recorded.

## 3. Gate 1: separate API and worker lifecycle

The current app startup starts the SMS worker in every API process. Correct this before scaling the API.

Required work:

- Establish an explicit API role that does not start SMS workers.
- Establish a single worker role with one designated owner for this phase.
- Correct the declared worker package script, which currently references src/workers/smsWorkerProcess.js while the inspected tree contains workers/smsWorker.js and no matching src path.
- Preserve the worker's conditional queued-to-processing claim.
- Preserve low-credit recovery selection and its retry metadata behaviour.
- Preserve the rule that uncertain provider outcomes become UNKNOWN, not queued.
- Move startup low-credit recovery to the designated worker/recovery owner so each API replica does not execute the startup scan.
- Ensure recoverStuckJobs has one deliberate owner; it currently runs during the worker poll loop. The disabled jobRecovery cron must not be re-enabled accidentally on every API instance.
- Implement a real worker drain: stop new polls, await the current batch/provider responses up to a bounded deadline, and leave uncertain outcomes UNKNOWN rather than guessing.
- Keep the current provider rate limit and credit-block policy unchanged.

**Gate:** starting two API instances results in exactly one SMS worker. Worker rate and credit-block tests pass. Stopping the worker does not silently abandon an in-flight provider outcome.

## 4. Gate 2: make application lifecycle explicit

The current app.js calls startServer() at module load and starts Socket.IO during module initialization. Refactor into explicit app/server lifecycle functions so tests and runtime roles can start and stop intentionally.

Required behaviour:

1. Build the Express app without opening a port as a module import side effect.
2. Create the HTTP server and Socket.IO server in a controlled startup path.
3. Construct Redis clients with explicit lifecycle and readiness tracking.
4. Attach the Socket.IO adapter before accepting socket connections.
5. Do not start the API listener until its declared readiness conditions are satisfied.
6. Do not block ordinary API startup indefinitely on Redis. Keep API readiness independent where existing API dependencies permit; keep realtime readiness degraded until both adapter connections are ready.
7. Add stable instance identity to health and logs.
8. Add liveness, API readiness, realtime readiness and draining state.
9. Configure Express trust proxy only for the actual trusted proxy chain.
10. Add explicit graceful shutdown for Socket.IO, Redis clients and the worker role.

**Gate:** app can be started in API-only mode and worker-only mode without accidentally starting the other role. Two independent server processes can be started and stopped in automated tests.

## 5. Gate 3: secure Socket.IO before cluster fan-out

Before attaching Redis fan-out:

1. Add handshake JWT verification using the existing stateless user-token contract and shared verification configuration.
2. Reject missing, invalid and expired tokens.
3. Use the existing eight-hour `exp`; disconnect the socket when it expires. Do not introduce a refresh-token endpoint, new token format or Redis session. After expiry, the browser uses the existing login flow.
4. Remove arbitrary client-selected `join(room)` handling.
5. Inventory every publisher and its actual audience before defining room names. Do not replace the legacy global admin audience until cooperative-admin and platform-admin recipients are distinguished.
6. Derive room membership server-side from verified identity and authorization; preserve existing event names/payloads unless a reviewed security fix requires a contract change.
7. Validate browser origins independently of authentication.
8. Ensure no event contains raw tokens, secrets or another cooperative's data.
9. Do not add Developer Portal socket authentication; its current key-based interaction remains HTTP-only unless a real socket requirement is identified.

**Gate:** tests prove a client cannot join another user's or cooperative's private room. Existing legitimate event consumers can still connect and receive only their authorized events.

## 6. Gate 4: integrate Redis

1. Select a compatible official Socket.IO Redis adapter release based on installed Socket.IO version and Redis topology.
2. Decide classic versus sharded adapter only after confirming Redis server version and expected scale.
3. Create publisher and subscriber Redis connections only. Do not create a third command/cache connection because generic shared caching is removed from v1.
4. Await and track readiness/reconnection for each connection.
5. Use a unique environment/application channel prefix.
6. Configure ACLs and restrict Pub/Sub channels.
7. Attach the adapter before accepting client connections.
8. Add safe event fan-out diagnostics that do not disclose payload secrets.
9. Add the Redis outage policy: ordinary API remains ready where independent of Redis; realtime is marked degraded until both Pub/Sub connections recover.
10. Verify cross-instance broadcasts with one client on each instance.
11. Verify Redis recovery and subscription restoration.
12. Confirm no one expects the standard adapter to replay missed events; clients must refetch API state.

**Gate:** a two-instance test proves cluster broadcasts work, fail visibly during Redis outage and resume after recovery.

## 7. Gate 5: gateway cache and authorization correction

Perform this before exposing multiple API instances to gateway traffic.

- Remove or neutralize process-local positive token authorization caching.
- Do not copy the current gateway token cache key into Redis because it contains the raw bearer token.
- Re-check gateway/device status from the authoritative source or use a design with a proven immediate revocation guarantee.
- Do not introduce a Redis gateway metadata cache in this phase. If a local non-security metadata cache is retained, it must not contain approval/revocation/token fields used in authorization.
- Test warmed-cache scenarios: authenticate on B, revoke device on A, then authenticate on B; authenticate on B, rotate token on A, then test old and new tokens on B.
- Test gateway state changes including pending, revoked and needs_update.
- Test device approval/revocation and provisioning transitions.
- Verify audit IP correctness behind the load balancer.

**Gate:** no stale positive authorization on any instance after revocation or token rotation under the agreed policy.

## 8. Gate 6: HTTP load balancer preparation

- Configure the project load balancer in front of the existing public API host and route all existing API traffic to multiple instances of the same backend application.
- Preserve the current public host, TLS identity, port, path mapping, methods, headers, authentication, request/response shapes and status/error semantics for web/portal and Android POS clients.
- Change only internal upstream selection and health-based target membership; do not create a separate browser-only API service.
- Do not modify Android source, configured API URL or installed build. POS endpoints remain in the same backend API and must pass compatibility tests through both instances.
- Configure health checks and draining so new HTTP requests stop going to unhealthy/draining instances.
- Configure trusted forwarded headers and Express proxy trust only for the actual known proxy chain.
- Select the balancing algorithm from the observed workload of this HTTP pool.
- Preserve Socket.IO on the same public API host; configure WebSocket upgrade and heartbeat handling. If an existing socket client uses polling, configure session affinity for that session.
- Do not add required client headers, cookies, endpoint changes or transport requirements.
- Disable automatic replay of POST, PUT, PATCH and DELETE requests after ambiguous upstream failures. Preserve current idempotency keys and test a committed write whose response is dropped.

**Gate:** two-instance API distribution for all existing clients, including representative POS workflows, endpoint compatibility, no-mutation-replay behaviour, target health/draining, WebSocket upgrade and trusted-proxy tests pass. The Android app's source, URL and installed build remain unchanged.

## 9. Gate 7: controlled live cutover

The old in-memory adapter does not participate in Redis Pub/Sub. A mixed old/new pool is not a fully functioning cluster.

Recommended cutover:

1. Have all new API instances running the same application release and adapter configuration in an isolated pool.
2. Verify health, security and two-instance delivery before routing real traffic.
3. Prepare a planned browser realtime reconnect window or drain existing old-generation sockets while the HTTP API remains available.
4. Ensure every instance receiving new socket connections has the compatible Redis adapter and room-auth code.
5. Route the socket pool only after the compatible instances are ready.
6. Keep the old generation isolated from the new socket pool until its existing sockets are drained.
7. Enable ordinary API distribution in a controlled way.
8. Keep exactly one worker owner during the transition.
9. Run smoke tests immediately after cutover.
10. Monitor error rate, socket reconnects, Redis state and SMS throughput during the agreed observation period.

Do not leave old in-memory-only nodes in the active socket pool while claiming that events are cluster-wide.

## 10. Monitoring after cutover

Watch:

- API 4xx/5xx and p95/p99 latency per instance.
- Load-balancer target health and traffic distribution.
- Socket connection errors, 400 session-unknown errors, disconnect reason and reconnect loops.
- Active sockets and transport counts per instance.
- Cross-instance test event delivery.
- Redis publisher/subscriber state and reconnects.
- Realtime degraded duration.
- SMS worker count, throughput, rate limit and credit-block state.
- Queued, processing, sent, failed and UNKNOWN SMS job counts.
- Gateway auth failures after revoke/rotate.
- Unexpected cross-cooperative event attempts.
- Drain completion and shutdown timeout counts.

## 11. Rollback

Rollback is triggered by any of:

- unauthorized room access or cross-cooperative event leakage
- gateway token/device revocation not enforced across nodes
- duplicate SMS or an unexpected increase in provider send rate
- increasing UNKNOWN/processing jobs caused by shutdown/recovery behaviour
- sustained API error increase or broken load-balancer routing
- realtime cross-node delivery not recoverable after Redis reconnect
- repeated polling session-unknown errors when polling is required

Rollback procedure:

1. Stop adding new traffic to the affected pool.
2. Disable or isolate the affected realtime pool.
3. Restore traffic to one known-good compatible backend generation or a homogeneous pool.
4. Ensure only one SMS worker owner is active.
5. Keep durable records and existing job statuses intact.
6. Do not FLUSHDB or delete keys belonging to other applications/environments.
7. If reverting to the old single-instance architecture, route all real-time clients to that one instance until adapter-compatible code is deployed again.
8. Re-run gateway revocation, SMS safety and real-time smoke tests.
9. Record the failure and update the architecture/test docs before attempting another rollout.

## 12. Final release gate

Do not declare the migration complete until all applicable rows in scale-out-test-matrix.md pass, existing Socket.IO consumers and event audiences are verified, the worker role is singular, gateway authorization is fresh across instances, mutation replay is disabled, the configured provider rate is respected under concurrency, all existing API workflows (including POS) pass through the balancer, rollback is rehearsed, and monitoring shows stable behaviour. No Android client change or rebuild is required.
