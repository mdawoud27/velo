import { Test, TestingModule } from '@nestjs/testing';
import { ServiceMessage } from 'src/common/classes';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

describe('NotificationsController', () => {
  let controller: NotificationsController;
  let service: jest.Mocked<NotificationsService>;

  beforeEach(async () => {
    const mockService = {
      list: jest.fn(),
      markAsRead: jest.fn(),
      markAllAsRead: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [NotificationsController],
      providers: [{ provide: NotificationsService, useValue: mockService }],
    }).compile();

    controller = module.get<NotificationsController>(NotificationsController);
    service = module.get(NotificationsService);
  });

  it('list delegates to service.list with the current user', async () => {
    const page = { data: [], meta: { total: 0 } } as any;
    service.list.mockResolvedValueOnce(page);

    const dto = { page: 1, limit: 10 };
    const result = await controller.list(dto, 'u-1');

    expect(service.list).toHaveBeenCalledWith('u-1', dto);
    expect(result).toBe(page);
  });

  it('markAsRead delegates to service.markAsRead with the current user', async () => {
    const result = await controller.markAsRead('n-1', 'u-1');

    expect(service.markAsRead).toHaveBeenCalledWith('n-1', 'u-1');
    expect(result).toBeInstanceOf(ServiceMessage);
  });

  it('markAllAsRead delegates to service.markAllAsRead with the current user', async () => {
    const result = await controller.markAllAsRead('u-1');

    expect(service.markAllAsRead).toHaveBeenCalledWith('u-1');
    expect(result).toBeInstanceOf(ServiceMessage);
  });
});
