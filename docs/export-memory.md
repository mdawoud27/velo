# Export memory

What the Excel exports cost the worker that builds them, before and after issue 328. The export processor runs inside the API process, so its peak memory comes out of the heap that serves requests. This page records the measurement that bounded it, the row limit derived from that measurement, and how to reproduce both.

## Measurement setup

| Item         | Value                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------- |
| Runtime      | Node 22.24.0, unprivileged, default heap settings, one measurement per process                  |
| Workbook     | ExcelJS 4.4.0, the version the app pins                                                         |
| Peak RSS     | `process.resourceUsage().maxRSS` of the measuring process, after the workbook is complete       |
| Duration     | Wall clock around the read, the workbook build and the write, excluding the upload              |
| Baseline     | 41.8 MB: a Node process that only loads ExcelJS and the two builders                            |
| Source rows  | Generated in-process in the order the export query returns them (see [What is not measured](#what-is-not-measured)) |
| Reproducible | Yes. The probe is [`docs/probes/export-memory-probe.mjs`](./probes/export-memory-probe.mjs)      |

## What changed

**Before** (`f346938`): one `task.findMany` with no `take` and no cursor, including the assignee, creator and comment count of every task; the mapped rows held in an array; the whole workbook built in memory by `buildTasksSheet`; then the whole workbook serialized again by `workbookToBuffer`. Four copies of the export are alive at the peak, and three of them scale with the row count.

**After**: `readInBatches` pages the query by keyset (`(createdAt DESC, id DESC)`, 500 rows per read), `streamTasksSheet` writes each row to a temp file as it arrives and commits it, and the file is uploaded from disk. The only things that survive between batches are the four counters the summary sheet needs.

## Paging a mutable order key

The weekly report is ordered by `updatedAt`, which is not immutable: editing a task moves it. Paging a set ordered by a column that changes means a row edited between two pages can move above the cursor and never be read, so the report would silently omit it — the exact failure the acceptance criteria forbid.

The fix is a closed window, not a different order. The job takes one clock reading, `asOf`, when it starts, filters `updatedAt` to `[weekAgo, asOf]`, and pages inside that bound. A task edited while the report runs now has `updatedAt > asOf`, so it leaves the window instead of moving past the cursor: the report describes the week as it stood when the job started, and every row it selects is selected exactly once. A task created during the run is out of the window for the same reason, which is what a report that already printed its period line should say.

The other two exports page on immutable keys — projects on `createdAt`, members on `joinedAt` — so they need no such bound.

## Results

Same generated dataset, same order, same columns and styling in both states.

| Rows    | Peak RSS before | Peak RSS after | Duration before | Duration after |
| ------- | --------------- | -------------- | --------------- | -------------- |
| 10,000  | 229.5 MB        | 99.8 MB        | 1.15 s          | 0.67 s         |
| 25,000  | 561.8 MB        | 110.5 MB       | 4.30 s          | 1.29 s         |
| 50,000  | not measured    | 123.3 MB       | not measured    | 2.32 s         |
| 100,000 | not measured    | 147.6 MB       | not measured    | 4.40 s         |
| 150,000 | not measured    | 171.9 MB       | not measured    | 6.53 s         |
| 200,000 | not measured    | 193.0 MB       | not measured    | 8.61 s         |
| 300,000 | not measured    | 244.6 MB       | not measured    | 12.91 s        |

Marginal cost per 1,000 rows: **22.2 MB before**, **0.49 MB after**. The before path was not measured past 25,000 rows on purpose: at 22.2 MB per 1,000 rows, 50,000 rows would be about 1.1 GB and 100,000 rows about 2.2 GB, which is a number the measurement machine could not produce without being the thing that failed.

The row limit itself fires, measured:

```
$ node docs/probes/export-memory-probe.mjs after 300000
ExportRowLimitExceededError: Export exceeds the 200,000-row limit (200,001 rows match).
Narrow the export and try again.
```

Batch size is not a memory lever at this scale: 50,000 rows measured 123.9 MB at 100 rows per batch, 123.3 MB at 500, and 124.7 MB at 5,000. 500 is the default because it keeps a single round trip short without adding measurable memory.

## The row limit

`EXPORT_ROW_LIMIT_DEFAULT` is set from the measured curve, not from a round number:

| Budget line             | Value                                                       |
| ----------------------- | ----------------------------------------------------------- |
| Process budget (assumed) | 512 MB, recorded in `EXPORT_MEMORY_BUDGET_MB`               |
| Allowed for one export   | 40% = 204.8 MB                                              |
| Largest measured size under that line | 200,000 rows: 193.0 MB, 37.7% of the budget    |
| Next measured size over it | 300,000 rows: 244.6 MB, 47.8% of the budget          |

The budget is an assumption. The repository declares no memory limit — one container, `node ./dist/main.js`, no `NODE_OPTIONS`, no compose `mem_limit` — so the real ceiling is whatever the deployment gives the process, and the API shares it. `EXPORT_MAX_ROWS` overrides the limit per deployment without a code change; a value that is not a positive integer is ignored rather than silently disabling the cap.

## What an oversized export does

The read stops one row past the limit and the job fails once, permanently:

- the failure is an `UnrecoverableError`, so BullMQ does not retry it: the same predicate returns the same rows, and an attempt that hit the limit hits it again;
- nothing is uploaded, so no partial workbook reaches the user;
- the claim is released before dispatch, so a corrected re-run is not blocked by the failed attempt;
- the temp file is removed;
- the message names the limit, which is what the job-status endpoint reports as `failedReason`: `Export exceeds the 200,000-row limit (200,001 rows match). Narrow the export and try again.`

## What is not measured

- **Driver-side buffers.** The measurement environment has no PostgreSQL server, so the probe generates rows in-process instead of reading them. That omission understates the before figure, which materializes the entire result set through the driver at once, and leaves the after figure alone, which reads 500 rows at a time.
- **The upload.** Cloudinary's cost is network and time, not worker heap; the file is streamed from disk rather than read into a buffer, which is why the workbook size column grows (4.3 MB at 100,000 rows) while peak RSS barely moves.
- **Concurrent exports.** One measurement per process, so the figures are per export. Two exports on the same worker add their peaks; the 40% line is what is left for one of them.

## Next step

The real fix for the shared heap is to run exports in a worker process of their own, with its own memory limit and its own restart. That is a deployment change — a second container or a BullMQ worker process — and it is out of scope for issue 328. Until then the row limit is what keeps one export from taking the API down with it.

## Reproduction

```bash
pnpm install
pnpm build

# before: the strategy this change replaced
node docs/probes/export-memory-probe.mjs before 10000
node docs/probes/export-memory-probe.mjs before 25000

# after: keyset batches plus the streaming writer
node docs/probes/export-memory-probe.mjs after 10000
node docs/probes/export-memory-probe.mjs after 25000
node docs/probes/export-memory-probe.mjs after 50000
node docs/probes/export-memory-probe.mjs after 100000
node docs/probes/export-memory-probe.mjs after 150000
node docs/probes/export-memory-probe.mjs after 200000

# the limit itself, with a raised cap so the read gets that far
EXPORT_MAX_ROWS=1000000 node docs/probes/export-memory-probe.mjs after 300000

# batch sensitivity at a fixed size
node docs/probes/export-memory-probe.mjs after 50000 100
node docs/probes/export-memory-probe.mjs after 50000 5000
```

Raw output of the runs above:

```
{"strategy":"before","rows":10000,"batchSize":null,"written":10000,"workbookRows":10000,"ordered":true,"workbookBytes":340060,"peakRssMb":229.5,"durationMs":1146}
{"strategy":"before","rows":25000,"batchSize":null,"written":25000,"workbookRows":25000,"ordered":true,"workbookBytes":837779,"peakRssMb":561.8,"durationMs":4301}
{"strategy":"after","rows":10000,"batchSize":500,"written":10000,"workbookRows":10000,"ordered":true,"workbookBytes":431556,"peakRssMb":99.8,"durationMs":667}
{"strategy":"after","rows":25000,"batchSize":500,"written":25000,"workbookRows":25000,"ordered":true,"workbookBytes":1080640,"peakRssMb":110.5,"durationMs":1290}
{"strategy":"after","rows":50000,"batchSize":500,"written":50000,"workbookRows":50000,"ordered":true,"workbookBytes":2162334,"peakRssMb":123.3,"durationMs":2321}
{"strategy":"after","rows":100000,"batchSize":500,"written":100000,"workbookRows":100000,"ordered":true,"workbookBytes":4324698,"peakRssMb":147.6,"durationMs":4403}
{"strategy":"after","rows":150000,"batchSize":500,"written":150000,"workbookRows":150000,"ordered":true,"workbookBytes":6478702,"peakRssMb":171.9,"durationMs":6534}
{"strategy":"after","rows":200000,"batchSize":500,"written":200000,"workbookRows":200000,"ordered":true,"workbookBytes":8639601,"peakRssMb":193.0,"durationMs":8605}
{"strategy":"after","rows":300000,"batchSize":500,"written":300000,"workbookRows":300000,"ordered":true,"workbookBytes":12964867,"peakRssMb":244.6,"durationMs":12906}
{"strategy":"after","rows":50000,"batchSize":100,"written":50000,"workbookRows":50000,"ordered":true,"workbookBytes":2162334,"peakRssMb":123.9,"durationMs":2360}
{"strategy":"after","rows":50000,"batchSize":5000,"written":50000,"workbookRows":50000,"ordered":true,"workbookBytes":2162334,"peakRssMb":124.7,"durationMs":2355}
```

`ordered: true` in each line is the probe reading its own workbook back — from the file in the streaming branch, from the buffer in the in-memory one — and checking that it holds exactly `<rows>` data rows and that row *n* is `Task n`. A duplicated or missing row anywhere in the middle fails it, not just at the ends.
