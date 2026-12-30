import { EXPORT_ROW_LIMIT_DEFAULT, EXPORT_ROW_LIMIT_ENV } from '../constants/export.constants';

/** Where a keyset page resumes: the last row's order value and its id. */
export interface BatchCursor {
  at: Date;
  id: string;
}

export interface BatchedReadOptions<T> {
  /** Rows per read. */
  batchSize: number;
  /** Rows this export may read in total. */
  limit: number;
  /** Reads one page: `take` rows after `cursor`, or the first page when it is null. */
  fetchBatch: (cursor: BatchCursor | null, take: number) => Promise<T[]>;
  /** The order key and id a page resumes from. */
  cursorOf: (row: T) => BatchCursor;
  /**
   * Asked before each read and again before each page is handed back. An export whose
   * write side has failed uses it to stop paging instead of reading rows it can no
   * longer write.
   */
  isCancelled?: () => boolean;
}

/**
 * The export asked for more rows than one job may build.
 *
 * It is a permanent failure, not a retryable one: the same predicate returns the same
 * rows, so an attempt that hit the limit will hit it again. The message names the limit
 * so the failure the user sees says what to do.
 */
export class ExportRowLimitExceededError extends Error {
  constructor(
    readonly limit: number,
    readonly rowsRead: number,
  ) {
    super(
      `Export exceeds the ${limit.toLocaleString('en-US')}-row limit (${rowsRead.toLocaleString(
        'en-US',
      )} rows match). Narrow the export and try again.`,
    );
    this.name = 'ExportRowLimitExceededError';
  }
}

/**
 * Pages a query by keyset instead of by offset, so a page boundary cannot duplicate or
 * skip a row and the database never materializes the whole result.
 *
 * Ordering is the caller's: it must pass the same `(column DESC, id DESC)` order that
 * `cursorOf` reads and that its `fetchBatch` predicate resumes from. A batch shorter
 * than the requested `take` is the last one.
 *
 * The read stops one row past the limit on purpose: that row is what proves the export
 * is oversized without loading a batch that cannot be used.
 */
export async function* readInBatches<T>(
  options: BatchedReadOptions<T>,
): AsyncGenerator<T[], void, undefined> {
  const { batchSize, limit, fetchBatch, cursorOf, isCancelled } = options;

  if (batchSize < 1) throw new Error(`batchSize must be at least 1, got ${batchSize}`);
  if (limit < 1) throw new Error(`limit must be at least 1, got ${limit}`);

  let cursor: BatchCursor | null = null;
  let rowsRead = 0;

  for (;;) {
    if (isCancelled?.()) return;

    const take = Math.min(batchSize, limit - rowsRead + 1);
    const batch = await fetchBatch(cursor, take);

    // The read may have taken a while: a page that arrives after cancellation is not
    // handed back, so the caller stops at the batch in flight.
    if (isCancelled?.()) return;

    if (rowsRead + batch.length > limit) {
      throw new ExportRowLimitExceededError(limit, rowsRead + batch.length);
    }
    if (batch.length === 0) return;

    rowsRead += batch.length;
    yield batch;

    if (batch.length < take) return;
    cursor = cursorOf(batch[batch.length - 1]);
  }
}

/**
 * The row limit for one export. `EXPORT_MAX_ROWS` overrides the default so a deployment
 * with more or less memory can set its own without a code change; a value that is not a
 * positive integer is ignored rather than silently disabling the cap.
 */
export function resolveExportRowLimit(
  raw: string | undefined = process.env[EXPORT_ROW_LIMIT_ENV],
): number {
  if (raw === undefined || raw.trim() === '') return EXPORT_ROW_LIMIT_DEFAULT;

  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1) return EXPORT_ROW_LIMIT_DEFAULT;

  return parsed;
}
