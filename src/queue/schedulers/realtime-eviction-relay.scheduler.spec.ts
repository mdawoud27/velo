import { RealtimeEvictionRelayScheduler } from './realtime-eviction-relay.scheduler';

function makeOutbox() {
  return { drain: jest.fn().mockResolvedValue(0) } as any;
}

function makeLogger() {
  return { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
}

describe('RealtimeEvictionRelayScheduler', () => {
  let outbox: ReturnType<typeof makeOutbox>;
  let logger: ReturnType<typeof makeLogger>;
  let scheduler: RealtimeEvictionRelayScheduler;

  beforeEach(() => {
    outbox = makeOutbox();
    logger = makeLogger();
    scheduler = new RealtimeEvictionRelayScheduler(outbox, logger);
  });

  describe('relayPendingEvictions', () => {
    it('drains the outbox once per pass', async () => {
      outbox.drain.mockResolvedValue(2);

      await scheduler.relayPendingEvictions();

      expect(outbox.drain).toHaveBeenCalledTimes(1);
    });

    it('logs how many evictions the pass enqueued', async () => {
      outbox.drain.mockResolvedValue(3);

      await scheduler.relayPendingEvictions();

      expect(logger.log).toHaveBeenCalledWith('Eviction outbox relay: 3 eviction(s) enqueued');
    });

    it('stays quiet when the pass had nothing to send', async () => {
      outbox.drain.mockResolvedValue(0);

      await scheduler.relayPendingEvictions();

      expect(logger.log).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('swallows a failed pass so the next cron fire still runs', async () => {
      const error = new Error('redis down');
      outbox.drain.mockRejectedValue(error);

      await expect(scheduler.relayPendingEvictions()).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith(
        'Eviction outbox relay failed; pending rows stay queued for the next pass',
        error,
        RealtimeEvictionRelayScheduler.name,
      );
    });

    it('logs a rejection that is not an Error without a cause', async () => {
      outbox.drain.mockRejectedValue('redis down');

      await scheduler.relayPendingEvictions();

      expect(logger.error).toHaveBeenCalledWith(
        'Eviction outbox relay failed; pending rows stay queued for the next pass',
        undefined,
        RealtimeEvictionRelayScheduler.name,
      );
    });
  });

  describe('runNow', () => {
    it('returns the number of rows the drain enqueued', async () => {
      outbox.drain.mockResolvedValue(4);

      await expect(scheduler.runNow()).resolves.toBe(4);
      expect(outbox.drain).toHaveBeenCalledTimes(1);
    });

    it('lets a drain failure through to the caller', async () => {
      outbox.drain.mockRejectedValue(new Error('redis down'));

      await expect(scheduler.runNow()).rejects.toThrow('redis down');
    });
  });
});
