import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoggerService } from 'src/logger/logger.service';
import { classifyJobFailure } from '../utils/failure-classification';

const UNIQUE_VIOLATION = 'P2002';

/**
 * Durable guard for queued side effects.
 *
 * The claim is inserted *before* the effect runs, so a process that dies between
 * the effect and any bookkeeping still leaves the claim behind and the effect is
 * not repeated. The insert is the atomic step: the primary key makes two workers
 * racing on the same key collapse to one winner, and a unique violation means
 * "already done".
 */
@Injectable()
export class SideEffectClaimService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: LoggerService,
  ) {}

  /** Takes the claim. `true` means this caller owns the effect; `false` means it already ran. */
  async claim(key: string): Promise<boolean> {
    try {
      await this.prisma.sideEffectClaim.create({ data: { key } });
      return true;
    } catch (err: unknown) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }

  /** Records the effect's outcome on the claim so a skipped duplicate can return it. */
  async succeed(key: string, result?: unknown): Promise<void> {
    if (result === undefined) return;
    try {
      await this.prisma.sideEffectClaim.update({
        where: { key },
        data: { result: JSON.stringify(result) },
      });
    } catch (err: unknown) {
      // The claim itself still stands; a duplicate will simply return no result.
      this.logger.warn(
        `Could not store the result of side effect ${key}: ${describe(err)}`,
        SideEffectClaimService.name,
      );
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
   * (so a retry can perform it), keeps it when it may have landed (so a retry does
   * not repeat it), and rethrows — as an UnrecoverableError when the failure is
   * permanent, so BullMQ stops instead of burning the remaining attempts.
   */
  async fail(key: string | string[], error: unknown): Promise<never> {
    const keys = Array.isArray(key) ? key : [key];
    const classification = classifyJobFailure(error);

    if (classification.effectMayHaveLanded) {
      this.logger.warn(
        `Side effect ${keys.join(', ')} failed after dispatch (${classification.reason}); ` +
          'claim kept so a retry does not repeat it',
        SideEffectClaimService.name,
      );
    } else {
      await this.release(keys);
      this.logger.warn(
        `Side effect ${keys.join(', ')} failed before dispatch (${classification.reason}); claim released`,
        SideEffectClaimService.name,
      );
    }

    throw classification.error;
  }

  /** Drops a claim so a later attempt can perform the effect again. */
  async release(key: string | string[]): Promise<void> {
    const keys = Array.isArray(key) ? key : [key];
    await this.prisma.sideEffectClaim.deleteMany({ where: { key: { in: keys } } });
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
