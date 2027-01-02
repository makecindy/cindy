import { createRequire } from 'node:module';

import {
  DocsPathError,
  READ_SHEET_RUNTIME_PACKAGES,
  sheetReadErrorFromParseError,
  sheetReadTimeoutError,
  type ReadXlsxSheetFn,
  type SheetRead,
} from '@cindy/mcps';

import {
  parseReadSheetProcessResponse,
  type ReadSheetProcessRequest,
} from './readSheetProcessProtocol.js';

export interface ReadSheetProcessChildLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  on(event: 'error', listener: (error: unknown) => void): void;
  kill(): boolean;
  stderr?: NodeJS.ReadableStream | null;
}

const HEAP_EXHAUSTED_RE = /heap out of memory|heap limit|Allocation failed|out of memory/i;
const STDERR_DRAIN_WAIT_MS = 500;

function heapExhaustedError(): DocsPathError {
  return new DocsPathError(
    'FILE_TOO_LARGE',
    '工作簿解析超出内存上限(128 MB)',
    '这个工作簿在解析时需要超过 128 MB 内存,为保护 Cindy 已终止读取。请先拆分工作簿或另存为更小的 .xlsx 后再试。',
  );
}

export function createReadXlsxSheetExecutor(fork: () => ReadSheetProcessChildLike): ReadXlsxSheetFn {
  let nextRequestId = 0;
  return async (input) => {
    const requestId = ++nextRequestId;
    const requireFromHere = createRequire(import.meta.url);
    const request: ReadSheetProcessRequest = {
      id: requestId,
      archive: input.archive,
      jszipPath: requireFromHere.resolve(READ_SHEET_RUNTIME_PACKAGES[0]),
      exceljsPath: requireFromHere.resolve(READ_SHEET_RUNTIME_PACKAGES[1]),
      sheetSelector: input.sheetSelector,
      startRow: input.startRow,
      maxRows: input.maxRows,
      startColumn: input.startColumn,
      maxColumns: input.maxColumns,
    };
    return new Promise<SheetRead>((resolve, reject) => {
      let settled = false;
      let stderr = '';
      let child: ReadSheetProcessChildLike | null = null;
      let stderrDrainTimer: NodeJS.Timeout | undefined;
      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (stderrDrainTimer) clearTimeout(stderrDrainTimer);
        if (child) {
          try {
            child.kill();
          } catch {
            child = null;
          }
        }
        complete();
      };
      const timer = setTimeout(
        () => finish(() => reject(sheetReadTimeoutError(input.timeoutMs))),
        input.timeoutMs,
      );
      timer.unref?.();
      try {
        child = fork();
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      let exitCode: number | undefined;
      let stderrEnded = !child.stderr;
      const rejectFromExit = (): void => {
        finish(() => {
          if (HEAP_EXHAUSTED_RE.test(stderr)) reject(heapExhaustedError());
          else reject(new Error(stderr.trim() || `工作簿解析进程退出(${String(exitCode)})`));
        });
      };
      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderr.length < 8_000) stderr += String(chunk).slice(0, 8_000 - stderr.length);
      });
      child.stderr?.on('end', () => {
        stderrEnded = true;
        if (exitCode !== undefined) rejectFromExit();
      });
      child.on('message', (message) => {
        const response = parseReadSheetProcessResponse(message);
        if (!response || response.id !== requestId) return;
        if (response.ok) finish(() => resolve(response.result));
        else finish(() => reject(sheetReadErrorFromParseError(response.error, input.sheetSelector)));
      });
      child.on('error', (error) => {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      });
      child.on('exit', (code) => {
        exitCode = code;
        if (stderrEnded) {
          rejectFromExit();
          return;
        }
        stderrDrainTimer = setTimeout(rejectFromExit, STDERR_DRAIN_WAIT_MS);
        stderrDrainTimer.unref?.();
      });
      try {
        child.postMessage(request);
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  };
}
