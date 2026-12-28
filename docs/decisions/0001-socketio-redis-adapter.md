# 0001 - Share Socket.IO rooms across instances with the Redis adapter

- Status: accepted
- Date: 2026-12-27
- Pull request: [#337](https://github.com/mdawoud27/velo/pull/337), merged into `dev` as `954beba`
- Code: [`src/realtime/realtime.gateway.ts`](../../src/realtime/realtime.gateway.ts)

## Context

The API runs more than one instance behind the load balancer, and Socket.IO rooms carry board updates and notifications. `RealtimeGateway` emits to `user:{userId}`, `org:{orgId}`, `team:{teamId}`, and `project:{projectId}` rooms, and the realtime eviction job removes a user from a room after a membership change.

Before this change the gateway used the default in-process Socket.IO adapter. Room membership lived only in the memory of the instance that accepted the socket, which produced two failures:

- `server.to('project:X').emit(...)` reached only the sockets connected to the instance that handled the write. A client connected to another instance received nothing.
- `server.in('user:X').fetchSockets()` returned only local sockets, so `disconnectUser` and `evictFromRoom` could not reach a socket connected elsewhere. The eviction queue job completed while the removed member kept receiving room events.

No automated test covered cross-instance delivery, so CI could not see the gap.

## Decision

Configure the official `@socket.io/redis-adapter` on the gateway:

- `afterInit` duplicates the shared ioredis client twice and installs `createAdapter(pubClient, subClient)` on the server. Two connections are required because a subscribed Redis connection cannot run normal commands.
- Each adapter connection logs its own `error` events through the Nest logger, so a failing adapter connection is visible without crashing the process.
- `onApplicationShutdown` quits both duplicated clients, so a rolling restart does not leak Redis connections.

The change is additive. Room names, event names, membership checks, and the gateway API are unchanged; only the transport that carries a room broadcast between instances changed.

## Why this fixes the event loss

With the adapter installed, `server.to(room).emit()` publishes to a Redis Pub/Sub channel that every instance subscribes to, and each instance delivers the event to its own sockets in that room. `fetchSockets()` and `server.in(room)` are answered by every instance, so eviction and force-disconnect reach the socket wherever it is connected.

`client.rooms` is still local to the socket's own instance, which is why the leave handlers check it before calling `leave` and report what happened in the `left` acknowledgement.

## Test evidence

`src/realtime/realtime.gateway.integration.spec.ts`, added by this change, starts two gateway instances on two HTTP servers, each with its own Redis client. A Socket.IO client connects to instance B and joins `project:project-1` through `handleJoinProject`. From instance A the test then asserts:

1. `gatewayA.emitTaskCreated('project-1', ...)` is received by the client on instance B as `task:created`.
2. `ioA.in('project:project-1').fetchSockets()` contains the socket connected to instance B.
3. `gatewayA.evictFromRoom('remote-user', 'project:project-1', ...)` reaches that remote socket with `access-revoked`, and `ioA.in('project:project-1').fetchSockets()` is then empty.

| Check | Before | After |
| --- | --- | --- |
| Cross-instance room broadcast | No test; the default in-process adapter cannot deliver it | Covered and passing: the client on instance B receives the event emitted on instance A |
| Cross-instance socket lookup | No test; `fetchSockets()` saw local sockets only | Covered and passing: instance A sees the socket connected to instance B |
| Cross-instance room eviction | No test; eviction reached local sockets only | Covered and passing: the remote socket receives `access-revoked` and leaves the room |
| Realtime suites | Gateway unit spec only | 2 suites and 6 tests at PR #337; 2 suites and 13 tests after PR #338 |
| Full unit run | 74 suites and 350 tests (baseline below) | 75 suites and 351 tests at PR #337; 75 suites and 374 tests at PR #338 |
| Production cross-instance delivery rate | Not measured | Not measured |

The `unit-tests` job in [`.github/workflows/code-quality-workflow.yaml`](../../.github/workflows/code-quality-workflow.yaml) runs a `redis:7-alpine` service container so this spec runs in CI. The [Code Style & Quality Checks run on `dev` at `71b8ea6`](https://github.com/mdawoud27/velo/actions/runs/52152776282) completed with all four jobs green, `Unit Tests & Coverage` included.

## Consequences

- Redis becomes a hard dependency of realtime fan-out. An instance that loses Redis keeps serving HTTP but stops receiving events published by other instances.
- Each room broadcast costs one Redis publish, and each `fetchSockets()` call is a cross-instance request that can time out.
- The adapter is configured against the single `REDIS_URL` connection. Redis Cluster and Sentinel are not configured, and the gateway passes no adapter options.
- Two additional Redis connections per instance are held for the process lifetime.

## Delivery guarantees and remaining best-effort behavior

Guaranteed, and covered by the test above: a room broadcast issued on one instance is delivered to sockets in that room on every instance connected to the same Redis.

Not guaranteed:

- **Delivery.** Room events are fire-and-forget emits with no queue, no acknowledgement, and no replay. A socket that is disconnected, reconnecting, or attached to an instance partitioned from Redis at publish time does not receive the event.
- **Ordering.** Redis Pub/Sub preserves order per publisher connection, but the gateway does not order events across instances or rooms and sends no sequence numbers.
- **Durability.** There is no event log. A missed event is recoverable only by refetching through the REST API.
- **Eviction timing.** Eviction runs through the BullMQ realtime-eviction queue with 3 attempts and exponential backoff from 2 seconds, so a removed member can keep receiving room events until the job runs.
- **Adapter failures.** Adapter connection errors are logged only; there is no retry policy beyond the ioredis defaults and no alert.
- **Production delivery rate.** Not measured.
