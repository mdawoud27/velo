# Architecture and verified baseline

## Runtime architecture

`AppModule` composes the NestJS feature modules. Authentication and OAuth, users, organizations, teams, projects, tasks, comments, activity, notifications, billing, AI, administration, health, and static files live in separate modules. Global guards handle JWT authentication, account bans, role checks, and throttling; global interceptors and filters standardize responses and errors.

HTTP requests enter through the Express-based Nest application in [`src/main.ts`](../src/main.ts). It installs request IDs, Redis-backed sessions, Helmet, CORS, the `/api/v1` prefix, DTO validation, serialization, and Swagger. A route controller validates and forwards request data to its service. Services enforce domain and membership rules, then use Prisma to access PostgreSQL. Redis supports sessions, cache, idempotency, and BullMQ; background processors and scheduled jobs handle asynchronous work. Stripe, Groq, Cloudinary, and SMTP are called by their respective feature modules.

For example, `GET /api/v1/organizations/:orgId/teams/:teamId/projects` passes through the global guards and validation pipe to the `@Cache` interceptor on `ProjectsController.listProjects`. The interceptor keys the entry on the actor and the tenant scope, so a cached response is never shared between users or organizations. On a miss, `ProjectsService.listProjects` checks the actor's organization membership and that the team belongs to the organization, then reads the paginated project rows and count in a Prisma transaction. The production entrypoint is `dist/src/main.js`, the path emitted by the current build.

## Request path

```mermaid
flowchart LR
  Client --> Express["NestJS / Express bootstrap"]
  Express --> Middleware["Request ID, session, Helmet, CORS"]
  Middleware --> Prefix["/api/v1 route"]
  Prefix --> Guards["JWT, ban, role, throttling guards"]
  Guards --> Validation["DTO validation"]
  Validation --> Cache{"@Cache interceptor: cache:{user}:{org}:{method}:{url}"}
  Cache -->|hit| Response
  Cache -->|miss| Controller["ProjectsController.listProjects"]
  Controller --> Service["ProjectsService.listProjects"]
  Service --> Checks["Org active, actor active, org membership, team and project chain"]
  Checks --> Prisma["Prisma transaction: rows and count"]
  Prisma --> Postgres[(PostgreSQL)]
  Service --> Response["Response interceptor and exception filters"]
  Response --> Client
```

Only handlers decorated with `@Cache` consult Redis. The interceptor skips non-GET handlers, skips requests without `user.sub`, and writes the response under the tenant-scoped key together with the handler's tags.

## Tenant boundary

Organizations contain teams, teams contain projects, and projects contain tasks. Membership records associate users with organizations, teams, and projects. PostgreSQL row-level security is not configured. Tenant safety therefore depends on every service and socket room-join path applying the right checks before accessing or emitting tenant data.

```mermaid
flowchart TD
  User --> OrgMember["OrgMember membership"]
  OrgMember --> Organization
  Organization --> Team
  User --> TeamMember["TeamMember membership"]
  TeamMember --> Team
  Team --> Project
  User --> ProjectMember["ProjectMember membership"]
  ProjectMember --> Project
  Project --> Task
  Request["HTTP request: orgId, teamId, projectId, taskId, actorId"] --> Guards["Global guards: JWT, ban, role, throttle"]
  Guards --> Service["Service tenant checks"]
  Service --> Active["Organization, team, project not soft-deleted; actor not deleted or banned"]
  Active --> Member["orgMember required, then OWNER/ADMIN, team LEAD, or project member"]
  Member --> Scoped["Prisma query scoped to orgId, teamId, projectId"]
  Scoped --> PostgreSQL[(PostgreSQL, no row-level security)]
  User --> Socket["Socket room join: join:org, join:team, join:project"]
  Socket --> WsCheck["Gateway membership query on the non-deleted org, team, project chain"]
  WsCheck --> Room["Socket joins org:, team:, or project: room"]
```

### Where the tenant checks live

| Layer | Check | Code |
| --- | --- | --- |
| Services | Active organization and actor, then a required `orgMember` row before any role shortcut; `OWNER`/`ADMIN`, then team `LEAD`, then project member | `assertActorCanManageProjects`, `assertActorCanManageTasks`, `assertActorCanManageComments` |
| Services | Tenant-scoped lookup of the project (`id`, `teamId`, `deletedAt`, `team.orgId`) before the archived-state check | `getProjectOrThrow`, `assertProjectWritable` |
| Controllers | Project access verified before polling an export job | `ProjectsController.getExportStatus` |
| Billing | Required org context, current membership, active organization and user; `OWNER` for checkout and portal | `BillingService.assertOrgBillingAccess`, `BILLING_MANAGE_ROLES` |
| Cache | Key partitioned by `user.sub` and org scope; no caching without `user.sub` | `buildScopedCacheKey` |
| Socket gateway | Non-deleted org, team, and project chain plus a current `orgMember` row on room join | `assertOrgMembership`, `assertTeamMembership`, `assertProjectMembership` |

`RolesGuard` compares the path `orgId` with the token's `orgId` and checks `orgRole` from the token, so a role change takes effect through the service-level database check on the next request rather than through the token.

## Real-time room model

Socket.IO authenticates each connection with the access token at handshake: the token is read from `handshake.auth.token` or the `Authorization` header, verified, and checked against the token revocation cut-off. A socket that fails the check is rejected before any handler runs.

A connection joins its personal `user:{userId}` room on connect. Org, team, and project rooms are joined on request and only after the membership query above:

| Room | Joined by | Events emitted to it |
| --- | --- | --- |
| `user:{userId}` | Automatically on connect | `notification`, `force-disconnect`, `access-revoked` |
| `org:{orgId}` | `join:org` | `team:created`, `team:deleted`, `org:updated`, `org:member_added` |
| `team:{teamId}` | `join:team` | `project:created`, `project:deleted`, `team:updated`, `team:member_added`, `team:member_updated`, `team:member_removed` |
| `project:{projectId}` | `join:project` | `task:created`, `task:updated`, `task:deleted`, `comment:added`, `project:updated`, `project:member_added`, `project:member_removed`, `user:joined`, `user:left` |

`join:*` emits a `joined` acknowledgement. `leave:org`, `leave:team`, and `leave:project` only leave a room the socket is actually in, broadcast `user:left` for project rooms, and always emit a `left` acknowledgement with `{ scope, <id>, left }`. A socket that disconnects while holding project rooms broadcasts `user:left` for each of them.

The gateway runs the official `@socket.io/redis-adapter` on two dedicated Pub/Sub connections duplicated from the shared ioredis client, closed on application shutdown. Room broadcasts, remote socket lookups, and room evictions therefore reach sockets connected to any instance. Membership removal enqueues an eviction job that calls `evictFromRoom`, which uses `fetchSockets()` and so depends on the adapter to reach the socket on another instance.

## Decision: share Socket.IO rooms across instances with the Redis adapter

### Context

The API runs more than one instance behind the load balancer, and Socket.IO rooms carry board updates and notifications. `RealtimeGateway` emits to `user:{userId}`, `org:{orgId}`, `team:{teamId}`, and `project:{projectId}` rooms, and the realtime eviction job removes a user from a room after a membership change.

Before this change the gateway used the default in-process Socket.IO adapter. Room membership lived only in the memory of the instance that accepted the socket, which produced two failures:

- `server.to('project:X').emit(...)` reached only the sockets connected to the instance that handled the write. A client connected to another instance received nothing.
- `server.in('user:X').fetchSockets()` returned only local sockets, so `disconnectUser` and `evictFromRoom` could not reach a socket connected elsewhere. The eviction queue job completed while the removed member kept receiving room events.

No automated test covered cross-instance delivery, so CI could not see the gap.

### Decision

Configure the official `@socket.io/redis-adapter` on the gateway:

- `afterInit` duplicates the shared ioredis client twice and installs `createAdapter(pubClient, subClient)` on the server. Two connections are required because a subscribed Redis connection cannot run normal commands.
- Each adapter connection logs its own `error` events through the Nest logger, so a failing adapter connection is visible without crashing the process.
- `onApplicationShutdown` quits both duplicated clients, so a rolling restart does not leak Redis connections.

The change is additive. Room names, event names, membership checks, and the gateway API are unchanged; only the transport that carries a room broadcast between instances changed.

### Why this fixes the event loss

With the adapter installed, `server.to(room).emit()` publishes to a Redis Pub/Sub channel that every instance subscribes to, and each instance delivers the event to its own sockets in that room. `fetchSockets()` and `server.in(room)` are answered by every instance, so eviction and force-disconnect reach the socket wherever it is connected.

`client.rooms` is still local to the socket's own instance, which is why the leave handlers check it before calling `leave` and report what happened in the `left` acknowledgement.

### Test evidence

`src/realtime/realtime.gateway.integration.spec.ts`, added by this change, starts two gateway instances on two HTTP servers, each with its own Redis client. A Socket.IO client connects to instance B and joins `project:project-1` through `handleJoinProject`. From instance A the test then asserts:

1. `gatewayA.emitTaskCreated('project-1', ...)` is received by the client on instance B as `task:created`.
2. `ioA.in('project:project-1').fetchSockets()` contains the socket connected to instance B.
3. `gatewayA.evictFromRoom('remote-user', 'project:project-1', ...)` reaches that remote socket with `access-revoked`, and `ioA.in('project:project-1').fetchSockets()` is then empty.

| Check | Before | After |
| --- | --- | --- |
| Cross-instance room broadcast | No test; the default in-process adapter cannot deliver it | Covered and passing: the client on instance B receives the event emitted on instance A |
| Cross-instance socket lookup | No test; `fetchSockets()` saw local sockets only | Covered and passing: instance A sees the socket connected to instance B |
| Cross-instance room eviction | No test; eviction reached local sockets only | Covered and passing: the remote socket receives `access-revoked` and leaves the room |
| Realtime suites | Gateway unit spec only | 2 suites and 6 tests after the adapter change; 2 suites and 13 tests after the tenant authorization change |
| Full unit run | 74 suites and 350 tests (baseline below) | 75 suites and 351 tests after the adapter change; 75 suites and 374 tests after the tenant authorization change |
| Production cross-instance delivery rate | Not measured | Not measured |

The `unit-tests` job in [`.github/workflows/code-quality-workflow.yaml`](../.github/workflows/code-quality-workflow.yaml) runs a `redis:7-alpine` service container so this spec runs in CI. The [Code Style & Quality Checks run on `dev` at `71b8ea6`](https://github.com/mdawoud27/velo/actions/runs/52152776282) completed with all four jobs green, `Unit Tests & Coverage` included.

### Consequences

- Redis becomes a hard dependency of realtime fan-out. An instance that loses Redis keeps serving HTTP but stops receiving events published by other instances.
- Each room broadcast costs one Redis publish, and each `fetchSockets()` call is a cross-instance request that can time out.
- The adapter is configured against the single `REDIS_URL` connection. Redis Cluster and Sentinel are not configured, and the gateway passes no adapter options.
- Two additional Redis connections per instance are held for the process lifetime.

### Delivery guarantees and remaining best-effort behavior

Guaranteed, and covered by the test above: a room broadcast issued on one instance is delivered to sockets in that room on every instance connected to the same Redis.

Not guaranteed:

- **Delivery.** Room events are fire-and-forget emits with no queue, no acknowledgement, and no replay. A socket that is disconnected, reconnecting, or attached to an instance partitioned from Redis at publish time does not receive the event.
- **Ordering.** Redis Pub/Sub preserves order per publisher connection, but the gateway does not order events across instances or rooms and sends no sequence numbers.
- **Durability.** There is no event log. A missed event is recoverable only by refetching through the REST API.
- **Eviction timing.** Eviction runs through the BullMQ realtime-eviction queue with 3 attempts and exponential backoff from 2 seconds, so a removed member can keep receiving room events until the job runs.
- **Adapter failures.** Adapter connection errors are logged only; there is no retry policy beyond the ioredis defaults and no alert.
- **Production delivery rate.** Not measured.

## Decision: enforce tenant authorization in the request path, the cache, and the socket gateway

### Context

Organizations own teams, teams own projects, projects own tasks, and membership records connect users to each level. PostgreSQL row-level security is not configured, so isolation depends entirely on application checks. Before this change, four gaps were open:

1. **The role shortcut could fall through.** `assertActorCanManageProjects`, `assertActorCanManageTasks`, and `assertActorCanManageComments` read the org membership as `if (orgMembership && (role === OWNER || role === ADMIN)) return;`. A caller with no org membership did not fail there; the code continued to the team-lead and project-member fallbacks, so a caller outside the organization could pass if a lower-level membership row existed.
2. **The writable check ran before tenant resolution.** `updateProjectStatus`, `addMember`, and `removeMember` called `assertProjectWritable(prisma, projectId)` before `getProjectOrThrow(projectId, teamId, orgId)`. `assertProjectWritable` looks a project up by id alone, so a foreign project id was answered (archived or missing) before the tenant-scoped lookup ran.
3. **Billing trusted the token.** `BillingController` passed `user.orgId!` straight through. Any authenticated user carrying an `orgId` claim could open a checkout or portal session for that organization, and a token without `orgId` hit a non-null assertion instead of a denial.
4. **Cache keys were per-user but not per-tenant.** `CacheInterceptor` keyed on `cache:{userId}:{method}:{url}`. The interceptor runs before the service's membership checks, so the tenant context of a cached response was not part of its identity.

`ProjectsController.getExportStatus` also polled the export queue with only the project id and the user id, without verifying org, team, or project access.

### Decision

Tenant checks stay in the application, in the layer that owns the resource, and every entry point that can return tenant data runs the same checks.

- **Services** (`projects`, `tasks`, `comments`) require a current `orgMember` row before the role shortcut; a missing membership throws `ForbiddenException`. `OWNER` and `ADMIN` then pass, otherwise a `LEAD` team membership, otherwise an explicit project membership.
- **Tenant-scoped resolution before state checks.** `getProjectOrThrow(projectId, teamId, orgId)` runs first; `assertProjectWritable`, which resolves by id only, runs after it.
- **Billing.** `BILLING_MANAGE_ROLES = [OrgRole.OWNER]` lives in `billing.constants.ts`. `BillingService.assertOrgBillingAccess` rejects a missing org context, verifies the actor's `orgMember` row, and rejects a deleted organization, a deleted user, or a banned user. Checkout and portal require `OWNER`; subscription status requires membership only.
- **Cache.** `buildScopedCacheKey` builds `cache:{userId}:{orgScope}:{method}:{url}`, where `orgScope` is the path `orgId`, then the token's `orgId`, then `no-org`. It returns `null`, and the interceptor skips caching, when the request has no `user.sub`.
- **Socket gateway.** `assertOrgMembership`, `assertTeamMembership`, and `assertProjectMembership` query the non-deleted org, team, and project chain with a current `orgMember` row, replacing the previous `findUnique` on the membership key alone.
- **Export status.** `ProjectsController.getExportStatus` calls `projectsService.getProject(...)` before polling the job.

### Evidence

`test/authorization.e2e-spec.ts` seeds two complete tenants per case and asserts 403 or 404 for a member of Org A against Org B: team list and create, team read (including a mismatched `orgA`/`teamB` path), team update and delete, project list, project read, update, status change, `export/status`, task create, read, update and delete, and comment read and create. It also covers billing: a `MEMBER`, an `ADMIN`, an outsider, and a token without `orgId` all get 403 on checkout and portal; the outsider and the token without `orgId` get 403 on subscription status; a `MEMBER` gets 200 on subscription status.

Unit specs cover the gateway membership queries (`realtime.gateway.spec.ts`), the cache key shape (`cache.utils.spec.ts`), the interceptor's skip path (`cache.interceptor.spec.ts`), and the billing role rules (`billing.service.spec.ts`).

Results after the change: 75 suites and 374 tests passed with `pnpm exec jest --runInBand`, the two realtime suites were re-verified at 2 suites and 13 tests, and `pnpm build`, `pnpm lint:check`, and `pnpm format:check` passed. The e2e suite ran in CI because local PostgreSQL was unavailable in that environment: the [Code Style & Quality Checks run on `dev` at `71b8ea6`](https://github.com/mdawoud27/velo/actions/runs/52152776282) completed with the `E2E Tests` job green.

### Consequences

- The org membership lookup already existed in these paths; the change is that a missing membership now throws instead of falling through, so the common path costs no extra query.
- Cached responses written before the key change use the old shape and are never read again; they expire with their TTL.
- `RolesGuard` compares the path `orgId` with the token's `orgId` and checks `orgRole` from the token, so the database membership check in the service is what applies a role change immediately. A token minted before a demotion keeps its claim until the access token expires (15 minutes).

### Remaining best-effort behavior

- **Cache-before-check window.** The cache interceptor runs before the service membership check, so a cached GET can be served to a user whose membership just changed, until the relevant tag is invalidated or the TTL expires (15 to 60 seconds per handler). Team member removal invalidates the team and user tags; there is no organization-member removal endpoint that would need the same treatment.
- **Socket eviction is asynchronous.** A removed team or project member keeps the room subscription until the eviction job runs (3 attempts, exponential backoff from 2 seconds).
- **No database-level enforcement.** There is no row-level security, so a query written outside these helpers is not constrained by the database.
- **Not measured.** Production authorization error rate is not measured.

## Verification after the adapter and tenant changes

Recorded on `dev` after both changes landed:

| Check | Result |
| --- | --- |
| `pnpm exec jest --runInBand` | 75 suites and 374 tests passed |
| Realtime suites (`realtime.gateway.spec.ts`, `realtime.gateway.integration.spec.ts`) | 2 suites and 13 tests passed |
| Cross-instance room broadcast, remote socket lookup, remote eviction | Passing integration spec against Redis, [`src/realtime/realtime.gateway.integration.spec.ts`](../src/realtime/realtime.gateway.integration.spec.ts) |
| `test/authorization.e2e-spec.ts` cross-tenant matrix | Passing in the CI `E2E Tests` job; local PostgreSQL was unavailable on the author's machine |
| `pnpm build`, `pnpm lint:check`, `pnpm format:check` | Passed |
| CI `Code Style & Quality Checks` on [`dev` at `71b8ea6`](https://github.com/mdawoud27/velo/actions/runs/52152776282) | Formatting, linting, unit tests, and e2e tests all succeeded; all four jobs green |
| Production cross-instance delivery rate | Not measured |
| Production authorization error rate | Not measured |

## Production entrypoint decision

The production start command was changed to match the build output. Before the fix, `pnpm start:prod` ran `node dist/main` and failed with `Cannot find module .../dist/main`; the build emits `dist/src/main.js`. After changing the command to `node dist/src/main.js`, `pnpm build` completed successfully, `pnpm start:prod` connected to PostgreSQL and Redis and started Nest, and `curl -i --max-time 5 http://127.0.0.1:3187/health` returned `HTTP/1.1 200 OK` with Prisma and Redis reported up. This records process startup and health response, not a performance measurement.

## Local verification baseline

Recorded on 2026-12-27, before the adapter and tenant changes:

| Command or check | Result |
| --- | --- |
| `pnpm build` | Passed, exit code 0 |
| `pnpm exec jest --runInBand` | Passed, 74 suites and 350 tests |
| `pnpm test:e2e` | Blocked: 79 tests failed while the test app tried to listen (`listen EPERM`); PostgreSQL was unavailable for that run, so endpoint behavior was not established |
| Production startup and `/health` with local PostgreSQL and Redis | Passed; Nest started and health returned HTTP 200 with both dependencies up |
| Runtime performance | Not measured |

## Decision: guard queued side effects with a durable, leased claim

### Context

A BullMQ worker can run the same job twice. A retry repeats the job id, and a scheduler run that fails after its database read can enqueue a second job for the same business event. Emails and report uploads are the side effects that a repeat is visible in. The export queue already had a guard (`uploadAndNotifyOnce`), but it wrote the Redis key after the upload and after the email, and it read with `get` before writing with `setex`, so a failed email re-uploaded and re-sent, and two workers could both read null.

### Decision

Every queued side effect is claimed in the database before the effect runs. `SideEffectClaim` holds one row per side effect, keyed by the effect's identity, with the claim's state, its lease (`lockedUntil`) and its outcome in `result`.

| State | Lease | Meaning | Claimable again |
| --- | --- | --- | --- |
| `PENDING` | `now + lease` | In flight, owned by the worker that took it | Only once the lease has expired |
| `DONE` | cleared | The effect ran, or may have run; `result` holds its outcome when one exists | No |
| `RELEASED` | cleared | The effect cannot have landed | Yes, by the next attempt |

All keys for one execution are acquired in a single transaction: either the whole key set is taken or none of it is. On a conflict the rows this invocation took are released again and the row owned by the other worker is left alone, so a duplicate never leaves a claim behind for an effect that never ran. A database error rolls the transaction back, so a partial acquisition leaves nothing.

The lease is two minutes: longer than a normal upload plus email, short enough that a worker that died mid-effect does not block the key until someone notices. A failed release is therefore also recoverable: if the release write itself fails, the lease still frees the key.

Two key layers, because a retry and a re-run are different duplicates:

| Layer | Key | Closes |
| --- | --- | --- |
| Processor, every job type | `email:<jobId>`, `report:<jobId>` | The same job retried after its effect ran |
| Enqueue site, scheduler-driven work | `due-reminder:<taskId>:<dueDate>`, `subscription-expiry-warning:<orgId>:<period>`, `report:<orgId>:<period>` | A new job enqueued for an event that already happened |

The business key travels in the job payload, so a scheduler re-run builds the same key without any lookup. `period` is the run's business period (`weekly-2026-12-28`, `monthly-2026-12-01`), and `expiresAt` is the billing period for a subscription warning. A business key is used only when every identifier it needs is present: a job queued before those identifiers existed carries no `taskId`/`dueDateKey` or `orgId`, keeps the job-id claim alone, and still delivers, instead of colliding on `due-reminder:undefined:undefined` with every other legacy reminder.

The on-demand project export carries a per-request discriminator in its job id (`project-export-<projectId>-<requesterId>-<requestId>`). A new request is a new job with a new claim and re-reads the current tasks; a retry of the same job keeps the id it was queued with, so it still collapses onto the claim its first attempt took. Without the discriminator, BullMQ's 50-completed-job retention would let a later request reuse the id of an evicted job and inherit its claim and workbook.

### Preparation, dispatch and publication

The export processor tracks whether the external effect has been dispatched. A failure before dispatch, such as a database read, workbook generation, a progress update or a serialization error, releases the claims, and the retry redoes the preparation. A failure after dispatch goes through the failure classifier below.

After the upload and the email, the result is persisted on the claim before any further fallible bookkeeping. Progress reporting to 100 is non-fatal once the upload has succeeded. If the result cannot be persisted, the claim is released instead of being marked done, so a retry republishes the workbook rather than returning an empty download URL.

### Failure classification

`classifyJobFailure` in `src/queue/utils/failure-classification.ts` maps a thrown error to a retry decision and a claim decision.

| Failure | Retry | Claim |
| --- | --- | --- |
| SMTP 5xx, `EAUTH`, `EENVELOPE`, `EMESSAGE` | permanent, fails on attempt 1 | released |
| SMTP 4xx deferral | retried | released |
| Provider HTTP 4xx (Cloudinary 4xx, carried as `providerStatus`) | permanent, fails on attempt 1 | released |
| Provider HTTP 5xx | retried | kept |
| Timeout, socket closed, `ECONNRESET`, `EPIPE` | retried | kept |
| `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, host/network unreachable | retried | released |
| Unsupported job type | permanent, fails on attempt 1 | released |
| Anything unrecognised | retried | kept |

A native `fetch` failure wraps the socket error (`TypeError: fetch failed` with the real code on `error.cause`), so the cause chain is inspected, up to five levels, before an error is called unrecognised. Otherwise a connection that never opened would keep its claim and block the retry.

Permanent failures throw BullMQ's `UnrecoverableError`, which stops the job without spending the remaining attempts. A claim is released when the effect cannot have landed, so a retry performs it, and kept, marked `DONE`, when it may have landed, so a retry does not repeat it even after the lease would have expired. The conservative default for an unrecognised error is "may have landed": at most once, never twice.

### Consequences

- A duplicate that skips the effect returns the recorded result from the claim (`result`), so a polled export still has its download URL. When a duplicate skips before the winner records its result, the skipped job returns an empty `downloadUrl`.
- A report upload that succeeds and whose email then fails with a connection error re-uploads on the retry, leaving an orphaned file, because upload completion is not persisted separately from the email. The email itself is still sent at most once: the connection never opened, so the first attempt did not send it, and only the retry's claim sends it.
- A worker that dies mid-effect blocks its key until the lease expires; a retry inside the lease window skips the effect and returns no result.
- The claim table grows by one row per side effect; nothing prunes it yet.
- Realtime eviction is not covered: its intent still needs to commit with the membership delete, which is the outbox half of the issue.
