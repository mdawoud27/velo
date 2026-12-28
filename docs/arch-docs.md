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

See [`decisions/0001-socketio-redis-adapter.md`](./decisions/0001-socketio-redis-adapter.md) for the adapter decision, its test evidence, and the delivery guarantees, and [`decisions/0002-tenant-authorization.md`](./decisions/0002-tenant-authorization.md) for the authorization decision.

## Verification after the adapter and tenant changes

Recorded on the pull requests that shipped the changes:

| Check | Result | Source |
| --- | --- | --- |
| `pnpm exec jest --runInBand` | 75 suites and 374 tests passed | PR [#338](https://github.com/mdawoud27/velo/pull/338) |
| Realtime suites (`realtime.gateway.spec.ts`, `realtime.gateway.integration.spec.ts`) | 2 suites and 13 tests passed | PR [#338](https://github.com/mdawoud27/velo/pull/338) |
| Cross-instance room broadcast, remote socket lookup, remote eviction | Passing integration spec against Redis | [`src/realtime/realtime.gateway.integration.spec.ts`](../src/realtime/realtime.gateway.integration.spec.ts) |
| `test/authorization.e2e-spec.ts` cross-tenant matrix | Passing in the CI `E2E Tests` job; local PostgreSQL was unavailable on the author's machine | [CI run on dev at `71b8ea6`](https://github.com/mdawoud27/velo/actions/runs/52152776282) |
| `pnpm build`, `pnpm lint:check`, `pnpm format:check` | Passed | PR [#337](https://github.com/mdawoud27/velo/pull/337), PR [#338](https://github.com/mdawoud27/velo/pull/338) |
| CI `Code Style & Quality Checks` on `dev` at `71b8ea6` | Formatting, linting, unit tests, and e2e tests all succeeded | [CI run](https://github.com/mdawoud27/velo/actions/runs/52152776282) |
| Production cross-instance delivery rate | Not measured | - |
| Production authorization error rate | Not measured | - |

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
