import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { isReviewPdfTextProcessResult, type ReviewPdfTextProcessResult } from '../../../../desktop/src/main/reviewer/reviewPdfProcessProtocol.js';
import type { ReviewPdfTextExtractor } from '../../../../desktop/src/main/reviewer/reviewArtifactContent.js';
import { collectRetiredPdfWorkspaces, pdfEnvironment } from './pdf-workspace.js';

function runJob(entry: URL, signal: AbortSignal, data: Uint8Array, maxChars: number, maxPages: number, timeoutMs: number, assertCurrent?: () => void) {
  signal.throwIfAborted();
  const deadline = Date.now() + Math.min(5_000, timeoutMs);
  const child = fork(entry, [String(deadline)], {
    cwd: os.tmpdir(), env: pdfEnvironment(os.tmpdir()), execArgv: ['--max-old-space-size=128', '--max-semi-space-size=8'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
  });
  return new Promise<ReviewPdfTextProcessResult>((resolve, reject) => {
    const id = randomUUID();
    let sent = false;
    let result: ReviewPdfTextProcessResult | undefined;
    let failure: Error | undefined;
    const cancel = (reason: Error) => {
      failure ??= reason;
      if (child.connected) child.disconnect();
    };
    const abort = () => cancel(new Error('PDF extraction cancelled'));
    const timer = setTimeout(() => cancel(new Error('PDF extraction timed out')), Math.max(1, deadline - Date.now()));
    let exited = false;
    let disconnected = false;
    let exitCode: number | null = null;
    const settle = () => {
      if (!exited || !disconnected) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (failure || exitCode !== 0 || !result) reject(failure ?? new Error('PDF extraction failed'));
      else resolve(result);
    };
    child.once('error', cancel);
    child.once('exit', code => { exited = true; exitCode = code; settle(); });
    child.once('disconnect', () => { disconnected = true; settle(); });
    child.once('close', code => { exited = true; disconnected = true; exitCode = code; settle(); });
    child.on('message', message => {
      if (failure || !message || typeof message !== 'object') return;
      if ('ready' in message && message.ready === true) {
        if (!sent) {
          try { assertCurrent?.(); } catch {
            cancel(new Error('PDF source is no longer current'));
            return;
          }
          sent = true;
          child.send({ kind: 'extract', id, data, maxChars, maxPages }, error => { if (error) cancel(error); });
        }
      } else if (sent && 'id' in message && message.id === id && 'ok' in message && message.ok === true
          && 'result' in message && isReviewPdfTextProcessResult(message.result, maxChars, maxPages)) {
        result = message.result;
      } else if ('ok' in message && message.ok === false && 'error' in message && typeof message.error === 'string') {
        cancel(new Error(message.error.slice(0, 256)));
      } else cancel(new Error('Invalid PDF worker response'));
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function createHostReviewPdf(supervisor = new URL(import.meta.url.endsWith('.ts') ? './pdf-supervisor.ts' : './review-pdf-supervisor.mjs', import.meta.url)) {
  const lifetime = new AbortController();
  let active: Promise<unknown> | undefined;
  let queued = false;
  let cleanup: Promise<void> | undefined;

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
        await (cleanup ??= collectRetiredPdfWorkspaces());
        current.throwIfAborted();
        const data = await readSnapshot();
        if (!data.byteLength || data.byteLength > Math.min(20 * 1024 * 1024, options.maxInputBytes)) {
          throw new Error('PDF snapshot exceeds extraction limits');
        }
        return runJob(supervisor, current, data, maxChars, options.maxPages, options.timeoutMs, assertCurrent);
      })();
      active = operation;
      try { return await operation; } finally { if (active === operation) active = undefined; }
    };
  }
  return { extractor, async dispose() { lifetime.abort(); await active?.catch(() => {}); } };
}

export const hostReviewPdf = createHostReviewPdf();
