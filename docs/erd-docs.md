# Velo Entity Relationship Diagram (ERD) Documentation

## Overview

Velo's database is a **PostgreSQL** relational database managed via **Prisma ORM**. The schema models a three-level hierarchy: `Organization → Team → Project → Task`, with cross-cutting entities for invitations (`OrgInvitation`), collaboration (`Comment`, `Attachment`, `Notification`, `ActivityLog`), security (`AuditLog`), billing (`StripeEvent`), and background-job reliability (`SideEffectClaim`, `EvictionOutbox`).

---

## Entity Details

### Core Hierarchy

#### `User`

The central actor in the system. Users participate in organizations, teams, and projects through junction tables.

| Field                  | Type      | Notes                                          |
| ---------------------- | --------- | ---------------------------------------------- |
| `id`                   | UUID      | PK, auto-generated                             |
| `email`                | String    | Unique, used for login & invites               |
| `password`             | String?   | Null for OAuth users                           |
| `name`                 | String    | Display name                                   |
| `avatarUrl`            | String?   | Cloudinary URL                                 |
| `isEmailVerified`      | Boolean   | Default `false`; must be `true` to create orgs |
| `twoFactorSecret`      | String?   | Encrypted TOTP 2FA secret                      |
| `isTwoFactorEnabled`   | Boolean   | Default `false`                                |
| `twoFactorBackupCodes` | String[]  | Backup recovery codes                          |
| `googleId`             | String?   | Unique; set on Google OAuth login              |
| `githubId`             | String?   | Unique; set on GitHub OAuth login              |
| `systemRole`           | Enum      | `USER` \| `SUPER_ADMIN`                        |
| `bannedAt`             | DateTime? | Non-null = banned, blocks all requests         |
| `deletedAt`            | DateTime? | Soft delete timestamp                          |
| `notifPreferences`     | JSON      | Per-notification-type opt-out flags            |
| `stripeCustomerId`     | String?   | Stripe customer reference                      |

---

#### `Organization`

Top-level tenant. Contains teams. Billing state is tracked here.

| Field                    | Type      | Notes                         |
| ------------------------ | --------- | ----------------------------- |
| `id`                     | UUID      | PK                            |
| `name`                   | String    | Display name                  |
| `plan`                   | Enum      | `FREE` \| `PRO` \| `BUSINESS` |
| `stripeCustomerId`       | String?   | Unique Stripe customer ID     |
| `stripeSubscriptionId`   | String?   | Active subscription reference |
| `stripeCurrentPeriodEnd` | DateTime? | Subscription period end date  |
| `deletedAt`              | DateTime? | Soft delete; nullifies access |

**Plan Limits:**

| Plan     | Max Members | Price  |
| -------- | ----------- | ------ |
| FREE     | 3           | $0     |
| PRO      | 20          | $9/mo  |
| BUSINESS | Unlimited   | $29/mo |

---

#### `OrgMember` _(Junction)_

Many-to-many between `User` and `Organization` with a role.

| Field    | Type | Notes                          |
| -------- | ---- | ------------------------------ |
| `userId` | UUID | FK → User (onDelete: Cascade)  |
| `orgId`  | UUID | FK → Organization (onDelete: Cascade) |
| `role`   | Enum | `OWNER` \| `ADMIN` \| `MEMBER` |
| Unique   |      | `(userId, orgId)`              |

---

#### `OrgInvitation`

Pending invitations sent to prospective organization members.

| Field         | Type     | Notes                                   |
| ------------- | -------- | --------------------------------------- |
| `id`          | UUID     | PK                                      |
| `orgId`       | UUID     | FK → Organization (onDelete: Cascade)   |
| `email`       | String   | Email address of invitee                |
| `token`       | String   | Unique invitation acceptance token      |
| `role`        | Enum     | `OWNER` \| `ADMIN` \| `MEMBER`          |
| `expiresAt`   | DateTime | Expiration timestamp                    |
| `invitedById` | UUID     | FK → User (onDelete: Cascade)           |

---

#### `Team`

Belongs to an Organization. Groups members and owns Projects.

| Field       | Type      | Notes                                     |
| ----------- | --------- | ----------------------------------------- |
| `orgId`     | UUID      | FK → Organization (onDelete: Cascade)     |
| `deletedAt` | DateTime? | Soft delete; cascades to ARCHIVE projects |

---

#### `TeamMember` _(Junction)_

Many-to-many between `User` and `Team`.

| Field  | Type | Notes                                 |
| ------ | ---- | ------------------------------------- |
| `userId` | UUID | FK → User (onDelete: Cascade)       |
| `teamId` | UUID | FK → Team (onDelete: Cascade)       |
| Unique |      | `(userId, teamId)`                    |

---

#### `Project`

Belongs to a Team. Contains Tasks. Has two inactive states: ARCHIVED (read-only, visible) and soft-deleted (hidden).

| Field       | Type      | Notes                                  |
| ----------- | --------- | -------------------------------------- |
| `status`    | Enum      | `ACTIVE` \| `ARCHIVED`                 |
| `teamId`    | UUID      | FK → Team (onDelete: Cascade)          |
| `deletedAt` | DateTime? | Soft delete; excludes from all queries |

---

#### `ProjectMember` _(Junction)_

Many-to-many between `User` and `Project`.

| Field     | Type | Notes                                  |
| --------- | ---- | -------------------------------------- |
| `userId`    | UUID | FK → User (onDelete: Cascade)        |
| `projectId` | UUID | FK → Project (onDelete: Cascade)     |
| Unique    |      | `(userId, projectId)`                  |

---

#### `Task`

Core work unit. Self-referential for subtasks. Has status machine: `TODO → IN_PROGRESS → IN_REVIEW → DONE`.

| Field          | Type      | Notes                                            |
| -------------- | --------- | ------------------------------------------------ |
| `status`       | Enum      | `TODO` \| `IN_PROGRESS` \| `IN_REVIEW` \| `DONE` |
| `priority`     | Enum      | `LOW` \| `MEDIUM` \| `HIGH` \| `URGENT`          |
| `projectId`    | UUID      | FK → Project (onDelete: Cascade)                 |
| `assigneeId`   | UUID?     | FK → User (nullable)                             |
| `creatorId`    | UUID      | FK → User                                        |
| `parentTaskId` | UUID?     | FK → Task (self-ref, onDelete: SetNull)          |
| `tags`         | String[]  | PostgreSQL array                                 |
| `deletedAt`    | DateTime? | Soft delete; recoverable within 30 days          |

---

### Collaboration Entities

#### `Comment`

Attached to a Task. Supports `@mention` parsing. Soft-deletable (body replaced with `[deleted]`).

#### `Attachment`

File uploaded to Cloudinary/S3 and linked to a Task. Max 10 MB. Stores filename, URL, size, and uploader.

#### `TaskWatcher`

Junction between User and Task. Watchers receive all task change notifications without being the assignee.

| Field  | Type | Notes                                |
| ------ | ---- | ------------------------------------ |
| `userId` | UUID | FK → User (onDelete: Cascade)      |
| `taskId` | UUID | FK → Task (onDelete: Cascade)      |
| Unique |      | `(userId, taskId)`                   |

#### `ActivityLog`

Immutable audit trail of every domain event. Stores `action` (e.g. `task.status.changed`), `entityType`, `entityId`, and a `metadata` JSON blob with before/after values.

#### `Notification`

In-app notification delivered to a user in real-time via WebSocket. Tracks `isRead` state.

---

### Admin & Billing Entities

#### `AuditLog`

Records every admin action (ban, unban, job retry) with actor, target, and timestamp. Separate from `ActivityLog` (which is for domain events).

#### `StripeEvent`

Idempotency table. Stores processed Stripe event IDs (`evt_xxx`) to prevent duplicate webhook handling. Primary key is the Stripe event ID itself, and duplicate inserts fail by PK conflict.

---

### Reliability Entities

Neither table has a foreign key: they are keyed by the identity of the work they guard, not by a relation, so nothing cascades into them and neither appears in the hierarchy above.

#### `SideEffectClaim`

One row per queued side effect (an email send, a report upload), taken before the effect runs so a retried or duplicated job does not perform it twice.

| Field          | Type      | Notes                                                                                                   |
| -------------- | --------- | ------------------------------------------------------------------------------------------------------- |
| `key`          | String    | PK; the effect identity (`email:<jobId>`, `report:<orgId>:<period>`, `due-reminder:<taskId>:<dueDate>`) |
| `state`        | Enum      | `PENDING` \| `DONE` \| `RELEASED` \| `UNCERTAIN`                                                        |
| `lockedUntil`  | DateTime? | End of the current lease (2 minutes); null once done or released                                        |
| `ownerToken`   | String?   | Ownership token of the worker holding the lease; compared on complete and release                       |
| `dispatchedAt` | DateTime? | Set immediately before the provider call; an expired claim carrying it is never taken over              |
| `result`       | String?   | Outcome a skipped duplicate returns (the export download URL); written with `state = DONE`              |
| `projectId`    | String?   | The request the effect belongs to, so a status poll can be authorized after the job is gone             |
| `requesterId`  | String?   | Requesting user, same purpose                                                                           |
| `createdAt`    | DateTime  | Row creation                                                                                            |

#### `EvictionOutbox`

A realtime eviction that still has to happen. The row is written in the same transaction as the membership delete, and a relay enqueues it afterwards.

| Field       | Type      | Notes                                                                       |
| ----------- | --------- | --------------------------------------------------------------------------- |
| `id`        | UUID      | PK                                                                          |
| `type`      | String    | Job type the relay enqueues (`evict-from-room`)                             |
| `payload`   | JSON      | Job data: `userId`, `room`, `reason`                                        |
| `status`    | Enum      | `PENDING` \| `CLAIMED` \| `SENT`                                            |
| `attempts`  | Int       | Relay attempts, incremented when a pass claims the row                      |
| `lastError` | String?   | Error from the last failed enqueue                                          |
| `claimedAt` | DateTime? | When the current claim was taken; a claim older than 60 seconds is takeable |
| `sentAt`    | DateTime? | When the queue accepted the job                                             |
| `createdAt` | DateTime  | Row creation                                                                |
| `updatedAt` | DateTime  | Last write                                                                  |

---

## Key Relationships Summary

```text
User ────────────────── OrgMember ────────── Organization
User ────────────────── OrgInvitation ────── Organization
User ────────────────── TeamMember ─────────── Team
User ────────────────── ProjectMember ──────── Project
Organization ──────────────────────────────────────────► Team (1:many)
Team ──────────────────────────────────────────────────► Project (1:many)
Project ───────────────────────────────────────────────► Task (1:many)
Task ──────────────────────────────────────────────────► Task (self-ref, subtasks)
Task ─────────────────────────────────────────────────── Comment / Attachment / ActivityLog / TaskWatcher
User ────── (assignee) ──► Task
User ────── (creator) ───► Task
User ──────────────────────────────────────────────────► Notification
User ──────────────────────────────────────────────────► AuditLog
SideEffectClaim ────── standalone (keyed by effect identity, no FK)
EvictionOutbox ─────── standalone (keyed by row id, no FK)
```

---

## Cascade & Deletion Rules

| Deleted Entity        | Cascade Behavior                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Organization**      | Soft-deleted → all teams/projects/tasks archived; members lose access; `OrgMember` / `OrgInvitation` deleted  |
| **Team**              | `deletedAt` set → child projects set to `ARCHIVED` status (NOT soft-deleted); `TeamMember` deleted            |
| **Project**           | `DELETE /:id` → `deletedAt` set, hidden from queries. `PATCH { status: ARCHIVED }` → read-only, still visible |
| **Task**              | `deletedAt` set → recoverable within 30 days via admin restore                                                |
| **User**              | Account deactivated via `bannedAt`; task history preserved; reassignment required                             |
| **Comment**           | Soft-deleted → body replaced with `[deleted]`                                                                 |
| **`SideEffectClaim`** | No foreign key; no cascade reaches it                                                                         |
| **`EvictionOutbox`**  | No foreign key; no cascade reaches it                                                                         |

---

## Enums Reference

| Enum                   | Values                                     |
| ---------------------- | ------------------------------------------ |
| `SystemRole`           | `USER`, `SUPER_ADMIN`                      |
| `OrgRole`              | `OWNER`, `ADMIN`, `MEMBER`                 |
| `TeamRole`             | `LEAD`, `MEMBER`                           |
| `Plan`                 | `FREE`, `PRO`, `BUSINESS`                  |
| `ProjectStatus`        | `ACTIVE`, `ARCHIVED`                       |
| `TaskStatus`           | `TODO`, `IN_PROGRESS`, `IN_REVIEW`, `DONE` |
| `Priority`             | `LOW`, `MEDIUM`, `HIGH`, `URGENT`          |
| `EvictionOutboxStatus` | `PENDING`, `CLAIMED`, `SENT`               |
| `SideEffectClaimState` | `PENDING`, `DONE`, `RELEASED`, `UNCERTAIN` |
