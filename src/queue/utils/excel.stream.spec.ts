import ExcelJS from 'exceljs';
import { readFile, stat, unlink } from 'node:fs/promises';
import { STATUS_COLORS } from '../constants';
import { TaskRow } from '../interfaces';
import {
  createStreamingWorkbook,
  exportTempPath,
  streamSummarySheet,
  streamTasksSheet,
} from './excel.stream';

function row(i: number): TaskRow {
  return {
    title: `Task ${i}`,
    status: (['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE'] as const)[i % 4],
    priority: (['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const)[i % 4],
    assigneeName: i % 3 === 0 ? 'Unassigned' : 'Ada',
    dueDate: '12/1/2026',
    tags: 'alpha, beta',
    commentsCount: i % 2,
    createdAt: '12/20/2026',
  };
}

describe('streamTasksSheet', () => {
  const paths: string[] = [];

  afterEach(async () => {
    await Promise.all(paths.splice(0).map((path) => unlink(path).catch(() => undefined)));
  });

  it('writes every row, in order, across batch boundaries', async () => {
    const path = exportTempPath('stream-spec.xlsx');
    paths.push(path);
    const { workbook } = createStreamingWorkbook(path);

    // 1,001 rows over 100-row batches: the last batch is short, so a boundary bug
    // would show up as a missing or repeated row.
    const rows = Array.from({ length: 1_001 }, (_, i) => row(i + 1));
    const written = await streamTasksSheet(
      workbook,
      'Tasks',
      (async function* () {
        for (let i = 0; i < rows.length; i += 100) yield rows.slice(i, i + 100);
      })(),
    );
    streamSummarySheet(workbook, {
      total: written,
      done: 250,
      inProgress: 250,
      overdue: 0,
      period: 'spec',
    });
    await workbook.commit();

    expect(written).toBe(1_001);
    expect((await stat(path)).size).toBeGreaterThan(0);

    const read = new ExcelJS.Workbook();
    await read.xlsx.readFile(path);

    expect(read.worksheets.map((sheet) => sheet.name)).toEqual(['Tasks', 'Summary']);

    const sheet = read.getWorksheet('Tasks');
    expect(sheet?.rowCount).toBe(1_002);

    const titles = sheet?.getColumn(1).values as string[];
    expect(titles.slice(2)).toEqual(rows.map((r) => r.title));
    expect(new Set(titles.slice(2)).size).toBe(1_001);

    // The header keeps its formatting and the frozen row, so a streamed sheet opens
    // like the in-memory one it replaced.
    expect(sheet?.getRow(1).font?.bold).toBe(true);
    expect(sheet?.getRow(1).getCell(1).value).toBe('Title');
    expect(sheet?.getColumn(1).width).toBe(45);
    expect(sheet?.autoFilter).toBeTruthy();
    const statusCell = sheet?.getRow(2).getCell(2);
    expect(statusCell?.fill?.type).toBe('pattern');
    expect(statusCell?.fill?.type === 'pattern' ? statusCell.fill.fgColor?.argb : undefined).toBe(
      STATUS_COLORS[rows[0].status],
    );
    expect(sheet?.getRow(2).getCell(1).border?.top?.style).toBe('thin');

    const summary = read.getWorksheet('Summary');
    expect(summary?.getRow(2).getCell(1).value).toBe('Total Tasks');
    expect(summary?.getRow(2).getCell(2).value).toBe(1_001);
  });

  it('leaves a readable workbook when there are no rows', async () => {
    const path = exportTempPath('stream-empty.xlsx');
    paths.push(path);
    const { workbook } = createStreamingWorkbook(path);

    const written = await streamTasksSheet(
      workbook,
      'Tasks',
      (async function* () {
        // no batches at all
      })(),
    );
    streamSummarySheet(workbook, {
      total: 0,
      done: 0,
      inProgress: 0,
      overdue: 0,
      period: 'spec',
    });
    await workbook.commit();

    expect(written).toBe(0);
    const buffer = await readFile(path);
    expect(buffer.length).toBeGreaterThan(0);
  });
});

describe('exportTempPath', () => {
  it('gives each attempt its own file name', () => {
    const first = exportTempPath('tasks-Acme.xlsx');
    const second = exportTempPath('tasks-Acme.xlsx');

    expect(first).not.toBe(second);
    expect(first.endsWith('.xlsx')).toBe(true);
  });
});
