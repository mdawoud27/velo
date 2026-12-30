import {
  BatchCursor,
  ExportRowLimitExceededError,
  readInBatches,
  resolveExportRowLimit,
} from './export-batching';

interface Row {
  id: string;
  createdAt: Date;
}

/**
 * A deterministic result set in the order the export query returns it
 * (`createdAt DESC, id DESC`), with five rows sharing a `createdAt` so every page
 * boundary that falls inside a tie has to be resolved by the id tiebreak.
 */
function makeDataset(size: number): Row[] {
  return Array.from({ length: size }, (_, i) => ({
    id: `t-${String(size - i).padStart(6, '0')}`,
    createdAt: new Date(Date.UTC(2026, 11, 20) - Math.floor(i / 5) * 60_000),
  }));
}

/** Reads a page the way the processor's `findMany` does: after the cursor, in order. */
function makeFetch(dataset: Row[], calls: { cursor: BatchCursor | null; take: number }[] = []) {
  return async (cursor: BatchCursor | null, take: number): Promise<Row[]> => {
    calls.push({ cursor, take });
    const start = cursor ? dataset.findIndex((row) => row.id === cursor.id) + 1 : 0;
    return dataset.slice(start, start + take);
  };
}

describe('readInBatches', () => {
  it('reads a large fixture once, in order, without duplication or omission', async () => {
    const dataset = makeDataset(1_237);
    const calls: { cursor: BatchCursor | null; take: number }[] = [];
    const seen: string[] = [];

    for await (const batch of readInBatches({
      batchSize: 100,
      limit: 10_000,
      fetchBatch: makeFetch(dataset, calls),
      cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
    })) {
      seen.push(...batch.map((row) => row.id));
    }

    // Every row exactly once, in the order the query returned it.
    expect(seen).toEqual(dataset.map((row) => row.id));
    expect(new Set(seen).size).toBe(1_237);

    // 1,237 rows at 100 per page: 12 full pages, then a short page that ends the read.
    expect(calls).toHaveLength(13);
    expect(calls[0].cursor).toBeNull();
    expect(calls.slice(1).every((call) => call.cursor !== null)).toBe(true);
    expect(calls.at(-1)?.take).toBe(100);
  });

  it('never asks for more than the batch size', async () => {
    const dataset = makeDataset(2_000);
    const calls: { cursor: BatchCursor | null; take: number }[] = [];

    for await (const batch of readInBatches({
      batchSize: 250,
      limit: 5_000,
      fetchBatch: makeFetch(dataset, calls),
      cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
    })) {
      expect(batch.length).toBeGreaterThan(0);
    }

    expect(calls.every((call) => call.take <= 250)).toBe(true);
    expect(calls[0].take).toBe(250);
  });

  it('stops at the limit and reports the row that crossed it', async () => {
    const dataset = makeDataset(150);
    const seen: string[] = [];

    await expect(async () => {
      for await (const batch of readInBatches({
        batchSize: 100,
        limit: 100,
        fetchBatch: makeFetch(dataset),
        cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
      })) {
        seen.push(...batch.map((row) => row.id));
      }
    }).rejects.toBeInstanceOf(ExportRowLimitExceededError);

    // The first page fits under the limit, so it is streamed; the read that proves the
    // export is oversized is one row, and it throws instead of being yielded.
    expect(seen).toHaveLength(100);
  });

  it('reads exactly the limit without failing', async () => {
    const dataset = makeDataset(200);
    const seen: string[] = [];

    for await (const batch of readInBatches({
      batchSize: 100,
      limit: 200,
      fetchBatch: makeFetch(dataset),
      cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
    })) {
      seen.push(...batch.map((row) => row.id));
    }

    expect(seen).toEqual(dataset.map((row) => row.id));
  });

  it('ends on an empty page when the row count is a multiple of the batch size', async () => {
    const dataset = makeDataset(300);
    const calls: { cursor: BatchCursor | null; take: number }[] = [];
    const seen: string[] = [];

    for await (const batch of readInBatches({
      batchSize: 100,
      limit: 1_000,
      fetchBatch: makeFetch(dataset, calls),
      cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
    })) {
      seen.push(...batch.map((row) => row.id));
    }

    expect(seen).toHaveLength(300);
    expect(calls).toHaveLength(4);
  });

  it('stops paging once cancelled, without reading another page', async () => {
    const dataset = makeDataset(1_000);
    const calls: { cursor: BatchCursor | null; take: number }[] = [];
    let cancelled = false;
    const seen: string[] = [];

    for await (const batch of readInBatches({
      batchSize: 100,
      limit: 10_000,
      fetchBatch: makeFetch(dataset, calls),
      cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
      isCancelled: () => cancelled,
    })) {
      seen.push(...batch.map((row) => row.id));
      cancelled = true; // the caller's write side failed after the first page
    }

    expect(seen).toHaveLength(100);
    expect(calls).toHaveLength(1);
  });

  it('drops a page that arrives after cancellation', async () => {
    const dataset = makeDataset(300);
    let cancelled = false;
    const fetchBatch = async (cursor: BatchCursor | null, take: number) => {
      const rows = await makeFetch(dataset)(cursor, take);
      cancelled = true; // cancelled while the page was in flight
      return rows;
    };
    const seen: string[] = [];

    for await (const batch of readInBatches({
      batchSize: 100,
      limit: 10_000,
      fetchBatch,
      cursorOf: (row: Row) => ({ at: row.createdAt, id: row.id }),
      isCancelled: () => cancelled,
    })) {
      seen.push(...batch.map((row) => row.id));
    }

    expect(seen).toHaveLength(0);
  });

  it('rejects a batch size or limit that cannot page', async () => {
    const fetchBatch = makeFetch(makeDataset(1));

    const cursorOf = (row: Row) => ({ at: row.createdAt, id: row.id });

    await expect(
      readInBatches({ batchSize: 0, limit: 10, fetchBatch, cursorOf }).next(),
    ).rejects.toThrow(/batchSize must be at least 1/);

    await expect(
      readInBatches({ batchSize: 10, limit: 0, fetchBatch, cursorOf }).next(),
    ).rejects.toThrow(/limit must be at least 1/);
  });
});

describe('resolveExportRowLimit', () => {
  it('uses the measured default when nothing is set', () => {
    expect(resolveExportRowLimit(undefined)).toBe(200_000);
    expect(resolveExportRowLimit('   ')).toBe(200_000);
  });

  it('takes a positive integer override', () => {
    expect(resolveExportRowLimit('5000')).toBe(5_000);
  });

  it('ignores an override that would disable the cap', () => {
    expect(resolveExportRowLimit('0')).toBe(200_000);
    expect(resolveExportRowLimit('-5')).toBe(200_000);
    expect(resolveExportRowLimit('lots')).toBe(200_000);
    expect(resolveExportRowLimit('1.5')).toBe(200_000);
  });
});
