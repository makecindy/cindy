import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolveDesktopInputBinary, resolveOwnerPromptApp } from './inputHost';

export type OwnerAnswer = 'verified' | 'denied' | 'unavailable';
export type OwnerPromptAnswer = OwnerAnswer | 'fallback';

const KILLED_PROMPT_RESIDUAL_MS = 10_000;

export interface OwnerPrompt {
  stop(): Promise<void>;
}

export interface OwnerPromptRuntime {
  resolveBinary(): Promise<string>;
  resolveEmbedded?(): Promise<string>;
  spawn(binary: string, args: string[]): ChildProcessWithoutNullStreams;
}

type OwnerPromptMode = 'sheet' | 'embedded';

async function watchOwner(
  onAnswer: (answer: OwnerPromptAnswer) => void,
  reason: string,
  mode: OwnerPromptMode,
  runtime: OwnerPromptRuntime = {
    resolveBinary: resolveDesktopInputBinary,
    resolveEmbedded: resolveOwnerPromptApp,
    spawn: (binary: string, args: string[]): ChildProcessWithoutNullStreams =>
      spawn(binary, args, { stdio: 'pipe', windowsHide: true }),
  },
  signal?: AbortSignal,
  onPanel?: (windowId: number | null) => void,
  onHelperClosed?: (panelGone: Promise<void>) => void,
): Promise<OwnerPrompt> {
  if (signal?.aborted) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  const binary =
    mode === 'embedded'
      ? await (runtime.resolveEmbedded ?? resolveOwnerPromptApp)()
      : await runtime.resolveBinary();
  if (signal?.aborted) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  const child = runtime.spawn(binary, [
    mode === 'embedded' ? '--owner-prompt-app' : '--owner-prompt',
    reason,
  ]);
  let buffer = '';
  let started = false;
  let sheetShown = false;
  let done = false;
  let stopped = false;
  let killIssued = false;
  let answered = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const panelGone = closed.then(() => {
    if (stopped || answered) return;
    if (!killIssued && !started && !sheetShown) return;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, KILLED_PROMPT_RESIDUAL_MS);
      (timer as { unref?: () => void }).unref?.();
    });
  });
  onHelperClosed?.(panelGone);
  let settle: ((error?: Error) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    settle = (error) => (error ? reject(error) : resolve());
  });
  const timer = setTimeout(() => settle?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE')), 5000);
  timer.unref();
  const clearPanel = () => onPanel?.(null);
  const emit = (answer: OwnerPromptAnswer) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearPanel();
    if (!started) {
      requestStop();
      settle?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
      settle = undefined;
      return;
    }
    settle?.();
    settle = undefined;
    onAnswer(answer);
  };
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const requestStop = () => {
    child.stdin.write('stop\n');
    const kill = setTimeout(() => {
      killIssued = true;
      child.kill();
    }, 2000);
    kill.unref();
    return () => clearTimeout(kill);
  };
  const onAbort = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearPanel();
    requestStop();
    settle?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
    settle = undefined;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  child.on('error', () => settle?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE')));
  child.on('close', () => {
    if (started) return emit('unavailable');
    done = true;
    clearTimeout(timer);
    clearPanel();
    settle?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  });
  child.stdout.on('data', (data: Buffer) => {
    buffer += data.toString();
    if (buffer.length > 1024) return emit('unavailable');
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === 'stopped') {
        stopped = true;
        continue;
      }
      if (line === 'ready owner-prompt' || line.startsWith('panel ')) sheetShown = true;
      if (done) continue;
      if (line === 'ready owner-prompt') {
        started = true;
        clearTimeout(timer);
        settle?.();
        settle = undefined;
      } else if (line === 'verified' || line === 'denied' || line === 'fallback') {
        answered = true;
        emit(line);
      }
      else if (line.startsWith('panel ')) {
        const windowId = Number(line.slice('panel '.length));
        if (Number.isSafeInteger(windowId) && windowId > 0) onPanel?.(windowId);
      }
      else emit('unavailable');
    }
  });
  try {
    await ready;
  } catch (error) {
    if (!done) {
      done = true;
      requestStop();
    }
    signal?.removeEventListener('abort', onAbort);
    throw error;
  }
  signal?.removeEventListener('abort', onAbort);
  return {
    stop: () => {
      if (done) return closed;
      done = true;
      clearPanel();
      return closed.finally(requestStop());
    },
  };
}

type WatchArgs = [
  reason: string,
  runtime?: OwnerPromptRuntime,
  signal?: AbortSignal,
  onPanel?: (windowId: number | null) => void,
  onHelperClosed?: (panelGone: Promise<void>) => void,
];

export const watchOwnerPrompt = (
  onAnswer: (answer: OwnerAnswer) => void,
  ...args: WatchArgs
): Promise<OwnerPrompt> =>
  watchOwner(
    (answer) => {
      if (answer !== 'fallback') onAnswer(answer);
    },
    args[0],
    'sheet',
    args[1],
    args[2],
    args[3],
    args[4],
  );

export const watchEmbeddedOwnerPrompt = (
  onAnswer: (answer: OwnerPromptAnswer) => void,
  ...args: WatchArgs
): Promise<OwnerPrompt> =>
  watchOwner(onAnswer, args[0], 'embedded', args[1], args[2], args[3], args[4]);
