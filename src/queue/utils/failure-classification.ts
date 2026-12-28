import { UnrecoverableError } from 'bullmq';

export type FailureKind = 'permanent' | 'transient';

export interface FailureClassification {
  /** `permanent` fails the job on the first attempt; `transient` keeps the attempts. */
  kind: FailureKind;
  /** True when the effect may already have reached the provider. */
  effectMayHaveLanded: boolean;
  /** Short human-readable reason, for the log line. */
  reason: string;
  /** The error to throw: an UnrecoverableError when the failure is permanent. */
  error: Error;
}

/** nodemailer codes that a retry cannot fix: auth, recipient, or message rejected. */
const PERMANENT_SMTP_CODES = new Set(['EAUTH', 'EENVELOPE', 'EMESSAGE', 'EINVALIDFROM']);

/** Codes raised while connecting: the message never reached the server. */
const NOT_DISPATCHED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

/** Codes raised after the request may have been accepted by the peer. */
const AMBIGUOUS_CODES = new Set(['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNRESET', 'EPIPE']);

/**
 * Maps a thrown error to a retry decision and a claim decision.
 *
 * | Failure                                            | kind      | effect landed | claim    |
 * | -------------------------------------------------- | --------- | ------------- | -------- |
 * | SMTP 5xx rejection, EAUTH / EENVELOPE / EMESSAGE    | permanent | no            | released |
 * | SMTP 4xx, HTTP 4xx from the provider               | permanent | no            | released |
 * | Unsupported / unknown job type                     | permanent | no            | released |
 * | HTTP 5xx from the provider                         | transient | maybe         | kept     |
 * | Timeout, socket closed after dispatch              | transient | maybe         | kept     |
 * | Connection refused, DNS failure, host unreachable  | transient | no            | released |
 * | Anything unrecognised                              | transient | maybe         | kept     |
 *
 * "Effect landed" is the conservative answer: when it is unclear, the claim is kept
 * so the effect is at most once, never twice.
 */
export function classifyJobFailure(error: unknown): FailureClassification {
  const err = toError(error);

  if (err instanceof UnrecoverableError) {
    return result('permanent', false, 'marked unrecoverable', err);
  }

  const smtpCode = numberField(err, 'responseCode');
  if (smtpCode !== undefined) {
    if (smtpCode >= 500) return result('permanent', false, `SMTP ${smtpCode}`, err);
    if (smtpCode >= 400) return result('transient', false, `SMTP ${smtpCode}`, err);
  }

  const providerStatus = numberField(err, 'providerStatus');
  if (providerStatus !== undefined) {
    if (providerStatus >= 400 && providerStatus < 500) {
      return result('permanent', false, `HTTP ${providerStatus}`, err);
    }
    if (providerStatus >= 500) return result('transient', true, `HTTP ${providerStatus}`, err);
  }

  const httpStatus = numberField(err, 'status') ?? numberField(err, 'statusCode');
  if (httpStatus !== undefined && httpStatus >= 400) {
    if (httpStatus < 500) return result('permanent', false, `HTTP ${httpStatus}`, err);
    return result('transient', true, `HTTP ${httpStatus}`, err);
  }

  const code = stringField(err, 'code');

  if (code && PERMANENT_SMTP_CODES.has(code)) {
    return result('permanent', false, code, err);
  }

  if (code && NOT_DISPATCHED_CODES.has(code)) {
    return result('transient', false, code, err);
  }

  if (code && AMBIGUOUS_CODES.has(code)) {
    return result('transient', true, code, err);
  }

  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return result('transient', true, err.name, err);
  }

  return result('transient', true, 'unclassified', err);
}

/** Builds the error a processor throws for a failure no retry can fix. */
export function permanentJobError(message: string): UnrecoverableError {
  return new UnrecoverableError(message);
}

function result(
  kind: FailureKind,
  effectMayHaveLanded: boolean,
  reason: string,
  error: Error,
): FailureClassification {
  if (kind === 'permanent' && !(error instanceof UnrecoverableError)) {
    return {
      kind,
      effectMayHaveLanded,
      reason,
      error: new UnrecoverableError(`${error.message} (${reason})`),
    };
  }
  return { kind, effectMayHaveLanded, reason, error };
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === 'string' ? value : JSON.stringify(value));
}

function numberField(err: Error, field: string): number | undefined {
  const value = (err as unknown as Record<string, unknown>)[field];
  return typeof value === 'number' ? value : undefined;
}

function stringField(err: Error, field: string): string | undefined {
  const value = (err as unknown as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}
