import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- document parsing must run in an isolated utility process so a fatal heap error or long synchronous parse cannot block the main process.
import { utilityProcess } from 'electron';

import type { DocxPreviewData } from '../shared/docxPreview.js';
import {
  READ_FILE_BYTES_CAP,
  readFileBytesForPreview,
  type ReadFileBytesDeps,
} from './fileReadBytes.js';
import {
  isDocxPreviewData,
  parseDocxPreviewErrorDiagnostic,
  type DocxPreviewProcessRequest,
  type DocxPreviewProcessResponse,
} from './docxPreviewProcessProtocol.js';
import { createLogger } from './logger.js';
import { throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('docx-preview');
const FORK_ERROR_CODES = new Set(['EACCES', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOMEM', 'EPERM']);
const SEND_ERROR_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_DISCONNECTED']);
const WORKER_ERROR_TYPES = new Set(['FatalError']);
const DOCX_READ_TIMEOUT_MS = 10_000;
const MAX_QUEUED_TASKS = 4;
const INFLATE_WARNING_INTERVAL_MS = 60_000;
const PROCESS_WARNING_INTERVAL_MS = 60_000;
const lastInflateWarningAt = new Map<string, number>();
const lastProcessWarningAt = new Map<string, number>();

function logInflateFailure(diagnostic: unknown): void {
  const parsed = parseDocxPreviewErrorDiagnostic(diagnostic);
  if (!parsed) return;
  const now = Date.now();
  const last = lastInflateWarningAt.get(parsed.code);
  if (last !== undefined && now >= last && now - last < INFLATE_WARNING_INTERVAL_MS) return;
  lastInflateWarningAt.set(parsed.code, now);
  log.warn('docx preview failed', { stage: parsed.stage, code: parsed.code });
}

function logProcessFailure(stage: 'fork' | 'send' | 'error', diagnostic: unknown): void {
  const allowed =
    stage === 'fork'
      ? FORK_ERROR_CODES
      : stage === 'send'
        ? SEND_ERROR_CODES
        : WORKER_ERROR_TYPES;
  const rawCode =
    stage === 'error' ? diagnostic : (diagnostic as NodeJS.ErrnoException | null)?.code;
  const code = typeof rawCode === 'string' && allowed.has(rawCode) ? rawCode : 'UNKNOWN';
  const now = Date.now();
  const key = `${stage}:${code}`;
  const last = lastProcessWarningAt.get(key);
  if (last !== undefined && now >= last && now - last < PROCESS_WARNING_INTERVAL_MS) return;
  lastProcessWarningAt.set(key, now);
  log.warn('docx preview failed', { stage, code });
}

export interface DocxPreviewProcessChildLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  on(event: 'error', listener: (type: string, location: string, report: string) => void): void;
  kill(): boolean;
}

function forkDocxPreviewUtilityProcess(): DocxPreviewProcessChildLike {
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
  return utilityProcess.fork(path.join(__dirname, 'docxPreviewUtilityProcess.js'), [], {
    serviceName: 'cindy-docx-preview',
    env,
    cwd: os.tmpdir(),
    execArgv: ['--max-old-space-size=128', '--max-semi-space-size=8'],
    stdio: 'ignore',
  });
}

let nextTaskId = 0;
let queuedTasks = 0;
let workerQueue: Promise<unknown> = Promise.resolve();
const activeChildren = new Set<DocxPreviewProcessChildLike>();

function acquireDocxPreviewSlot(): () => void {
  if (queuedTasks >= MAX_QUEUED_TASKS) {
    throwIpcError('PRECONDITION_FAILED', 'too many concurrent document previews');
  }
  queuedTasks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    queuedTasks = Math.max(0, queuedTasks - 1);
  };
}

function killChild(child: DocxPreviewProcessChildLike): void {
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

async function withDocxPreviewSlot<T>(work: () => Promise<T>): Promise<T> {
  const releaseCapacity = acquireDocxPreviewSlot();
  try {
    return await work();
  } finally {
    releaseCapacity();
  }
}

function parseDocxBufferInWorkerQueued(
  bytes: Uint8Array,
  options: {
    timeoutMs?: number;
    fork?: () => DocxPreviewProcessChildLike;
  },
): Promise<DocxPreviewData> {
  const run = async (): Promise<DocxPreviewData> => {
    const taskId = ++nextTaskId;
    const timeoutMs = options.timeoutMs ?? DOCX_READ_TIMEOUT_MS;
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);

    return new Promise<DocxPreviewData>((resolve, reject) => {
      let settled = false;
      let child: DocxPreviewProcessChildLike | null = null;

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
        fail('PRECONDITION_FAILED', 'document preview timed out');
      }, timeoutMs);
      timer.unref?.();

      try {
        child = (options.fork ?? forkDocxPreviewUtilityProcess)();
        activeChildren.add(child);
      } catch (error) {
        logProcessFailure('fork', error);
        fail('INTERNAL', 'failed to start document preview process');
        return;
      }

      child.on('message', (message: unknown) => {
        if (settled) return;
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        const response = message as Partial<DocxPreviewProcessResponse>;
        if (response.id !== taskId) return;
        if (response.error) {
          logInflateFailure((response.error as { diagnostic?: unknown }).diagnostic);
          const code =
            response.error.code === 'PRECONDITION_FAILED' ? 'PRECONDITION_FAILED' : 'INVALID_PARAMS';
          const errorMessage =
            typeof response.error.message === 'string' && response.error.message.length > 0
              ? response.error.message
              : 'failed to parse document';
          fail(code, errorMessage);
          return;
        }
        if (!response.data) {
          fail('INTERNAL', 'empty document preview response');
          return;
        }
        if (!isDocxPreviewData(response.data)) {
          fail('INTERNAL', 'invalid document preview response');
          return;
        }
        logInflateFailure(response.diagnostic);
        finish(() => resolve(response.data!));
      });

      child.on('error', (type) => {
        if (settled) return;
        logProcessFailure('error', type);
        fail('INTERNAL', 'document preview process failed');
      });

      child.on('exit', () => {
        fail('INTERNAL', 'document preview process exited unexpectedly');
      });

      try {
        child.postMessage({
          id: taskId,
          archive: owned,
        } satisfies DocxPreviewProcessRequest);
      } catch (error) {
        logProcessFailure('send', error);
        fail('INTERNAL', 'document preview process failed');
      }
    });
  };

  const chained = workerQueue.then(run, run);
  workerQueue = chained.catch(() => undefined);
  return chained;
}

export async function parseDocxBufferInWorker(
  bytes: Uint8Array,
  options: {
    timeoutMs?: number;
    fork?: () => DocxPreviewProcessChildLike;
  } = {},
): Promise<DocxPreviewData> {
  return withDocxPreviewSlot(() => parseDocxBufferInWorkerQueued(bytes, options));
}

export interface ReadDocxPreviewDeps extends ReadFileBytesDeps {
  parseDocx?: typeof parseDocxBufferInWorker;
  fork?: () => DocxPreviewProcessChildLike;
  timeoutMs?: number;
}

export async function readDocxPreview(
  params: unknown,
  deps: ReadDocxPreviewDeps,
): Promise<DocxPreviewData> {
  if (typeof params !== 'object' || params === null) {
    throwIpcError('INVALID_PARAMS', 'params must be an object');
  }
  const { filePath } = params as { filePath?: unknown };
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throwIpcError('INVALID_PARAMS', 'filePath must be an absolute path');
  }
  return withDocxPreviewSlot(async () => {
    const { bytes } = await readFileBytesForPreview(
      { filePath, maxSize: READ_FILE_BYTES_CAP },
      deps,
    );
    const options = {
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      ...(deps.fork ? { fork: deps.fork } : {}),
    };
    const parser = deps.parseDocx;
    if (parser && parser !== parseDocxBufferInWorker) {
      return parser(bytes, options);
    }
    return parseDocxBufferInWorkerQueued(bytes, options);
  });
}

export const _testHooks = {
  terminateActiveWorker,
  resetInflateDiagnosticThrottle: () => {
    lastInflateWarningAt.clear();
  },
  resetProcessWarningThrottle: () => {
    lastProcessWarningAt.clear();
  },
  processWarningThrottleSize: () => lastProcessWarningAt.size,
};
