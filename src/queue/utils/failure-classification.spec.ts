import { UnrecoverableError } from 'bullmq';
import { classifyJobFailure, permanentJobError } from './failure-classification';

function withProps(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

describe('classifyJobFailure', () => {
  it('treats an SMTP 5xx rejection as permanent and not dispatched', () => {
    const c = classifyJobFailure(withProps('Mailbox not found', { responseCode: 550 }));

    expect(c.kind).toBe('permanent');
    expect(c.effectMayHaveLanded).toBe(false);
    expect(c.error).toBeInstanceOf(UnrecoverableError);
    expect(c.error.message).toContain('550');
  });

  it('treats an SMTP 4xx deferral as transient and not dispatched', () => {
    const c = classifyJobFailure(withProps('Try later', { responseCode: 450 }));

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(false);
  });

  it('treats an invalid recipient or auth failure as permanent', () => {
    expect(classifyJobFailure(withProps('bad address', { code: 'EENVELOPE' })).kind).toBe(
      'permanent',
    );
    expect(classifyJobFailure(withProps('bad auth', { code: 'EAUTH' })).kind).toBe('permanent');
  });

  it('treats a Cloudinary 4xx as permanent', () => {
    const c = classifyJobFailure(
      withProps('Cloudinary rejected the file', { providerStatus: 400 }),
    );

    expect(c.kind).toBe('permanent');
    expect(c.effectMayHaveLanded).toBe(false);
  });

  it('treats a Cloudinary 5xx as transient but possibly landed', () => {
    const c = classifyJobFailure(withProps('Cloudinary is down', { providerStatus: 503 }));

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(true);
  });

  it('treats an HTTP 5xx exception as transient but possibly landed', () => {
    const c = classifyJobFailure(withProps('Bad gateway', { status: 502 }));

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(true);
  });

  it('treats a timeout as transient but possibly landed', () => {
    const c = classifyJobFailure(withProps('timeout', { code: 'ETIMEDOUT' }));

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(true);
  });

  it('treats a connection refused error as transient and never dispatched', () => {
    const c = classifyJobFailure(withProps('connect ECONNREFUSED', { code: 'ECONNREFUSED' }));

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(false);
  });

  it('keeps an UnrecoverableError permanent', () => {
    const c = classifyJobFailure(new UnrecoverableError('Unsupported email job type: x'));

    expect(c.kind).toBe('permanent');
    expect(c.effectMayHaveLanded).toBe(false);
    expect(c.error).toBeInstanceOf(UnrecoverableError);
  });

  it('defaults an unrecognised error to transient and possibly landed', () => {
    const c = classifyJobFailure(new Error('something odd happened'));

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(true);
    expect(c.error.message).toBe('something odd happened');
  });

  it('reads a connection failure nested in a fetch error as never dispatched', () => {
    const nested = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
      code: 'ECONNREFUSED',
    });
    const outer = Object.assign(new TypeError('fetch failed'), { cause: nested });

    const c = classifyJobFailure(outer);

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(false);
    expect(c.reason).toBe('cause:ECONNREFUSED');
  });

  it('reads a DNS failure nested in a fetch error as never dispatched', () => {
    const outer = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.cloudinary.com'), {
        code: 'ENOTFOUND',
      }),
    });

    expect(classifyJobFailure(outer).effectMayHaveLanded).toBe(false);
  });

  it('reads a nested ambiguous failure as possibly landed', () => {
    const outer = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    });

    const c = classifyJobFailure(outer);

    expect(c.kind).toBe('transient');
    expect(c.effectMayHaveLanded).toBe(true);
  });

  it('walks more than one level of cause', () => {
    const deepest = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const middle = Object.assign(new Error('upload failed'), { cause: deepest });
    const outer = Object.assign(new TypeError('fetch failed'), { cause: middle });

    expect(classifyJobFailure(outer).effectMayHaveLanded).toBe(false);
  });

  it('keeps the outer classification when the outer error is recognised', () => {
    const outer = Object.assign(new Error('Mailbox not found'), {
      responseCode: 550,
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    });

    const c = classifyJobFailure(outer);

    expect(c.kind).toBe('permanent');
    expect(c.effectMayHaveLanded).toBe(false);
  });

  it('permanentJobError builds an UnrecoverableError', () => {
    expect(permanentJobError('Unsupported email job type: x')).toBeInstanceOf(UnrecoverableError);
  });
});
