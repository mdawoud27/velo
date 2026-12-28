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

/** How far down the `cause` chain to look for a recognised failure. */
const MAX_CAUSE_DEPTH = 5;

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
 *
 * A native `fetch` failure wraps the socket error: `TypeError: fetch failed` with the
 * real `ECONNREFUSED` / `ENOTFOUND` / `EAI_AGAIN` on `error.cause`. Reading only the
 * outer error would call that unrecognised and keep the claim, so the cause chain is
 * inspected before falling back to "unclassified".
 */
export function classifyJobFailure(error: unknown): FailureClassification {
  const err = toError(error);

  if (err instanceof UnrecoverableError) {
    return result('permanent', false, 'marked unrecoverable', err);
  }

  const own = signal(err);
  if (own) return result(own.kind, own.effectMayHaveLanded, own.reason, err);

  for (const nested of causeChain(err)) {
    const found = signal(nested);
    if (found) {
      return result(found.kind, found.effectMayHaveLanded, `cause:${found.reason}`, err);
    }
  }

  return result('transient', true, 'unclassified', err);
}

/** Builds the error a processor throws for a failure no retry can fix. */
export function permanentJobError(message: string): UnrecoverableError {
  return new UnrecoverableError(message);
}

interface Signal {
  kind: FailureKind;
  effectMayHaveLanded: boolean;
  reason: string;
}

/** Reads one error's own fields. `null` means it carries no recognised signal. */
function signal(err: Error): Signal | null {
  const smtpCode = numberField(err, 'responseCode');
  if (smtpCode !== undefined) {
    if (smtpCode >= 500)
      return { kind: 'permanent', effectMayHaveLanded: false, reason: `SMTP ${smtpCode}` };
    if (smtpCode >= 400) {
      return { kind: 'transient', effectMayHaveLanded: false, reason: `SMTP ${smtpCode}` };
    }
  }

  const providerStatus = numberField(err, 'providerStatus');
  if (providerStatus !== undefined) {
    if (providerStatus >= 400 && providerStatus < 500) {
      return { kind: 'permanent', effectMayHaveLanded: false, reason: `HTTP ${providerStatus}` };
    }
    if (providerStatus >= 500) {
      return { kind: 'transient', effectMayHaveLanded: true, reason: `HTTP ${providerStatus}` };
    }
  }

  const httpStatus = numberField(err, 'status') ?? numberField(err, 'statusCode');
  if (httpStatus !== undefined && httpStatus >= 400) {
    if (httpStatus < 500) {
      return { kind: 'permanent', effectMayHaveLanded: false, reason: `HTTP ${httpStatus}` };
    }
    return { kind: 'transient', effectMayHaveLanded: true, reason: `HTTP ${httpStatus}` };
  }

  const code = stringField(err, 'code');

  if (code && PERMANENT_SMTP_CODES.has(code)) {
    return { kind: 'permanent', effectMayHaveLanded: false, reason: code };
  }

  if (code && NOT_DISPATCHED_CODES.has(code)) {
    return { kind: 'transient', effectMayHaveLanded: false, reason: code };
  }

  if (code && AMBIGUOUS_CODES.has(code)) {
    return { kind: 'transient', effectMayHaveLanded: true, reason: code };
  }

  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return { kind: 'transient', effectMayHaveLanded: true, reason: err.name };
  }

  return null;
}

/** The `cause` chain of an error, outermost first, without the error itself. */
function causeChain(err: Error): Error[] {
  const chain: Error[] = [];
  let current = (err as { cause?: unknown }).cause;

  while (current !== undefined && current !== null && chain.length < MAX_CAUSE_DEPTH) {
    const next = toError(current);
    chain.push(next);
    current = (next as { cause?: unknown }).cause;
  }

  return chain;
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
