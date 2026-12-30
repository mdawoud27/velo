#!/usr/bin/env node
/**
 * Peak RSS and duration for one export strategy over N rows.
 *
 *   pnpm build
 *   node docs/probes/export-memory-probe.mjs before 25000
 *   node docs/probes/export-memory-probe.mjs after 200000
 *
 * One measurement per process, because `process.resourceUsage().maxRSS` is a
 * high-water mark for the whole process: running two strategies in one process would
 * report the larger of the two for both.
 *
 * The rows are generated in-process in the exact order the export query returns them
 * (createdAt DESC, id DESC), including five rows sharing a createdAt so the id
 * tiebreak is exercised. The environment this was measured in has no PostgreSQL
 * server, so driver-side buffers are not in the figure; see docs/export-memory.md.
 */
import ExcelJS from 'exceljs';
import { statSync, unlinkSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(repoRoot, 'package.json'));
const { buildTasksSheet, addSummarySheet, workbookToBuffer } = require(
  join(repoRoot, 'dist/src/queue/utils/excel.builder.js'),
);
const { createStreamingWorkbook, streamTasksSheet, streamSummarySheet, exportTempPath } = require(
  join(repoRoot, 'dist/src/queue/utils/excel.stream.js'),
);
const { readInBatches, resolveExportRowLimit } = require(
  join(repoRoot, 'dist/src/queue/utils/export-batching.js'),
);

const [, , strategy, rowsArg, batchArg] = process.argv;
if (!['before', 'after'].includes(strategy) || !rowsArg) {
  console.error('usage: node export-memory-probe.mjs <before|after> <rows> [batchSize]');
  process.exit(2);
}
const rows = Number(rowsArg);
const batchSize = Number(batchArg || 500);

const STATUSES = ['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE'];
const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];
const DAY = 86_400_000;

function rowAt(i) {
  const createdAt = new Date(Date.UTC(2026, 11, 20) - Math.floor(i / 5) * 60_000);
  return {
    id: 't-' + String(rows - i).padStart(7, '0'),
    title: 'Task ' + (i + 1),
    status: STATUSES[(i + 1) % 4],
    priority: PRIORITIES[(i + 1) % 4],
    dueDate: i % 3 === 0 ? new Date(Date.UTC(2026, 11, 1) - (i % 30) * DAY) : null,
    tags: ['alpha', 'beta'],
    createdAt,
    assigneeName: i % 3 === 0 ? 'User ' + (1 + (i % 10)) : null,
    commentsCount: i % 2 === 0 ? 2 : 0,
  };
}

function toRow(task) {
  return {
    title: task.title,
    status: task.status,
    priority: task.priority,
    assigneeName: task.assigneeName ?? 'Unassigned',
    dueDate: task.dueDate ? task.dueDate.toLocaleDateString() : '—',
    tags: task.tags.join(', '),
    commentsCount: task.commentsCount,
    createdAt: task.createdAt.toLocaleDateString(),
  };
}

const started = process.hrtime.bigint();
let file = null;
let written = 0;
let bufferBytes = null;

if (strategy === 'before') {
  // What the processor did before this change: read every row, build the whole
  // workbook in memory, then serialize the whole workbook to a Buffer.
  const all = Array.from({ length: rows }, (_, i) => rowAt(i));
  const mapped = all.map(toRow);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Velo';
  buildTasksSheet(workbook, 'Tasks', mapped);
  addSummarySheet(workbook, {
    total: mapped.length,
    done: 0,
    inProgress: 0,
    overdue: 0,
    period: 'probe',
  });
  bufferBytes = await workbookToBuffer(workbook);
  written = mapped.length;
} else {
  file = exportTempPath('probe.xlsx');
  const { workbook, stream, failure } = createStreamingWorkbook(file);
  let next = 0;
  const batches = readInBatches({
    batchSize,
    limit: resolveExportRowLimit(),
    cursorOf: (task) => ({ at: task.createdAt, id: task.id }),
    fetchBatch: async (_cursor, take) => {
      const page = [];
      while (page.length < take && next < rows) page.push(rowAt(next++));
      return page;
    },
  });

  // Same sequence as the processor: stream, summarize, finalize, wait for the file.
  await Promise.race([
    (async () => {
      written = await streamTasksSheet(
        workbook,
        'Tasks',
        (async function* () {
          for await (const batch of batches) yield batch.map(toRow);
        })(),
      );
      streamSummarySheet(workbook, {
        total: written,
        done: 0,
        inProgress: 0,
        overdue: 0,
        period: 'probe',
      });
      await workbook.commit();
      await finished(stream);
    })(),
    failure,
  ]);
}

const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
const peakRssMb = process.resourceUsage().maxRSS / 1024;

/**
 * Reads the workbook back and checks every row, not just the ends: the export has to
 * hold each row exactly once, in the order it was read. A duplicated or missing row in
 * the middle fails here.
 */
function verify(sheet, expectedRows) {
  const written = sheet.rowCount - 1;
  if (written !== expectedRows) return { workbookRows: written, ordered: false };

  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    if (sheet.getRow(rowNumber).getCell(1).value !== `Task ${rowNumber - 1}`) {
      return { workbookRows: written, ordered: false };
    }
  }

  return { workbookRows: written, ordered: true };
}

let workbookRows = null;
let ordered = null;
let fileBytes = null;

if (file) {
  fileBytes = statSync(file).size;
  const back = new ExcelJS.Workbook();
  await back.xlsx.readFile(file);
  ({ workbookRows, ordered } = verify(back.getWorksheet('Tasks'), rows));
  unlinkSync(file);
} else {
  // The in-memory branch is checked the same way: read the buffer it produced back.
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(bufferBytes.buffer);
  ({ workbookRows, ordered } = verify(back.getWorksheet('Tasks'), rows));
}

console.log(
  JSON.stringify({
    strategy,
    rows,
    batchSize: strategy === 'after' ? batchSize : null,
    written,
    workbookRows,
    ordered,
    workbookBytes: fileBytes ?? bufferBytes.length,
    peakRssMb: Number(peakRssMb.toFixed(1)),
    durationMs: Number(durationMs.toFixed(0)),
  }),
);
