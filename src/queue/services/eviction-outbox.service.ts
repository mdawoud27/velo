import { Injectable } from '@nestjs/common';
import { EvictionOutboxStatus, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoggerService } from 'src/logger/logger.service';
import { RealtimeEvictionJobType } from '../constants';
import { EvictFromRoomPayload } from '../interfaces';
import { RealtimeEvictionQueueService } from './realtime-eviction-queue.service';

/** Rows one relay pass handles, so a backlog is drained over several passes. */
const DEFAULT_BATCH_SIZE = 50;

/**
 * How long a claimed row belongs to the relay that took it. A relay that dies after
 * claiming a row must not hide it from every later pass, so a claim older than this
 * is takeable again.
 */
export const OUTBOX_CLAIM_LEASE_MS = 60 * 1000;

export interface EvictionOutboxEntry {
  type: RealtimeEvictionJobType;
  payload: EvictFromRoomPayload;
}

/**
 * Durable record of a realtime eviction that has to happen.
 *
 * The eviction used to be enqueued after the membership row was already deleted, so a
 * Redis failure left a removed member still joined to the room. The intent is now
 * written in the same transaction as the delete, and a relay enqueues it afterwards:
 * the delete and the eviction can no longer disagree, and an enqueue that fails is
 * retried on the next pass instead of being lost.
 */
@Injectable()
export class EvictionOutboxService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: RealtimeEvictionQueueService,
    private readonly logger: LoggerService,
  ) {}

  /**
   * Writes the intent inside the caller's transaction, so the row exists exactly when
   * the change that needs evicting is committed.
   */
  async record(tx: Prisma.TransactionClient, entry: EvictionOutboxEntry): Promise<void> {
    await tx.evictionOutbox.create({
      data: {
        type: entry.type,
        payload: entry.payload as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Best-effort immediate pass, so an eviction normally happens right away. A failure
   * is logged and left to the scheduled relay: the row is still pending.
   */
  kick(): void {
    void this.drain().catch((err: unknown) => {
      this.logger.error(
        'Eviction outbox relay pass failed; pending rows stay queued for the next pass',
        err instanceof Error ? err : undefined,
        EvictionOutboxService.name,
      );
    });
  }

  /**
   * Sends every claimable row, one at a time, and reports how many were enqueued.
   *
   * A row is claimed with an atomic conditional update before it is enqueued, so two
   * relay passes (the scheduled one and an immediate kick, or two hosts) cannot both
   * enqueue it. The claim is only released again when the enqueue fails, which leaves
   * the row pending for the next pass.
   */
  async drain(batchSize = DEFAULT_BATCH_SIZE): Promise<number> {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - OUTBOX_CLAIM_LEASE_MS);

    const rows = await this.prisma.evictionOutbox.findMany({
      where: {
        OR: [
          { status: EvictionOutboxStatus.PENDING },
          { status: EvictionOutboxStatus.CLAIMED, claimedAt: { lt: staleBefore } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });

    let sent = 0;

    for (const row of rows) {
      if (!(await this.claim(row.id, now, staleBefore))) continue;

      try {
        await this.enqueue(row.type, row.payload as unknown as EvictFromRoomPayload);
      } catch (err: unknown) {
        await this.release(row.id, err);
        continue;
      }

      await this.prisma.evictionOutbox.updateMany({
        where: { id: row.id, status: EvictionOutboxStatus.CLAIMED },
        data: { status: EvictionOutboxStatus.SENT, sentAt: new Date(), lastError: null },
      });
      sent++;
    }

    return sent;
  }

  private async enqueue(type: string, payload: EvictFromRoomPayload): Promise<void> {
    if (type === (RealtimeEvictionJobType.EVICT_FROM_ROOM as string)) {
      await this.queue.enqueueEviction(payload);
      return;
    }

    // A row with no handler would otherwise be retried forever, so it is failed
    // loudly instead of silently blocking the queue.
    throw new Error(`Unknown eviction outbox type: ${type}`);
  }

  /** Takes the row only if nobody else holds it. */
  private async claim(id: string, now: Date, staleBefore: Date): Promise<boolean> {
    const { count } = await this.prisma.evictionOutbox.updateMany({
      where: {
        id,
        OR: [
          { status: EvictionOutboxStatus.PENDING },
          { status: EvictionOutboxStatus.CLAIMED, claimedAt: { lt: staleBefore } },
        ],
      },
      data: {
        status: EvictionOutboxStatus.CLAIMED,
        claimedAt: now,
        attempts: { increment: 1 },
      },
    });

    return count === 1;
  }

  /** Gives the row back after a failed enqueue, so the next pass retries it. */
  private async release(id: string, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);

    this.logger.warn(
      `Could not enqueue eviction outbox row ${id} (${message}); leaving it pending for the next pass`,
      EvictionOutboxService.name,
    );

    try {
      await this.prisma.evictionOutbox.updateMany({
        where: { id, status: EvictionOutboxStatus.CLAIMED },
        data: { status: EvictionOutboxStatus.PENDING, claimedAt: null, lastError: message },
      });
    } catch (updateErr: unknown) {
      // The claim lease makes the row takeable again even when this write fails.
      this.logger.warn(
        `Could not return eviction outbox row ${id} to pending: ${describe(updateErr)}; the claim lease will expire`,
        EvictionOutboxService.name,
      );
    }
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
