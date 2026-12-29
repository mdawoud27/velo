import { UnrecoverableError } from 'bullmq';
import { SideEffectClaimService } from './side-effect-claim.service';
import { makeClaimLogger, makeClaimPrisma } from '../../../test/support/side-effect-claim.fake';

const NOW = new Date('2026-12-28T10:00:00.000Z');
const LEASE_MS = 60_000;
const LATER = new Date(NOW.getTime() + LEASE_MS + 1);

describe('SideEffectClaimService', () => {
  let prisma: ReturnType<typeof makeClaimPrisma>;
  let service: SideEffectClaimService;

  beforeEach(() => {
    prisma = makeClaimPrisma();
    service = new SideEffectClaimService(prisma, makeClaimLogger());
  });

  it('takes a key once and reports a second claim as held while the lease runs', async () => {
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(
      'acquired',
    );
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe('held');
  });

  it('rethrows errors that are not a duplicate key', async () => {
    prisma.sideEffectClaim.createMany = jest.fn().mockRejectedValue(new Error('connection lost'));

    await expect(service.claim('email:1')).rejects.toThrow('connection lost');
  });

  it('stores the effect result and reads it back', async () => {
    const { acquired, token } = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });
    await service.complete(acquired, token, { downloadUrl: 'https://cdn/x.xlsx' });

    await expect(service.result('report:1')).resolves.toEqual({
      downloadUrl: 'https://cdn/x.xlsx',
    });
    expect(prisma.rows.get('report:1')).toMatchObject({ state: 'DONE', lockedUntil: null });
  });

  it('records the dispatch marker on the claim it owns', async () => {
    const { acquired, token } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });

    await service.markDispatched(acquired, token);

    expect(prisma.rows.get('email:1')?.dispatchedAt).toBeInstanceOf(Date);
  });

  it('refuses to mark a claim another worker took over', async () => {
    const stale = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    const current = await service.acquire(['email:1'], { now: LATER, leaseMs: LEASE_MS });
    expect(current.outcome).toBe('acquired');

    await expect(service.markDispatched(stale.acquired, stale.token)).rejects.toThrow(
      /Lost the lease on side effect email:1/,
    );
    expect(prisma.rows.get('email:1')?.dispatchedAt).toBeNull();
  });

  it('never takes over an expired claim whose effect was dispatched, and marks it uncertain', async () => {
    const { acquired, token } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    await service.markDispatched(acquired, token);

    // The worker died after the send and before completing: the lease ran out.
    await expect(service.claim('email:1', { now: LATER, leaseMs: LEASE_MS })).resolves.toBe(
      'uncertain',
    );

    const row = prisma.rows.get('email:1');
    expect(row).toMatchObject({ state: 'UNCERTAIN', lockedUntil: null });
    // The marker stays: it is the record that the call was made.
    expect(row?.dispatchedAt).toBeInstanceOf(Date);
  });

  it('lets another worker take over a claim whose lease has expired', async () => {
    await service.claim('report:1', { now: NOW, leaseMs: LEASE_MS });

    await expect(service.claim('report:1', { now: LATER, leaseMs: LEASE_MS })).resolves.toBe(
      'acquired',
    );
  });

  it('reports a claim whose lease is still running as held, with the lease end', async () => {
    await service.claim('report:1', { now: NOW, leaseMs: LEASE_MS });

    const justInside = new Date(NOW.getTime() + LEASE_MS - 1);
    const acquisition = await service.acquire(['report:1'], { now: justInside, leaseMs: LEASE_MS });

    expect(acquisition).toEqual({
      outcome: 'held',
      acquired: [],
      existing: ['report:1'],
      token: null,
      heldUntil: new Date(NOW.getTime() + LEASE_MS),
    });
  });

  it('reports a completed claim as done instead of held', async () => {
    const first = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    await service.complete(first.acquired, first.token, { downloadUrl: 'https://cdn/x.xlsx' });

    await expect(service.claim('report:1', { now: LATER, leaseMs: LEASE_MS })).resolves.toBe(
      'done',
    );
  });

  it('reports a claim whose effect may have landed as uncertain and never takes it over', async () => {
    const { acquired, token } = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });
    const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    await expect(service.fail(acquired, token, error)).rejects.toBe(error);

    expect(prisma.rows.get('report:1')).toMatchObject({ state: 'UNCERTAIN', lockedUntil: null });
    await expect(service.claim('report:1', { now: LATER, leaseMs: LEASE_MS })).resolves.toBe(
      'uncertain',
    );
  });

  it('lets another worker take over a released claim', async () => {
    const { acquired, token } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    await expect(service.release(acquired, token)).resolves.toBe(true);

    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(
      'acquired',
    );
  });

  it('takes every key for one execution and reports the one already held', async () => {
    await service.claim('report:org-1:weekly-2026-12-28', { now: NOW, leaseMs: LEASE_MS });

    const acquisition = await service.acquire(['report:job-b', 'report:org-1:weekly-2026-12-28'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });

    expect(acquisition).toEqual({
      outcome: 'held',
      acquired: [],
      existing: ['report:org-1:weekly-2026-12-28'],
      token: null,
      heldUntil: new Date(NOW.getTime() + LEASE_MS),
    });
    // The claim this invocation took is given back, so a later attempt of the same
    // job is not blocked by a claim for an effect that never ran.
    expect(prisma.rows.get('report:job-b')).toMatchObject({ state: 'RELEASED' });
  });

  it('leaves the claim held by another worker untouched on a conflict', async () => {
    const other = await service.acquire(['report:org-1:weekly-2026-12-28'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });

    await service.acquire(['report:job-b', 'report:org-1:weekly-2026-12-28'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });

    const held = prisma.rows.get('report:org-1:weekly-2026-12-28');
    expect(held?.state).toBe('PENDING');
    expect(held?.lockedUntil).toEqual(new Date(NOW.getTime() + LEASE_MS));
    expect(held?.ownerToken).toBe(other.token);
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
    const { acquired, token } = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });
    const updateMany = prisma.sideEffectClaim.updateMany;
    prisma.sideEffectClaim.updateMany = jest
      .fn()
      .mockRejectedValueOnce(new Error('deadlock'))
      .mockImplementation(updateMany);

    await service.complete(acquired, token, { downloadUrl: 'https://cdn/x.xlsx' });

    expect(prisma.rows.get('report:1')).toMatchObject({
      state: 'DONE',
      result: JSON.stringify({ downloadUrl: 'https://cdn/x.xlsx' }),
    });
  });

  it('never marks a claim done without its result: releases it instead', async () => {
    const { acquired, token } = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });
    prisma.sideEffectClaim.updateMany = jest.fn().mockRejectedValue(new Error('database down'));

    await expect(
      service.complete(acquired, token, { downloadUrl: 'https://cdn/x.xlsx' }),
    ).rejects.toThrow('database down');

    const row = prisma.rows.get('report:1');
    expect(row?.state).not.toBe('DONE');
    expect(row?.result).toBeNull();
  });

  it('keeps an email claim pending when its completion cannot be written', async () => {
    const { acquired, token } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    prisma.sideEffectClaim.updateMany = jest.fn().mockRejectedValue(new Error('database down'));

    await expect(service.complete(acquired, token)).rejects.toThrow('database down');

    // Still pending with its lease, so a retry of the same job does not resend.
    expect(prisma.rows.get('email:1')).toMatchObject({ state: 'PENDING' });
  });

  it('rejects a completion whose token no longer owns the claim, and changes nothing', async () => {
    const stale = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    // A second worker takes the claim over after the lease expires.
    const current = await service.acquire(['report:1'], { now: LATER, leaseMs: LEASE_MS });
    expect(current.outcome).toBe('acquired');

    await expect(
      service.complete(stale.acquired, stale.token, { downloadUrl: 'https://cdn/stale.xlsx' }),
    ).rejects.toThrow(/Lost the lease on side effect report:1/);

    const row = prisma.rows.get('report:1');
    expect(row).toMatchObject({ state: 'PENDING', result: null });
    expect(row?.ownerToken).toBe(current.token);
  });

  it('rejects a release whose token no longer owns the claim, and changes nothing', async () => {
    const stale = await service.acquire(['report:1'], { now: NOW, leaseMs: LEASE_MS });
    const current = await service.acquire(['report:1'], { now: LATER, leaseMs: LEASE_MS });

    await expect(service.release(stale.acquired, stale.token)).resolves.toBe(false);

    const row = prisma.rows.get('report:1');
    expect(row).toMatchObject({ state: 'PENDING', result: null });
    expect(row?.ownerToken).toBe(current.token);
  });

  it('releases the claim when the effect cannot have landed, and rethrows', async () => {
    const { acquired, token } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    await expect(service.fail(acquired, token, error)).rejects.toBe(error);
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(
      'acquired',
    );
  });

  it('releases a permanent failure and throws an UnrecoverableError', async () => {
    const { acquired, token } = await service.acquire(['email:1'], { now: NOW, leaseMs: LEASE_MS });
    const error = Object.assign(new Error('Mailbox not found'), { responseCode: 550 });

    await expect(service.fail(acquired, token, error)).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(service.claim('email:1', { now: NOW, leaseMs: LEASE_MS })).resolves.toBe(
      'acquired',
    );
  });

  it('does not release a claim that is already done', async () => {
    const { acquired, token } = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });
    await service.complete(acquired, token, { downloadUrl: 'https://cdn/x.xlsx' });

    await expect(service.release(acquired, token)).resolves.toBe(false);

    expect(prisma.rows.get('report:1')).toMatchObject({ state: 'DONE' });
  });

  it('reads a claim row for status reporting', async () => {
    const { acquired, token } = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
    });
    await service.complete(acquired, token, { downloadUrl: 'https://cdn/x.xlsx' });

    await expect(service.lookup('report:1')).resolves.toMatchObject({
      state: 'DONE',
      result: JSON.stringify({ downloadUrl: 'https://cdn/x.xlsx' }),
    });
    await expect(service.lookup('report:missing')).resolves.toBeNull();
  });

  it('records the request identity on the row it takes', async () => {
    await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
      identity: { projectId: 'p-1', requesterId: 'u-1' },
    });

    await expect(service.lookup('report:1')).resolves.toMatchObject({
      projectId: 'p-1',
      requesterId: 'u-1',
    });
  });

  it('takes the identity of the run that takes a released row over', async () => {
    const first = await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
      identity: { projectId: 'p-1', requesterId: 'u-1' },
    });
    await service.release(first.acquired, first.token);

    await service.acquire(['report:1'], {
      now: NOW,
      leaseMs: LEASE_MS,
      identity: { projectId: 'p-2', requesterId: 'u-2' },
    });

    await expect(service.lookup('report:1')).resolves.toMatchObject({
      projectId: 'p-2',
      requesterId: 'u-2',
    });
  });
});
