<div align="center">

# Velo API

A multi-tenant project management API for organizations, teams, projects, and tasks, with real-time collaboration, background jobs, billing, and AI-assisted planning built in.

[![NestJS](https://img.shields.io/badge/NestJS-11.1-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Prisma](https://img.shields.io/badge/Prisma-7.9-2D3748?logo=prisma&logoColor=white)](https://www.prisma.io/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-8-DC382D?logo=redis&logoColor=white)](https://redis.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

## Architecture

See [Architecture and verified baseline](./docs/arch-docs.md) for the current runtime architecture, request path, tenant boundary, production entrypoint decision, and local verification results. The numbers behind the performance and capacity decisions are in [Milestone 4: what was measured](./docs/milestone-4-decisions.md).

## System boundaries

What the running process talks to, and where each boundary ends. Every row is the shipped behaviour; the diagrams and the reasoning behind each choice are in [`docs/arch-docs.md`](./docs/arch-docs.md).

| Boundary | What runs | What it means for a deployment |
| --- | --- | --- |
| Database | PostgreSQL through Prisma and `@prisma/adapter-pg`, over one `pg.Pool` with the driver's default maximum of 10 connections. No row-level security. | Tenant isolation is the service checks, not the database: a query written outside them is not constrained. A connection is the unit of concurrency, so the eleventh concurrent query waits for the pool. |
| Cache | Redis, consulted only by handlers decorated `@Cache`. The key is `cache:{userId}:{orgId or no-org}:{METHOD}:{url}` and the TTL is 15 to 60 seconds depending on the handler; entries are invalidated by tag. | A cached response belongs to one user in one organization. A miss reads PostgreSQL; a non-GET handler never caches. |
| Queues | BullMQ on the same Redis: `email-queue` (3 attempts, exponential backoff from 5s), `export-queue` (2 attempts, from 10s) and `realtime-eviction` (3 attempts, from 2s), each with bounded retention. The processors run inside the API process. | An export competes with HTTP traffic for one process's heap, which is why one export is capped at 200,000 rows by default, overridable with `EXPORT_MAX_ROWS`, rather than left to the row count it is asked for. |
| Realtime | Socket.IO with the Redis adapter. Rooms `org:`, `team:` and `project:` after a membership check, and `user:{id}` for notifications. | Delivery is fire-and-forget: no acknowledgement, no replay, and a socket that is disconnected when an event is published does not receive it. |
| External services | Stripe, Cloudinary, SMTP and Groq, each called from its own module. | Stripe, SMTP and Groq values are required at startup: a missing or blank key stops the process before it serves a route, so they can be dummy values but not absent. Cloudinary is the optional one, and the export worker needs a live account to finish an export. |

## Features

### Authentication & Security

- **Multi-Strategy Authentication** - Sign up and sign in with email/password, Google OAuth, or GitHub OAuth
- **JWT Access & Refresh Tokens** - Access and refresh tokens with secure storage in `redis`, not on the `User` model
- **Two-Factor Authentication** - TOTP-based 2FA with QR codes via `otplib` and `qrcode`
- **Role-Based Access Control** - Granular roles and permissions through `RolesGuard`
- **Account Enforcement** - Ban or suspend users with `BanGuard`
- **Idempotency Keys** - Safe retry semantics for critical operations
- **Rate Limiting** - Global request throttling to prevent abuse
- **Hardened HTTP** - `Helmet` security headers, scoped `CORS`, and structured validation error responses

### Organizations & Teams

- **Multi-Tenant Organizations** - Create and manage isolated organizations
- **Team Management** - Organize users into teams within organizations
- **Member Invitations** - Invite and manage organization members

### Multi-Tenancy & Authorization

Organizations own teams, teams own projects, projects own tasks. PostgreSQL row-level security is not configured, so isolation depends on checks in the application:

- **Service-Level Checks** - Tenant operations resolve the organization, team, and project chain with `deletedAt: null` and require an organization membership before touching a row
- **Roles After Membership** - Org `OWNER` and `ADMIN` pass, otherwise a team `LEAD`, otherwise an explicit project membership; a missing membership is rejected instead of falling through to the lower-level checks
- **Billing Restricted to Owners** - Checkout and portal sessions require the organization `OWNER`; subscription status requires current membership
- **Tenant-Scoped Cache Keys** - Cached responses are keyed by user and organization scope, so one member's cached response is never served to another
- **Tenant-Checked Socket Rooms** - Room joins run the same membership chain as HTTP requests before a socket can receive organization, team, or project events

How these rules are applied, and what remains best-effort, is in [`docs/arch-docs.md`](./docs/arch-docs.md).

### Projects & Tasks

- **Project Lifecycle** - Create, update, and archive projects
- **Task Management** - Full CRUD for tasks with assignments and statuses
- **Attachments** - File uploads via Cloudinary
- **Soft Delete & Restore** - Tasks are soft-deleted and recoverable rather than destroyed
- **Watchers** - Subscribe to a task to be notified when it changes
- **Activity Tracking** - Audit log of all project and task activities

### Real-Time

- **Live Updates** - WebSocket-powered real-time notifications and events via Socket.IO, authenticated with the access token at handshake
- **Shared Room Delivery** - Every instance runs the official `@socket.io/redis-adapter`, so room broadcasts, remote socket lookups, and room evictions reach sockets connected to any instance
- **Tenant-Checked Rooms** - `join:org`, `join:team`, and `join:project` verify non-deleted organization membership before a socket enters a room; `leave:*` only leaves a room the socket is in and acknowledges every request
- **Personal Notification Channel** - Per-user `user:{id}` room for push-style in-app notifications, delivered across instances by the same adapter
- **Best-Effort Delivery** - Room events are fire-and-forget emits with no queue, acknowledgement, or replay; a socket that is disconnected when an event is published does not receive it

### Comments & Discussions

- **Threaded Comments** - Comment on tasks and projects
- **Mentions** - Mention users in comments

### Notifications & Email

- **Real-Time Notifications** - In-app notification feed via WebSocket
- **Delivery Tracking** - Track notification read status
- **Transactional Email** - Nodemailer + Handlebars templates, sent asynchronously through a BullMQ queue

### Background Jobs & Scheduling

- **BullMQ Queues** - Dedicated queues for email delivery, Excel export, and realtime session eviction, each with its own attempts, exponential backoff, and bounded retention
- **Scheduled Jobs** - Cron-based due-date reminders, subscription-expiry warnings and downgrades, recurring exports, cleanup tasks, and an every-minute eviction relay, all on UTC schedules
- **Cron Locks** - Every scheduled job takes a Redis lock; a run that finishes holds it until the TTL ends, so a replica that reaches the same cron late cannot repeat the work, and a run that throws releases it, so the next attempt is not blocked
- **Durable Eviction Outbox** - Removing a member writes the realtime eviction in the same transaction as the delete, and a relay enqueues it afterwards, so a Redis failure cannot leave the removed member subscribed to the room
- **At-Most-Once Side Effects** - Emails and report uploads are claimed in PostgreSQL before they run, so a retried job or a re-run of the same scheduled work neither sends nor uploads twice
- **Export Status After Retention** - A completed export is answered from its claim once BullMQ retention has dropped the job, so a download link outlives the queue entry that produced it

### Billing

- **Stripe Integration** - Payment processing and subscription management
- **Webhook Handling** - `POST /api/v1/billing/webhook` verifies the Stripe signature, then claims the event id inside one PostgreSQL transaction before applying subscription state: a duplicate delivery is a no-op, activity side effects run only after the commit, and an event that matches no organization answers 500 so Stripe retries it instead of losing the change
- **Plan Tiers** - Free, Pro, and Business plans mapped to Stripe price IDs at the organization level

### AI-Powered Features

- **Smart Analysis** - Groq-powered AI content analysis and assistance
- **Automated Insights** - AI-driven summaries and recommendations

### Media & Files

- **File Uploads** - Upload images and documents via Cloudinary
- **Static Assets** - Serve static files with ServeStaticModule

### Admin

- **Platform Stats & User Management** - Ban, unban, restore, and promote users
- **Org Overrides** - Manually change an organization's plan
- **Task Recovery** - Restore soft-deleted tasks
- **Queue Inspection** - View and retry failed BullMQ jobs from the API
- **Audit Log** - Query the platform-wide audit trail

### Data Export

- **Excel Export** - Generate `.xlsx` exports on demand or on a schedule

### Infrastructure

- **Health Checks** - Terminus health endpoints for monitoring
- **Structured Logging** - Pino-based structured logging with pretty printing
- **Response Standardization** - Unified API response format with interceptors
- **Exception Handling** - Global exception filters for Prisma and HTTP errors
- **Caching Layer** - Redis-backed caching for performance

## Tech Stack

### Core

- **NestJS** 11.1 - Progressive Node.js framework
- **TypeScript** 6.0 - Type-safe JavaScript
- **Prisma** 7.9 - Type-safe ORM, using driver adapters (`@prisma/adapter-pg`)
- **PostgreSQL** - Primary database

### Authentication

- **Passport.js** - JWT, Google, GitHub, and local strategies
- **JWT** - Token-based authentication
- **bcryptjs** - Password hashing
- **otplib** + **qrcode** - TOTP/2FA generation

### Real-Time & Caching

- **Socket.IO** - WebSocket server for real-time features
- **@socket.io/redis-adapter** - Shares room broadcasts, socket lookups, and evictions between instances over Redis Pub/Sub
- **Redis** - Sessions, caching, idempotency, and BullMQ

### Storage & Media

- **Cloudinary** - Cloud-based image and video management
- **Multer** - File upload handling

### Background Processing

- **BullMQ** - Redis-based job queue
- **@nestjs/schedule** - Cron-based scheduled jobs through the `@Cron` decorator

### Payments

- **Stripe** - Subscription and payment processing

### AI

- **Groq SDK** - AI-powered content analysis

### External Services

- **Nodemailer** - Email sending with Handlebars templates
- **Google Auth Library** - OAuth verification

### Observability

- **nestjs-pino** - Structured logging
- **@nestjs/terminus** - Health checks
- **Swagger / OpenAPI** - Auto-generated API documentation

### Testing

- **Jest** - Unit and integration testing
- **SuperTest** - HTTP assertion library

## Getting Started

### Prerequisites

- Node.js
- pnpm
- PostgreSQL
- Redis

### Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/mdawoud27/velo.git
   cd velo
   ```

2. Install dependencies:

   ```bash
   pnpm install
   ```

3. Configure environment variables:

   Create a `.env` file in the project root with the variables listed under [Environment Variables](#environment-variables).

4. Generate the Prisma client:

   ```bash
   pnpm db:generate
   ```

5. Start the development server:

   ```bash
   pnpm start:dev
   ```

The API is now running at `http://localhost:3000`, with interactive docs at `http://localhost:3000/api-docs`.

## Scripts

| Command             | Description                      |
| ------------------- | -------------------------------- |
| `pnpm start:dev`    | Start dev server with hot reload |
| `pnpm start`        | Start the server                 |
| `pnpm start:prod`   | Start production server          |
| `pnpm build`        | Build for production             |
| `pnpm test`         | Run unit tests                   |
| `pnpm test:cov`     | Run tests with coverage          |
| `pnpm test:e2e`     | Run end-to-end tests             |
| `pnpm db:deploy`    | Deploy database migrations       |
| `pnpm db:migrate`   | Create new migration             |
| `pnpm db:generate`  | Generate Prisma client           |
| `pnpm db:reset`     | Reset database                   |
| `pnpm lint`         | Run ESLint with auto-fix         |
| `pnpm lint:check`   | Run ESLint without fixing        |
| `pnpm format`       | Format code with Prettier        |
| `pnpm format:check` | Check code formatting            |

## API Documentation

The API is documented with Swagger. Once the server is running, visit:

- `http://localhost:3000/api-docs`: Swagger UI
- `http://localhost:3000/api-docs/json`: raw OpenAPI JSON

All routes are versioned under the `/api/v1` prefix (the root and `/health` are excluded).

Want more detail? The endpoint list, ERD, Prisma schema, architecture diagrams, and decision notes all live in [`docs/`](./docs). Start with [`docs/README.md`](./docs/README.md).

## Docker

### Local Development

```bash
# Builds the dev image for the first time or after adding new dependencies (need to rebuild)
docker compose -f docker-compose.dev.yml up --build

# Subsequent runs
docker compose -f docker-compose.dev.yml up
```

### Production

```bash
# Build the app image
docker compose -f docker-compose.yml up -d --build

# Just rebuild without starting (e.g. after editing the Dockerfile)
docker compose build app

# Rebuild + restart only the app after a code change, leave DB/Redis alone
docker compose up -d --build app

# Stop and remove containers (network too), keep volumes
docker compose down
```

## Configuration

### Environment Variables

Key environment variables (see `.env.example` for full list):

| Variable | Description |
| -------- | ----------- |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_ACCESS_SECRET` | Secret for signing access tokens |
| `JWT_REFRESH_SECRET` | Secret for signing refresh tokens |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID |
| `GITHUB_CLIENT_ID_DEV` / `GITHUB_CLIENT_ID_PROD` | GitHub OAuth client ID (dev / prod) |
| `STRIPE_SECRET_KEY` | Stripe API key |
| `CLOUDINARY_NAME` | Cloudinary cloud name |
| `GROQ_API_KEY` | Groq API key for AI features |
| `FRONTEND_URL` | URL of the frontend application |

## Git Workflow

```markdown
main (production) ← dev (staging) ← feat/<name> | fix/<name> | refactor/<name>
```

- `main` and `dev` are protected: no force-pushes, no merge commits. History stays linear.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).
- Every pull request against `main`/`dev` runs lint, format, and validation checks in CI, plus gets its own scratch database branch for the lifetime of the pull request.

Full guide: [`docs/github-flow.md`](./docs/github-flow.md)

## Code Quality

The project enforces code quality with:

- **ESLint** - Linting with TypeScript rules
- **Prettier** - Code formatting
- **Husky** - Git hooks for pre-commit checks
- **TypeScript** - Strict type checking

## License

This project is licensed under the [MIT License](LICENSE).
