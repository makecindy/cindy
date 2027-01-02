import { fork as forkChildProcess, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
// eslint-disable-next-line no-restricted-imports -- tests need to spy on the Electron utilityProcess fork boundary.
import { utilityProcess } from 'electron';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { isIpcError } from '../../shared/ipc-errors';
import type { FileHandleLike, FileIdentityStat } from '../fileReadBytes';
import {
  _testHooks,
  parseXlsxBufferInWorker,
  readSpreadsheetPreview,
  type ReadSpreadsheetPreviewDeps,
  type SpreadsheetPreviewProcessChildLike,
} from '../spreadsheetPreview';
import { respondToSpreadsheetPreviewRequest } from '../spreadsheetPreviewUtilityProcess';

const ABS = '/workspace/report.xlsx';

class FakeChild extends EventEmitter {
  posted: unknown[] = [];
  killCalls = 0;

  constructor(private readonly autoRespond = true) {
    super();
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
    if (!this.autoRespond) return;
    void respondToSpreadsheetPreviewRequest(message).then((response) => {
      if (response && this.killCalls === 0) this.emit('message', response);
    });
  }

  kill(): boolean {
    this.killCalls += 1;
    return true;
  }
}

function asChild(child: FakeChild): SpreadsheetPreviewProcessChildLike {
  return child as unknown as SpreadsheetPreviewProcessChildLike;
}

function inProcessFork(): SpreadsheetPreviewProcessChildLike {
  return asChild(new FakeChild());
}

class NodeChild extends EventEmitter implements SpreadsheetPreviewProcessChildLike {
  constructor(private readonly process: ChildProcess) {
    super();
    process.on('message', (message) => this.emit('message', message));
    process.on('error', (error) => this.emit('error', 'FatalError', '', String(error)));
    process.on('exit', (code, signal) => this.emit('exit', code ?? (signal ? 1 : 0)));
  }

  postMessage(message: unknown): void {
    this.process.send(message as never);
  }

  kill(): boolean {
    return this.process.kill('SIGKILL');
  }
}

const tsxLoader = createRequire(import.meta.url).resolve('tsx');
const tsxLoaderSpecifier = pathToFileURL(tsxLoader).href;
const childProbePath = path.join(__dirname, 'fixtures', 'spreadsheetPreviewChildProbe.mjs');
const utilityModuleUrl = pathToFileURL(
  path.resolve(process.cwd(), 'src/main/spreadsheetPreviewUtilityProcess.ts'),
).href;

function realProcessFork(execArgv: string[]) {
  return () => {
    const child = forkChildProcess(childProbePath, [], {
      cwd: os.tmpdir(),
      env: { ...process.env, CINDY_SPREADSHEET_PREVIEW_MODULE: utilityModuleUrl },
      execArgv: ['--import', tsxLoaderSpecifier, ...execArgv],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    return new NodeChild(child);
  };
}

async function buildLargeWorkbook(rows: number, columns: number): Promise<Buffer> {
  const seed = new ExcelJS.Workbook();
  seed.addWorksheet('Sheet1').getCell('A1').value = 'seed';
  const zip = await JSZip.loadAsync(await seed.xlsx.writeBuffer());
  const columnNames: string[] = [];
  for (let column = 0; column < columns; column += 1) {
    let n = column + 1;
    let name = '';
    while (n > 0) {
      const remainder = (n - 1) % 26;
      name = String.fromCharCode(65 + remainder) + name;
      n = Math.floor((n - 1) / 26);
    }
    columnNames.push(name);
  }
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
  ];
  for (let row = 1; row <= rows; row += 1) {
    parts.push(`<row r="${row}">`);
    for (let column = 0; column < columns; column += 1) {
      parts.push(`<c r="${columnNames[column]}${row}"><v>${row * 31 + column}</v></c>`);
    }
    parts.push('</row>');
  }
  parts.push('</sheetData></worksheet>');
  zip.file('xl/worksheets/sheet1.xml', parts.join(''));
  zip.file('xl/media/pad.bin', randomBytes(1_000_000));
  return Buffer.from(await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }));
}

function fakeStat(size: number, isFile = true): FileIdentityStat {
  return {
    dev: 1n,
    ino: 42n,
    size: BigInt(size),
    isFile: () => isFile,
  };
}

function makeDeps(
  bytes: Buffer,
  overrides: Partial<ReadSpreadsheetPreviewDeps> = {},
): ReadSpreadsheetPreviewDeps {
  const st = fakeStat(bytes.byteLength);
  const handle: FileHandleLike = {
    stat: async () => st,
    read: async (buf, offset, length, position) => {
      const slice = bytes.subarray(position, position + length);
      slice.copy(buf, offset);
      return { bytesRead: slice.length };
    },
    close: async () => undefined,
  };
  return {
    isPathAllowed: () => true,
    realpath: async (p) => p,
    stat: async () => st,
    open: async () => handle,
    fork: inProcessFork,
    ...overrides,
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'OK';
  } catch (err) {
    if (isIpcError(err)) return err.code;
    return `NON_IPC:${String(err)}`;
  }
}

async function buildSampleWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const jan = wb.addWorksheet('一月');
  jan.addRow(['一月', '区域', '数量', '日期']);
  jan.addRow(['华东', '上海, 浦东', 12, new Date(Date.UTC(2026, 0, 15))]);
  jan.addRow([
    '合计',
    { richText: [{ text: '重点' }, { text: '区域' }] },
    { formula: 'SUM(C2:C2)', result: 12 },
    true,
  ]);
  jan.mergeCells('A1:B1');

  const feb = wb.addWorksheet('二月');
  feb.addRow(['二月', '产品', '单价']);
  feb.addRow(['A001', '键盘', 299.5]);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('readSpreadsheetPreview', () => {
  afterAll(() => {
    _testHooks.terminateActiveWorker();
  });

  it('parses sheets, switches worksheets, normalizes cell types, and clears merged slaves', async () => {
    const buffer = await buildSampleWorkbook();
    const deps = makeDeps(buffer);

    const sheet0 = await readSpreadsheetPreview({ filePath: ABS }, deps);
    expect(sheet0.sheetNames).toEqual(['一月', '二月']);
    expect(sheet0.sheetIndex).toBe(0);
    expect(sheet0.sheetName).toBe('一月');
    expect(sheet0.totalRows).toBe(3);
    expect(sheet0.totalColumns).toBe(4);
    expect(sheet0.truncatedRows).toBe(false);
    expect(sheet0.truncatedColumns).toBe(false);
    expect(sheet0.rows[0]).toEqual(['一月', '', '数量', '日期']);
    expect(sheet0.rows[1]).toEqual(['华东', '上海, 浦东', '12', '2026-01-15']);
    expect(sheet0.rows[2]).toEqual(['合计', '重点区域', '12', 'TRUE']);

    const sheet1 = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 1 }, deps);
    expect(sheet1.sheetIndex).toBe(1);
    expect(sheet1.sheetName).toBe('二月');
    expect(sheet1.rows).toEqual([
      ['二月', '产品', '单价'],
      ['A001', '键盘', '299.5'],
    ]);

    const clamped = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 99 }, deps);
    expect(clamped.sheetIndex).toBe(1);
    expect(clamped.sheetName).toBe('二月');
  });

  it('skips data validation parsing even on sheets outside the requested preview', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Summary').getCell('A1').value = 'ready';
    const cell = workbook.addWorksheet('Details').getCell('B2');
    cell.value = 'yes';
    cell.dataValidation = { type: 'list', formulae: ['"yes,no"'] };
    const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
    const path = 'xl/worksheets/sheet2.xml';
    const xml = await zip.file(path)!.async('string');
    zip.file(path, xml.replace('sqref="B2"', ''));
    const archive = await zip.generateAsync({ type: 'arraybuffer' });
    await expect(new ExcelJS.Workbook().xlsx.load(archive)).rejects.toThrow();
    const buffer = Buffer.from(archive);

    const summary = await readSpreadsheetPreview(
      { filePath: ABS, maxRows: 1, maxColumns: 1 },
      makeDeps(buffer),
    );
    expect(summary.rows).toEqual([['ready']]);
    const details = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 1 }, makeDeps(buffer));
    expect(details.rows[1][1]).toBe('yes');
  });

  it('formats linked values and falls back to the URL only for an empty label', async () => {
    const workbook = new ExcelJS.Workbook();
    const hyperlink = 'https://example.com/report';
    workbook.addWorksheet('Report').addRow([
      { text: 'Details', hyperlink }, 12.5, 0, false, true, new Date(Date.UTC(2026, 0, 15)), '',
    ]);
    const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
    const sheet = 'xl/worksheets/sheet1.xml';
    const xml = await zip.file(sheet)!.async('string');
    zip.file(sheet, xml.replace(/<hyperlink ref="A1"[^>]*\/>/, link =>
      Array.from('ABCDEFG', column => link.replace('A1', column + '1')).join('')));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const data = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer));
    expect(data.rows).toEqual([['Details', '12.5', '0', 'FALSE', 'TRUE', '2026-01-15', hyperlink]]);
  });

  it('renders a translated shared formula when there is no cached result', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Report');
    sheet.getCell('A1').value = 12;
    sheet.getCell('A2').value = 18;
    sheet.getCell('A3').value = 0;
    sheet.fillFormula('B1:B3', 'A1*2', [24, 36, 0]);
    sheet.getCell('B2').value = { sharedFormula: 'B1' };
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const data = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer));
    expect(data.rows).toEqual([['12', '24'], ['18', '=A2*2'], ['0', '0']]);
  });

  it('keeps formulas with an untyped empty value placeholder when no result was computed', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sheet');
    sheet.getCell('A1').value = { formula: '1+1' };
    sheet.getCell('B1').value = { formula: 'A1*2' };
    const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
    const xmlPath = 'xl/worksheets/sheet1.xml';
    const xml = await zip.file(xmlPath)!.async('string');
    zip.file(xmlPath, xml.replaceAll('</f>', '</f><v/>'));
    const data = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(await zip.generateAsync({ type: 'nodebuffer' })));
    expect(data.rows).toEqual([['=1+1', '=A1*2']]);
  });

  it('shows formulas written by openpyxl when it emits untyped empty value placeholders', async () => {
    const buffer = fs.readFileSync(path.join(__dirname, 'fixtures', 'openpyxl-uncached-formulas.xlsx'));
    const data = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer));
    expect(data.sheetNames).toEqual(['Sheet']);
    expect(data.rows).toEqual([['=1+1', '=A1*2']]);
  });

  it('shows cached formula results for plain and date-formatted cells without breaking dates, zeros, or booleans', async () => {
    const workbook = new ExcelJS.Workbook();
    const cover = workbook.addWorksheet('Cover');
    cover.getCell('A1').value = 'shared string on cover';
    const sheet = workbook.addWorksheet('Results');
    sheet.getCell('A1').value = 'label';
    sheet.getCell('B1').value = 'plain';
    sheet.getCell('C1').value = 'date';
    const cases: Array<[string, string, ExcelJS.CellFormulaValue['result']]> = [
      ['text', 'CONCAT("he","llo")', 'hello'],
      ['error', '1/0', { error: '#DIV/0!' }],
      ['empty', '""', ''],
      ['date', 'DATE(2026,1,2)', new Date(Date.UTC(2026, 0, 2))],
      ['false', '1=2', false],
    ];
    cases.forEach(([label, formula, result], index) => {
      const row = index + 2;
      sheet.getCell(`A${row}`).value = label;
      sheet.getCell(`B${row}`).value = { formula, result };
      sheet.getCell(`C${row}`).value = { formula, result };
      sheet.getCell(`C${row}`).numFmt = 'yyyy-mm-dd';
    });
    sheet.getCell('A7').value = 'zero';
    sheet.getCell('B7').value = { formula: '0', result: 0 };
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const deps = makeDeps(buffer);
    const coverData = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 0 }, deps);
    expect(coverData.sheetNames).toEqual(['Cover', 'Results']);
    expect(coverData.rows[0][0]).toBe('shared string on cover');
    const data = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 1 }, deps);
    expect(data.rows).toEqual([
      ['label', 'plain', 'date'],
      ['text', 'hello', 'hello'],
      ['error', '#DIV/0!', '#DIV/0!'],
      ['empty', '', ''],
      ['date', '2026-01-02', '2026-01-02'],
      ['false', 'FALSE', 'FALSE'],
      ['zero', '0', ''],
    ]);
  });

  it('parses cached formula results from a workbook saved by Microsoft Excel', async () => {
    const buffer = fs.readFileSync(path.join(__dirname, 'fixtures', 'excel-formula-results.xlsx'));
    const deps = makeDeps(buffer);
    const second = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 0 }, deps);
    expect(second.sheetNames).toEqual(['Second', 'FormulaResults']);
    expect(second.rows).toEqual([
      ['second sheet', 'shared string second'],
      ['2', 'other'],
    ]);
    const results = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 1 }, deps);
    expect(results.rows).toEqual([
      ['label', 'plain', 'date', 'joined', 'shared text'],
      ['text', 'hello', 'hello', 'text-joined', 'shared string value'],
      ['error', '#DIV/0!', '#DIV/0!', 'error-joined', ''],
      ['empty', '', '', 'empty-joined', ''],
      ['date', '2026-01-02', '2026-01-02', 'date-joined', ''],
      ['zero', '0', '', 'zero-joined', ''],
      ['boolean', 'FALSE', 'FALSE', 'boolean-joined', ''],
      ['shared', 'hello!', 'hello!', 'shared-joined', ''],
    ]);
  });

  it('truncates rows and columns cleanly when bounded below workbook size', async () => {
    const buffer = await buildSampleWorkbook();
    const res = await readSpreadsheetPreview(
      { filePath: ABS, sheetIndex: 0, maxRows: 2, maxColumns: 2 },
      makeDeps(buffer),
    );
    expect(res.rows).toEqual([
      ['一月', ''],
      ['华东', '上海, 浦东'],
    ]);
    expect(res.totalRows).toBe(3);
    expect(res.totalColumns).toBe(4);
    expect(res.truncatedRows).toBe(true);
    expect(res.truncatedColumns).toBe(true);
  });

  it('bounds formatted worksheet output at complete rows', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Report');
    for (let row = 0; row < 100; row += 1) {
      sheet.addRow(Array.from({ length: 60 }, (_, col) => {
        const ref = createHash('sha256').update(`${row}:${col}`).digest('hex');
        return `Reference ${ref}\n` + 'Inventory checked and reconciled. '.repeat(14);
      }));
    }
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const data = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer));
    expect(data.totalRows).toBe(100);
    expect(data.totalColumns).toBe(60);
    expect(data.truncatedRows).toBe(true);
    expect(data.truncatedColumns).toBe(false);
    expect(data.rows.length).toBeGreaterThan(0);
    expect(data.rows.length).toBeLessThan(data.totalRows);
    expect(data.rows.every((row) => row.length === data.totalColumns)).toBe(true);
  });

  it('enforces params validation, path policy, and rejects corrupt archives', async () => {
    const valid = await buildSampleWorkbook();
    const parseSpy = vi.fn();

    expect(await codeOf(readSpreadsheetPreview(null, makeDeps(valid, { parseXlsx: parseSpy })))).toBe(
      'INVALID_PARAMS',
    );
    expect(
      await codeOf(
        readSpreadsheetPreview({ filePath: 'relative.xlsx' }, makeDeps(valid, { parseXlsx: parseSpy })),
      ),
    ).toBe('INVALID_PARAMS');
    expect(
      await codeOf(
        readSpreadsheetPreview(
          { filePath: ABS },
          makeDeps(valid, { isPathAllowed: () => false, parseXlsx: parseSpy }),
        ),
      ),
    ).toBe('PERMISSION_DENIED');
    expect(parseSpy).not.toHaveBeenCalled();

    const corrupt = Buffer.from('not-a-zip-archive');
    expect(await codeOf(readSpreadsheetPreview({ filePath: ABS }, makeDeps(corrupt)))).toBe(
      'INVALID_PARAMS',
    );
  });

  it('forks the packaged preview entry with a restricted environment, heap limit, and stdio', async () => {
    const buffer = await buildSampleWorkbook();
    const calls: Array<{
      entry: string;
      args: string[] | undefined;
      options: Record<string, unknown> | undefined;
    }> = [];
    const forkSpy = vi
      .spyOn(utilityProcess, 'fork')
      .mockImplementation(((entry: string, args?: string[], options?: Record<string, unknown>) => {
        calls.push({ entry, args, options });
        return asChild(new FakeChild()) as never;
      }) as typeof utilityProcess.fork);
    const previous = process.env.SPREADSHEET_PREVIEW_TEST_TOKEN;
    process.env.SPREADSHEET_PREVIEW_TEST_TOKEN = 'secret';
    try {
      const data = await readSpreadsheetPreview(
        { filePath: ABS },
        makeDeps(buffer, { fork: undefined }),
      );
      expect(data.sheetNames).toEqual(['一月', '二月']);
    } finally {
      if (previous === undefined) delete process.env.SPREADSHEET_PREVIEW_TEST_TOKEN;
      else process.env.SPREADSHEET_PREVIEW_TEST_TOKEN = previous;
      forkSpy.mockRestore();
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].entry).toBe(
      path.join(process.cwd(), 'src', 'main', 'spreadsheetPreviewUtilityProcess.js'),
    );
    expect(calls[0].args).toEqual([]);
    const options = calls[0].options as {
      env: Record<string, string | undefined>;
      cwd: string;
      execArgv: string[];
      stdio: string;
      serviceName: string;
    };
    expect(options.cwd).toBe(os.tmpdir());
    expect(options.execArgv).toEqual(['--max-old-space-size=128', '--max-semi-space-size=8']);
    expect(options.stdio).toBe('ignore');
    expect(options.serviceName).toBe('cindy-spreadsheet-preview');
    expect(options.env.SPREADSHEET_PREVIEW_TEST_TOKEN).toBeUndefined();
    for (const key of Object.keys(options.env)) {
      expect(['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']).toContain(
        key,
      );
    }
  });

  it('fails the current preview on timeout, kills the child, and serves the next workbook', async () => {
    const buffer = await buildSampleWorkbook();
    const child = new FakeChild(false);
    vi.useFakeTimers();
    try {
      const pending = readSpreadsheetPreview(
        { filePath: ABS },
        makeDeps(buffer, { fork: () => asChild(child) }),
      );
      const outcome = codeOf(pending);
      await vi.advanceTimersByTimeAsync(0);
      expect(child.posted).toHaveLength(1);
      expect(child.killCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await outcome).toBe('PRECONDITION_FAILED');
      expect(child.killCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const next = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer));
    expect(next.sheetNames).toEqual(['一月', '二月']);
    expect(next.rows[1][0]).toBe('华东');
  });

  it.each(['error', 'exit'] as const)(
    'fails the current preview when the child emits %s and starts a new child for the next workbook',
    async (event) => {
      const buffer = await buildSampleWorkbook();
      const child = new FakeChild(false);
      let forkCalls = 0;
      const fork = () => {
        forkCalls += 1;
        return forkCalls === 1 ? asChild(child) : inProcessFork();
      };
      const pending = readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer, { fork }));
      const outcome = codeOf(pending);
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      if (event === 'error') child.emit('error', 'FatalError', '', '');
      else child.emit('exit', 134);

      expect(await outcome).toBe('INTERNAL');
      expect(child.killCalls).toBe(1);

      const next = await readSpreadsheetPreview({ filePath: ABS }, makeDeps(buffer, { fork }));
      expect(next.sheetNames).toEqual(['一月', '二月']);
      expect(next.rows[1][0]).toBe('华东');
      expect(forkCalls).toBe(2);
    },
  );

  it('rejects an invalid child payload and kills the child', async () => {
    const buffer = await buildSampleWorkbook();
    const bytes = new Uint8Array(buffer);
    const child = new FakeChild(false);
    const pending = parseXlsxBufferInWorker(bytes, {
      sheetIndex: 0,
      maxRows: 2000,
      maxColumns: 100,
      fork: () => asChild(child),
    });
    const outcome = codeOf(pending);
    await vi.waitFor(() => expect(child.posted).toHaveLength(1));
    const posted = child.posted[0] as { id: number };
    child.emit('message', { id: posted.id, data: { sheetNames: ['Report'], rows: 'not-rows' } });
    expect(await outcome).toBe('INTERNAL');
    expect(child.killCalls).toBe(1);
  });

  it('caps concurrent previews at four and keeps queued ones working', async () => {
    const buffer = await buildSampleWorkbook();
    const bytes = new Uint8Array(buffer);
    const first = new FakeChild(false);
    let forkCalls = 0;
    const fork = () => {
      forkCalls += 1;
      return forkCalls === 1 ? asChild(first) : inProcessFork();
    };
    const queued = Array.from({ length: 4 }, () =>
      parseXlsxBufferInWorker(bytes, {
        sheetIndex: 0,
        maxRows: 2000,
        maxColumns: 100,
        fork,
      }),
    );
    await vi.waitFor(() => expect(first.posted).toHaveLength(1));
    expect(forkCalls).toBe(1);
    expect(
      await codeOf(
        parseXlsxBufferInWorker(bytes, {
          sheetIndex: 0,
          maxRows: 2000,
          maxColumns: 100,
          fork,
        }),
      ),
    ).toBe('PRECONDITION_FAILED');
    const posted = first.posted[0] as { id: number };
    first.emit('message', {
      id: posted.id,
      data: {
        sheetNames: ['一月', '二月'],
        sheetIndex: 0,
        sheetName: '一月',
        rows: [['ok']],
        totalRows: 1,
        totalColumns: 1,
        truncatedRows: false,
        truncatedColumns: false,
      },
    });
    const results = await Promise.all(queued);
    expect(results.every((result) => result.sheetNames[0] === '一月')).toBe(true);
    expect(first.killCalls).toBe(1);
    expect(forkCalls).toBe(4);
  });

  it('passes the tsx loader to Node as a file URL that the ESM loader accepts', () => {
    expect(new URL(tsxLoaderSpecifier).protocol).toBe('file:');
    const probe = spawnSync(process.execPath, ['--import', tsxLoaderSpecifier, '-e', '0'], {
      encoding: 'utf8',
    });
    expect(probe.status, probe.stderr).toBe(0);
  });

  it('keeps the main process alive and serves later workbooks after the child exhausts its heap', async () => {
    const large = await buildLargeWorkbook(40_000, 20);
    const fork = realProcessFork(['--max-old-space-size=128', '--max-semi-space-size=8']);
    expect(
      await codeOf(
        parseXlsxBufferInWorker(new Uint8Array(large), {
          sheetIndex: 0,
          maxRows: 2000,
          maxColumns: 100,
          timeoutMs: 30_000,
          fork,
        }),
      ),
    ).toBe('INTERNAL');

    const normal = await buildSampleWorkbook();
    const data = await parseXlsxBufferInWorker(new Uint8Array(normal), {
      sheetIndex: 1,
      maxRows: 2000,
      maxColumns: 100,
      fork,
    });
    expect(data.sheetNames).toEqual(['一月', '二月']);
    expect(data.rows).toEqual([
      ['二月', '产品', '单价'],
      ['A001', '键盘', '299.5'],
    ]);
  }, 120_000);
});
