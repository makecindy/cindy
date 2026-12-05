/**
 * spreadsheetPreview.test.ts
 *
 * - 被测生产入口：apps/desktop/src/main/spreadsheetPreview.ts (`readSpreadsheetPreview`)
 * - 覆盖缺口：新增 `.xlsx` 主进程受限 worker 解析与工作表切换路径，此前无回归保护
 * - 最小失败输入：多工作表 `.xlsx`（含公式缓存、日期、合并单元格）、损坏 ZIP、受限路径、截断窗口
 * - tier：unit（内存 Buffer 注入 `ReadSpreadsheetPreviewDeps`，不触碰真实磁盘或外网）
 */

import ExcelJS from 'exceljs';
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

    // Out-of-range sheetIndex clamps to the last available sheet.
    const clamped = await readSpreadsheetPreview({ filePath: ABS, sheetIndex: 99 }, deps);
    expect(clamped.sheetIndex).toBe(1);
    expect(clamped.sheetName).toBe('二月');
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
