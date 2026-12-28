import { Injectable } from '@nestjs/common';
import { Prisma, SideEffectClaimState } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoggerService } from 'src/logger/logger.service';
import { classifyJobFailure } from '../utils/failure-classification';

/**
 * How long one claim is owned before another worker may take it over. Longer than a
 * normal upload plus email, short enough that a worker that died mid-effect does not
 * block the key until someone notices.
 */
export const DEFAULT_CLAIM_LEASE_MS = 2 * 60 * 1000;

/** A published result must not be lost after the effect landed, so retry the write. */
const RESULT_PERSIST_ATTEMPTS = 3;

export interface ClaimOptions {
  /** Lease length for the claims taken, in milliseconds. */
  leaseMs?: number;
  /** Clock override, so tests can place a claim in the past or the future. */
  now?: Date;
}

export interface ClaimAcquisition {
  /** Keys this invocation owns and must complete, fail or release. */
  acquired: string[];
  /** The key that was already held, when `duplicate` is true. */
  existing: string[];
  /** True when at least one key was already held, so the effect must not run. */
  duplicate: boolean;
}

type ClaimTx = Prisma.TransactionClient;

/**
 * Durable guard for queued side effects, held as a lease.
 *
 * The claim is inserted *before* the effect runs, so a process that dies between the
 * effect and any bookkeeping still leaves the claim behind and the effect is not
 * repeated. Each claim carries a lease: a worker that dies mid-effect stops blocking
 * the key once the lease expires, and a claim that was released by a failure can be
 * taken over by the next attempt. The primary key makes two workers racing on the
 * same key collapse to one winner.
 *
 * Claim lifecycle:
 *
 * | Call       | State after  | Lease        | Claimable again          |
 * | ---------- | ------------ | ------------ | ------------------------ |
 * | `acquire`  | `PENDING`    | now + lease  | no, until the lease ends |
 * | `complete` | `DONE`       | cleared      | no                       |
 * | `release`  | `RELEASED`   | cleared      | yes                      |
 * | `fail`     | `DONE` when the effect may have landed, `RELEASED` when it cannot have | cleared | depends |
 */
@Injectable()
export class SideEffectClaimService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: LoggerService,
  ) {}

  /** Takes one claim. `true` means this caller owns the effect; `false` means it is taken. */
  async claim(key: string, options: ClaimOptions = {}): Promise<boolean> {
    const { acquired, duplicate } = await this.acquire([key], options);
    return !duplicate && acquired.length === 1;
  }

  /**
   * Takes every key for one execution in a single transaction and reports which were
   * already held. Either the whole key set is taken or none of it is: when one key is
   * already held, the rows this invocation took are released again (a claim left
   * behind would make the retry skip an effect that never ran) and the row owned by
   * the other worker is left untouched. A database error rolls the whole transaction
   * back, so a partial acquisition cannot leave a claim behind.
   */
  async acquire(keys: string[], options: ClaimOptions = {}): Promise<ClaimAcquisition> {
    const unique = [...new Set(keys)];
    if (unique.length === 0) return { acquired: [], existing: [], duplicate: false };

    const now = options.now ?? new Date();
    const leaseEnd = new Date(now.getTime() + (options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS));

    return this.prisma.$transaction(async (tx: ClaimTx) => {
      const acquired: string[] = [];

      for (const key of unique) {
        if (await this.take(tx, key, leaseEnd, now)) {
          acquired.push(key);
          continue;
        }

        await this.releaseWithin(tx, acquired);
        return { acquired: [], existing: [key], duplicate: true };
      }

      return { acquired, existing: [], duplicate: false };
    });
  }

  /**
   * Records the effect as done and, when it has an outcome, stores it in the same
   * write: a claim is never marked done without the result a duplicate must return.
   * A result that cannot be persisted releases the claim instead, so a retry redoes
   * the work and publishes it rather than leaving a done claim with no result.
   */
  async complete(keys: string | string[], result?: unknown): Promise<void> {
    const list = this.toList(keys);
    if (list.length === 0) return;

    const data: Prisma.SideEffectClaimUpdateManyMutationInput = {
      state: SideEffectClaimState.DONE,
      lockedUntil: null,
    };
    if (result !== undefined) data.result = JSON.stringify(result);

    try {
      await this.updateWithRetries(list, data);
    } catch (err: unknown) {
      if (result !== undefined) {
        // The effect landed and its outcome has to stay retrievable. Give the claim
        // back so the retry performs the effect again and publishes a result.
        await this.releaseQuietly(list);
      }
      throw err;
    }
  }

  /** The stored outcome of a claimed effect, if one was recorded. */
  async result<T>(key: string): Promise<T | null> {
    const row = await this.prisma.sideEffectClaim.findUnique({ where: { key } });
    if (!row?.result) return null;
    try {
      return JSON.parse(row.result) as T;
    } catch {
      return null;
    }
  }

  /**
   * Handles a failed effect: releases the claim when the effect cannot have landed
   * (so a retry can perform it), marks it done without a result when it may have
   * landed (so a retry does not repeat it), and rethrows — as an UnrecoverableError
   * when the failure is permanent, so BullMQ stops instead of burning the remaining
   * attempts.
   */
  async fail(key: string | string[], error: unknown): Promise<never> {
    const keys = this.toList(key);
    const classification = classifyJobFailure(error);

    if (classification.effectMayHaveLanded) {
      // Keep the claim: mark it done so the lease cannot make a retry repeat an
      // effect that may already have reached the provider.
      await this.complete(keys).catch((err: unknown) => {
        this.logger.warn(
          `Could not close side effect ${keys.join(', ')} after a dispatched failure (${describe(err)}); ` +
            'the claim stays pending until its lease expires',
          SideEffectClaimService.name,
        );
      });
      this.logger.warn(
        `Side effect ${keys.join(', ')} failed after dispatch (${classification.reason}); ` +
          'claim kept so a retry does not repeat it',
        SideEffectClaimService.name,
      );
    } else {
      await this.releaseQuietly(keys);
      this.logger.warn(
        `Side effect ${keys.join(', ')} failed before dispatch (${classification.reason}); claim released`,
        SideEffectClaimService.name,
      );
    }

    throw classification.error;
  }

  /** Drops a claim so a later attempt can perform the effect again. */
  async release(key: string | string[]): Promise<void> {
    const keys = this.toList(key);
    if (keys.length === 0) return;

    await this.prisma.sideEffectClaim.updateMany({
      where: { key: { in: keys }, state: { not: SideEffectClaimState.DONE } },
      data: { state: SideEffectClaimState.RELEASED, lockedUntil: null, result: null },
    });
  }

  /**
   * Inserts the claim, or takes over a row whose lease has expired or that was
   * released. `false` means another owner holds it.
   */
  private async take(tx: ClaimTx, key: string, leaseEnd: Date, now: Date): Promise<boolean> {
    // `skipDuplicates` compiles to INSERT ... ON CONFLICT DO NOTHING, so a key that is
    // already claimed reports zero rows instead of raising a unique violation. Raising
    // would abort the surrounding transaction in PostgreSQL, and the takeover below
    // could not run inside it.
    const inserted = await tx.sideEffectClaim.createMany({
      data: [{ key, state: SideEffectClaimState.PENDING, lockedUntil: leaseEnd }],
      skipDuplicates: true,
    });
    if (inserted.count === 1) return true;

    const takeover = await tx.sideEffectClaim.updateMany({
      where: {
        key,
        OR: [
          { state: SideEffectClaimState.RELEASED },
          // A pending row with no lease cannot belong to a live worker.
          { state: SideEffectClaimState.PENDING, lockedUntil: null },
          { state: SideEffectClaimState.PENDING, lockedUntil: { lt: now } },
        ],
      },
      data: { state: SideEffectClaimState.PENDING, lockedUntil: leaseEnd, result: null },
    });

    return takeover.count === 1;
  }

  /** Releases only the keys this invocation took, inside its own transaction. */
  private async releaseWithin(tx: ClaimTx, keys: string[]): Promise<void> {
    if (keys.length === 0) return;

    await tx.sideEffectClaim.updateMany({
      where: { key: { in: keys }, state: { not: SideEffectClaimState.DONE } },
      data: { state: SideEffectClaimState.RELEASED, lockedUntil: null, result: null },
    });
  }

  private async updateWithRetries(
    keys: string[],
    data: Prisma.SideEffectClaimUpdateManyMutationInput,
  ): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= RESULT_PERSIST_ATTEMPTS; attempt++) {
      try {
        await this.prisma.sideEffectClaim.updateMany({ where: { key: { in: keys } }, data });
        return;
      } catch (err: unknown) {
        lastError = err;
        if (attempt < RESULT_PERSIST_ATTEMPTS) await delay(attempt * 25);
      }
    }

    throw lastError;
  }

  private async releaseQuietly(keys: string[]): Promise<void> {
    try {
      await this.release(keys);
    } catch (err: unknown) {
      // The lease still frees the key, so a failed release is recoverable.
      this.logger.warn(
        `Could not release side effect ${keys.join(', ')}: ${describe(err)}; the lease will expire`,
        SideEffectClaimService.name,
      );
    }
  }

  private toList(key: string | string[]): string[] {
    return Array.isArray(key) ? [...new Set(key)] : [key];
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
