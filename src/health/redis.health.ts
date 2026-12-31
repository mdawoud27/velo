import { Injectable } from '@nestjs/common';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import { RedisService } from 'src/redis/redis.service';

const PING_TIMEOUT_MS = 2000;

@Injectable()
export class RedisHealthIndicator {
  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly redisService: RedisService,
  ) {}

  async pingCheck(key: string): Promise<HealthIndicatorResult> {
    const indicator = this.healthIndicatorService.check(key);
    const client = this.redisService.getClient();

    // ioredis queues commands while it reconnects, so a ping issued in that state
    // never settles: the readiness request would hang instead of failing.
    if (client.status !== 'ready') {
      return indicator.down({ redisStatus: client.status });
    }

    try {
      const result = await this.withTimeout(client.ping(), PING_TIMEOUT_MS);
      return result === 'PONG' ? indicator.up() : indicator.down();
    } catch {
      return indicator.down();
    }
  }

  private async withTimeout<T>(command: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        command,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('redis ping timed out')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
