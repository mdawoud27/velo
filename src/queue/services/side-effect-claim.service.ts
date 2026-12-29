import { Injectable } from '@nestjs/common';
import { Prisma, SideEffectClaimState } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoggerService } from 'src/logger/logger.service';
import { classifyJobFailure } from '../utils/failure-classification';
import { leaseLostError } from '../utils/claim-errors';

/**
 * How long one claim is owned before another worker may take it over. Longer than a
 * normal upload plus email, short enough that a worker that died mid-effect does not
 * block the key until someone notices.
 */
export const DEFAULT_CLAIM_LEASE_MS = 2 * 60 * 1000;

/** A published result must not be lost after the effect landed, so retry the write. */
const RESULT_PERSIST_ATTEMPTS = 3;

/** The request a claimed effect belongs to, recorded on the row when it is taken. */
export interface ClaimIdentity {
  projectId: string | null;
  requesterId: string | null;
}

export interface ClaimOptions {
  /** Lease length for the claims taken, in milliseconds. */
  leaseMs?: number;
  /** Clock override, so tests can place a claim in the past or the future. */
  now?: Date;
  /**
   * Whose request the effect belongs to. Written to the rows this invocation takes, so a
   * later reader can authorize a status poll once queue retention has dropped the job
   * that carried the same identity.
   */
  identity?: Partial<ClaimIdentity>;
}

/**
 * What `acquire` found for one key set:
 *
 * - `acquired`: this caller owns every key and must complete, fail or release them.
 * - `done`: the effect is recorded as performed, and its stored result is the answer.
 * - `uncertain`: an earlier attempt may have performed the effect without recording
 *   an outcome. It must not be repeated, and it must not be reported as completed.
 * - `held`: another worker's lease is still running. The effect must not run here
 *   yet; a retry lands after that lease is completed or expires.
 */
export type ClaimOutcome = 'acquired' | 'done' | 'uncertain' | 'held';

/**
 * The result of taking a key set. `token` is the ownership token stored on the rows
 * this invocation took, and is required to complete, release or fail them; without
 * it a stalled worker that resumes after a takeover cannot touch the new owner's row.
 */
export type ClaimAcquisition =
  | { outcome: 'acquired'; acquired: string[]; existing: string[]; token: string; heldUntil: null }
  | { outcome: 'done'; acquired: string[]; existing: string[]; token: null; heldUntil: null }
  | { outcome: 'uncertain'; acquired: string[]; existing: string[]; token: null; heldUntil: null }
  | {
      outcome: 'held';
      acquired: string[];
      existing: string[];
      token: null;
      heldUntil: Date | null;
    };

/** A claim row as a caller sees it, for status reporting. */
export interface ClaimSnapshot {
  state: SideEffectClaimState;
  result: string | null;
  ownerToken: string | null;
  lockedUntil: Date | null;
  projectId: string | null;
  requesterId: string | null;
}

type ClaimTx = Prisma.TransactionClient;

/** What `take` found for one key inside the acquisition transaction. */
type TakeOutcome =
  | { status: 'acquired' }
  | { status: 'done' }
  | { status: 'uncertain' }
  | { status: 'held'; until: Date | null };

/**
 * Durable guard for queued side effects, held as a lease.
 *
 * The claim is inserted *before* the effect runs, so a process that dies between the
 * effect and any bookkeeping still leaves the claim behind and the effect is not
 * repeated. Each claim carries a lease and an ownership token: a worker that dies
 * mid-effect stops blocking the key once the lease expires, and only the worker
 * holding the current token can complete or release the row. The primary key makes
 * two workers racing on the same key collapse to one winner.
 *
 * Claim lifecycle:
 *
 * | Call       | State after | Lease   | Claimable again         |
 * | ---------- | ----------- | ------- | ----------------------- |
 * | `acquire`  | `PENDING`   | now + lease | no, until the lease ends |
 * | `markDispatched` | `PENDING` | unchanged | no, and never again: an expired claim with a dispatch marker goes `UNCERTAIN` |
 * | `complete` | `DONE`      | cleared | no                      |
 * | `release`  | `RELEASED`  | cleared | yes                     |
 * | `fail`     | `UNCERTAIN` when the effect may have landed, `RELEASED` when it cannot have | cleared | `UNCERTAIN` never; `RELEASED` yes |
 *
 * A lease alone cannot separate a worker that died before the provider call from one
 * that died after it. `markDispatched` records that boundary, so an expired claim is
 * taken over only when nothing was dispatched; one that was is moved to `UNCERTAIN`
 * and the job stops. That is the honest boundary: once the call is in flight the
 * system cannot know whether it landed, so it stops rather than guesses.
 */
@Injectable()
export class SideEffectClaimService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: LoggerService,
  ) {}

  /** Takes one claim and reports which case it hit. */
  async claim(key: string, options: ClaimOptions = {}): Promise<ClaimOutcome> {
    const acquisition = await this.acquire([key], options);
    return acquisition.outcome;
  }

  /**
   * Takes every key for one execution in a single transaction and reports which case
   * it hit. Either the whole key set is taken or none of it is: when one key is
   * already held, the rows this invocation took are released again (a claim left
   * behind would make the retry skip an effect that never ran) and the row owned by
   * the other worker is left untouched. A database error rolls the whole transaction
   * back, so a partial acquisition cannot leave a claim behind.
   *
   * A row that is already `DONE` or `UNCERTAIN` is never taken over: both mean an
   * earlier attempt reached the effect, so repeating it could duplicate the effect.
   */
  async acquire(keys: string[], options: ClaimOptions = {}): Promise<ClaimAcquisition> {
    const unique = [...new Set(keys)];
    const now = options.now ?? new Date();
    const leaseEnd = new Date(now.getTime() + (options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS));
    const token = randomUUID();

    if (unique.length === 0) {
      return { outcome: 'acquired', acquired: [], existing: [], token, heldUntil: null };
    }

    return this.prisma.$transaction(async (tx: ClaimTx): Promise<ClaimAcquisition> => {
      const acquired: string[] = [];

      for (const key of unique) {
        const outcome = await this.take(tx, key, leaseEnd, now, token, options.identity);
        if (outcome.status === 'acquired') {
          acquired.push(key);
          continue;
        }

        await this.releaseWithin(tx, acquired, token);

        if (outcome.status === 'held') {
          return {
            outcome: 'held',
            acquired: [],
            existing: [key],
            token: null,
            heldUntil: outcome.until,
          };
        }

        if (outcome.status === 'uncertain') {
          return {
            outcome: 'uncertain',
            acquired: [],
            existing: [key],
            token: null,
            heldUntil: null,
          };
        }

        return { outcome: 'done', acquired: [], existing: [key], token: null, heldUntil: null };
      }

      return { outcome: 'acquired', acquired, existing: [], token, heldUntil: null };
    });
  }

  /**
   * Records that the provider call is about to be made. The write is its own statement
   * and the caller must not dispatch if it fails: a call made without the marker looks
   * exactly like one that never left, and the retry after the lease expires would
   * repeat the effect.
   *
   * A zero-row update means this token no longer owns the claim, so the caller is about
   * to make a provider call it does not own and must stop instead.
   */
  async markDispatched(key: string | string[], token: string): Promise<void> {
    const keys = this.toList(key);
    if (keys.length === 0) return;

    const { count } = await this.prisma.sideEffectClaim.updateMany({
      where: { key: { in: keys }, ownerToken: token, state: SideEffectClaimState.PENDING },
      data: { dispatchedAt: new Date() },
    });

    if (count !== keys.length) throw leaseLostError(keys);
  }

  /**
   * Records the effect as done and, when it has an outcome, stores it in the same
   * write: a claim is never marked done without the result a duplicate must return.
   * A result that cannot be persisted releases the claim instead, so a retry redoes
   * the work and publishes it rather than leaving a done claim with no result.
   *
   * The update is keyed by the ownership token, so a worker that resumes after its
   * lease was taken over cannot overwrite the new owner's row. Zero matching rows
   * means exactly that, and is thrown rather than reported as success.
   */
  async complete(keys: string | string[], token: string, result?: unknown): Promise<void> {
    const list = this.toList(keys);
    if (list.length === 0) return;

    const data: Prisma.SideEffectClaimUpdateManyMutationInput = {
      state: SideEffectClaimState.DONE,
      lockedUntil: null,
    };
    if (result !== undefined) data.result = JSON.stringify(result);

    let updated: number;
    try {
      updated = await this.updateWithRetries(list, token, data);
    } catch (err: unknown) {
      if (result !== undefined) {
        // The effect landed and its outcome has to stay retrievable. Give the claim
        // back so the retry performs the effect again and publishes a result.
        await this.releaseQuietly(list, token);
      }
      throw err;
    }

    if (updated !== list.length) throw leaseLostError(list);
  }

  /** The claim row for a key, for callers that report its state. */
  async lookup(key: string): Promise<ClaimSnapshot | null> {
    return this.prisma.sideEffectClaim.findUnique({
      where: { key },
      select: {
        state: true,
        result: true,
        ownerToken: true,
        lockedUntil: true,
        projectId: true,
        requesterId: true,
      },
    });
  }

  /** The stored outcome of a claimed effect, if one was recorded. */
  async result<T>(key: string): Promise<T | null> {
    const row = await this.lookup(key);
    if (!row?.result) return null;
    try {
      return JSON.parse(row.result) as T;
    } catch {
      return null;
    }
  }

  /**
   * Handles a failed effect: releases the claim when the effect cannot have landed
   * (so a retry can perform it), marks it `UNCERTAIN` when it may have landed (so a
   * retry neither repeats it nor reports it as completed), and rethrows — as an
   * UnrecoverableError when the failure is permanent, so BullMQ stops instead of
   * burning the remaining attempts.
   */
  async fail(key: string | string[], token: string, error: unknown): Promise<never> {
    const keys = this.toList(key);
    const classification = classifyJobFailure(error);

    if (classification.effectMayHaveLanded) {
      // Keep the claim, but record that its outcome is unknown: a retry must not
      // repeat an effect that may already have reached the provider, and must not
      // report the job as completed either.
      await this.markUncertain(keys, token).catch((err: unknown) => {
        this.logger.warn(
          `Could not mark side effect ${keys.join(', ')} as uncertain after a dispatched failure (${describe(err)}); ` +
            'the claim stays pending until its lease expires',
          SideEffectClaimService.name,
        );
      });
      this.logger.warn(
        `Side effect ${keys.join(', ')} failed after dispatch (${classification.reason}); ` +
          'claim marked uncertain so a retry does not repeat it',
        SideEffectClaimService.name,
      );
    } else {
      await this.releaseQuietly(keys, token);
      this.logger.warn(
        `Side effect ${keys.join(', ')} failed before dispatch (${classification.reason}); claim released`,
        SideEffectClaimService.name,
      );
    }

    throw classification.error;
  }

  /**
   * Drops a claim so a later attempt can perform the effect again. `false` means the
   * token no longer owns the claim: another worker has taken it over, and this
   * attempt must not touch its row.
   */
  async release(key: string | string[], token: string): Promise<boolean> {
    const keys = this.toList(key);
    if (keys.length === 0) return true;

    const { count } = await this.prisma.sideEffectClaim.updateMany({
      where: {
        key: { in: keys },
        ownerToken: token,
        // An effect that may have landed keeps its `UNCERTAIN` row: releasing it
        // would let the next attempt repeat the effect.
        state: { in: [SideEffectClaimState.PENDING, SideEffectClaimState.RELEASED] },
      },
      data: { state: SideEffectClaimState.RELEASED, lockedUntil: null, result: null },
    });

    if (count === keys.length) return true;

    // Nothing was released: either this token still owns a claim that is already done
    // (nothing to give back), or another worker took the claim over.
    const owned = await this.prisma.sideEffectClaim.count({
      where: { key: { in: keys }, ownerToken: token },
    });
    if (owned === keys.length) return false;

    this.logger.warn(
      `Lost the lease on side effect ${keys.join(', ')} before releasing it: another worker took it over`,
      SideEffectClaimService.name,
    );
    return false;
  }

  /**
   * Inserts the claim, or takes over a row whose lease has expired or that was
   * released. Anything else is reported as the case it is: `done`, `uncertain` or
   * still `held` by a live lease.
   */
  private async take(
    tx: ClaimTx,
    key: string,
    leaseEnd: Date,
    now: Date,
    token: string,
    identity?: Partial<ClaimIdentity>,
  ): Promise<TakeOutcome> {
    // `skipDuplicates` compiles to INSERT ... ON CONFLICT DO NOTHING, so a key that is
    // already claimed reports zero rows instead of raising a unique violation. Raising
    // would abort the surrounding transaction in PostgreSQL, and the takeover below
    // could not run inside it.
    const inserted = await tx.sideEffectClaim.createMany({
      data: [
        {
          key,
          state: SideEffectClaimState.PENDING,
          lockedUntil: leaseEnd,
          ownerToken: token,
          projectId: identity?.projectId ?? null,
          requesterId: identity?.requesterId ?? null,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 1) return { status: 'acquired' };

    const takeover = await tx.sideEffectClaim.updateMany({
      where: {
        key,
        OR: [
          // A released claim was given back before its effect landed, so it may run
          // again whatever marker an earlier dispatch left behind.
          { state: SideEffectClaimState.RELEASED },
          // A pending row with no lease cannot belong to a live worker.
          { state: SideEffectClaimState.PENDING, lockedUntil: null, dispatchedAt: null },
          // An expired lease is only abandoned if nothing was dispatched under it: a
          // worker that died before the provider call left no marker, and one that died
          // after it left the marker handled below.
          { state: SideEffectClaimState.PENDING, lockedUntil: { lt: now }, dispatchedAt: null },
        ],
      },
      data: {
        state: SideEffectClaimState.PENDING,
        lockedUntil: leaseEnd,
        ownerToken: token,
        dispatchedAt: null,
        result: null,
        projectId: identity?.projectId ?? null,
        requesterId: identity?.requesterId ?? null,
      },
    });
    if (takeover.count === 1) return { status: 'acquired' };

    // The lease ran out on a claim whose provider call was dispatched, so no live
    // worker is left to report whether it landed. Taking it over could replay an email
    // or an upload, so the row is recorded uncertain and the job fails with that
    // reason instead. This is the honest boundary: a call in flight may or may not
    // have been received, and the system stops rather than guesses.
    const abandoned = await tx.sideEffectClaim.updateMany({
      where: {
        key,
        state: SideEffectClaimState.PENDING,
        dispatchedAt: { not: null },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      data: { state: SideEffectClaimState.UNCERTAIN, lockedUntil: null },
    });
    if (abandoned.count === 1) return { status: 'uncertain' };

    // The row exists and was not takeable, so report which case it is instead of
    // treating every taken key as a finished one.
    const row = await tx.sideEffectClaim.findUnique({
      where: { key },
      select: { state: true, lockedUntil: true },
    });

    if (!row) return { status: 'held', until: null };
    if (row.state === SideEffectClaimState.DONE) return { status: 'done' };
    if (row.state === SideEffectClaimState.UNCERTAIN) return { status: 'uncertain' };
    return { status: 'held', until: row.lockedUntil };
  }

  /** Releases only the keys this invocation took, inside its own transaction. */
  private async releaseWithin(tx: ClaimTx, keys: string[], token: string): Promise<void> {
    if (keys.length === 0) return;

    await tx.sideEffectClaim.updateMany({
      where: { key: { in: keys }, ownerToken: token, state: { not: SideEffectClaimState.DONE } },
      data: { state: SideEffectClaimState.RELEASED, lockedUntil: null, result: null },
    });
  }

  /** Records that the effect may have landed without an outcome to return. */
  private async markUncertain(keys: string[], token: string): Promise<void> {
    if (keys.length === 0) return;

    const { count } = await this.prisma.sideEffectClaim.updateMany({
      where: { key: { in: keys }, ownerToken: token },
      data: { state: SideEffectClaimState.UNCERTAIN, lockedUntil: null },
    });

    if (count !== keys.length) {
      this.logger.warn(
        `Lost the lease on side effect ${keys.join(', ')} before it could be marked uncertain: another worker took it over`,
        SideEffectClaimService.name,
      );
    }
  }

  private async updateWithRetries(
    keys: string[],
    token: string,
    data: Prisma.SideEffectClaimUpdateManyMutationInput,
  ): Promise<number> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= RESULT_PERSIST_ATTEMPTS; attempt++) {
      try {
        const { count } = await this.prisma.sideEffectClaim.updateMany({
          where: { key: { in: keys }, ownerToken: token },
          data,
        });
        return count;
      } catch (err: unknown) {
        lastError = err;
        if (attempt < RESULT_PERSIST_ATTEMPTS) await delay(attempt * 25);
      }
    }

    throw lastError;
  }

  private async releaseQuietly(keys: string[], token: string): Promise<void> {
    try {
      await this.release(keys, token);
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
