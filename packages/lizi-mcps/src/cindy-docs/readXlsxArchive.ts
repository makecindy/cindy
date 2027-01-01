import type { SheetCell, SheetRead, XlsxSheetWindow } from './types.js';

export const MAX_XLSX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_XLSX_COMPRESSION_RATIO = 100;
export const MAX_XLSX_ZIP_ENTRIES = 4096;

export interface XlsxArchiveParseError {
  code?: string;
  message: string;
  hint?: string;
  available?: string[];
}

export type XlsxArchiveParseResult =
  | { ok: true; value: SheetRead }
  | { ok: false; error: XlsxArchiveParseError };

export interface XlsxArchiveZipEntry {
  _data?: { compressedSize?: number; uncompressedSize?: number };
}

export interface XlsxArchiveLibs {
  JSZip: {
    loadAsync(
      archive: Uint8Array,
      options?: { createFolders?: boolean },
    ): Promise<{ files: Record<string, XlsxArchiveZipEntry> }>;
  };
  ExcelJS: {
    Workbook: new () => XlsxArchiveWorkbook;
    ValueType: { Formula: unknown };
  };
}

export interface XlsxArchiveCell {
  master?: XlsxArchiveCell;
  type?: unknown;
  value?: unknown;
  formula?: unknown;
  result?: unknown;
}

export interface XlsxArchiveRow {
  getCell(column: number): XlsxArchiveCell;
}

export interface XlsxArchiveWorksheet {
  name: string;
  rowCount?: number;
  actualRowCount?: number;
  columnCount?: number;
  actualColumnCount?: number;
  getRow(row: number): XlsxArchiveRow;
}

export interface XlsxArchiveWorkbook {
  worksheets: XlsxArchiveWorksheet[];
  xlsx: {
    load(data: Buffer, options?: { ignoreNodes?: string[] }): Promise<void>;
  };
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

async function assertSafeXlsxArchive(archive: Uint8Array, JSZip: XlsxArchiveLibs['JSZip']): Promise<void> {
  const entryCount = centralDirectoryEntryCount(archive);
  if (entryCount !== null && entryCount > MAX_XLSX_ZIP_ENTRIES) {
    const error = new Error('工作簿 ZIP 条目过多') as Error & { code?: string; hint?: string };
    error.code = 'FILE_TOO_LARGE';
    error.hint = '这个工作簿包含过多 ZIP 条目,为保护 Cindy 已拒绝读取。请拆分工作簿或重新保存为普通 .xlsx。';
    throw error;
  }
  let zip: { files: Record<string, XlsxArchiveZipEntry> };
  try {
    zip = await JSZip.loadAsync(archive, { createFolders: false });
  } catch {
    return;
  }
  let compressed = 0;
  let uncompressed = 0;
  for (const entry of Object.values(zip.files)) {
    const data = entry._data;
    if (!data) continue;
    compressed += data.compressedSize || 0;
    uncompressed += data.uncompressedSize || 0;
    if (uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      const error = new Error('工作簿解压后过大') as Error & { code?: string; hint?: string };
      error.code = 'FILE_TOO_LARGE';
      error.hint = '这个工作簿的解压体积超过 128 MB,为保护 Cindy 已拒绝读取。请先拆分或重新保存文件。';
      throw error;
    }
  }
  const ratio = compressed > 0 ? uncompressed / compressed : Number.POSITIVE_INFINITY;
  if (ratio > MAX_XLSX_COMPRESSION_RATIO) {
    const error = new Error('工作簿压缩比异常') as Error & { code?: string; hint?: string };
    error.code = 'FILE_TOO_LARGE';
    error.hint = '这个工作簿疑似是异常压缩包,为保护 Cindy 已拒绝读取。请用 Excel/WPS 重新另存为 .xlsx 后再试。';
    throw error;
  }
}

function normalizeCell(value: unknown): SheetCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('hyperlink' in record) {
      const text = normalizeCell(record.text);
      return text === null && typeof record.hyperlink === 'string' ? record.hyperlink : text;
    }
    if ('result' in record) return normalizeCell(record.result);
    if ('formula' in record) return '=' + String(record.formula);
    if ('richText' in record && Array.isArray(record.richText)) {
      return record.richText
        .map((part) => (part && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
        .join('');
    }
    if ('error' in record) return String(record.error);
  }
  return String(value);
}

function readCell(
  cell: XlsxArchiveCell,
  excelJsFormulaType: unknown,
  unavailable: () => null,
): SheetCell {
  const master = cell.master || cell;
  if (master.type !== excelJsFormulaType) return normalizeCell(cell.value);
  const result = master.result;
  if (result !== undefined && result !== null) return normalizeCell(result);
  let formula: unknown;
  try {
    formula = master.formula;
  } catch {
    return unavailable();
  }
  return formula ? normalizeCell({ formula }) : unavailable();
}

export async function parseXlsxArchive(
  task: XlsxSheetWindow,
  libs: XlsxArchiveLibs,
): Promise<XlsxArchiveParseResult> {
  try {
    await assertSafeXlsxArchive(task.archive, libs.JSZip);
    const workbook = new libs.ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(task.archive), { ignoreNodes: ['dataValidations'] });
    const sheetNames = workbook.worksheets.map((ws) => ws.name);
    if (sheetNames.length === 0) {
      return {
        ok: true,
        value: {
          rows: [],
          unavailableFormulaCells: 0,
          totalRows: 0,
          totalColumns: 0,
          startColumn: task.startColumn,
          endColumn: task.startColumn - 1,
          sheetNames,
        },
      };
    }
    let worksheet: XlsxArchiveWorksheet | undefined = workbook.worksheets[0];
    if (typeof task.sheetSelector === 'number') worksheet = workbook.worksheets[task.sheetSelector - 1];
    else if (typeof task.sheetSelector === 'string' && task.sheetSelector.length > 0) {
      worksheet = workbook.worksheets.find((ws) => ws.name === task.sheetSelector);
    }
    if (!worksheet) {
      const error = new Error('SHEET_NOT_FOUND') as Error & { code?: string; available?: string[] };
      error.code = 'SHEET_NOT_FOUND';
      error.available = sheetNames;
      throw error;
    }
    const totalRows = Math.max(worksheet.rowCount || 0, worksheet.actualRowCount || 0);
    const totalColumns = Math.max(worksheet.columnCount || 0, worksheet.actualColumnCount || 0);
    const rows: SheetCell[][] = [];
    let unavailableFormulaCells = 0;
    const unavailable = (): null => {
      unavailableFormulaCells += 1;
      return null;
    };
    const firstRow = task.startRow;
    const lastRow = Math.min(totalRows, firstRow + task.maxRows - 1);
    const firstColumn = task.startColumn;
    const lastColumn = Math.min(totalColumns, firstColumn + task.maxColumns - 1);
    for (let r = firstRow; r <= lastRow; r += 1) {
      const row = worksheet.getRow(r);
      const cells: SheetCell[] = [];
      for (let c = firstColumn; c <= lastColumn; c += 1) {
        cells.push(readCell(row.getCell(c), libs.ExcelJS.ValueType.Formula, unavailable));
      }
      rows.push(cells);
    }
    return {
      ok: true,
      value: {
        rows,
        unavailableFormulaCells,
        totalRows,
        totalColumns,
        startColumn: firstColumn,
        endColumn: Math.max(firstColumn - 1, lastColumn),
        sheetName: worksheet.name,
        sheetNames,
      },
    };
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown; hint?: unknown; available?: unknown } | null;
    return {
      ok: false,
      error: {
        code: typeof record?.code === 'string' ? record.code : undefined,
        message: String((record && record.message) || error),
        hint: typeof record?.hint === 'string' ? record.hint : undefined,
        available: Array.isArray(record?.available) ? record.available.map(String) : undefined,
      },
    };
  }
}
