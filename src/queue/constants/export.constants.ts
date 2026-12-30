/**
 * Limits for the bounded export path.
 *
 * The export worker is a BullMQ processor inside the API process: `Dockerfile` starts
 * one `node ./dist/main.js`, so an export's peak memory is taken from the same heap
 * that serves requests. Exports therefore read in batches, stream the workbook to a
 * temp file instead of holding it, and refuse to build more rows than
 * `EXPORT_MAX_ROWS`.
 *
 * The row limit comes from the measurement in `docs/export-memory.md`: peak RSS per
 * 1,000 exported rows, times the limit, has to stay at or under 40% of
 * `EXPORT_MEMORY_BUDGET_MB`, which leaves the rest of the process for the API.
 */

/** Rows per read. One batch is the only row set the export holds at a time. */
export const EXPORT_BATCH_SIZE = 500;

/**
 * The process memory budget the row limit is derived from. This is an assumption
 * recorded so it can be changed: the repository declares no memory limit, so the real
 * ceiling is whatever the deployment gives the container.
 */
export const EXPORT_MEMORY_BUDGET_MB = 512;

/** Environment override for the row limit, read once per export job. */
export const EXPORT_ROW_LIMIT_ENV = 'EXPORT_MAX_ROWS';

/**
 * The largest export size whose measured peak RSS stays under 40% of
 * `EXPORT_MEMORY_BUDGET_MB`: 200,000 rows measured 193.0 MB, which is 37.7% of 512 MB,
 * and the next measured point, 300,000 rows, is 244.6 MB, or 47.8%, over the line.
 * `docs/export-memory.md` holds the measurements and the probe that produced them.
 */
export const EXPORT_ROW_LIMIT_DEFAULT = 200_000;

export const EXPORT_WORKBOOK_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
