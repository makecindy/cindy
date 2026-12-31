import { createRequire } from 'node:module';
import path from 'node:path';

import { z } from 'zod';

import type { DocsToolRegistry } from '../cindy_docsToolRegistry.js';
import {
  DocsPathError,
  docsReadOptions,
  prepareInputPath,
  readInputFileWithinLimit,
  resolveSessionRoot,
} from './_paths.js';
import { errorPayload, okPayload } from './_payload.js';
import { decodeUnicodeText } from './_textEncoding.js';
import { delimiterForExtension, parseDelimitedWindow } from './csv.js';
import {
  parseXlsxArchive,
  type XlsxArchiveLibs,
  type XlsxArchiveParseError,
} from './readXlsxArchive.js';
import { READ_SHEET_RUNTIME_PACKAGES } from './readSheetRuntimeDeps.js';
import type {
  DocsMcpDeps,
  DocsMcpSessionCtx,
  ReadXlsxSheetFn,
  ReadXlsxSheetInput,
  SheetRead,
} from './types.js';

export { MAX_XLSX_ZIP_ENTRIES } from './readXlsxArchive.js';

const DEFAULT_MAX_ROWS = 200;
const HARD_MAX_ROWS = 5000;
const DEFAULT_MAX_COLUMNS = 64;
const HARD_MAX_COLUMNS = 256;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_BYTES = 32 * 1024 * 1024;
const XLSX_READ_TIMEOUT_MS = 15_000;

const DESCRIPTION = [
  '读取工作目录内的表格文件(.xlsx / .csv / .tsv),返回结构化的二维数据。',
  '',
  '【何时用】用户让你分析、汇总、核对一份表格;或者你刚用 make_xlsx 生成了文件,',
  '要回读确认内容真的写进去了(产出自检)。',
  '',
  '【参数】sheet 只对 xlsx 有效,可传工作表名或 1 起的序号;不传取第一张。',
  'startRow 是 1 起的起始行,默认 1;maxRows 默认 200,最大 5000。',
  `startColumn 是 1 起的起始列,默认 1;maxColumns 默认 ${DEFAULT_MAX_COLUMNS},最大 ${HARD_MAX_COLUMNS}。`,
  '返回里 truncated=true 表示后面还有更多行,nextStartRow 可直接用于下一次读取;',
  'totalRows 是实际总行数 —— 别把截断当成「表就这么大」。',
  '',
  '【返回】rows 是二维数组(每格为字符串、数字、布尔或 null);',
  'xlsx 的公式格返回其缓存的计算结果,日期返回 ISO 字符串。',
  'csv / tsv 支持 UTF-8，以及带 BOM 的 UTF-16LE / UTF-16BE 导出文件。',
  'xlsx 会先检查文件大小与 ZIP 解压比,再在独立子进程中解析(128 MB 堆上限,15 秒超时);超限会返回 FILE_TOO_LARGE/READ_TIMEOUT。',
  '',
  '【读不到时】未获授权的工作目录外路径返回 PATH_NOT_ALLOWED,不存在返回 NOT_A_FILE。',
  '.xls(老二进制格式)不支持,先让用户另存为 .xlsx。',
].join('\n');

function xlsxTooLarge(bytes: number): DocsPathError {
  return new DocsPathError(
    'FILE_TOO_LARGE',
    `工作簿过大: ${bytes} 字节`,
    `这个 .xlsx 文件有 ${(bytes / 1024 / 1024).toFixed(1)} MB,超出单次读取上限(32 MB)。请先拆分工作簿,或改用命令行工具处理。`,
  );
}

export function sheetReadTimeoutError(timeoutMs: number): DocsPathError {
  return new DocsPathError(
    'READ_TIMEOUT',
    `读取工作簿超时(${timeoutMs}ms)`,
    '这个工作簿解析时间过长,为保护 Cindy 已终止读取。请先拆分或重新保存文件。',
  );
}

export function sheetReadErrorFromParseError(
  error: XlsxArchiveParseError,
  sheetSelector: string | number | undefined,
): Error {
  if (error.code === 'SHEET_NOT_FOUND') {
    return new DocsPathError(
      'SHEET_NOT_FOUND',
      `找不到工作表: ${String(sheetSelector)}`,
      `这个文件里的工作表是:${error.available?.join(' / ') || '未知'}。请换一个名称或序号。`,
    );
  }
  if (error.code === 'FILE_TOO_LARGE') {
    return new DocsPathError(
      'FILE_TOO_LARGE',
      error.message || '工作簿资源边界超限',
      error.hint || '这个工作簿触发了安全边界,请拆分或重新保存为普通 .xlsx 后再试。',
    );
  }
  return Object.assign(new Error(error.message || '读取工作簿失败'), { code: error.code });
}

const MAX_QUEUED_XLSX_TASKS = 4;
let queuedXlsxTasks = 0;
let xlsxQueue: Promise<unknown> = Promise.resolve();

export const _testHooks = {
  getQueuedXlsxTasks: () => queuedXlsxTasks,
  setQueuedXlsxTasks: (count: number) => {
    queuedXlsxTasks = count;
  },
  MAX_QUEUED_XLSX_TASKS,
};

function loadXlsxLibs(): XlsxArchiveLibs {
  const requireFromHere = createRequire(import.meta.url);
  return {
    JSZip: requireFromHere(READ_SHEET_RUNTIME_PACKAGES[0]) as XlsxArchiveLibs['JSZip'],
    ExcelJS: requireFromHere(READ_SHEET_RUNTIME_PACKAGES[1]) as XlsxArchiveLibs['ExcelJS'],
  };
}

async function parseXlsxInProcess(
  archive: Uint8Array,
  sheetSelector: string | number | undefined,
  startRow: number,
  maxRows: number,
  startColumn: number,
  maxColumns: number,
): Promise<SheetRead> {
  const result = await parseXlsxArchive(
    { archive, sheetSelector, startRow, maxRows, startColumn, maxColumns },
    loadXlsxLibs(),
  );
  if (!result.ok) throw sheetReadErrorFromParseError(result.error, sheetSelector);
  return result.value;
}

function readXlsxWithExecutor(
  executor: ReadXlsxSheetFn,
  input: ReadXlsxSheetInput,
): Promise<SheetRead> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(sheetReadTimeoutError(input.timeoutMs)), input.timeoutMs);
    timer.unref?.();
  });
  const pending = (async () => executor(input))();
  return Promise.race([pending, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function readXlsx(
  root: string,
  absPath: string,
  sheetSelector: string | number | undefined,
  startRow: number,
  maxRows: number,
  startColumn: number,
  maxColumns: number,
  readOptions?: ReturnType<typeof docsReadOptions>,
  readXlsxSheet?: ReadXlsxSheetFn,
): Promise<SheetRead> {
  if (queuedXlsxTasks >= MAX_QUEUED_XLSX_TASKS) {
    throw new DocsPathError(
      'READ_TIMEOUT',
      `读取工作簿排队超时(${XLSX_READ_TIMEOUT_MS}ms)`,
      '当前有过多工作簿正在排队解析，为保护 Cindy 已拒绝新任务。请稍后再试。',
    );
  }
  queuedXlsxTasks++;
  const startTime = Date.now();
  let underlyingReadPromise: Promise<void> | undefined;

  const run = async (): Promise<SheetRead> => {
    const elapsed = Date.now() - startTime;
    const remainingTimeoutMs = XLSX_READ_TIMEOUT_MS - elapsed;
    if (remainingTimeoutMs <= 0) {
      throw sheetReadTimeoutError(XLSX_READ_TIMEOUT_MS);
    }

    const fileReadPromise = readInputFileWithinLimit(
      root,
      absPath,
      MAX_XLSX_BYTES,
      xlsxTooLarge,
      readOptions,
    );
    underlyingReadPromise = fileReadPromise.then(() => {}, () => {});

    let fileReadTimer: NodeJS.Timeout | undefined;
    const readTimeoutPromise = new Promise<never>((_, reject) => {
      fileReadTimer = setTimeout(() => {
        reject(sheetReadTimeoutError(XLSX_READ_TIMEOUT_MS));
      }, remainingTimeoutMs);
    });

    let archive: Buffer;
    try {
      archive = await Promise.race([fileReadPromise, readTimeoutPromise]);
    } finally {
      if (fileReadTimer) clearTimeout(fileReadTimer);
    }
    if (archive.byteLength === 0) {
      throw new DocsPathError(
        'SHEET_READ_FAILED',
        '工作簿是空文件(0 字节)',
        '这个表格文件是空的(0 字节),里面没有可读的工作表。请让用户重新提供文件,或用 Excel / WPS 重新保存后再读。',
      );
    }

    const elapsedAfterRead = Date.now() - startTime;
    const remainingAfterReadMs = XLSX_READ_TIMEOUT_MS - elapsedAfterRead;
    if (remainingAfterReadMs <= 0) {
      throw sheetReadTimeoutError(XLSX_READ_TIMEOUT_MS);
    }

    if (!readXlsxSheet) {
      return parseXlsxInProcess(archive, sheetSelector, startRow, maxRows, startColumn, maxColumns);
    }
    return readXlsxWithExecutor(readXlsxSheet, {
      archive,
      sheetSelector,
      startRow,
      maxRows,
      startColumn,
      maxColumns,
      timeoutMs: remainingAfterReadMs,
    });
  };

  const queued = xlsxQueue.then(run, run);
  xlsxQueue = queued.then(() => {}, () => {});
  void queued.catch(() => {}).finally(() => {
    if (underlyingReadPromise) {
      void underlyingReadPromise.finally(() => {
        queuedXlsxTasks--;
      });
    } else {
      queuedXlsxTasks--;
    }
  });
  return queued;
}

async function readTextTable(
  root: string,
  absPath: string,
  ext: string,
  startRow: number,
  maxRows: number,
  startColumn: number,
  maxColumns: number,
  readOptions?: ReturnType<typeof docsReadOptions>,
): Promise<SheetRead> {
  const bytes = await readInputFileWithinLimit(
    root,
    absPath,
    MAX_TEXT_BYTES,
    (size) =>
      new DocsPathError(
        'FILE_TOO_LARGE',
        `文本表格过大: ${size} 字节`,
        `这个文件有 ${(size / 1024 / 1024).toFixed(1)} MB,超出单次读取上限(32 MB)。请先让用户拆分文件,或改用命令行工具处理。`,
      ),
    readOptions,
  );
  const text = decodeUnicodeText(bytes, '文本表格');
  const parsed = parseDelimitedWindow(text, {
    delimiter: delimiterForExtension(ext),
    startRow,
    maxRows,
    includeTotalColumns: true,
  });
  const totalColumns = parsed.totalColumns ?? 0;
  const endColumn = Math.min(totalColumns, startColumn + maxColumns - 1);
  return {
    rows: parsed.rows.map((row) => row.slice(startColumn - 1, endColumn)),
    totalRows: parsed.totalRows,
    totalColumns,
    startColumn,
    endColumn: Math.max(startColumn - 1, endColumn),
  };
}

export function registerReadSheetTool(
  registry: DocsToolRegistry,
  sessionCtx: DocsMcpSessionCtx,
  logger?: DocsMcpDeps['logger'],
  readXlsxSheet?: ReadXlsxSheetFn,
): void {
  let nextFormulaWarningAt = 0;
  const warnUnavailableFormula = () => {
    const now = Date.now();
    if (!logger || now < nextFormulaWarningAt) return;
    nextFormulaWarningAt = now + 60_000;
    try {
      logger.warn('read_sheet', { stage: 'expand_formula', code: 'XLSX_FORMULA_UNAVAILABLE' });
    } catch {
      return;
    }
  };
  registry.register({
    name: 'read_sheet',
    category: 'read',
    description: DESCRIPTION,
    inputShape: {
      path: z
        .string()
        .min(1)
        .describe('表格文件路径,工作目录内的相对路径或绝对路径。'),
      sheet: z
        .union([z.string(), z.number().int().min(1)])
        .optional()
        .describe('仅 xlsx 有效:工作表名,或 1 起的序号。不传取第一张。'),
      startRow: z
        .number()
        .int()
        .min(1)
        .max(Number.MAX_SAFE_INTEGER - HARD_MAX_ROWS)
        .default(1)
        .describe('从第几行开始返回,1 起。默认 1;配合 nextStartRow 分批继续读取。'),
      maxRows: z
        .number()
        .int()
        .min(1)
        .max(HARD_MAX_ROWS)
        .default(DEFAULT_MAX_ROWS)
        .describe(`最多返回多少行,默认 ${DEFAULT_MAX_ROWS},上限 ${HARD_MAX_ROWS}。`),
      startColumn: z
        .number()
        .int()
        .min(1)
        .max(Number.MAX_SAFE_INTEGER - HARD_MAX_COLUMNS)
        .default(1)
        .describe('从第几列开始返回,1 起。默认 1;配合 nextStartColumn 分批读取宽表。'),
      maxColumns: z
        .number()
        .int()
        .min(1)
        .max(HARD_MAX_COLUMNS)
        .default(DEFAULT_MAX_COLUMNS)
        .describe(`最多返回多少列,默认 ${DEFAULT_MAX_COLUMNS},上限 ${HARD_MAX_COLUMNS}。`),
    },
    handler: async ({ path: inputPath, sheet, startRow, maxRows, startColumn, maxColumns }) => {
      try {
        const root = resolveSessionRoot(sessionCtx);
        const prepared = await prepareInputPath(root, inputPath, sessionCtx, 'read_sheet');
        const abs = prepared.abs;
        const ext = path.extname(abs).toLowerCase();

        let result: SheetRead;
        if (ext === '.xlsx' || ext === '.xlsm') {
          result = await readXlsx(
            root, abs, sheet, startRow, maxRows, startColumn, maxColumns,
            docsReadOptions(prepared),
            readXlsxSheet,
          );
        } else if (ext === '.csv' || ext === '.tsv' || ext === '.tab' || ext === '.txt') {
          result = await readTextTable(
            root, abs, ext, startRow, maxRows, startColumn, maxColumns,
            docsReadOptions(prepared),
          );
        } else if (ext === '.xls') {
          return errorPayload(
            'UNSUPPORTED_FORMAT',
            '这是老的 .xls 二进制格式,读不了。请让用户在 Excel / WPS 里「另存为」.xlsx 后再试。',
            { path: abs, extension: ext },
          );
        } else {
          return errorPayload(
            'UNSUPPORTED_FORMAT',
            `不支持的表格格式 "${ext}"。支持的是 .xlsx / .xlsm / .csv / .tsv。`,
            { path: abs, extension: ext },
          );
        }

        const endRow = result.rows.length > 0 ? startRow + result.rows.length - 1 : startRow - 1;
        const truncated = endRow < result.totalRows;
        const unavailable = result.unavailableFormulaCells ?? 0;
        if (unavailable) warnUnavailableFormula();
        return okPayload({
          path: abs,
          format: ext.replace('.', ''),
          ...(result.sheetName !== undefined ? { sheet: result.sheetName } : {}),
          ...(result.sheetNames !== undefined ? { sheetNames: result.sheetNames } : {}),
          rows: result.rows,
          ...(unavailable ? { formulaWarning: `读取范围内有 ${unavailable} 个公式单元格没有缓存值且无法展开，已用 null 表示。` } : {}),
          startRow,
          endRow,
          returnedRows: result.rows.length,
          totalRows: result.totalRows,
          startColumn: result.startColumn,
          endColumn: result.endColumn,
          totalColumns: result.totalColumns,
          truncated,
          ...(truncated
            ? {
                nextStartRow: endRow + 1,
                truncationNote: `返回了第 ${startRow}–${endRow} 行,总共 ${result.totalRows} 行。需要更多请用 startRow=${endRow + 1} 继续读取(单次上限 ${HARD_MAX_ROWS}),不要把这一页当作全表。`,
              }
            : {}),
          ...(result.endColumn < result.totalColumns
            ? {
                nextStartColumn: result.endColumn + 1,
                columnTruncationNote: `返回了第 ${result.startColumn}–${result.endColumn} 列,总共 ${result.totalColumns} 列。需要更多请用 startColumn=${result.endColumn + 1} 继续读取(单次上限 ${HARD_MAX_COLUMNS})。`,
              }
            : {}),
        });
      } catch (err) {
        if (err instanceof DocsPathError) {
          return errorPayload(err.code, err.hint, { message: err.message });
        }
        const message = err instanceof Error ? err.message : String(err);
        return errorPayload('SHEET_READ_FAILED', `读取表格失败:${message}`, { message });
      }
    },
  });
}
