/**
 * In-memory stand-in for the `SideEffectClaim` table, with just the operations the
 * claim service uses: insert, conditional update-many, find-unique, and an
 * interactive transaction that rolls back on a throw.
 */
export type ClaimState = 'PENDING' | 'DONE' | 'RELEASED' | 'UNCERTAIN';

export interface ClaimRow {
  key: string;
  state: ClaimState;
  lockedUntil: Date | null;
  ownerToken: string | null;
  dispatchedAt: Date | null;
  result: string | null;
  projectId: string | null;
  requesterId: string | null;
}

type Where = {
  key?: string | { in?: string[] };
  state?: ClaimState | { not?: ClaimState } | { in?: ClaimState[] };
  ownerToken?: string;
  OR?: Where[];
  lockedUntil?: null | { lt?: Date };
  dispatchedAt?: null | { not?: Date | null };
};

export function uniqueViolation(key: string): Error {
  return Object.assign(new Error(`Unique constraint failed on the fields: (\`key\`) ${key}`), {
    code: 'P2002',
  });
}

function matchesScalars(row: ClaimRow, where: Where): boolean {
  if (where.key !== undefined) {
    if (typeof where.key === 'string') {
      if (row.key !== where.key) return false;
    } else if (where.key.in && !where.key.in.includes(row.key)) {
      return false;
    }
  }

  if (where.state !== undefined) {
    if (typeof where.state === 'string') {
      if (row.state !== where.state) return false;
    } else if (where.state.not && row.state === where.state.not) {
      return false;
    } else if (where.state.in && !where.state.in.includes(row.state)) {
      return false;
    }
  }

  if (where.ownerToken !== undefined && row.ownerToken !== where.ownerToken) return false;

  if (where.dispatchedAt !== undefined) {
    if (where.dispatchedAt === null) {
      if (row.dispatchedAt !== null) return false;
    } else if ('not' in where.dispatchedAt && row.dispatchedAt === where.dispatchedAt.not) {
      return false;
    }
  }

  if (where.lockedUntil !== undefined) {
    if (where.lockedUntil === null) {
      if (row.lockedUntil !== null) return false;
    } else if (where.lockedUntil.lt) {
      if (row.lockedUntil === null) return false;
      if (row.lockedUntil.getTime() >= where.lockedUntil.lt.getTime()) return false;
    }
  }

  return true;
}

/** Prisma ANDs the top-level filters with the `OR` group. */
function matches(row: ClaimRow, where: Where): boolean {
  if (!matchesScalars(row, where)) return false;
  if (where.OR && !where.OR.some((clause) => matchesScalars(row, clause))) return false;
  return true;
}

export function makeClaimPrisma() {
  const rows = new Map<string, ClaimRow>();

  const client = {
    rows,
    sideEffectClaim: {
      create: async ({ data }: { data: Partial<ClaimRow> & { key: string } }) => {
        if (rows.has(data.key)) throw uniqueViolation(data.key);
        const row: ClaimRow = {
          key: data.key,
          state: data.state ?? 'PENDING',
          lockedUntil: data.lockedUntil ?? null,
          ownerToken: data.ownerToken ?? null,
          dispatchedAt: data.dispatchedAt ?? null,
          result: data.result ?? null,
          projectId: data.projectId ?? null,
          requesterId: data.requesterId ?? null,
        };
        rows.set(row.key, row);
        return row;
      },
      createMany: async ({
        data,
        skipDuplicates,
      }: {
        data: (Partial<ClaimRow> & { key: string })[];
        skipDuplicates?: boolean;
      }) => {
        let count = 0;
        for (const item of data) {
          if (rows.has(item.key)) {
            if (skipDuplicates) continue;
            throw uniqueViolation(item.key);
          }
          rows.set(item.key, {
            key: item.key,
            state: item.state ?? 'PENDING',
            lockedUntil: item.lockedUntil ?? null,
            ownerToken: item.ownerToken ?? null,
            dispatchedAt: item.dispatchedAt ?? null,
            result: item.result ?? null,
            projectId: item.projectId ?? null,
            requesterId: item.requesterId ?? null,
          });
          count += 1;
        }
        return { count };
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<ClaimRow> }) => {
        let count = 0;
        for (const row of rows.values()) {
          if (!matches(row, where)) continue;
          if (data.state !== undefined) row.state = data.state;
          if (data.lockedUntil !== undefined) row.lockedUntil = data.lockedUntil;
          if (data.ownerToken !== undefined) row.ownerToken = data.ownerToken;
          if (data.dispatchedAt !== undefined) row.dispatchedAt = data.dispatchedAt;
          if (data.result !== undefined) row.result = data.result;
          if (data.projectId !== undefined) row.projectId = data.projectId;
          if (data.requesterId !== undefined) row.requesterId = data.requesterId;
          count += 1;
        }
        return { count };
      },
      findUnique: async ({ where }: { where: { key: string } }) => {
        const row = rows.get(where.key);
        return row ? { ...row } : null;
      },
      count: async ({ where }: { where: Where }) => {
        let count = 0;
        for (const row of rows.values()) if (matches(row, where)) count += 1;
        return count;
      },
      deleteMany: async ({ where }: { where: Where }) => {
        let count = 0;
        for (const row of [...rows.values()]) {
          if (matches(row, where)) {
            rows.delete(row.key);
            count += 1;
          }
        }
        return { count };
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const snapshot = new Map([...rows].map(([key, row]) => [key, { ...row }]));
      try {
        return await fn(client);
      } catch (err) {
        rows.clear();
        for (const [key, row] of snapshot) rows.set(key, row);
        throw err;
      }
    },
  };

  return client as any;
}

export function makeClaimLogger() {
  return { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as any;
}
