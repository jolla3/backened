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
- Do not infer the Android POS contract from an unrelated web repository. The earlier React repository inspection was the wrong repository and is withdrawn.
- Every stage has a test gate. A failed gate stops progression.

## 2. Gate 0: verify Android POS compatibility and freeze the baseline

Before implementation:

1. Identify the actual Android POS source repository and the currently deployed build/version.
2. Record the exact configured POS base URL, hostname, scheme, port and base path from the installed build/configuration.
3. Inventory every POS endpoint path, HTTP method, required header, authentication rule, request payload, response shape, status code and error envelope used by the deployed build.
4. Record the current POS-specific traffic route/load balancer and upstream mapping. The product owner states POS traffic has its own path; preserve it and do not merge it with the general HTTP pool.
5. Capture the existing installed POS build as the compatibility client for pre-cutover and post-cutover tests. No Android menu/configuration change, recompile, APK rebuild or client rollout is in scope.
6. Identify which other deployed clients, if any, use Socket.IO. Do not assume the Android POS uses it. For each real socket consumer, record endpoint/path, namespace, transport, auth, cookies/credentials, reconnection, room joins and event listeners.
7. Inventory backend Socket.IO publishers and consumers, event names, namespaces, payload shapes and room membership. Include helpers imported indirectly by services/controllers.
8. Record current backend commit and package-lock versions.
9. Record current API error rate, request latency, connected sockets, SMS sending rate, worker activity and queued/processing/unknown SMS counts.
10. Record current gateway revoke/rotate behaviour and test it on the single-instance baseline.
11. Confirm Redis server version/topology before selecting classic or sharded adapter.
12. Confirm the same JWT verification secret and token configuration will be supplied to every API instance.
13. Verify Redis credentials, ACLs, TLS and private network exposure. Do not put secrets in documentation or logs.
14. Review the commented legacy SMS configuration credential finding separately. Confirm validity with the provider and rotate if required.

**Gate:** the installed Android POS build, its endpoint map and its existing traffic route are recorded and frozen; real Socket.IO consumers are identified separately; the single-instance baseline is captured. No endpoint change or Android rebuild is allowed in this project.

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
6. If Redis is unavailable but API operation is allowed, expose API readiness separately from realtime readiness and apply the chosen socket failure policy.
7. Add stable instance identity to health and logs.
8. Add liveness, API readiness, realtime readiness and draining state.
9. Configure Express trust proxy only for the actual trusted proxy chain.
10. Add explicit graceful shutdown for Socket.IO, Redis clients and the worker role.

**Gate:** app can be started in API-only mode and worker-only mode without accidentally starting the other role. Two independent server processes can be started and stopped in automated tests.

## 5. Gate 3: secure Socket.IO before cluster fan-out

Before attaching Redis fan-out:

1. Add handshake JWT verification using the existing eight-hour user token contract.
2. Reject invalid/expired tokens.
3. Define what happens when a connected socket reaches token expiry; it must not stay authorized indefinitely.
4. Remove arbitrary client-selected join(room) handling.
5. Define cooperative-scoped rooms derived from authenticated identity and authorization rules.
6. Replace the global admin room with cooperative-aware membership.
7. Verify server-side authorization for user, admin, staff and any device-specific rooms.
8. Establish the actual event publisher/consumer contract and preserve payload compatibility.
9. Validate browser origins independently of authentication.
10. Ensure no event contains raw tokens, secrets or another cooperative's data.

**Gate:** tests prove a client cannot join another user's or cooperative's private room. Existing legitimate event consumers can still connect and receive only their authorized events.

## 6. Gate 4: integrate Redis

1. Select a compatible official Socket.IO Redis adapter release based on installed Socket.IO version and Redis topology.
2. Decide classic versus sharded adapter only after confirming Redis server version and expected scale.
3. Create separate publisher, subscriber and ordinary command/cache connections.
4. Await and track readiness/reconnection for each connection.
5. Use a unique environment/application channel prefix.
6. Configure ACLs and restrict Pub/Sub channels.
7. Attach the adapter before accepting client connections.
8. Add safe event fan-out diagnostics that do not disclose payload secrets.
9. Add the selected Redis outage policy.
10. Verify cross-instance broadcasts with one client on each instance.
11. Verify Redis recovery and subscription restoration.
12. Confirm no one expects the standard adapter to replay missed events; clients must refetch API state.

**Gate:** a two-instance test proves cluster broadcasts work, fail visibly during Redis outage and resume after recovery.

## 7. Gate 5: gateway cache and authorization correction

Perform this before exposing multiple API instances to gateway traffic.

- Remove or neutralize process-local positive token authorization caching.
- Do not copy the current gateway token cache key into Redis because it contains the raw bearer token.
- Re-check gateway/device status from the authoritative source or use a design with a proven immediate revocation guarantee.
- If non-security gateway metadata remains cached, define safe DTO fields, TTL and every invalidation mutation.
- Test warmed-cache scenarios: authenticate on B, revoke device on A, then authenticate on B; authenticate on B, rotate token on A, then test old and new tokens on B.
- Test gateway state changes including pending, revoked and needs_update.
- Test device approval/revocation and provisioning transitions.
- Verify audit IP correctness behind the load balancer.

**Gate:** no stale positive authorization on any instance after revocation or token rotation under the agreed policy.

## 8. Gate 6: HTTP load balancer preparation

- Configure the load balancer only for the traffic pool it is intended to serve.
- Preserve the current public hostname/base URL, TLS identity, port, path mapping and all existing POS endpoint paths.
- Preserve methods, required headers, authentication behaviour, request/response shapes and status/error semantics.
- Do not redirect Android POS clients to a new hostname or route.
- Change only internal upstream selection and health-based target membership.
- Keep the separately handled POS traffic route and its current upstream mapping unchanged. Do not merge POS traffic into the general HTTP pool.
- Configure health checks and draining so new HTTP requests stop going to unhealthy/draining instances.
- Configure trusted forwarded headers and Express proxy trust only for the actual known proxy chain.
- Select the balancing algorithm from the observed workload of this HTTP pool.
- Apply WebSocket upgrade, heartbeat timeout and polling-affinity settings only if the actual socket route is verified to traverse this same pool. Otherwise leave its existing route alone.
- Do not add Android headers, cookies, endpoint changes or transport requirements.

**Gate:** two-instance HTTP distribution and target health/draining pass; the original Android POS build works unchanged through its existing route; no public endpoint or POS traffic-path changes have occurred.

## 9. Gate 7: controlled live cutover

The old in-memory adapter does not participate in Redis Pub/Sub. A mixed old/new pool is not a fully functioning cluster.

Recommended cutover:

1. Have all new API instances running the same application release and adapter configuration in an isolated pool.
2. Verify health, security and two-instance delivery before routing real traffic.
3. Prepare a planned realtime reconnect window or drain existing old-generation sockets while the HTTP API remains available.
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

Do not declare the migration complete until all rows in scale-out-test-matrix.md pass, the deployed Android POS build and endpoint contract are verified and actual socket consumers are verified where applicable, the worker role is singular, rollback has been rehearsed, and monitoring shows stable behaviour. No release is justified by a successful health check alone.
