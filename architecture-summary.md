# Architecture Summary: Dairy Hub scale-out

**Status:** Draft proposal  
**Read this first:** This is the compact working outline. Detailed requirements and reasoning are in [PRD.md](./PRD.md) and [architecture.md](./architecture.md).

## Goal

Run multiple existing Dairy Hub backend API instances behind a Layer 7 load balancer while keeping authenticated real-time communication, shared cache behaviour and worker execution correct.

No business workflow, database schema, hosting provider or durable data store is being redesigned.

## Target shape

    Clients
       |
    Layer 7 Load Balancer
       | HTTP + WebSocket Upgrade
       +---------------------+
       |                     |
    API instance A        API instance B
       |                     |
       +---- Shared Redis ---+
             Socket.IO Pub/Sub
             Selective cache
             Coordination only when needed

    Single-owner SMS worker

## Proposed decisions

1. Load balancer handles HTTP routing, WebSocket upgrades, health-aware routing and graceful draining.
2. Sticky sessions are mandatory whenever Socket.IO polling is enabled.
3. Use the official Socket.IO Redis adapter for cross-instance broadcasts.
4. Use separate Redis publisher, subscriber and command/cache connections.
5. Remove process-local gateway authorization caches as an authority. Do not depend on Pub/Sub invalidation for token revocation.
6. Do not start an SMS worker on every API instance. Keep worker ownership explicit.
7. Redis is not the durable store for farmers, transactions, ledger, payouts, settlements or queued SMS jobs.
8. Redis outage degrades cross-instance real-time delivery; HTTP routes that do not require Redis should continue where possible. Clients recover missed state through the API.

## Verified current blockers

- Socket.IO currently uses its in-memory adapter.
- Socket room joining accepts a client-provided room name.
- Gateway and positive token caches are process-local.
- Application bootstrap starts the SMS worker.
- No dedicated liveness/readiness/realtime health contract was found.
- Socket.IO and Redis packages are present, but @socket.io/redis-adapter is not installed or wired.

## Frontend status

The actual Dairy Hub frontend repository is not yet verified.

The discovered jolla3/maziwa-smart candidate uses Socket.IO 4.8.3. Some clients set transports to WebSocket then polling without tryAllTransports enabled; its dashboard uses the /monitor namespace with WebSocket only. The candidate's namespace/API expectations do not match the current backend well enough to accept it as the Dairy Hub client contract.

**Do not finalize frontend transport or event compatibility until the correct frontend repository is identified.**

## Required test gate

- Two API instances receive HTTP traffic.
- WebSocket connections work through the load balancer.
- Polling affinity works if polling is enabled.
- Events emitted on A reach authorized clients on B.
- Unauthorized room joins are rejected.
- Gateway revocation is enforced across instances.
- API scaling does not multiply SMS worker throughput.
- Redis outage and recovery are observable and tested.
- Draining an instance allows safe client reconnection and state resynchronization.

## Scope boundary

Render and MongoDB infrastructure are deliberately excluded. No implementation changes are included in this documentation branch.
