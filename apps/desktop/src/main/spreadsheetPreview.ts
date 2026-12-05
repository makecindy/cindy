/**
 * spreadsheetPreview — main-process read-only `.xlsx` preview reader.
 *
 * Security & resource isolation:
 *   - Reuses `readFileBytesForPreview` (trusted-sender gated in bootstrap-electron,
 *     lexical + realpath allowlist, O_NOFOLLOW + dev/ino fd identity check, regular-file
 *     check, 30 MiB hard byte cap).
 *   - Runs ZIP-bomb inspection (`jszip`) and workbook parsing (`exceljs`) inside a
 *     memory-bounded `node:worker_threads` worker with a 15s hard timeout, matching
 *     `packages/lizi-mcps/src/cindy-docs/read_sheet.ts`.
 *   - Zero new npm dependencies: `jszip` and `exceljs` are already packaged runtime
 *     dependencies (`READ_SHEET_RUNTIME_PACKAGES` in `forge.config.ts`).
 */

import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

import {
  SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_HARD_MAX_ROWS,
  SPREADSHEET_PREVIEW_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_MAX_ROWS,
  type SpreadsheetPreviewData,
} from '../shared/spreadsheetPreview.js';
import {
  READ_FILE_BYTES_CAP,
  readFileBytesForPreview,
  type ReadFileBytesDeps,
} from './fileReadBytes.js';
import { throwIpcError } from './utils/ipcValidate.js';

const XLSX_READ_TIMEOUT_MS = 15_000;
const WORKER_IDLE_TIMEOUT_MS = 15_000;
const MAX_QUEUED_TASKS = 4;

const XLSX_PREVIEW_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const JSZip = require(workerData.jszipPath);
const ExcelJS = require(workerData.exceljsPath);

const MAX_XLSX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 100;
const MAX_XLSX_ZIP_ENTRIES = 4096;
const MAX_PREVIEW_PAYLOAD_BYTES = 8 * 1024 * 1024;

// Structured cloning can repeat text that the workbook stores only once.
// Charge per occurrence, allowing three bytes per UTF-16 code unit and room
// for the string prefix and container slot. This is a conservative budget,
// not a claim about the exact wire encoding.
function previewStringCost(text) {
  return 16 + text.length * 3;
}

function findSignature(bytes, signature, start, end) {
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

function centralDirectoryEntryCount(archive) {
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

async function assertSafeXlsxArchive(archive) {
  const entryCount = centralDirectoryEntryCount(archive);
  if (entryCount !== null && entryCount > MAX_XLSX_ZIP_ENTRIES) {
    const error = new Error('Too many ZIP entries in workbook');
    error.code = 'PRECONDITION_FAILED';
    throw error;
  }
  let zip;
  try {
    zip = await JSZip.loadAsync(archive, { createFolders: false });
  } catch {
    const error = new Error('Invalid or unsupported spreadsheet archive');
    error.code = 'INVALID_ARCHIVE';
    throw error;
  }
  let compressed = 0;
  let uncompressed = 0;
  for (const entry of Object.values(zip.files)) {
    const data = entry._data;
    if (!data) continue;
    compressed += data.compressedSize || 0;
    uncompressed += data.uncompressedSize || 0;
    if (uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      const error = new Error('Workbook exceeds uncompressed size limit');
      error.code = 'PRECONDITION_FAILED';
      throw error;
    }
  }
  const ratio = compressed > 0 ? uncompressed / compressed : Number.POSITIVE_INFINITY;
  if (uncompressed > 0 && ratio > MAX_XLSX_COMPRESSION_RATIO) {
    const error = new Error('Workbook compression ratio exceeds safety limit');
    error.code = 'PRECONDITION_FAILED';
    throw error;
  }
}

function pad2(n) {
  return n < 10 ? '0' + String(n) : String(n);
}

function formatDateCell(date) {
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

function formatCellValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return formatDateCell(value);
  if (typeof value === 'object') {
    if ('result' in value && value.result !== undefined && value.result !== null) {
      return formatCellValue(value.result);
    }
    if ('formula' in value && typeof value.formula === 'string') {
      return value.formula.startsWith('=') ? value.formula : '=' + value.formula;
    }
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
    }
    if ('text' in value && typeof value.text === 'string') return value.text;
    if ('hyperlink' in value && typeof value.hyperlink === 'string') return value.hyperlink;
    if ('error' in value) return String(value.error);
  }
  return String(value);
}

function formatCell(cell) {
  if (cell.type !== ExcelJS.ValueType.Formula) return formatCellValue(cell.value);
  // ExcelJS's value copy omits falsy results, but the result getter keeps them.
  const result = cell.result;
  if (result !== undefined && result !== null) return formatCellValue(result);
  let formula;
  try {
    formula = cell.formula;
  } catch {
    // A broken shared formula reference must not hide the rest of the worksheet.
    return '';
  }
  return formula ? formatCellValue({ formula }) : '';
}

parentPort.on('message', async (task) => {
  try {
    await assertSafeXlsxArchive(task.archive);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(task.archive));
    const sheetNames = workbook.worksheets.map((ws) => ws.name);
    if (sheetNames.length === 0) {
      parentPort.postMessage({
        id: task.id,
        data: {
          sheetNames: [],
          sheetIndex: 0,
          sheetName: '',
          rows: [],
          totalRows: 0,
          totalColumns: 0,
          truncatedRows: false,
          truncatedColumns: false,
        },
      });
      return;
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
    // Even a workbook with no data rows still returns worksheet metadata.
    if (remaining < 0) {
      const error = new Error('Worksheet metadata exceeds its size limit');
      error.code = 'PRECONDITION_FAILED';
      throw error;
    }
    const rows = [];
    rowLoop: for (let r = 1; r <= rowLimit; r += 1) {
      const row = worksheet.getRow(r);
      const cells = [];
      remaining -= 16;
      if (remaining < 0) break;
      for (let c = 1; c <= colLimit; c += 1) {
        const cell = row.getCell(c);
        // Avoid repeating merged-region values across every slave cell.
        const text = cell.isMerged && cell.master !== cell ? '' : formatCell(cell);
        remaining -= previewStringCost(text);
        if (remaining < 0) break rowLoop;
        cells.push(text);
      }
      rows.push(cells);
    }
    if (remaining < 0 && rows.length === 0) {
      const error = new Error('Worksheet preview exceeds its size limit');
      error.code = 'PRECONDITION_FAILED';
      throw error;
    }
    parentPort.postMessage({
      id: task.id,
      data: {
        sheetNames,
        sheetIndex: safeIndex,
        sheetName: worksheet.name,
        rows,
        totalRows,
        totalColumns,
        truncatedRows: totalRows > rows.length,
        truncatedColumns: totalColumns > colLimit,
      },
    });
  } catch (error) {
    parentPort.postMessage({
      id: task.id,
      error: {
        code: error && error.code ? String(error.code) : 'PARSE_ERROR',
        message: String((error && error.message) || error || 'Failed to parse workbook'),
      },
    });
  }
});
`;

let activeWorker: Worker | null = null;
let workerIdleTimer: NodeJS.Timeout | undefined;
let nextTaskId = 0;
let queuedTasks = 0;
let workerQueue: Promise<unknown> = Promise.resolve();

function terminateActiveWorker(): void {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = undefined;
  }
  if (activeWorker) {
    void activeWorker.terminate();
    activeWorker = null;
  }
}

function getActiveWorker(): Worker {
  if (!activeWorker) {
    const requireFromHere = createRequire(import.meta.url);
    activeWorker = new Worker(XLSX_PREVIEW_WORKER_SOURCE, {
      eval: true,
      workerData: {
        jszipPath: requireFromHere.resolve('jszip'),
        exceljsPath: requireFromHere.resolve('exceljs'),
      },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
    });
    activeWorker.unref();
  }
  return activeWorker;
}

export async function parseXlsxBufferInWorker(
  bytes: Uint8Array,
  options: {
    sheetIndex: number;
    maxRows: number;
    maxColumns: number;
    timeoutMs?: number;
  },
): Promise<SpreadsheetPreviewData> {
  if (queuedTasks >= MAX_QUEUED_TASKS) {
    throwIpcError('PRECONDITION_FAILED', 'too many concurrent spreadsheet previews');
  }
  queuedTasks += 1;
  const run = async (): Promise<SpreadsheetPreviewData> => {
    const taskId = ++nextTaskId;
    const timeoutMs = options.timeoutMs ?? XLSX_READ_TIMEOUT_MS;
    // Copy into a dedicated ArrayBuffer before transferring to the worker.
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);

    return new Promise<SpreadsheetPreviewData>((resolve, reject) => {
      if (workerIdleTimer) {
        clearTimeout(workerIdleTimer);
        workerIdleTimer = undefined;
      }
      const worker = getActiveWorker();
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };

      const finish = (fn: () => void, terminate = false): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (terminate) {
          terminateActiveWorker();
        } else {
          if (workerIdleTimer) clearTimeout(workerIdleTimer);
          workerIdleTimer = setTimeout(() => {
            terminateActiveWorker();
          }, WORKER_IDLE_TIMEOUT_MS);
          workerIdleTimer.unref?.();
        }
        fn();
      };

      timer = setTimeout(() => {
        finish(() => {
          try {
            throwIpcError('PRECONDITION_FAILED', 'spreadsheet preview timed out');
          } catch (err) {
            reject(err);
          }
        }, true);
      }, timeoutMs);

      const onMessage = (message: {
        id?: number;
        data?: SpreadsheetPreviewData;
        error?: { code?: string; message?: string };
      }): void => {
        if (message.id !== taskId) return;
        if (message.error) {
          const code =
            message.error.code === 'PRECONDITION_FAILED' ? 'PRECONDITION_FAILED' : 'INVALID_PARAMS';
          finish(() => {
            try {
              throwIpcError(code, message.error?.message || 'failed to parse spreadsheet');
            } catch (err) {
              reject(err);
            }
          }, true);
          return;
        }
        if (!message.data) {
          finish(() => {
            try {
              throwIpcError('INTERNAL', 'empty spreadsheet preview response');
            } catch (err) {
              reject(err);
            }
          }, true);
          return;
        }
        finish(() => resolve(message.data!), false);
      };

      const onError = (): void => {
        finish(() => {
          try {
            throwIpcError('INTERNAL', 'spreadsheet preview worker failed');
          } catch (err) {
            reject(err);
          }
        }, true);
      };

      const onExit = (): void => {
        finish(() => {
          try {
            throwIpcError('INTERNAL', 'spreadsheet preview worker exited unexpectedly');
          } catch (err) {
            reject(err);
          }
        }, true);
      };

      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      worker.postMessage(
        {
          id: taskId,
          archive: owned,
          sheetIndex: options.sheetIndex,
          maxRows: options.maxRows,
          maxColumns: options.maxColumns,
        },
        [owned.buffer],
      );
    });
  };

  const chained = workerQueue.then(run, run);
  workerQueue = chained.catch(() => undefined);
  try {
    return await chained;
  } finally {
    queuedTasks = Math.max(0, queuedTasks - 1);
  }
}

function clampBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export interface ReadSpreadsheetPreviewDeps extends ReadFileBytesDeps {
  parseXlsx?: typeof parseXlsxBufferInWorker;
}

export async function readSpreadsheetPreview(
  params: unknown,
  deps: ReadSpreadsheetPreviewDeps,
): Promise<SpreadsheetPreviewData> {
  if (typeof params !== 'object' || params === null) {
    throwIpcError('INVALID_PARAMS', 'params must be an object');
  }
  const { filePath, sheetIndex: rawSheetIndex, maxRows: rawMaxRows, maxColumns: rawMaxCols } =
    params as {
      filePath?: unknown;
      sheetIndex?: unknown;
      maxRows?: unknown;
      maxColumns?: unknown;
    };

  const sheetIndex = clampBoundedInt(rawSheetIndex, 0, 0, 10_000);
  const maxRows = clampBoundedInt(
    rawMaxRows,
    SPREADSHEET_PREVIEW_MAX_ROWS,
    1,
    SPREADSHEET_PREVIEW_HARD_MAX_ROWS,
  );
  const maxColumns = clampBoundedInt(
    rawMaxCols,
    SPREADSHEET_PREVIEW_MAX_COLUMNS,
    1,
    SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS,
  );

  const { bytes } = await readFileBytesForPreview(
    { filePath, maxSize: READ_FILE_BYTES_CAP },
    deps,
  );

  const parser = deps.parseXlsx ?? parseXlsxBufferInWorker;
  return parser(bytes, { sheetIndex, maxRows, maxColumns });
}

export const _testHooks = {
  terminateActiveWorker,
};
