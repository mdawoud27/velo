import { createWriteStream, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { HEADER_COLOR, HEADER_FONT_COLOR, PRIORITY_COLORS, STATUS_COLORS } from '../constants';
import type { TaskRow } from '../interfaces';

/**
 * The task sheet's columns. Same headers, keys and widths as `buildTasksSheet`, so a
 * streamed workbook opens the same as the in-memory one it replaces.
 */
const TASK_COLUMNS: { header: string; key: keyof TaskRow; width: number }[] = [
  { header: 'Title', key: 'title', width: 45 },
  { header: 'Status', key: 'status', width: 14 },
  { header: 'Priority', key: 'priority', width: 12 },
  { header: 'Assignee', key: 'assigneeName', width: 25 },
  { header: 'Due Date', key: 'dueDate', width: 14 },
  { header: 'Tags', key: 'tags', width: 20 },
  { header: 'Comments', key: 'commentsCount', width: 11 },
  { header: 'Created At', key: 'createdAt', width: 18 },
];

const CELL_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
};

/**
 * A workbook that writes each row to disk as it arrives.
 *
 * `useStyles` keeps the header, status and priority formatting; `useSharedStrings` is
 * off because it would hold every distinct cell value in memory for the whole export,
 * which is the thing this path exists to avoid.
 */
export interface StreamingWorkbook {
  workbook: ExcelJS.stream.xlsx.WorkbookWriter;
  /** The file's write side, owned here so its errors have a listener. */
  stream: WriteStream;
  /** Rejects as soon as the write side fails, so the export stops instead of hanging. */
  failure: Promise<never>;
}

export function createStreamingWorkbook(filePath: string): StreamingWorkbook {
  // The stream is ours rather than the writer's. ExcelJS opens the file in its
  // constructor but only attaches a file-error handler when it finalizes, so a write
  // error (a full disk, a removed directory) would otherwise be an unhandled `error`
  // event on a process the API shares.
  const stream = createWriteStream(filePath);
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
    useSharedStrings: false,
  });
  workbook.creator = 'Velo';
  workbook.created = new Date();

  let fail: (error: Error) => void = () => undefined;
  const failure = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  // The export observes this through `Promise.race`; without a handler of its own a
  // rejection that lands after the export finished would be reported as unhandled.
  failure.catch(() => undefined);
  stream.on('error', (error: Error) => fail(error));

  return { workbook, stream, failure };
}

/**
 * Writes the task sheet from batches, one row at a time, and returns how many rows it
 * wrote. Peak memory is one batch of `TaskRow`s plus the writer's own zip buffers.
 *
 * Rows arrive in the order the caller read them, which is the order they land in the
 * sheet: the export keeps the ordering its query asked for.
 */
export async function streamTasksSheet(
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  sheetName: string,
  batches: AsyncIterable<TaskRow[]>,
): Promise<number> {
  // The frozen header row is a worksheet option here: the streaming worksheet's `views`
  // is read-only after creation, and a later push is not written to the file.
  const sheet = workbook.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });

  sheet.columns = TASK_COLUMNS.map(({ key, width }) => ({ key, width }));

  const header = sheet.addRow(TASK_COLUMNS.map((column) => column.header));
  header.font = { bold: true, color: { argb: HEADER_FONT_COLOR }, size: 11 };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_COLOR } };
  header.alignment = { vertical: 'middle', horizontal: 'center' };
  header.height = 22;
  header.commit();

  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: TASK_COLUMNS.length },
  };

  let rows = 0;
  for await (const batch of batches) {
    for (const data of batch) {
      const row = sheet.addRow(data);
      row.alignment = { vertical: 'middle', wrapText: false };

      row.getCell('status').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: STATUS_COLORS[data.status] ?? 'FFFFFFFF' },
      };
      row.getCell('priority').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: PRIORITY_COLORS[data.priority] ?? 'FFFFFFFF' },
      };

      // The in-memory builder borders every cell in a pass over the finished sheet;
      // a streamed row has to be bordered before it is committed.
      row.eachCell((cell) => {
        cell.border = CELL_BORDER;
      });

      row.commit();
      rows += 1;
    }
  }

  sheet.commit();
  return rows;
}

/** The summary sheet, written once the task rows and their counters are complete. */
export function streamSummarySheet(
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  stats: {
    total: number;
    done: number;
    inProgress: number;
    overdue: number;
    period: string;
  },
): void {
  const sheet = workbook.addWorksheet('Summary');
  sheet.columns = [{ width: 25 }, { width: 15 }];

  const rows: [string, string | number][] = [
    ['Report Period', stats.period],
    ['Total Tasks', stats.total],
    ['Completed', stats.done],
    ['In Progress', stats.inProgress],
    ['Overdue', stats.overdue],
    ['Completion %', stats.total > 0 ? `${Math.round((stats.done / stats.total) * 100)}%` : 'N/A'],
  ];

  rows.forEach(([label, value]) => {
    const row = sheet.addRow([label, value]);
    row.getCell(1).font = { bold: true };
    row.commit();
  });

  sheet.commit();
}

/** A workbook file's path in the OS temp directory, unique per export attempt. */
export function exportTempPath(filename: string): string {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return join(tmpdir(), `velo-export-${unique}-${filename.replace(/[^\w.-]+/g, '_')}`);
}
