# 0002 - Enforce tenant authorization in the request path, the cache, and the socket gateway

- Status: accepted
- Date: 2026-12-27
- Pull request: [#338](https://github.com/mdawoud27/velo/pull/338), merged into `dev` as `71b8ea6`
- Code: `src/projects/`, `src/tasks/`, `src/comments/`, `src/billing/`, `src/cache/`, [`src/realtime/realtime.gateway.ts`](../../src/realtime/realtime.gateway.ts)

## Context

Organizations own teams, teams own projects, projects own tasks, and membership records connect users to each level. PostgreSQL row-level security is not configured, so isolation depends entirely on application checks. Before this change, four gaps were open:

1. **The role shortcut could fall through.** `assertActorCanManageProjects`, `assertActorCanManageTasks`, and `assertActorCanManageComments` read the org membership as `if (orgMembership && (role === OWNER || role === ADMIN)) return;`. A caller with no org membership did not fail there; the code continued to the team-lead and project-member fallbacks, so a caller outside the organization could pass if a lower-level membership row existed.
2. **The writable check ran before tenant resolution.** `updateProjectStatus`, `addMember`, and `removeMember` called `assertProjectWritable(prisma, projectId)` before `getProjectOrThrow(projectId, teamId, orgId)`. `assertProjectWritable` looks a project up by id alone, so a foreign project id was answered (archived or missing) before the tenant-scoped lookup ran.
3. **Billing trusted the token.** `BillingController` passed `user.orgId!` straight through. Any authenticated user carrying an `orgId` claim could open a checkout or portal session for that organization, and a token without `orgId` hit a non-null assertion instead of a denial.
4. **Cache keys were per-user but not per-tenant.** `CacheInterceptor` keyed on `cache:{userId}:{method}:{url}`. The interceptor runs before the service's membership checks, so the tenant context of a cached response was not part of its identity.

`ProjectsController.getExportStatus` also polled the export queue with only the project id and the user id, without verifying org, team, or project access.

## Decision

Tenant checks stay in the application, in the layer that owns the resource, and every entry point that can return tenant data runs the same checks.

- **Services** (`projects`, `tasks`, `comments`) require a current `orgMember` row before the role shortcut; a missing membership throws `ForbiddenException`. `OWNER` and `ADMIN` then pass, otherwise a `LEAD` team membership, otherwise an explicit project membership.
- **Tenant-scoped resolution before state checks.** `getProjectOrThrow(projectId, teamId, orgId)` runs first; `assertProjectWritable`, which resolves by id only, runs after it.
- **Billing.** `BILLING_MANAGE_ROLES = [OrgRole.OWNER]` lives in `billing.constants.ts`. `BillingService.assertOrgBillingAccess` rejects a missing org context, verifies the actor's `orgMember` row, and rejects a deleted organization, a deleted user, or a banned user. Checkout and portal require `OWNER`; subscription status requires membership only.
- **Cache.** `buildScopedCacheKey` builds `cache:{userId}:{orgScope}:{method}:{url}`, where `orgScope` is the path `orgId`, then the token's `orgId`, then `no-org`. It returns `null`, and the interceptor skips caching, when the request has no `user.sub`.
- **Socket gateway.** `assertOrgMembership`, `assertTeamMembership`, and `assertProjectMembership` query the non-deleted org, team, and project chain with a current `orgMember` row, replacing the previous `findUnique` on the membership key alone.
- **Export status.** `ProjectsController.getExportStatus` calls `projectsService.getProject(...)` before polling the job.

## Evidence

`test/authorization.e2e-spec.ts` seeds two complete tenants per case and asserts 403 or 404 for a member of Org A against Org B: team list and create, team read (including a mismatched `orgA`/`teamB` path), team update and delete, project list, project read, update, status change, `export/status`, task create, read, update and delete, and comment read and create. It also covers billing: a `MEMBER`, an `ADMIN`, an outsider, and a token without `orgId` all get 403 on checkout and portal; the outsider and the token without `orgId` get 403 on subscription status; a `MEMBER` gets 200 on subscription status.

Unit specs cover the gateway membership queries (`realtime.gateway.spec.ts`), the cache key shape (`cache.utils.spec.ts`), the interceptor's skip path (`cache.interceptor.spec.ts`), and the billing role rules (`billing.service.spec.ts`).

Results recorded on PR #338: 75 suites and 374 tests passed with `pnpm exec jest --runInBand`, the two realtime suites were re-verified at 2 suites and 13 tests, and `pnpm build`, `pnpm lint:check`, and `pnpm format:check` passed. The e2e suite ran in CI because local PostgreSQL was unavailable in that environment: the [Code Style & Quality Checks run on `dev` at `71b8ea6`](https://github.com/mdawoud27/velo/actions/runs/52152776282) completed with the `E2E Tests` job green.

## Consequences

- The org membership lookup already existed in these paths; the change is that a missing membership now throws instead of falling through, so the common path costs no extra query.
- Cached responses written before the key change use the old shape and are never read again; they expire with their TTL.
- `RolesGuard` compares the path `orgId` with the token's `orgId` and checks `orgRole` from the token, so the database membership check in the service is what applies a role change immediately. A token minted before a demotion keeps its claim until the access token expires (15 minutes).

## Remaining best-effort behavior

- **Cache-before-check window.** The cache interceptor runs before the service membership check, so a cached GET can be served to a user whose membership just changed, until the relevant tag is invalidated or the TTL expires (15 to 60 seconds per handler). Team member removal invalidates the team and user tags; there is no organization-member removal endpoint that would need the same treatment.
- **Socket eviction is asynchronous.** A removed team or project member keeps the room subscription until the eviction job runs (3 attempts, exponential backoff from 2 seconds).
- **No database-level enforcement.** There is no row-level security, so a query written outside these helpers is not constrained by the database.
- **Not measured.** Production authorization error rate is not measured.
