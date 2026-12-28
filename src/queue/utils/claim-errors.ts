import { UnrecoverableError } from 'bullmq';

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
export function claimHeldError(keys: string[], heldUntil?: Date | null): Error {
  const until = heldUntil ? ` until ${heldUntil.toISOString()}` : '';
  return new Error(
    `Side effect ${keys.join(', ')} is still owned by another worker${until}; retrying later so the effect is performed exactly once`,
  );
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
