import { UnrecoverableError } from 'bullmq';
import { SideEffectClaimService } from './side-effect-claim.service';
import { makeClaimLogger, makeClaimPrisma } from '../../../test/support/side-effect-claim.fake';

const NOW = new Date('2026-12-28T10:00:00.000Z');
const LEASE_MS = 60_000;

describe('SideEffectClaimService', () => {
  let prisma: ReturnType<typeof makeClaimPrisma>;
  let service: SideEffectClaimService;

  beforeEach(() => {
    prisma = makeClaimPrisma();
    service = new SideEffectClaimService(prisma, makeClaimLogger());
  });

  it('claims a key once and reports a second claim as already done', async () => {
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(true);
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(false);
  });

  it('rethrows errors that are not a duplicate key', async () => {
    prisma.sideEffectClaim.createMany = jest.fn().mockRejectedValue(new Error('connection lost'));

    await expect(service.claim('email:1')).rejects.toThrow('connection lost');
  });

  it('stores the effect result and reads it back', async () => {
    const { acquired } = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    await service.complete(acquired, { downloadUrl: 'https://cdn/x.xlsx' });

    await expect(service.result('report:1')).resolves.toEqual({
      downloadUrl: 'https://cdn/x.xlsx',
    });
    expect(prisma.rows.get('report:1')).toMatchObject({ state: 'DONE', lockedUntil: null });
  });

  it('lets another worker take over a claim whose lease has expired', async () => {
    await service.claim('report:1', { now: NOW, leaseMs: LEASE_MS });

    const later = new Date(NOW.getTime() + LEASE_MS + 1);
    await expect(service.claim('report:1', { now: later, leaseMs: LEASE_MS })).resolves.toBe(true);
  });

  it('does not take over a claim whose lease is still running', async () => {
    await service.claim('report:1', { now: NOW, leaseMs: LEASE_MS });

    const justInside = new Date(NOW.getTime() + LEASE_MS - 1);
    await expect(service.claim('report:1', { now: justInside, leaseMs: LEASE_MS })).resolves.toBe(
      false,
    );
  });

  it('lets another worker take over a released claim', async () => {
    const { acquired } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    await service.release(acquired);

    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(true);
  });

  it('takes every key for one execution and reports the one already held', async () => {
    await service.claim('report:org-1:weekly-2026-12-28', { now: NOW, leaseMs: LEASE_MS });

    const acquisition = await service.acquire(['report:job-b', 'report:org-1:weekly-2026-12-28'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });

    expect(acquisition).toEqual({
      acquired: [],
      existing: ['report:org-1:weekly-2026-12-28'],
      duplicate: true,
    });
    // The claim this invocation took is given back, so a later attempt of the same
    // job is not blocked by a claim for an effect that never ran.
    expect(prisma.rows.get('report:job-b')).toMatchObject({ state: 'RELEASED' });
  });

  it('leaves the claim held by another worker untouched on a conflict', async () => {
    await service.claim('report:org-1:weekly-2026-12-28', { now: NOW, leaseMs: LEASE_MS });

    await service.acquire(['report:job-b', 'report:org-1:weekly-2026-12-28'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });

    const held = prisma.rows.get('report:org-1:weekly-2026-12-28');
    expect(held?.state).toBe('PENDING');
    expect(held?.lockedUntil).toEqual(new Date(NOW.getTime() + LEASE_MS));
  });

  it('leaves no claim behind when an acquisition fails partway', async () => {
    const createMany = prisma.sideEffectClaim.createMany;
    prisma.sideEffectClaim.createMany = jest.fn(
      async (args: { data: { key: string }[]; skipDuplicates?: boolean }) => {
        if (args.data[0]?.key === 'email:2') throw new Error('connection reset');
        return createMany(args);
      },
    );

    await expect(service.acquire(['email:1', 'email:2'], { now: NOW })).rejects.toThrow(
      'connection reset',
    );

    expect(prisma.rows.size).toBe(0);
  });

  it('retries a failed result write and keeps the claim done with its result', async () => {
    const { acquired } = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    const updateMany = prisma.sideEffectClaim.updateMany;
    prisma.sideEffectClaim.updateMany = jest
      .fn()
      .mockRejectedValueOnce(new Error('deadlock'))
      .mockImplementation(updateMany);

    await service.complete(acquired, { downloadUrl: 'https://cdn/x.xlsx' });

    expect(prisma.rows.get('report:1')).toMatchObject({
      state: 'DONE',
      result: JSON.stringify({ downloadUrl: 'https://cdn/x.xlsx' }),
    });
  });

  it('never marks a claim done without its result: releases it instead', async () => {
    const { acquired } = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    prisma.sideEffectClaim.updateMany = jest.fn().mockRejectedValue(new Error('database down'));

    await expect(service.complete(acquired, { downloadUrl: 'https://cdn/x.xlsx' })).rejects.toThrow(
      'database down',
    );

    const row = prisma.rows.get('report:1');
    expect(row?.state).not.toBe('DONE');
    expect(row?.result).toBeNull();
  });

  it('keeps an email claim pending when its completion cannot be written', async () => {
    const { acquired } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    prisma.sideEffectClaim.updateMany = jest.fn().mockRejectedValue(new Error('database down'));

    await expect(service.complete(acquired)).rejects.toThrow('database down');

    // Still pending with its lease, so a retry of the same job skips the send.
    expect(prisma.rows.get('email:1')).toMatchObject({ state: 'PENDING' });
  });

  it('releases the claim when the effect cannot have landed, and rethrows', async () => {
    const { acquired } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    await expect(service.fail(acquired, error)).rejects.toBe(error);
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(true);
  });

  it('keeps the claim when the effect may have landed', async () => {
    const { acquired } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });

    await expect(service.fail(acquired, error)).rejects.toBe(error);
    // Marked done, not merely pending: the lease must not make a retry repeat it.
    expect(prisma.rows.get('email:1')).toMatchObject({ state: 'DONE' });
    await expect(
      service.claim('email:1', {
        now: new Date(NOW.getTime() + LEASE_MS * 10),
        leaseMs: LEASE_MS,
      }),
    ).resolves.toBe(false);
  });

  it('releases a permanent failure and throws an UnrecoverableError', async () => {
    const { acquired } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    const error = Object.assign(new Error('Mailbox not found'), { responseCode: 550 });

    await expect(service.fail(acquired, error)).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(true);
  });

  it('does not release a claim that is already done', async () => {
    const { acquired } = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    await service.complete(acquired, { downloadUrl: 'https://cdn/x.xlsx' });

    await service.release(acquired);

    expect(prisma.rows.get('report:1')).toMatchObject({ state: 'DONE' });
  });
});
