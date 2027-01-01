import { Controller, Get, Param, ParseUUIDPipe, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/auth/decorators';
import { ServiceMessage } from 'src/common/classes';
import {
  ApiErrorResponses,
  ApiMessageResponse,
  ApiPaginatedDataResponse,
  ResponseMessage,
} from 'src/common/decorators';
import { ListNotificationsDto } from './dtos';
import { NotificationEntity } from './entities';
import { NotificationsService } from './notifications.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  @ResponseMessage('Notifications listed successfully.')
  @ApiOperation({ summary: 'List the current user notifications' })
  @ApiPaginatedDataResponse(NotificationEntity, 'Notifications listed successfully.')
  @ApiErrorResponses(401, 422)
  async list(@Query() dto: ListNotificationsDto, @CurrentUser('sub') userId: string) {
    return this.notificationsService.list(userId, dto);
  }

  @Patch('read-all')
  @ResponseMessage('All notifications marked as read.')
  @ApiOperation({ summary: 'Mark every notification as read' })
  @ApiMessageResponse('All notifications marked as read.')
  @ApiErrorResponses(401)
  async markAllAsRead(@CurrentUser('sub') userId: string) {
    await this.notificationsService.markAllAsRead(userId);
    return new ServiceMessage('All notifications marked as read.');
  }

  @Patch(':id/read')
  @ResponseMessage('Notification marked as read.')
  @ApiOperation({ summary: 'Mark one notification as read' })
  @ApiMessageResponse('Notification marked as read.')
  @ApiErrorResponses(401)
  async markAsRead(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') userId: string) {
    await this.notificationsService.markAsRead(id, userId);
    return new ServiceMessage('Notification marked as read.');
  }
}
