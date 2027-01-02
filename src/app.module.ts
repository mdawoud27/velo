import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from './prisma/prisma.module';
import { LoggerModule } from './logger/logger.module';
import { RedisModule } from './redis/redis.module';
import { HealthModule } from './health/health.module';
import { QueueModule } from './queue/queue.module';
import { MailModule } from './mail/mail.module';
import { AuthModule } from './auth/auth.module';
import { AppController } from './app.controller';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { BanGuard, JwtAuthGuard, RolesGuard } from './auth/guards';
import { OAuthModule } from './auth/oauth/oauth.module';
import { UsersModule } from './users/users.module';
import { ResponseInterceptor } from './common/interceptors';
import {
  HttpResponseFilter,
  PrismaExceptionFilter,
  UnhandledExceptionFilter,
} from './common/filters';
import { OrganizationsModule } from './organizations/organizations.module';
import { TeamsModule } from './teams/teams.module';
import { ProjectsModule } from './projects/projects.module';
import { ActivityModule } from './activity/activity.module';
import { TasksModule } from './tasks/tasks.module';
import { CacheModule } from './cache/cache.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { NotificationsModule } from './notifications/notifications.module';
import { RealtimeModule } from './realtime/realtime.module';
import { CommentsModule } from './comments/comments.module';
import { CloudinaryModule } from './cloudinary/cloudinary.module';
import { BillingModule } from './billing/billing.module';
import { AiModule } from './ai/ai.module';
import { ScheduleModule } from '@nestjs/schedule';
import { AdminModule } from './admin/admin.module';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { validateConfig } from './config/config.validation';

@Module({
  imports: [
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'public'),
      exclude: ['/', '/index.html'],
    }),
    PrismaModule,
    ConfigModule.forRoot({ isGlobal: true, validate: validateConfig }),
    LoggerModule,
    RedisModule,
    HealthModule,
    QueueModule,
    MailModule,
    AuthModule,
    OAuthModule,
    UsersModule,
    OrganizationsModule,
    TeamsModule,
    ProjectsModule,
    ActivityModule,
    TasksModule,
    CacheModule,
    IdempotencyModule,
    RealtimeModule,
    NotificationsModule,
    CommentsModule,
    CloudinaryModule,
    BillingModule,
    AiModule,
    ScheduleModule.forRoot(),
    AdminModule,
    ThrottlerModule.forRoot([
      {
        name: 'global',
        ttl: 60000,
        limit: 100,
      },
    ]),
  ],
  controllers: [AppController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: BanGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_FILTER, useClass: UnhandledExceptionFilter },
    { provide: APP_FILTER, useClass: HttpResponseFilter },
    { provide: APP_FILTER, useClass: PrismaExceptionFilter },
  ],
})
export class AppModule {}
