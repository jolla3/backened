# Dairy Hub scale-out test matrix

**Purpose:** regression and failure testing before multi-instance production traffic.  
**Required topology:** two independent backend processes (A and B), one shared Redis service, one test load balancer/reverse proxy, isolated test data and a unique Redis channel prefix.

Tests must use real separate processes. Do not simulate two instances by requiring the same app module twice in one Node process, because the current backend has module-level Socket.IO and worker singletons.

## A. Baseline and compatibility

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| BASE-01 | Existing API baseline | Run current branch with one API process and execute existing API smoke/regression suite | Existing responses and business behaviour remain unchanged |
| BASE-02 | Existing user JWT | Use valid, expired and invalid user tokens | Existing eight-hour expiry and signature validation are preserved |
| BASE-03 | Gateway auth baseline | Authenticate valid/invalid gateway token with X-Gateway-Id | Existing intended gateway auth contract is recorded |
| BASE-04 | Worker safety baseline | Run worker against queued, failed, low-credit and UNKNOWN jobs | Existing classification and no-duplicate rules are preserved |
| BASE-05 | Android POS API compatibility | Replay captured existing Android-facing login/session, farmer-search, milk-collection and sync requests against A, B and through the load balancer. Use the existing paths, methods, auth, headers and payloads; compare response envelopes, status/error semantics and idempotency behaviour. Do not edit or build the Android app. | The Android-visible API contract and workflows are unchanged. Internal upstream selection may vary; no new client requirement is introduced. |
| BASE-06 | Administrator POS surface | Exercise the browser administrator POS monitoring page and its actual admin APIs for summaries/charts, device list/detail/lifecycle and order/transaction visibility. Verify the actual route-to-consumer map and role/cooperative authorization. | Admin-side POS functionality remains in scope and may use corrected/extended admin APIs. It is not confused with Android endpoints, and admin reads cannot cross cooperative boundaries. |
| BASE-07 | Existing Socket.IO consumer contract | Inspect verified existing Socket.IO client(s) and exercise namespace/transport/event contract | Existing client contract is documented; no client-specific route or transport change is introduced |
| BASE-08 | Package worker command | Execute declared worker command in isolated environment | Entry point exists, starts only worker role and shuts down correctly |

## B. Load balancer and transport

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| LB-01 | HTTP distribution | Send repeated API requests through the LB to two ready instances | Both instances receive requests |
| LB-02 | Instance identity | Return non-sensitive instance identity in health/diagnostic endpoint | Request routing can be observed without leaking infrastructure secrets |
| LB-03 | Unhealthy target | Make A fail readiness while B stays ready | New traffic stops reaching A |
| LB-04 | Recovery | Restore A readiness | A returns to pool only after ready |
| LB-05 | WebSocket upgrade | Only if the verified socket route traverses this LB: connect and inspect upgraded connection | Existing upgrade succeeds and remains open; otherwise the existing socket route stays unchanged |
| LB-06 | Heartbeat timeout | Keep socket idle longer than ordinary HTTP timeout but within configured Socket.IO heartbeat contract | LB does not close healthy socket prematurely |
| LB-07 | Polling affinity | Only for a verified polling consumer using this LB: connect by polling and issue multiple requests for the same session | All polling requests reach session-owning instance |
| LB-08 | Missing affinity negative test | Only for a verified polling consumer using this LB: disable affinity in isolated test | Session-unknown failure is reproduced and confirms why affinity is required |
| LB-09 | Affinity cookie | Only if the browser socket consumer and LB affinity mechanism use cookies: test cookie scope, SameSite, Secure and credentials | Session affinity remains reliable without changing the browser client contract |
| LB-10 | WebSocket-only limitation | Only for a verified WebSocket-only consumer: block WebSocket in test network | Client displays/reports failure as expected; no undocumented polling fallback is assumed |
| LB-11 | Forwarded IP | Send request through known LB and compare audit IP to source test client | req.ip and audit IP reflect intended client source |
| LB-12 | Forged forwarded header | Attempt direct or untrusted forwarded-header spoofing | Untrusted client cannot choose trusted source IP/protocol |
| LB-13 | Drain | Mark A draining while B stays healthy | LB stops assigning new work to A |
| LB-14 | Long-lived socket drain | Only if sockets are verified to traverse this LB: drain A with connected clients | Client reconnection/state resync follows documented server disconnect policy |
| LB-15 | Android public endpoint preservation | Compare the Android-configured API hostname, TLS, base URL and every Android-consumed route before and after the LB change | No Android-visible URL, path, method, auth, header, payload, response or status/error change |
| LB-16 | Shared backend entrypoint | Review host/route rules and send verified Android and browser-admin requests through the stable public API host | One stable public API host routes to A/B. Admin browser APIs may evolve with the browser release; Android routes and contracts remain protected. No separate Android API service is introduced |
| LB-17 | Ambiguous mutation response | API A commits a write but the response is dropped before the client receives it | The LB does not replay the POST/PUT/PATCH/DELETE to API B; existing application idempotency behavior remains unchanged |

## C. Socket authentication, rooms and event contracts

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| WS-01 | Missing token | Connect without handshake token | Connection rejected |
| WS-02 | Invalid token | Connect with bad signature | Connection rejected |
| WS-03 | Expired token | Connect with expired JWT | Connection rejected |
| WS-04 | Token expiry while connected | Use a short-expiry test JWT and keep the socket connected through `exp` | Socket is disconnected at expiry; no refresh-token or Redis-session behavior is introduced |
| WS-05 | Valid user | Connect with valid user JWT | Server stores verified identity in socket.data |
| WS-06 | Arbitrary room join | Client attempts join('admin') and other arbitrary room names | Server does not honour client-selected privileged room |
| WS-07 | Cooperative isolation | Users from two cooperatives attempt cross-room access | User receives only authorized cooperative events |
| WS-08 | Role isolation | Regular user attempts admin/staff room | Access denied |
| WS-09 | User private room | User attempts another user's room | Access denied |
| WS-10 | Event compatibility | Run flows from each verified deployed Socket.IO consumer against new backend | Existing event names/payloads expected by those actual consumers remain compatible |
| WS-11 | Global admin room removal | Attempt to subscribe to legacy global admin room | No unauthenticated or cross-cooperative access |
| WS-12 | No sensitive payload | Inspect emitted event payloads | No bearer token, password, Redis URL or secret included |
| WS-13 | Publisher audit | Trigger every real backend event publisher | Each emitter uses authorized room and expected payload |
| WS-14 | CORS/origin | Connect the verified browser socket consumer from allowed and disallowed origins | Only approved browser origins are accepted; no Android client transport test is in scope |

## D. Cross-instance Redis adapter

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| RED-01 | A-to-B broadcast | Client connects to B; event emitted on A to authorized room | Client on B receives one event |
| RED-02 | B-to-A broadcast | Client connects to A; event emitted on B | Client on A receives one event |
| RED-03 | Local delivery | Client and emitter use same instance | Local event still works |
| RED-04 | Room scoping | A emits to cooperative X room while Y client is on B | Y receives nothing |
| RED-05 | Server management | Exercise only required cross-server socket operations | Adapter routes supported operation across nodes |
| RED-06 | Publisher unavailable | Disconnect publisher on A | Realtime readiness degrades; no false healthy status |
| RED-07 | Subscriber unavailable | Disconnect subscriber on B | Cross-node delivery failure is detected |
| RED-08 | Redis full outage | Stop Redis while both API nodes run | HTTP routes independent of Redis stay available; cross-node realtime is explicitly degraded |
| RED-09 | Local-only behaviour | While Redis unavailable, emit local event | Local delivery is understood and not mistaken for cluster delivery |
| RED-10 | Reconnect | Restore Redis | Publisher/subscriber readiness recovers and cross-instance events resume |
| RED-11 | Missed message | Publish while B is disconnected | Message is not assumed replayed; client refetch reconciles state |
| RED-12 | Redis restart | Restart Redis under connected API nodes | Recovery occurs without silent adapter misreporting |
| RED-13 | Channel prefix | Run staging and test prefixes against same Redis test service | No cross-environment event delivery |
| RED-14 | ACL denial | Use client without required Pub/Sub permissions | Connection fails visibly; no fallback to insecure open Redis |
| RED-15 | Redis secret hygiene | Inspect adapter configuration and logs | No raw tokens, passwords or Redis URLs exposed; no generic shared-cache keys are introduced |
| RED-16 | Adapter compatibility | Validate lockfile peer dependencies and runtime Socket.IO version | Adapter and server versions compatible |
| RED-17 | Connection-state recovery | Attempt recovery feature with standard adapter | System does not claim unsupported recovery |

## E. Gateway auth and cache invalidation

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| GW-01 | Warm cache on B | Authenticate gateway on B to populate both local caches | Cache state recorded |
| GW-02 | Revoke on A | Revoke device/gateway on A; immediately authenticate on B | B rejects old gateway credentials |
| GW-03 | Rotate on A | Warm old token on B, rotate token on A, use old token on B | Old token rejected under immediate-revocation policy |
| GW-04 | New token | Complete rotation and authenticate using new token on B | New token accepted only when lifecycle permits |
| GW-05 | Device approval | Approve device through A and read/authenticate through B | B sees correct approved state |
| GW-06 | Gateway status | Change status through heartbeat/provision lifecycle on A | B does not rely on stale security-sensitive metadata |
| GW-07 | needs_update | Set gateway to needs_update | Every node enforces existing denial rule |
| GW-08 | Revoked device | Mark device revoked and invalidate gateway | Every node rejects device |
| GW-09 | No shared gateway cache | Inspect Redis adapter configuration/keys | No gateway token, authorization result or metadata cache is introduced in Redis |
| GW-10 | Redis outage during revoke | Redis unavailable when gateway is revoked | Gateway authorization still checks authoritative state and does not fail open |
| GW-11 | Stale local document | Warm local gateway document, revoke/change state through A, authenticate through B | Security-sensitive state is not accepted from stale process-local cache |
| GW-12 | Audit IP | Rotate token through the general LB | Recorded IP is the intended client IP, not a forged header or proxy address |

## F. SMS worker and recovery safety

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| SMS-01 | Two API processes | Start A and B in API-only role | Neither starts a worker |
| SMS-02 | Single worker owner | Start designated worker role | Exactly one worker process is active |
| SMS-03 | Worker count alarm | Accidentally start second worker in isolated test | Operational alert detects more than one active worker; desired worker replica count is one |
| SMS-04 | Global sending rate | Process queued jobs under configured rate | Total provider rate does not multiply with API replica count |
| SMS-05 | Credit block | Cause provider insufficient-credit result | Worker enters existing credit-block/cooldown behaviour |
| SMS-06 | Credit block recovery | Exercise current probe/recovery behaviour | Existing block semantics preserved |
| SMS-07 | Atomic job claim | Run concurrent claimers against same queued job | A job is claimed by only one worker |
| SMS-08 | Low-credit recovery | Run recovery from designated owner | Only eligible failed jobs without provider message ID are requeued |
| SMS-09 | Concurrent low-credit recovery | Trigger recovery twice concurrently | Same records are not duplicated or moved incorrectly |
| SMS-10 | UNKNOWN safety | Simulate provider acceptance followed by worker interruption | Job remains UNKNOWN; it is not automatically resent |
| SMS-11 | Stuck processing sweep | Run recoverStuckJobs from worker poll lifecycle | Old processing jobs become UNKNOWN per current rule |
| SMS-12 | No unknown retry | Restart worker with UNKNOWN jobs present | UNKNOWN jobs remain outside normal queued claim |
| SMS-13 | In-flight graceful stop | Stop worker during provider request | Worker waits within deadline or preserves uncertain result as UNKNOWN |
| SMS-14 | Worker restart | Restart after completed/uncertain provider response | No duplicate SMS from restart |
| SMS-15 | Worker script | Run declared worker script | It resolves to a real worker-only entry point |
| SMS-16 | Legacy queue audit | Confirm whether utils/sms/SmsQueue.js has production import paths | No assumption that old queue is active or safe for multi-process use |
| SMS-17 | Recovery scheduler | Ensure disabled jobRecovery cron stays disabled unless explicit owner is configured | No accidental cron per API replica |
| SMS-18 | Startup recovery scope | Start multiple API processes | API processes do not each perform SMS low-credit recovery |

| SMS-19 | Concurrent provider rate limit | Run a full worker batch at configured concurrency while measuring provider send start times | Configured per-second provider rate is never exceeded; concurrent tasks cannot share the same token wait and burst sends |

## G. API lifecycle, health and shutdown

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| LIFE-01 | Module import | Import app module from tests | Does not unexpectedly open listeners/start worker |
| LIFE-02 | API-only startup | Start API role | Starts API, not worker |
| LIFE-03 | Worker-only startup | Start worker role | Starts worker, not API listener |
| LIFE-04 | Redis startup failure | Start with unavailable Redis | API and realtime readiness follow documented policy |
| LIFE-05 | Health live | Probe liveness | Reports process state only |
| LIFE-06 | Health ready | Probe API readiness | Reports ability to serve normal API work |
| LIFE-07 | Health realtime | Disconnect Redis publisher/subscriber | Reports realtime degraded independently; API readiness remains healthy where API routes do not depend on Redis |
| LIFE-08 | Draining state | Mark instance draining | Readiness fails before close begins |
| LIFE-09 | Socket.IO close | Shut down node with live WebSocket clients | Clients are explicitly disconnected and reconnect path is verified |
| LIFE-10 | Redis close | Shut down node | All Redis clients close cleanly |
| LIFE-11 | Worker drain | Shut down worker with active batch | Active job reaches known result or safe UNKNOWN |
| LIFE-12 | Double signal | Deliver SIGTERM then SIGINT | Shutdown handler runs once and avoids duplicate close races |
| LIFE-13 | HTTP drain | Shut down with in-flight API write | Write finishes or explicit safe timeout handling occurs |
| LIFE-14 | Instance restart | Restart A while B remains healthy | B serves API and realtime; clients recover through API |

## H. Business regression and data integrity

| ID | Scenario | Procedure | Expected result |
|---|---|---|---|
| BIZ-01 | Farmer workflow | Exercise existing farmer API operations through both nodes | Same domain results |
| BIZ-02 | Milk transaction | Submit transaction and read through other node | Durable data visible; no altered calculations |
| BIZ-03 | Ledger/balance | Perform existing ledger-affecting workflow | Authoritative balance and ledger behaviour unchanged |
| BIZ-04 | Settlement | Execute existing settlement test cases | Existing settlement invariants unchanged |
| BIZ-05 | Inventory | Execute existing inventory workflow | Existing business result unchanged |
| BIZ-06 | Notification enqueue | Enqueue SMS through A and inspect through B | Durable job visible once |
| BIZ-07 | Event-after-write | Force durable write failure | No success event is emitted for failed write |
| BIZ-08 | No Redis authority | Stop Redis and read authoritative business state through API | No business record depends on a Redis cache hit |

## I. Release sign-off

The release owner records each test ID as PASS/FAIL/BLOCKED with test commit, environment, instance revisions, Redis version and logs/metrics reference. No test is marked PASS based only on a health endpoint.

Production approval requires:

- all security, gateway, worker, Redis and lifecycle tests passing
- Android POS client source, configured API URL and installed build remain untouched; captured Android API flows pass through the load balancer unchanged and no Android build is required
- administrator POS monitoring, device management and order/transaction views are tested separately as browser/admin functionality
- verified browser socket consumers and publisher audiences are covered
- no duplicate SMS or stale gateway authorization
- no cross-cooperative event leakage
- Redis reconnect demonstrated
- rollback rehearsed
- no unexplained increase in API errors or SMS UNKNOWN jobs
