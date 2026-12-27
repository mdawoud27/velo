<div align="center">

# Velo API

A multi-tenant project management API for organizations, teams, projects, and tasks, with real-time collaboration, background jobs, billing, and AI-assisted planning built in.

[![NestJS](https://img.shields.io/badge/NestJS-11.1-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Prisma](https://img.shields.io/badge/Prisma-7.9-2D3748?logo=prisma&logoColor=white)](https://www.prisma.io/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-8-DC382D?logo=redis&logoColor=white)](https://redis.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[Live API](https://velo-app.up.railway.app) · [Swagger Docs](https://velo-app.up.railway.app/api-docs)

</div>

## Architecture and verified baseline

### Runtime architecture

`AppModule` composes the NestJS feature modules. Authentication and OAuth, users, organizations, teams, projects, tasks, comments, activity, notifications, billing, AI, administration, health, and static files live in separate modules. Global guards handle JWT authentication, account bans, role checks, and throttling; global interceptors and filters standardize responses and errors.

HTTP requests enter through the Express-based Nest application in [`src/main.ts`](./src/main.ts). It installs request IDs, Redis-backed sessions, Helmet, CORS, the `/api/v1` prefix, DTO validation, serialization, and Swagger. A route controller validates and forwards request data to its service. Services enforce domain and membership rules, then use Prisma to access PostgreSQL. Redis supports sessions, cache, idempotency, and BullMQ; background processors and scheduled jobs handle asynchronous work. Stripe, Groq, Cloudinary, and SMTP are called by their respective feature modules.

For example, `GET /api/v1/organizations/:orgId/teams/:teamId/projects` passes through the global guards and validation pipe to `ProjectsController.listProjects`. `ProjectsService.listProjects` checks the actor's organization membership and that the team belongs to the organization, then reads the paginated project rows and count in a Prisma transaction. The controller applies a 30-second team-tagged cache. The production entrypoint is `dist/src/main.js`, the path emitted by the current build.

### Request path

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

### Tenant boundary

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

### Production entrypoint decision

The production start command was changed to match the build output. Before the fix, `pnpm start:prod` ran `node dist/main` and failed with `Cannot find module .../dist/main`; the build emits `dist/src/main.js`. After changing the command to `node dist/src/main.js`, `pnpm build` completed successfully, `pnpm start:prod` connected to PostgreSQL and Redis and started Nest, and `curl -i --max-time 5 http://127.0.0.1:3187/health` returned `HTTP/1.1 200 OK` with Prisma and Redis reported up. This records process startup and health response, not a performance measurement.

### Local verification baseline

Recorded on 2026-12-27:

| Command or check | Result |
| --- | --- |
| `pnpm build` | Passed, exit code 0 |
| `pnpm exec jest --runInBand` | Passed, 74 suites and 350 tests |
| `pnpm test:e2e` | Blocked: 79 tests failed while the test app tried to listen (`listen EPERM`); PostgreSQL was unavailable for that run, so endpoint behavior was not established |
| Production startup and `/health` with local PostgreSQL and Redis | Passed; Nest started and health returned HTTP 200 with both dependencies up |
| Runtime performance | Not measured |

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

### Projects & Tasks

- **Project Lifecycle** - Create, update, and archive projects
- **Task Management** - Full CRUD for tasks with assignments and statuses
- **Attachments** - File uploads via Cloudinary
- **Soft Delete & Restore** - Tasks are soft-deleted and recoverable rather than destroyed
- **Watchers** - Subscribe to a task to be notified when it changes
- **Activity Tracking** - Audit log of all project and task activities

### Real-Time

- **Live Updates** - WebSocket-powered real-time notifications and events via Socket.IO
- **Socket.IO Rooms** - Authenticated user rooms and membership-checked organization, team, and project rooms; broadcasts are local to one application instance
- **Personal Notification Channel** - Per-user room for push-style in-app notifications

### Comments & Discussions

- **Threaded Comments** - Comment on tasks and projects
- **Mentions** - Mention users in comments

### Notifications & Email

- **Real-Time Notifications** - In-app notification feed via WebSocket
- **Delivery Tracking** - Track notification read status
- **Transactional Email** - Nodemailer + Handlebars templates, sent asynchronously through a BullMQ queue

### Background Jobs & Scheduling

- **BullMQ Queues** - Dedicated queues for email delivery, Excel export, and realtime session eviction
- **Scheduled Jobs** - Cron-based due-date reminders, subscription-expiry checks, recurring exports, and cleanup tasks, all on UTC schedules

### Billing

- **Stripe Integration** - Payment processing and subscription management
- **Webhook Handling** - Secure Stripe webhook processing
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
- **Redis** - Sessions, caching, idempotency, and BullMQ; Socket.IO cross-instance room broadcasts are not configured

### Storage & Media

- **Cloudinary** - Cloud-based image and video management
- **Multer** - File upload handling

### Background Processing

- **BullMQ** - Redis-based job queue
- **Node Schedule** - Cron-based scheduled jobs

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
| `pnpm db:create`    | Create new migration             |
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

Want more detail? The full endpoint list, WebSocket events, ERD, and Prisma schema all live in [`docs/`](./docs). Start with [`docs/README.md`](./docs/README.md).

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
- Every PR against `main`/`dev` runs lint, format, and validation checks in CI, plus gets its own scratch database branch for the lifetime of the PR.

Full guide: [`docs/github-flow.md`](./docs/github-flow.md)

## Code Quality

The project enforces code quality with:

- **ESLint** - Linting with TypeScript rules
- **Prettier** - Code formatting
- **Husky** - Git hooks for pre-commit checks
- **TypeScript** - Strict type checking

## License

This project is licensed under the [MIT License](LICENSE).
