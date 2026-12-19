import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { isIpcError } from '../../shared/ipc-errors';
import type { FileHandleLike, FileIdentityStat } from '../fileReadBytes';
import {
  _testHooks,
  readSpreadsheetPreview,
  type ReadSpreadsheetPreviewDeps,
} from '../spreadsheetPreview';

const ABS = '/workspace/report.xlsx';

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
});
