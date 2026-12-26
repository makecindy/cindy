import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

import type { SpreadsheetPreviewData } from '../shared/spreadsheetPreview.js';
import {
  parseSpreadsheetPreviewRequest,
  type SpreadsheetPreviewProcessRequest,
  type SpreadsheetPreviewProcessResponse,
} from './spreadsheetPreviewProcessProtocol.js';

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const MAX_XLSX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 100;
const MAX_XLSX_ZIP_ENTRIES = 4096;
const MAX_PREVIEW_PAYLOAD_BYTES = 8 * 1024 * 1024;

interface ExcelJsCellXform {
  currentNode?: string;
  t?: string;
  model: {
    formula?: string;
    shareType?: string;
    type?: number;
    result?: unknown;
    value?: unknown;
  };
  _ossEmptyCachedValue?: boolean;
  parseClose(name: string): boolean;
}

interface ExcelJsCellXformConstructor {
  prototype: ExcelJsCellXform;
}

interface ExcelJsUtils {
  excelToDate(value: unknown, date1904?: boolean): unknown;
}

let excelJsFormulaPatchApplied = false;

function patchExcelJsFormulaResults(): void {
  if (excelJsFormulaPatchApplied) return;
  excelJsFormulaPatchApplied = true;
  const requireFromHere = createRequire(import.meta.url);
  const utils = requireFromHere('exceljs/lib/utils/utils.js') as ExcelJsUtils;
  const originalExcelToDate = utils.excelToDate;
  utils.excelToDate = (value, date1904) => (typeof value === 'number' ? originalExcelToDate(value, date1904) : value);
  const CellXform = requireFromHere('exceljs/lib/xlsx/xform/sheet/cell-xform.js') as ExcelJsCellXformConstructor;
  const { prototype } = CellXform;
  const originalParseClose = prototype.parseClose;
  prototype.parseClose = function parseCloseWithCachedEmptyResult(this: ExcelJsCellXform, name: string): boolean {
    if (name === 'v' && this.t === 'str' && this.currentNode === 'v' && this.model.value === undefined) {
      this._ossEmptyCachedValue = true;
    }
    const closed = originalParseClose.call(this, name);
    if (name === 'c') {
      const emptyCachedValue = this._ossEmptyCachedValue === true;
      this._ossEmptyCachedValue = false;
      if (emptyCachedValue && this.model.type === ExcelJS.ValueType.Formula && this.model.result === undefined) {
        this.model.result = '';
      }
    }
    return closed;
  };
}

function previewStringCost(text: string): number {
  return 16 + text.length * 3;
}

function findSignature(bytes: Uint8Array, signature: number, start: number, end: number): number {
  for (let i = end - 4; i >= start; i -= 1) {
    if (
      bytes[i] === (signature & 0xff) &&
      bytes[i + 1] === ((signature >>> 8) & 0xff) &&
      bytes[i + 2] === ((signature >>> 16) & 0xff) &&
      bytes[i + 3] === ((signature >>> 24) & 0xff)
    ) {
      return i;
    }
  }
  return -1;
}

function centralDirectoryEntryCount(archive: Uint8Array): number | null {
  const bytes = new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findSignature(bytes, 0x06054b50, Math.max(0, bytes.length - 0xffff - 22), bytes.length);
  if (eocd < 0) return null;
  const declared = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (declared === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    return MAX_XLSX_ZIP_ENTRIES + 1;
  }
  if (declared > MAX_XLSX_ZIP_ENTRIES) return declared;
  const end = directoryOffset + directorySize;
  if (!Number.isSafeInteger(end) || end > bytes.length) return null;
  let offset = directoryOffset;
  let count = 0;
  while (offset < end) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) return null;
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    offset += 46 + nameLength + extraLength + commentLength;
    count += 1;
    if (count > MAX_XLSX_ZIP_ENTRIES) return count;
  }
  return offset === end ? count : null;
}

async function assertSafeXlsxArchive(archive: Uint8Array): Promise<void> {
  const entryCount = centralDirectoryEntryCount(archive);
  if (entryCount !== null && entryCount > MAX_XLSX_ZIP_ENTRIES) {
    const error = new Error('Too many ZIP entries in workbook') as Error & { code?: string };
    error.code = 'PRECONDITION_FAILED';
    throw error;
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(archive, { createFolders: false });
  } catch {
    const error = new Error('Invalid or unsupported spreadsheet archive') as Error & { code?: string };
    error.code = 'INVALID_ARCHIVE';
    throw error;
  }
  let compressed = 0;
  let uncompressed = 0;
  for (const entry of Object.values(zip.files)) {
    const data = (entry as unknown as { _data?: { compressedSize?: number; uncompressedSize?: number } })._data;
    if (!data) continue;
    compressed += data.compressedSize || 0;
    uncompressed += data.uncompressedSize || 0;
    if (uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      const error = new Error('Workbook exceeds uncompressed size limit') as Error & { code?: string };
      error.code = 'PRECONDITION_FAILED';
      throw error;
    }
  }
  const ratio = compressed > 0 ? uncompressed / compressed : Number.POSITIVE_INFINITY;
  if (uncompressed > 0 && ratio > MAX_XLSX_COMPRESSION_RATIO) {
    const error = new Error('Workbook compression ratio exceeds safety limit') as Error & { code?: string };
    error.code = 'PRECONDITION_FAILED';
    throw error;
  }
}

function pad2(n: number): string {
  return n < 10 ? '0' + String(n) : String(n);
}

function formatDateCell(date: unknown): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const y = date.getUTCFullYear();
  const m = pad2(date.getUTCMonth() + 1);
  const d = pad2(date.getUTCDate());
  const hh = date.getUTCHours();
  const mm = date.getUTCMinutes();
  const ss = date.getUTCSeconds();
  if (hh === 0 && mm === 0 && ss === 0) {
    return y + '-' + m + '-' + d;
  }
  return y + '-' + m + '-' + d + ' ' + pad2(hh) + ':' + pad2(mm) + ':' + pad2(ss);
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return formatDateCell(value);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('result' in record && record.result !== undefined && record.result !== null) {
      return formatCellValue(record.result);
    }
    if ('formula' in record && typeof record.formula === 'string') {
      return record.formula.startsWith('=') ? record.formula : '=' + record.formula;
    }
    if ('richText' in record && Array.isArray(record.richText)) {
      return record.richText
        .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
        .join('');
    }
    if ('text' in record && typeof record.text === 'string') return record.text;
    if ('hyperlink' in record && typeof record.hyperlink === 'string') return record.hyperlink;
    if ('error' in record) return String(record.error);
  }
  return String(value);
}

function formatCell(cell: ExcelJS.Cell): string {
  if (cell.type !== ExcelJS.ValueType.Formula) return formatCellValue(cell.value);
  const result = cell.result;
  if (result !== undefined && result !== null) return formatCellValue(result);
  let formula: string | undefined;
  try {
    formula = cell.formula;
  } catch {
    return '';
  }
  return formula ? formatCellValue({ formula }) : '';
}

export async function parseSpreadsheetArchive(
  task: Pick<SpreadsheetPreviewProcessRequest, 'archive' | 'sheetIndex' | 'maxRows' | 'maxColumns'>,
): Promise<SpreadsheetPreviewData> {
  await assertSafeXlsxArchive(task.archive);
  patchExcelJsFormulaResults();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    Buffer.from(task.archive) as unknown as Parameters<typeof workbook.xlsx.load>[0],
    { ignoreNodes: ['dataValidations'] },
  );
  const sheetNames = workbook.worksheets.map((ws) => ws.name);
  if (sheetNames.length === 0) {
    return {
      sheetNames: [],
      sheetIndex: 0,
      sheetName: '',
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false,
    };
  }
  const safeIndex = Math.max(0, Math.min(sheetNames.length - 1, task.sheetIndex));
  const worksheet = workbook.worksheets[safeIndex];
  const totalRows = Math.max(worksheet.rowCount || 0, worksheet.actualRowCount || 0);
  const totalColumns = Math.max(worksheet.columnCount || 0, worksheet.actualColumnCount || 0);
  const rowLimit = Math.min(totalRows, task.maxRows);
  const colLimit = Math.min(totalColumns, task.maxColumns);
  let remaining = MAX_PREVIEW_PAYLOAD_BYTES - 256 - previewStringCost(worksheet.name);
  for (const name of sheetNames) {
    remaining -= previewStringCost(name);
  }
  if (remaining < 0) {
    const error = new Error('Worksheet metadata exceeds its size limit') as Error & { code?: string };
    error.code = 'PRECONDITION_FAILED';
    throw error;
  }
  const rows: string[][] = [];
  rowLoop: for (let r = 1; r <= rowLimit; r += 1) {
    const row = worksheet.getRow(r);
    const cells: string[] = [];
    remaining -= 16;
    if (remaining < 0) break;
    for (let c = 1; c <= colLimit; c += 1) {
      const cell = row.getCell(c);
      const text = cell.isMerged && cell.master !== cell ? '' : formatCell(cell);
      remaining -= previewStringCost(text);
      if (remaining < 0) break rowLoop;
      cells.push(text);
    }
    rows.push(cells);
  }
  if (remaining < 0 && rows.length === 0) {
    const error = new Error('Worksheet preview exceeds its size limit') as Error & { code?: string };
    error.code = 'PRECONDITION_FAILED';
    throw error;
  }
  return {
    sheetNames,
    sheetIndex: safeIndex,
    sheetName: worksheet.name,
    rows,
    totalRows,
    totalColumns,
    truncatedRows: totalRows > rows.length,
    truncatedColumns: totalColumns > colLimit,
  };
}

export async function respondToSpreadsheetPreviewRequest(
  value: unknown,
): Promise<SpreadsheetPreviewProcessResponse | null> {
  const task = parseSpreadsheetPreviewRequest(value);
  if (!task) return null;
  try {
    return { id: task.id, data: await parseSpreadsheetArchive(task) };
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown } | null;
    return {
      id: task.id,
      error: {
        code: record && record.code ? String(record.code) : 'PARSE_ERROR',
        message: String((record && record.message) || record || 'Failed to parse workbook'),
      },
    };
  }
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

if (parentPort) {
  parentPort.on('message', (event) => {
    void respondToSpreadsheetPreviewRequest(event.data).then((response) => {
      if (response) parentPort.postMessage(response);
    });
  });
}
