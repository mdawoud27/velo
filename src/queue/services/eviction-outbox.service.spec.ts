import { EvictionOutboxStatus } from '@prisma/client';
import { RealtimeEvictionJobType } from '../constants';
import { EvictionOutboxService } from './eviction-outbox.service';

function makePrisma() {
  return {
    evictionOutbox: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue(undefined),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  } as any;
}

function makeQueue() {
  return { enqueueEviction: jest.fn().mockResolvedValue({ id: 'job-1' }) } as any;
}

function makeLogger() {
  return { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
}

const payload = { userId: 'u-1', room: 'team:t-1', reason: 'Removed from team' };

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'row-1',
  type: RealtimeEvictionJobType.EVICT_FROM_ROOM,
  payload,
  status: EvictionOutboxStatus.PENDING,
  attempts: 0,
  ...overrides,
});

describe('EvictionOutboxService', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let queue: ReturnType<typeof makeQueue>;
  let service: EvictionOutboxService;

  beforeEach(() => {
    prisma = makePrisma();
    queue = makeQueue();
    service = new EvictionOutboxService(prisma, queue, makeLogger());
  });

  describe('record', () => {
    it('writes the intent through the caller transaction client', async () => {
      const tx = { evictionOutbox: { create: jest.fn().mockResolvedValue(undefined) } } as any;

      await service.record(tx, { type: RealtimeEvictionJobType.EVICT_FROM_ROOM, payload });

      expect(tx.evictionOutbox.create).toHaveBeenCalledWith({
        data: { type: RealtimeEvictionJobType.EVICT_FROM_ROOM, payload },
      });
      // Nothing is enqueued from inside the transaction.
      expect(queue.enqueueEviction).not.toHaveBeenCalled();
    });
  });

  describe('drain', () => {
    it('claims a pending row, enqueues it and marks it sent', async () => {
      prisma.evictionOutbox.findMany.mockResolvedValueOnce([row()]);

      const sent = await service.drain();

      expect(sent).toBe(1);
      expect(prisma.evictionOutbox.updateMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: expect.objectContaining({ id: 'row-1' }),
          data: expect.objectContaining({
            status: EvictionOutboxStatus.CLAIMED,
            attempts: { increment: 1 },
          }),
        }),
      );
      expect(queue.enqueueEviction).toHaveBeenCalledWith(payload);
      expect(prisma.evictionOutbox.updateMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: { id: 'row-1', status: EvictionOutboxStatus.CLAIMED },
          data: expect.objectContaining({ status: EvictionOutboxStatus.SENT }),
        }),
      );
    });

    it('leaves the row pending when the enqueue fails, so the next pass retries it', async () => {
      prisma.evictionOutbox.findMany.mockResolvedValueOnce([row()]);
      queue.enqueueEviction.mockRejectedValueOnce(new Error('redis is down'));

      const sent = await service.drain();

      expect(sent).toBe(0);
      expect(prisma.evictionOutbox.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { id: 'row-1', status: EvictionOutboxStatus.CLAIMED },
          data: expect.objectContaining({
            status: EvictionOutboxStatus.PENDING,
            claimedAt: null,
            lastError: 'redis is down',
          }),
        }),
      );

      // The next pass picks the row up again and sends it once Redis is back.
      prisma.evictionOutbox.findMany.mockResolvedValueOnce([row({ attempts: 1 })]);
      await expect(service.drain()).resolves.toBe(1);
      expect(queue.enqueueEviction).toHaveBeenCalledTimes(2);
    });

    it('does not enqueue a row another relay claimed first', async () => {
      prisma.evictionOutbox.findMany.mockResolvedValueOnce([row()]);
      // The conditional claim matched nothing: another pass owns the row.
      prisma.evictionOutbox.updateMany.mockResolvedValueOnce({ count: 0 });

      const sent = await service.drain();

      expect(sent).toBe(0);
      expect(queue.enqueueEviction).not.toHaveBeenCalled();
    });

    it('picks up a claim whose relay died before enqueuing it', async () => {
      prisma.evictionOutbox.findMany.mockResolvedValueOnce([
        row({ status: EvictionOutboxStatus.CLAIMED }),
      ]);

      await expect(service.drain()).resolves.toBe(1);
      expect(queue.enqueueEviction).toHaveBeenCalledTimes(1);
    });
  });
});
