# Velo Documentation

> **Velo** is a production-grade, multi-tenant task and project management API built with NestJS, TypeScript, PostgreSQL, Redis, Socket.IO, BullMQ, Stripe, and Groq AI.

## Docs Index

| File                                 | What it covers                                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`erd-docs.md`](./erd-docs.md)       | Entity Relationship Diagram, all 18 entities, their fields, relationships, cascade rules, and the enum reference                                                            |
| [`schema-docs.md`](./schema-docs.md) | Full Prisma schema, every model with annotated fields, enums, index strategy, Redis key patterns, and migration commands                                                 |
| [`api-docs.md`](./api-docs.md)       | REST API reference, all endpoints grouped by module with request/response shapes, auth requirements, error codes, and rate limits                                        |
| [`arch-docs.md`](./arch-docs.md)     | Runtime architecture, request-path and tenant-boundary diagrams, the room model, the adapter, tenant, claim, outbox and cron lock decisions, and the verified baseline   |
| [`query-plans.md`](./query-plans.md) | The query shapes the list endpoints send, what they cost at a documented data volume, the indexes that evidence justified, and the ones it did not |
| [`export-memory.md`](./export-memory.md) | What the Excel exports cost the worker before and after issue 328, the row limit derived from that measurement, and the probe that reproduces it |
| [`load-baseline.md`](./load-baseline.md) | The local load and dependency baseline from issue 329: environment, dataset, the gated k6 profile, two runs of its results, and the metrics this build cannot report |
| [`milestone-4-decisions.md`](./milestone-4-decisions.md) | The milestone 4 record: what each of the three measurements was taken with, the decision it produced with before and after evidence, and everything left marked not measured |

## System Overview

```bash
Organization
 └── Team
      └── Project
           └── Task
                ├── Comment       (with @mention parsing)
                ├── Attachment    (Cloudinary/S3, max 10 MB)
                ├── TaskWatcher   (notification subscriptions)
                └── ActivityLog   (immutable audit trail)
```

**Cross-cutting services:**

- **Auth**: JWT (access 15min, refresh 7d), Google OAuth, email verification, password reset. All token state in Redis, no token columns on the `User` model.
- **Real-time**: Socket.IO with the Redis adapter, so room broadcasts, socket lookups, and evictions reach every instance. Org, team, and project rooms are membership-checked; personal `user:{id}` rooms carry notifications. A membership delete writes its eviction into a durable outbox that a relay drains every minute.
- **Background jobs**: BullMQ queues for email delivery, Excel export, and realtime eviction. Emails and report uploads are claimed in PostgreSQL before they run, so a retry does not repeat a side effect; cron jobs hold a Redis lock through their TTL on success and release it only on failure.
- **Billing**: Stripe Checkout, webhook handling, idempotent plan upgrades/downgrades via `StripeEvent` PK deduplication.
- **AI**: Groq SDK for task suggestions, streamed via SSE. Per-user rate limit: 10 requests/hour via Redis counter.
- **Admin**: Super-admin control plane: ban/unban users, inspect failed BullMQ jobs, view platform stats, restore soft-deleted tasks.

## Tech Stack

| Layer            | Technology                                       |
| ---------------- | ------------------------------------------------ |
| Framework        | NestJS                                           |
| Database         | PostgreSQL via Prisma ORM                        |
| Cache & Queues   | Redis (ioredis, BullMQ, Socket.IO Redis adapter) |
| Real-time        | Socket.IO                                        |
| Auth             | Passport.js (JWT + Google OAuth)                 |
| File storage     | Cloudinary / AWS S3                              |
| Email            | Nodemailer + Handlebars templates                |
| Billing          | Stripe                                           |
| AI               | Groq SDK (streaming SSE)                         |
| Excel export     | ExcelJS                                          |
| Containerisation | Docker + Docker Compose                          |
| CI/CD            | GitHub Actions → Railway                         |

## References

| Resource       | URL                                                      |
| -------------- | -------------------------------------------------------- |
| Swagger UI     | `https://<host>/api/docs`                                |
| Health check   | `https://<host>/health`                                  |
| Stripe billing | `https://<host>/api/v1/billing/plans`                    |
| Prisma docs    | [https://www.prisma.io/docs](https://www.prisma.io/docs) |
| NestJS docs    | [https://docs.nestjs.com](https://docs.nestjs.com)       |
| BullMQ docs    | [https://docs.bullmq.io](https://docs.bullmq.io)         |
| Socket.IO docs | [https://socket.io/docs](https://socket.io/docs)         |
