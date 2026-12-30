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

The gateway runs the official `@socket.io/redis-adapter` on two dedicated Pub/Sub connections duplicated from the shared ioredis client, closed on application shutdown. Room broadcasts, remote socket lookups, and room evictions therefore reach sockets connected to any instance. Membership removal writes an eviction row in the same transaction as the membership delete, and a relay enqueues it; the job calls `evictFromRoom`, which uses `fetchSockets()` and so depends on the adapter to reach the socket on another instance. The outbox and its relay are described in [their own decision](#decision-write-the-eviction-intent-with-the-membership-delete-and-relay-it).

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

Guaranteed, and covered by the outbox tests: an eviction that a membership delete records is not lost to a Redis failure at the moment of the delete, and two relay passes cannot enqueue the same row. A row whose enqueue fails stays pending and is retried by the next pass.

Not guaranteed:

- **Delivery.** Room events are fire-and-forget emits with no queue, no acknowledgement, and no replay. A socket that is disconnected, reconnecting, or attached to an instance partitioned from Redis at publish time does not receive the event.
- **Ordering.** Redis Pub/Sub preserves order per publisher connection, but the gateway does not order events across instances or rooms and sends no sequence numbers.
- **Durability.** There is no event log. A missed event is recoverable only by refetching through the REST API.
- **Eviction timing.** The intent is durable from the commit, but the eviction itself still takes time: a relay pass runs every minute, and the job has 3 attempts with exponential backoff from 2 seconds, so a removed member can keep receiving room events until the row is relayed and the job runs.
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

Runtime performance was measured later, on 2026-12-30: [`load-baseline.md`](./load-baseline.md) records the load profile's two runs, and [`milestone-4-decisions.md`](./milestone-4-decisions.md) records the query and export measurements with the decisions they supported. Production numbers of any kind are still not measured.

## Decision: guard queued side effects with a durable, leased claim

### Context

A BullMQ worker can run the same job twice. A retry repeats the job id, and a scheduler run that fails after its database read can enqueue a second job for the same business event. Emails and report uploads are the side effects that a repeat is visible in. The export queue already had a guard (`uploadAndNotifyOnce`), but it wrote the Redis key after the upload and after the email, and it read with `get` before writing with `setex`, so a failed email re-uploaded and re-sent, and two workers could both read null.

### Decision

Every queued side effect is claimed in the database before the effect runs. `SideEffectClaim` holds one row per side effect, keyed by the effect's identity, with the claim's state, its lease (`lockedUntil`) and its outcome in `result`.

| State | Lease | Meaning | Claimable again |
| --- | --- | --- | --- |
| `PENDING` | `now + lease` | In flight, owned by the worker that took it | Only once the lease has expired, and only when nothing was dispatched |
| `DONE` | cleared | The effect ran; `result` holds its outcome when one exists | No |
| `RELEASED` | cleared | The effect cannot have landed | Yes, by the next attempt |
| `UNCERTAIN` | cleared | The effect may have landed and nothing records whether it did | No, never |

All keys for one execution are acquired in a single transaction: either the whole key set is taken or none of it is. On a conflict the rows this invocation took are released again and the row owned by the other worker is left alone, so a duplicate never leaves a claim behind for an effect that never ran. A database error rolls the transaction back, so a partial acquisition leaves nothing.

The lease is two minutes: longer than a normal upload plus email, short enough that a worker that died mid-effect does not block the key until someone notices. A failed release is therefore also recoverable: if the release write itself fails, the lease still frees the key.

A lease alone cannot separate a worker that died before the provider call from one that died after it. `markDispatched` writes a dispatch marker in its own update immediately before the provider call, and an expired claim that carries the marker is never taken over: it becomes `UNCERTAIN` and the job stops. That is the boundary the system can defend, because a call already in flight cannot be checked, only guessed at.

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

In that table, "kept" means the row is left `UNCERTAIN`, not marked done: the claim stops a repeat but the outcome stays unknown, so nothing reports the effect as complete.

A native `fetch` failure wraps the socket error (`TypeError: fetch failed` with the real code on `error.cause`), so the cause chain is inspected, up to five levels, before an error is called unrecognised. Otherwise a connection that never opened would keep its claim and block the retry.

Permanent failures throw BullMQ's `UnrecoverableError`, which stops the job without spending the remaining attempts. A claim is released when the effect cannot have landed, so a retry performs it, and moved to `UNCERTAIN` when it may have landed, so no retry repeats it and an export poll reports the attempt as failed instead of handing out an empty download link. The conservative default for an unrecognised error is "may have landed": at most once, never twice.

### Status polling after queue retention

A completed export job leaves the queue after `EXPORT_JOB_OPTIONS.removeOnComplete` (50 jobs; 20 for failed ones). Before this change the status endpoint read the job and nothing else, so once retention dropped the entry the download link was gone even though the workbook was still on Cloudinary. The claim now records the request it belongs to (`projectId`, `requesterId`) when it is taken, and the result stored on the claim carries the same context, so the endpoint can answer a poll for a job the queue no longer holds.

`ProjectsController.getExportStatus` verifies project access before it asks the queue, and `ExportQueueService.getJobStatus` answers from whichever record still exists:

| Queue state | Answer |
| --- | --- |
| Job still retained | The payload must match the requested project (404) and the requester (403); a claim in `UNCERTAIN` outranks the queue state and is reported as failed; otherwise the queue state, with the download URL only once the job is completed |
| Job dropped, claim `DONE` | Completed at 100% with the URL, filename and row count stored on the claim, after the same project and requester checks against the stored context |
| Job dropped, claim `UNCERTAIN` | Failed with the claim's reason, after the same checks; a claim that recorded no identity is reported as missing instead of answered |
| Job dropped, no claim, or a claim that is not `DONE` | 404, the answer the endpoint gave before |

A claim taken before the identity columns existed carries no project or requester, so a poll for it is a 404 rather than an answer: the row cannot be tied to a caller.

### Consequences

- A duplicate that skips the effect returns the recorded result from the claim (`result`), so a polled export still has its download URL. When a duplicate skips before the winner records its result, the skipped job returns an empty `downloadUrl`.
- A report upload that succeeds and whose email then fails with a connection error re-uploads on the retry, leaving an orphaned file, because upload completion is not persisted separately from the email. The email itself is still sent at most once: the connection never opened, so the first attempt did not send it, and only the retry's claim sends it.
- A worker that dies mid-effect blocks its key until the lease expires; a retry inside the lease window skips the effect and returns no result.
- The claim table grows by one row per side effect; nothing prunes it yet.
- An `UNCERTAIN` export row is terminal: the poll reports the job as failed and nothing re-uploads, so the workbook may exist on Cloudinary with no link pointing at it.
- A poll for a job the queue has dropped is answered only from the claim, so a claim taken before the request identity was recorded answers 404 instead of a link.

### Test evidence

`test/side-effect-claims.e2e-spec.ts` runs the processors against a real PostgreSQL, with the job objects passed in directly rather than taken from a queue. Each row below names the case that holds the guarantee.

| Check | Before | After |
| --- | --- | --- |
| The effect ran, then the processor failed and the job was re-run | `uploadAndNotifyOnce` wrote its Redis key after the upload and after the email, so the re-run uploaded and sent again; no test | "uploads and emails once when the email fails after the upload and the job is re-run", "sends the same email job once when the send succeeded and the processor then threw" |
| Two workers running the same scheduled report | A `get` followed by a `setex`, so both workers could read null; no test | "uploads and emails once when two workers run the same scheduled report concurrently" |
| A connection error wrapped in `TypeError: fetch failed` | The cause chain was not inspected, so a connection that never opened looked like an unrecognised failure | "classifies a connection error nested in a fetch failure and releases the claim" |
| A failure after the provider call was dispatched | Not separated from a failure before it | "does not re-upload after an uncertain failure, and reports the job as failed", "never repeats an effect whose dispatch marker survived a worker that died" |
| A stale worker completing or releasing a claim another worker took over | n/a, there was no ownership token | "changes nothing when a stale token completes a claim another worker took over", "changes nothing when a stale token releases a claim another worker took over" |
| A job queued before the business keys existed | n/a | "delivers a legacy payload that carries no business identifiers" |
| A new export request after the previous job was evicted | The deterministic job id inherited the previous claim and workbook | "builds a fresh workbook for a new export request after the previous job was evicted" |
| An acquisition that fails partway | n/a | "leaves no claim behind when an acquisition fails partway" |

The suite was not re-run while this note was written; each row is read from the spec that asserts it. CI runs the unit and e2e jobs on every push to `dev` and on every pull request against `dev` and `main`.

## Decision: write the eviction intent with the membership delete and relay it

### Context

Removing a member from a team or a project deleted the membership row and then enqueued a realtime eviction with `void ... .catch(log)`. The delete had already committed, so a Redis failure at that moment left the removed member subscribed to `team:{teamId}` or `project:{projectId}` and still receiving events, which is a security consequence rather than a lost notification. The enqueue was also the only record of the intent: nothing else knew an eviction was owed. No test covered that failure, so CI could not see it.

### Decision

The intent is a row. `EvictionOutbox` holds the job type, its payload, a status (`PENDING`, `CLAIMED`, `SENT`), an attempt count, the last error, and the claim and send timestamps. `TeamsService.removeMember` and `ProjectsService.removeMember` write it inside the same `$transaction` as the membership delete, so the delete and the intent commit together or not at all.

Delivery is a relay:

- After the commit the service calls `kick()`, which runs one pass immediately, so an eviction normally happens at once. It is fire-and-forget: the removal does not wait for it.
- `RealtimeEvictionRelayScheduler` runs `drain()` every minute for the rows the immediate pass could not send, which is a Redis outage or a process that died between the commit and the enqueue.
- A pass takes up to 50 rows, oldest first, and claims each one with a conditional `updateMany` before enqueuing, so the immediate pass, the scheduled pass, and a second host cannot enqueue the same row twice. A claim older than 60 seconds is takeable again, so a relay that dies holding a row does not hide it.
- A successful enqueue marks the row `SENT`. A failed one returns it to `PENDING` with the error recorded, and the next pass retries it. If even that write fails, the claim lease frees the row.
- A row whose type has no handler is not dropped and does not stop the pass: the error is recorded on the row and the row stays pending, so it is retried on every pass with the failure visible in `lastError`.

The relay needs no cron lock: the claim is the guard, and it is per row rather than per pass.

```mermaid
flowchart LR
  Remove["removeMember: membership delete"] --> Tx["Prisma transaction"]
  Tx --> Row[("EvictionOutbox row: PENDING")]
  Row --> Commit["commit"]
  Commit --> Kick["kick(): immediate pass"]
  Kick --> Claim{"conditional claim"}
  Cron["relay cron, every minute"] --> Claim
  Claim -->|taken| Enqueue["enqueue evict-from-room"]
  Claim -->|held by another pass| Skip["skip this row"]
  Enqueue -->|accepted| Sent["SENT"]
  Enqueue -->|rejected| Pending["back to PENDING with lastError"]
  Pending --> Cron
  Sent --> Job["eviction job calls evictFromRoom"]
```

### Test evidence

| Check | Before | After |
| --- | --- | --- |
| A membership delete whose enqueue fails | The intent existed only as a rejected promise, and the removed member stayed subscribed; no test | `src/queue/services/eviction-outbox.service.spec.ts`: "writes the intent through the caller transaction client", "leaves the row pending when the enqueue fails, so the next pass retries it" |
| Two passes reaching the same row | n/a, there was one fire-and-forget enqueue | "does not enqueue a row another relay claimed first" |
| A relay that dies holding a row | n/a | "picks up a claim whose relay died before enqueuing it" |
| A pass that throws | n/a | `src/queue/schedulers/realtime-eviction-relay.scheduler.spec.ts`: "swallows a failed pass so the next cron fire still runs", "drains the outbox once per pass", "returns the number of rows the drain enqueued" |
| The delete and the intent committing together | Not covered | Partly covered: the outbox spec proves `record` writes through the caller's transaction client. The team and project specs stub the outbox, so the transaction wiring in those two methods is covered by review, not by a test |

### Consequences

- A membership removal now writes a second row in its transaction, and one row is kept per eviction. Nothing prunes the table yet, so `SENT` rows accumulate.
- Enqueuing is at-least-once: a relay that enqueues and dies before marking the row `SENT` enqueues it again once the lease expires. `evictFromRoom` checks `socket.rooms.has(room)` before it acts, so a repeat costs a job, not a wrong state.
- An eviction can be delayed by the relay interval (one minute) where it used to be delayed only by the queue. It can also be delayed indefinitely if the relay is not running at all, which is the trade for not losing it.
- The immediate pass runs asynchronously after the response, so a slow Redis delays the eviction rather than the removal.

## Decision: hold the cron lock through its TTL and release it only on failure

### Context

Every scheduled job takes a Redis lock (`cron:lock:<key>`) with `SET NX EX` so that one instance runs it. Two problems sat behind that guard:

1. The lock was never released, so a run that threw kept it for the whole TTL and the next attempt had to wait for the TTL to end.
2. The per-organisation and per-task loops were not isolated, so the first throw aborted the rest of the work. The reports and reminders that never ran were lost with no record of which ones they were.

### Decision

- Each iteration is isolated: one organisation's enqueue failure is caught, logged and counted, and the loop continues. The run reports how many were queued and how many were skipped.
- The lock is acquired with a token and released only when the run fails. A run that finishes keeps the lock until its TTL ends, so a replica that reaches the same cron late cannot queue the same reports or reminders a second time.
- The release compares the token before deleting (`releaseCronLock` runs a small Lua script), so a run that outlived its TTL cannot delete the lock a later run holds. A failed release is logged and swallowed: the TTL is the fallback, and a cron handler must not fail on its own cleanup.

| Job | Cron (UTC) | Lock TTL | Release |
| --- | --- | --- | --- |
| Due-date reminders | daily 08:00 | 1 hour | on failure |
| Subscription expiry warnings | daily 09:00 | 1 hour | on failure |
| Subscription downgrade safety net | hourly at :00 | 58 minutes | on failure |
| Weekly tasks report | Monday 07:00 | 1 hour | on failure |
| Bi-weekly projects report | 1st and 15th, 07:30 | 1 hour | on failure |
| Monthly organisation report | 1st, 08:00 | 1 hour | on failure |
| Deleted-task and expired-invitation cleanup | daily 02:00 and 02:30 | 1 hour | never, TTL only |

The downgrade lock is deliberately shorter than the hour between its runs, so it always expires before the next fire. Releasing on failure is safe because the enqueues that already happened are covered by the business keys above: a retry after a partial run finds those keys taken and skips them instead of sending a second reminder or report.

### Test evidence

| Check | Before | After |
| --- | --- | --- |
| A successful run and a late replica | Nothing asserted it: no scheduler released its lock, so it survived by code path rather than as a stated guarantee | `due-date.scheduler.spec.ts`: "keeps the lock after a successful run so a late replica cannot repeat the reminders"; `scheduled-export.scheduler.spec.ts`: "keeps the lock after a successful run so a late replica cannot queue the same reports" |
| A run that throws | The lock stayed for the whole TTL and the next attempt was blocked; no test | "gives the lock back when the run fails", "gives the bi-weekly and monthly locks back on their own failures", and the same case in `billing.scheduler.spec.ts` for both of its locks |
| One organisation or task failing | The throw aborted the remaining work | "keeps the lock when one organisation fails but the run finishes", "keeps the lock when one task fails but the run finishes", "keeps the expiry-warning lock when one org fails but the run finishes" |
| A release that itself throws | n/a, there was no release | "does not fail the handler when the release itself throws" |
| A run that found nothing to send | n/a | "keeps the lock when the run found nothing to send" |

### Consequences

- A successful run holds its lock for the full TTL. A manual re-run within that hour is skipped rather than served, so a scheduler bug that queues nothing cannot be re-run by hand until the lock expires.
- A failed run frees the lock immediately, so another instance may retry the same window. The business-key claims are what keep that retry from duplicating an email or a report; without them the release would be unsafe.
- The cleanup jobs still take a lock with no token and never release it, so they keep the old behaviour: the lock lasts its TTL whatever the run does. That is harmless for a daily job and would block a retry on an hourly one.

## Verification of the reliability documentation

The notes above were written against `dev` after the reliability work landed. No source or test file changed with them.

| Check | Result |
| --- | --- |
| Every claim in the new and updated notes | Read against the code paths it describes and the spec cases named in each table |
| The suites named above | Not re-run while the notes were written; CI runs the unit and e2e jobs on every push to `dev` |
| Markdown formatting | Not machine-checked: the repository's Prettier configuration excludes Markdown, so `format:check` does not cover these files. The tables and the new diagram were read back after editing |
| Production duplicate rate for side effects, eviction backlog, and cron overlap | Not measured |
