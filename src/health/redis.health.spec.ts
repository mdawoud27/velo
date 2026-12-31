import { RedisHealthIndicator } from './redis.health';

function makeHealthIndicatorService() {
  const up = jest.fn().mockReturnValue({ redis: { status: 'up' } });
  const down = jest.fn().mockReturnValue({ redis: { status: 'down' } });
  return {
    check: jest.fn().mockReturnValue({ up, down }),
  } as any;
}

function makeRedisService(pingResult: string | Promise<string>, status = 'ready') {
  return {
    getClient: () => ({
      status,
      ping: jest.fn().mockImplementation(() => Promise.resolve(pingResult)),
    }),
  } as any;
}

describe('RedisHealthIndicator', () => {
  it('returns up indicator when redis responds with PONG', async () => {
    const healthService = makeHealthIndicatorService();
    const redisService = makeRedisService('PONG');
    const indicator = new RedisHealthIndicator(healthService, redisService);

    const result = await indicator.pingCheck('redis');

    expect(result).toEqual({ redis: { status: 'up' } });
  });

  it('returns down indicator when redis responds with something other than PONG', async () => {
    const healthService = makeHealthIndicatorService();
    const redisService = makeRedisService('NOPE');
    const indicator = new RedisHealthIndicator(healthService, redisService);

    const result = await indicator.pingCheck('redis');

    expect(result).toEqual({ redis: { status: 'down' } });
  });

  it('returns down indicator when redis ping throws an error', async () => {
    const healthService = makeHealthIndicatorService();
    const redisService = {
      getClient: () => ({
        status: 'ready',
        ping: jest.fn().mockRejectedValue(new Error('Connection lost')),
      }),
    } as any;
    const indicator = new RedisHealthIndicator(healthService, redisService);

    const result = await indicator.pingCheck('redis');

    expect(result).toEqual({ redis: { status: 'down' } });
  });

  it('reports down without pinging while the client is reconnecting', async () => {
    const healthService = makeHealthIndicatorService();
    const ping = jest.fn();
    const redisService = {
      getClient: () => ({ status: 'reconnecting', ping }),
    } as any;
    const indicator = new RedisHealthIndicator(healthService, redisService);

    const result = await indicator.pingCheck('redis');

    expect(result).toEqual({ redis: { status: 'down' } });
    expect(ping).not.toHaveBeenCalled();
  });

  it('reports down when the ping does not answer within the timeout', async () => {
    jest.useFakeTimers();
    try {
      const healthService = makeHealthIndicatorService();
      const redisService = {
        getClient: () => ({
          status: 'ready',
          ping: jest.fn().mockReturnValue(new Promise<string>(() => {})),
        }),
      } as any;
      const indicator = new RedisHealthIndicator(healthService, redisService);

      const resultPromise = indicator.pingCheck('redis');
      await jest.advanceTimersByTimeAsync(2000);

      await expect(resultPromise).resolves.toEqual({ redis: { status: 'down' } });
    } finally {
      jest.useRealTimers();
    }
  });
});
