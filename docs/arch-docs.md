# Architecture and verified baseline

## Runtime architecture

`AppModule` composes the NestJS feature modules. Authentication and OAuth, users, organizations, teams, projects, tasks, comments, activity, notifications, billing, AI, administration, health, and static files live in separate modules. Global guards handle JWT authentication, account bans, role checks, and throttling; global interceptors and filters standardize responses and errors.

HTTP requests enter through the Express-based Nest application in [`src/main.ts`](../src/main.ts). It installs request IDs, Redis-backed sessions, Helmet, CORS, the `/api/v1` prefix, DTO validation, serialization, and Swagger. A route controller validates and forwards request data to its service. Services enforce domain and membership rules, then use Prisma to access PostgreSQL. Redis supports sessions, cache, idempotency, and BullMQ; background processors and scheduled jobs handle asynchronous work. Stripe, Groq, Cloudinary, and SMTP are called by their respective feature modules.

For example, `GET /api/v1/organizations/:orgId/teams/:teamId/projects` passes through the global guards and validation pipe to `ProjectsController.listProjects`. `ProjectsService.listProjects` checks the actor's organization membership and that the team belongs to the organization, then reads the paginated project rows and count in a Prisma transaction. The controller applies a 30-second team-tagged cache. The production entrypoint is `dist/src/main.js`, the path emitted by the current build.

## Request path

```mermaid
flowchart LR
  Client --> Express["NestJS / Express bootstrap"]
  Express --> Middleware["Request ID, session, Helmet, CORS"]
  Middleware --> Prefix["/api/v1 route"]
  Prefix --> Guards["JWT, ban, role, throttling guards"]
  Guards --> Validation["DTO validation"]
  Validation --> Cache["Redis cache interceptor, 30 second team tag"]
  Cache --> Controller["ProjectsController.listProjects"]
  Controller --> Service["ProjectsService.listProjects"]
  Service --> Checks["Organization membership and team ownership"]
  Checks --> Prisma["Prisma transaction: rows and count"]
  Prisma --> Postgres[(PostgreSQL)]
  Service --> Response["Response interceptor and exception filters"]
  Response --> Client
```

## Tenant boundary

Organizations contain teams, teams contain projects, and projects contain tasks. Membership records associate users with organizations, teams, and projects. The application services scope resource lookups and verify membership; PostgreSQL row-level security is not configured. Tenant safety therefore depends on every service and socket room-join path applying the right checks before accessing or emitting tenant data.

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
  Request["HTTP request with orgId, teamId, actorId"] --> Service["Service membership and ownership checks"]
  Service --> ScopedQuery["Prisma query scoped to tenant IDs"]
  ScopedQuery --> PostgreSQL[(PostgreSQL, no row-level security)]
```

Socket.IO authenticates connections with the WebSocket JWT guard and joins each authenticated connection to its personal user room. Org, team, and project room joins check the corresponding membership. The gateway currently uses the default in-process Socket.IO adapter, with no Redis adapter configured. With multiple application instances, room broadcasts and socket lookups do not reach sockets connected to other instances.

## Production entrypoint decision

The production start command was changed to match the build output. Before the fix, `pnpm start:prod` ran `node dist/main` and failed with `Cannot find module .../dist/main`; the build emits `dist/src/main.js`. After changing the command to `node dist/src/main.js`, `pnpm build` completed successfully, `pnpm start:prod` connected to PostgreSQL and Redis and started Nest, and `curl -i --max-time 5 http://127.0.0.1:3187/health` returned `HTTP/1.1 200 OK` with Prisma and Redis reported up. This records process startup and health response, not a performance measurement.

## Local verification baseline

Recorded on 2026-12-27:

| Command or check | Result |
| --- | --- |
| `pnpm build` | Passed, exit code 0 |
| `pnpm exec jest --runInBand` | Passed, 74 suites and 350 tests |
| `pnpm test:e2e` | Blocked: 79 tests failed while the test app tried to listen (`listen EPERM`); PostgreSQL was unavailable for that run, so endpoint behavior was not established |
| Production startup and `/health` with local PostgreSQL and Redis | Passed; Nest started and health returned HTTP 200 with both dependencies up |
| Runtime performance | Not measured |
