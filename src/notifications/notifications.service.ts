import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PaginatedPayload } from 'src/common/types';
import { buildPaginationMeta } from 'src/common/utils';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { CreateNotificationDto, ListNotificationsDto } from './dtos';
import { NotificationEntity } from './entities';

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: RealtimeGateway,
  ) {}

  async create(data: CreateNotificationDto): Promise<void> {
    const notification = await this.prisma.notification.create({ data });
    this.gateway.emitNotification(data.userId, notification);
  }

  async createBulk(notifications: CreateNotificationDto[]): Promise<void> {
    const created = await this.prisma.notification.createManyAndReturn({ data: notifications });
    created.forEach((n) => {
      this.gateway.emitNotification(n.userId, n);
    });
  }

  async list(
    userId: string,
    dto: ListNotificationsDto,
  ): Promise<PaginatedPayload<NotificationEntity>> {
    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(dto.isRead !== undefined && { isRead: dto.isRead }),
    };

    const [notifications, total] = await this.prisma.$transaction([
      this.prisma.notification.findMany({
        where,
        skip: (dto.page - 1) * dto.limit,
        take: dto.limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.notification.count({ where }),
    ]);

    return {
      meta: buildPaginationMeta(total, dto.page, dto.limit),
      data: notifications.map((notification) => new NotificationEntity(notification)),
    };
  }

  async markAsRead(id: string, userId: string): Promise<void> {
    await this.prisma.notification.updateMany({
      where: { id, userId },
      data: { isRead: true },
    });
  }

  async markAllAsRead(userId: string): Promise<void> {
    await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
  }
}
