import { DelayedError, Job, UnrecoverableError } from 'bullmq';

/**
 * Key prefix for an export job's own claim. Every export takes `report:<jobId>`
 * plus, for a scheduled report, `report:<orgId>:<period>`.
 */
export function exportClaimKey(jobId: string): string {
  return `report:${jobId}`;
}

/**
 * Another worker's lease on the key is still running, so this attempt must not
 * perform the effect. A retry lands after that lease has either been completed or
 * expired and become takeable, so the error stays retryable.
 */
export function claimHeldMessage(keys: string[], heldUntil?: Date | null): string {
  const until = heldUntil ? ` until ${heldUntil.toISOString()}` : '';
  return `Side effect ${keys.join(', ')} is still owned by another worker${until}; retrying later so the effect is performed exactly once`;
}

/** The parts of a BullMQ job a held claim needs to reschedule itself. */
export type DelayableJob = Pick<Job, 'moveToDelayed' | 'log' | 'token'>;

/**
 * How long to wait when a held claim carries no lease end. The row disappeared between
 * the insert and the read, so there is no lease to wait for and a short retry is the
 * only honest answer.
 */
const UNKNOWN_LEASE_RETRY_MS = 5_000;

/**
 * A claim another worker still holds delays this job until that lease ends instead of
 * consuming an attempt. Thrown as a retryable error, BullMQ would retry with the short
 * backoff and burn every attempt long before a two-minute lease expires, so the job
 * would fail permanently while another worker was performing its effect. Moving it to
 * delayed and throwing `DelayedError` leaves the attempt count alone and resumes the
 * job exactly when the claim can be taken over.
 *
 * The reason is written to the job log, so whoever inspects the delayed job later can
 * still see why it is waiting.
 */
export async function delayHeldClaim(
  job: DelayableJob,
  keys: string[],
  heldUntil: Date | null,
): Promise<never> {
  const until = heldUntil ?? new Date(Date.now() + UNKNOWN_LEASE_RETRY_MS);
  const reason = claimHeldMessage(keys, until);

  try {
    await job.log(reason);
  } catch {
    // The delay is what matters; a job that cannot keep a log entry still waits.
  }

  await job.moveToDelayed(until.getTime(), job.token);
  throw new DelayedError(reason);
}

/**
 * An earlier attempt may already have performed the effect without recording its
 * outcome. Repeating it could duplicate the effect and reporting it as completed
 * would publish an empty result, so the job stops and a person checks the provider.
 */
export function claimUncertainMessage(keys: string[]): string {
  return (
    `A previous attempt may have completed side effect ${keys.join(', ')} and its result was not recorded; ` +
    'check the provider before retrying, so the effect is not performed twice'
  );
}

export function claimUncertainError(keys: string[]): UnrecoverableError {
  return new UnrecoverableError(claimUncertainMessage(keys));
}

/**
 * The ownership token no longer matches the row, so another worker took the claim
 * over. Whatever this attempt did must not be written over the new owner's state.
 */
export function leaseLostError(keys: string[], cause?: unknown): Error {
  const error = new Error(
    `Lost the lease on side effect ${keys.join(', ')}: another worker took it over, so this attempt's result was not recorded`,
  );
  if (cause !== undefined) (error as { cause?: unknown }).cause = cause;
  return error;
}
