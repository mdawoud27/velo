import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LoggerService } from 'src/logger/logger.service';
import { EvictionOutboxService } from '../services/eviction-outbox.service';

/**
 * Drains the eviction outbox. Membership changes already kick the relay immediately,
 * so this pass exists for the rows that kick could not send: a Redis outage, or a
 * process that died between the commit and the enqueue.
 */
@Injectable()
export class RealtimeEvictionRelayScheduler {
  constructor(
    private readonly outbox: EvictionOutboxService,
    private readonly logger: LoggerService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async relayPendingEvictions(): Promise<void> {
    try {
      const sent = await this.outbox.drain();
      if (sent > 0) this.logger.log(`Eviction outbox relay: ${sent} eviction(s) enqueued`);
    } catch (err: unknown) {
      this.logger.error(
        'Eviction outbox relay failed; pending rows stay queued for the next pass',
        err instanceof Error ? err : undefined,
        RealtimeEvictionRelayScheduler.name,
      );
    }
  }

  // Testable: call directly without waiting for cron fire
  async runNow(): Promise<number> {
    return this.outbox.drain();
  }
}
