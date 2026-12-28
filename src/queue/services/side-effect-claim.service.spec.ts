import { UnrecoverableError } from 'bullmq';
import { SideEffectClaimService } from './side-effect-claim.service';

/** Minimal stand-in for the SideEffectClaim table, keyed like the primary key. */
export function fakePrisma() {
  const rows = new Map<string, string | null>();

  return {
    rows,
    sideEffectClaim: {
      create: async ({ data }: { data: { key: string } }) => {
        if (rows.has(data.key)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        rows.set(data.key, null);
        return { key: data.key, result: null };
      },
      update: async ({ where, data }: { where: { key: string }; data: { result: string } }) => {
        if (!rows.has(where.key)) throw new Error('not found');
        rows.set(where.key, data.result);
        return { key: where.key, result: data.result };
      },
      findUnique: async ({ where }: { where: { key: string } }) =>
        rows.has(where.key) ? { key: where.key, result: rows.get(where.key) } : null,
      deleteMany: async ({ where }: { where: { key: { in: string[] } } }) => {
        let count = 0;
        for (const key of where.key.in) if (rows.delete(key)) count += 1;
        return { count };
      },
    },
  } as any;
}

function makeLogger() {
  return { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as any;
}

describe('SideEffectClaimService', () => {
  let prisma: ReturnType<typeof fakePrisma>;
  let service: SideEffectClaimService;

  beforeEach(() => {
    prisma = fakePrisma();
    service = new SideEffectClaimService(prisma, makeLogger());
  });

  it('claims a key once and reports a second claim as already done', async () => {
    await expect(service.claim('email:1')).resolves.toBe(true);
    await expect(service.claim('email:1')).resolves.toBe(false);
  });

  it('rethrows errors that are not a unique violation', async () => {
    prisma.sideEffectClaim.create = jest.fn().mockRejectedValue(new Error('connection lost'));

    await expect(service.claim('email:1')).rejects.toThrow('connection lost');
  });

  it('stores and reads back the effect result', async () => {
    await service.claim('report:1');
    await service.succeed('report:1', { downloadUrl: 'https://cdn/x.xlsx' });

    await expect(service.result('report:1')).resolves.toEqual({
      downloadUrl: 'https://cdn/x.xlsx',
    });
  });

  it('releases the claim when the effect cannot have landed, and rethrows', async () => {
    await service.claim('email:1');
    const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    await expect(service.fail('email:1', error)).rejects.toBe(error);
    await expect(service.claim('email:1')).resolves.toBe(true);
  });

  it('keeps the claim when the effect may have landed', async () => {
    await service.claim('email:1');
    const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });

    await expect(service.fail('email:1', error)).rejects.toBe(error);
    await expect(service.claim('email:1')).resolves.toBe(false);
  });

  it('releases a permanent failure and throws an UnrecoverableError', async () => {
    await service.claim('email:1');
    const error = Object.assign(new Error('Mailbox not found'), { responseCode: 550 });

    await expect(service.fail('email:1', error)).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(service.claim('email:1')).resolves.toBe(true);
  });
});
