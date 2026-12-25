import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- workbook parsing must run in an isolated utility process so a fatal heap error cannot abort the main process.
import { utilityProcess } from 'electron';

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
import {
  isSpreadsheetPreviewData,
  type SpreadsheetPreviewProcessRequest,
  type SpreadsheetPreviewProcessResponse,
} from './spreadsheetPreviewProcessProtocol.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { startAotHelper } from './aot-helpers/aotHelperHost.js';

const XLSX_READ_TIMEOUT_MS = 15_000;
const MAX_QUEUED_TASKS = 4;

export interface SpreadsheetPreviewProcessChildLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  on(event: 'error', listener: (type: string, location: string, report: string) => void): void;
  kill(): boolean;
}

function forkSpreadsheetPreviewUtilityProcess(): SpreadsheetPreviewProcessChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return startAotHelper('spreadsheet-preview', {
    cwd: os.tmpdir(),
    env,
    fallback: () => utilityProcess.fork(path.join(__dirname, 'spreadsheetPreviewUtilityProcess.js'), [], {
      serviceName: 'cindy-spreadsheet-preview',
      env,
      cwd: os.tmpdir(),
      execArgv: ['--max-old-space-size=128', '--max-semi-space-size=8'],
      stdio: 'ignore',
    }),
  });
}

let nextTaskId = 0;
let queuedTasks = 0;
let workerQueue: Promise<unknown> = Promise.resolve();
const activeChildren = new Set<SpreadsheetPreviewProcessChildLike>();

function killChild(child: SpreadsheetPreviewProcessChildLike): void {
  try {
    child.kill();
  } catch {
    activeChildren.delete(child);
  }
}

function terminateActiveWorker(): void {
  for (const child of activeChildren) {
    killChild(child);
  }
  activeChildren.clear();
}

export async function parseXlsxBufferInWorker(
  bytes: Uint8Array,
  options: {
    sheetIndex: number;
    maxRows: number;
    maxColumns: number;
    timeoutMs?: number;
    fork?: () => SpreadsheetPreviewProcessChildLike;
  },
): Promise<SpreadsheetPreviewData> {
  if (queuedTasks >= MAX_QUEUED_TASKS) {
    throwIpcError('PRECONDITION_FAILED', 'too many concurrent spreadsheet previews');
  }
  queuedTasks += 1;
  const run = async (): Promise<SpreadsheetPreviewData> => {
    const taskId = ++nextTaskId;
    const timeoutMs = options.timeoutMs ?? XLSX_READ_TIMEOUT_MS;
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);

    return new Promise<SpreadsheetPreviewData>((resolve, reject) => {
      let settled = false;
      let child: SpreadsheetPreviewProcessChildLike | null = null;

      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child) {
          activeChildren.delete(child);
          killChild(child);
        }
        complete();
      };

      const fail = (
        code: 'PRECONDITION_FAILED' | 'INVALID_PARAMS' | 'INTERNAL',
        message: string,
      ): void => {
        finish(() => {
          try {
            throwIpcError(code, message);
          } catch (err) {
            reject(err);
          }
        });
      };

      const timer = setTimeout(() => {
        fail('PRECONDITION_FAILED', 'spreadsheet preview timed out');
      }, timeoutMs);
      timer.unref?.();

      try {
        child = (options.fork ?? forkSpreadsheetPreviewUtilityProcess)();
        activeChildren.add(child);
      } catch {
        fail('INTERNAL', 'failed to start spreadsheet preview process');
        return;
      }

      child.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        const response = message as Partial<SpreadsheetPreviewProcessResponse>;
        if (response.id !== taskId) return;
        if (response.error) {
          const code =
            response.error.code === 'PRECONDITION_FAILED' ? 'PRECONDITION_FAILED' : 'INVALID_PARAMS';
          const errorMessage =
            typeof response.error.message === 'string' && response.error.message.length > 0
              ? response.error.message
              : 'failed to parse spreadsheet';
          fail(code, errorMessage);
          return;
        }
        if (!response.data) {
          fail('INTERNAL', 'empty spreadsheet preview response');
          return;
        }
        if (!isSpreadsheetPreviewData(response.data)) {
          fail('INTERNAL', 'invalid spreadsheet preview response');
          return;
        }
        finish(() => resolve(response.data!));
      });

      child.on('error', () => {
        fail('INTERNAL', 'spreadsheet preview process failed');
      });

      child.on('exit', () => {
        fail('INTERNAL', 'spreadsheet preview process exited unexpectedly');
      });

      try {
        child.postMessage({
          id: taskId,
          archive: owned,
          sheetIndex: options.sheetIndex,
          maxRows: options.maxRows,
          maxColumns: options.maxColumns,
        } satisfies SpreadsheetPreviewProcessRequest);
      } catch {
        fail('INTERNAL', 'spreadsheet preview process failed');
      }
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
  fork?: () => SpreadsheetPreviewProcessChildLike;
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
  return parser(bytes, {
    sheetIndex,
    maxRows,
    maxColumns,
    ...(deps.fork ? { fork: deps.fork } : {}),
  });
}

export const _testHooks = {
  terminateActiveWorker,
};
