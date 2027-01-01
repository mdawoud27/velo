import { Notification } from '@prisma/client';

export class NotificationEntity implements Notification {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  isRead: boolean;
  entityType: string;
  entityId: string;
  createdAt: Date;

  constructor(notification: Notification) {
    this.id = notification.id;
    this.userId = notification.userId;
    this.type = notification.type;
    this.title = notification.title;
    this.body = notification.body;
    this.isRead = notification.isRead;
    this.entityType = notification.entityType;
    this.entityId = notification.entityId;
    this.createdAt = notification.createdAt;
  }
}
