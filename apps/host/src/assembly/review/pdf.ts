import { spawn } from 'node:child_process';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  isReviewPdfInspectProcessResult,
  isReviewPdfTextProcessResult,
  type ReviewPdfInspectProcessResult,
  type ReviewPdfTextProcessResult,
  type ReviewPdfUtilityRequest,
} from '../../../../desktop/src/main/reviewer/reviewPdfProcessProtocol.js';
import type { ReviewPdfTextExtractor } from '../../../../desktop/src/main/reviewer/reviewArtifactContent.js';
import { collectRetiredPdfWorkspaces, createPdfWorkspace, pdfEnvironment } from './pdf-workspace.js';
import { isPdfParserCreationId, readPdfParserState, waitForPdfParserStop, type PdfParserIdentity, type ReadPdfParserState } from './pdf-process.js';

type Workspace = Awaited<ReturnType<typeof createPdfWorkspace>>;

function runJob<T>(
  workspace: Workspace,
  entry: URL,
  signal: AbortSignal,
  buildRequest: (id: string) => ReviewPdfUtilityRequest,
  validate: (value: unknown) => value is T,
  timeoutMs: number,
  maxTimeoutMs: number,
  recordParser: (identity: PdfParserIdentity) => void,
  assertCurrent?: () => void,
) {
  signal.throwIfAborted();
  const deadline = Date.now() + Math.min(maxTimeoutMs, timeoutMs);
  const child = spawn(process.execPath, ['--max-old-space-size=128', '--max-semi-space-size=8', fileURLToPath(entry),
    String(deadline), workspace.cwd, JSON.stringify(workspace.owner)], {
    cwd: os.tmpdir(), env: pdfEnvironment(os.tmpdir()),
    detached: process.platform === 'win32', windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced',
  });
  child.stderr!.resume();
  return new Promise<T>((resolve, reject) => {
    const id = randomUUID();
    let sent = false;
    let result: T | undefined;
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const cancel = (reason: Error) => {
      failure ??= reason;
      if (child.connected) child.disconnect();
      killTimer ??= setTimeout(() => child.kill('SIGKILL'), 2_000);
    };
    const abort = () => cancel(new Error('PDF extraction cancelled'));
    const timer = setTimeout(() => cancel(new Error('PDF extraction timed out')), Math.max(1, deadline - Date.now()));
    child.once('error', cancel);
    let exitCode: number | null | undefined;
    let ipcClosed = false;
    let parserClosed = false;
    const settle = () => {
      if (exitCode === undefined || !ipcClosed || !parserClosed) return;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', abort);
      if (failure || exitCode !== 0 || !result) reject(failure ?? new Error('PDF extraction failed'));
      else resolve(result);
    };
    child.once('exit', code => { exitCode = code; settle(); });
    child.once('disconnect', () => { ipcClosed = true; settle(); });
    child.stderr!.once('close', () => { parserClosed = true; settle(); });
    child.once('close', code => { exitCode = code; ipcClosed = true; settle(); });
    child.on('message', message => {
      if (failure || !message || typeof message !== 'object') return;
      if ('ready' in message && message.ready === true) {
        if (!sent) {
          if (!('parserPid' in message) || typeof message.parserPid !== 'number' || !Number.isSafeInteger(message.parserPid) || message.parserPid < 1 ||
              !('creationId' in message) || !isPdfParserCreationId(message.creationId)) {
            cancel(new Error('Invalid PDF parser identity'));
            return;
          }
          recordParser({ pid: message.parserPid, creationId: message.creationId });
          try { assertCurrent?.(); } catch {
            cancel(new Error('PDF source is no longer current'));
            return;
          }
          sent = true;
          child.send(buildRequest(id), error => { if (error) cancel(error); });
        }
      } else if (sent && 'id' in message && message.id === id && 'ok' in message && message.ok === true
          && 'result' in message && validate(message.result)) {
        result = message.result;
      } else if ('ok' in message && message.ok === false && 'error' in message && typeof message.error === 'string') {
        cancel(new Error(message.error.slice(0, 256)));
      } else cancel(new Error('Invalid PDF worker response'));
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function createHostReviewPdf(
  supervisor = new URL(import.meta.url.endsWith('.ts') ? './pdf-supervisor.ts' : './review-pdf-supervisor.mjs', import.meta.url),
  readParserState: ReadPdfParserState = readPdfParserState,
) {
  const lifetime = new AbortController();
  let active: Promise<unknown> | undefined;
  let queued = false;
  let collected = false;
  let workspace: Workspace | undefined;
  let parser: PdfParserIdentity | undefined;

  async function releaseWorkspace() {
    if (!workspace) return;
    if (parser) await waitForPdfParserStop(parser, readParserState);
    try {
      await workspace.remove();
    } catch (error) {
      await workspace.recordCleanupFailure(parser?.pid, error).catch(() => {});
      throw error;
    }
    workspace = undefined;
    parser = undefined;
  }

  function extractor(signal: AbortSignal, assertCurrent?: () => void): ReviewPdfTextExtractor {
    return async (readSnapshot, maxChars, options) => {
      const current = AbortSignal.any([signal, lifetime.signal]);
      current.throwIfAborted();
      if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 ||
          !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 24_000 ||
          !Number.isSafeInteger(options.maxInputBytes) || options.maxInputBytes < 1 ||
          !Number.isSafeInteger(options.maxPages) || options.maxPages < 1 || options.maxPages > 40) throw new Error('PDF input exceeds extraction limits');
      if (queued) throw new Error('PDF extractor is busy');
      if (active) {
        queued = true;
        try {
          const previous = active;
          await new Promise<void>((resolve, reject) => {
            const done = (error?: Error) => {
              clearTimeout(timer);
              current.removeEventListener('abort', cancel);
              if (error) reject(error); else resolve();
            };
            const cancel = () => done(new Error('PDF extraction cancelled'));
            const timer = setTimeout(() => done(new Error('PDF queue timed out')), 5_000);
            current.addEventListener('abort', cancel, { once: true });
            void previous.then(() => done(), () => done());
          });
        } finally { queued = false; }
      }
      current.throwIfAborted();
      const operation = (async () => {
        if (!collected) {
          await collectRetiredPdfWorkspaces();
          collected = true;
        }
        await releaseWorkspace();
        current.throwIfAborted();
        const data = await new Promise<Uint8Array>((resolve, reject) => {
          const cancelRead = () => reject(current.reason);
          current.addEventListener('abort', cancelRead, { once: true });
          Promise.resolve().then(() => {
            current.throwIfAborted();
            return readSnapshot(current);
          }).then(resolve, reject).finally(() => current.removeEventListener('abort', cancelRead));
        });
        current.throwIfAborted();
        if (!data.byteLength || data.byteLength > Math.min(20 * 1024 * 1024, options.maxInputBytes)) {
          throw new Error('PDF snapshot exceeds extraction limits');
        }
        workspace = await createPdfWorkspace();
        try {
          return await runJob<ReviewPdfTextProcessResult>(
            workspace,
            supervisor,
            current,
            (id) => ({ kind: 'extract', id, data, maxInputBytes: options.maxInputBytes, maxChars, maxPages: options.maxPages }),
            (value): value is ReviewPdfTextProcessResult => isReviewPdfTextProcessResult(value, maxChars, options.maxPages),
            options.timeoutMs,
            5_000,
            identity => { parser = identity; },
            assertCurrent,
          );
        } finally {
          await releaseWorkspace();
        }
      })();
      active = operation;
      try { return await operation; } finally { if (active === operation) active = undefined; }
    };
  }
  function inspector(signal: AbortSignal, assertCurrent?: () => void) {
    return async (input: {
      data: Uint8Array;
      pages: number[];
      maxPages: number;
      previewChars: number;
      timeoutMs: number;
    }): Promise<ReviewPdfInspectProcessResult> => {
      const current = AbortSignal.any([signal, lifetime.signal]);
      current.throwIfAborted();
      if (
        !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0 ||
        !Number.isSafeInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > 200 ||
        !Number.isSafeInteger(input.previewChars) || input.previewChars < 0 || input.previewChars > 4_000 ||
        !Array.isArray(input.pages) || !input.pages.every(page => Number.isSafeInteger(page) && page >= 1) ||
        !input.data.byteLength || input.data.byteLength > 64 * 1024 * 1024
      ) throw new Error('PDF input exceeds inspection limits');
      if (queued) throw new Error('PDF extractor is busy');
      if (active) {
        queued = true;
        try {
          const previous = active;
          await new Promise<void>((resolve, reject) => {
            const done = (error?: Error) => {
              clearTimeout(timer);
              current.removeEventListener('abort', cancel);
              if (error) reject(error); else resolve();
            };
            const cancel = () => done(new Error('PDF inspection cancelled'));
            const timer = setTimeout(() => done(new Error('PDF queue timed out')), 10_000);
            current.addEventListener('abort', cancel, { once: true });
            void previous.then(() => done(), () => done());
          });
        } finally { queued = false; }
      }
      current.throwIfAborted();
      const operation = (async () => {
        if (!collected) {
          await collectRetiredPdfWorkspaces();
          collected = true;
        }
        await releaseWorkspace();
        current.throwIfAborted();
        workspace = await createPdfWorkspace();
        try {
          return await runJob<ReviewPdfInspectProcessResult>(
            workspace,
            supervisor,
            current,
            (id) => ({
              kind: 'inspect',
              id,
              data: new Uint8Array(input.data),
              maxInputBytes: 64 * 1024 * 1024,
              pages: [...input.pages],
              maxPages: input.maxPages,
              previewChars: input.previewChars,
            }),
            (value): value is ReviewPdfInspectProcessResult => isReviewPdfInspectProcessResult(value, input.maxPages),
            input.timeoutMs,
            30_000,
            identity => { parser = identity; },
            assertCurrent,
          );
        } finally {
          await releaseWorkspace();
        }
      })();
      active = operation;
      try { return await operation; } finally { if (active === operation) active = undefined; }
    };
  }
  async function dispose() {
    lifetime.abort();
    if (!active) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 6_000); });
      await Promise.race([active.catch(() => {}), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  return { extractor, inspector, dispose };
}

export const hostReviewPdf = createHostReviewPdf();
