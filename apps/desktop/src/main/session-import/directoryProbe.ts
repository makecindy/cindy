import { createLogger } from '../logger.js';
import type { DirectoryInfo } from './importDirectoryProcess.js';
import { importRuntime } from './sessionImportOwnership.js';
import type { ScanContext, SourceListResult } from './types.js';

const log = createLogger('session-import-probe');
const START_LIMIT_MS = 8000;
const DIRECTORY_TIMEOUT_MS = 2000;
const RESCAN_EXTRA_MS = 3000;
const SCAN_LIMIT_MS = 20_000;
const FAILURE_LOG_INTERVAL_MS = 60_000;
const FAILURE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'EPIPE', 'ERR_IPC_CHANNEL_CLOSED']);

type ProbeRequest = string | { encodedProject: string } | { directory: string };
type ProbeResponse<Request> = Request extends { encodedProject: string } ? string : DirectoryInfo;
type FailureStage = 'launch' | 'start-timeout' | 'send' | 'error' | 'exit';

interface ProbeOptions {
  waitForSlowDirectory?: boolean;
  lookupMs?: number;
  signal?: AbortSignal;
}

export const scanDeadline = (): number => performance.now() + SCAN_LIMIT_MS;
const remainingMs = (deadline: number): number => Math.max(0, Math.ceil(deadline - performance.now()));

export async function waitUntil<T>(work: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), remainingMs(deadline)); });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

const lastFailureLogAt = new Map<FailureStage, number>();

function logFailure(stage: FailureStage, cause?: unknown): void {
  const now = performance.now();
  const last = lastFailureLogAt.get(stage);
  if (last !== undefined && now - last < FAILURE_LOG_INTERVAL_MS) return;
  lastFailureLogAt.set(stage, now);
  const errno = cause && typeof cause === 'object' && 'code' in cause ? cause.code : cause;
  const code = typeof errno === 'number' ? errno : typeof errno === 'string' && FAILURE_CODES.has(errno) ? errno : 'UNKNOWN';
  log.warn('session import directory probe failed', { stage, code });
}

export async function withDirectoryProbe<Request extends ProbeRequest, Result>(
  run: (probe: (request: Request, deadline: number) => Promise<ProbeResponse<Request> | null | undefined>) => Promise<Result>,
  { waitForSlowDirectory = false, lookupMs = DIRECTORY_TIMEOUT_MS, signal }: ProbeOptions = {},
): Promise<Result> {
  const runtime = importRuntime();
  let child: ReturnType<typeof runtime.startProbe> | undefined;
  let childFailed = false;
  let closeBy = 0;
  let interrupt: (() => void) | undefined;
  function startChild() {
    const started = runtime.startProbe();
    childFailed = false;
    const retire = (stage: 'error' | 'exit') => (cause?: unknown) => {
      if (child !== started || childFailed) return;
      childFailed = true;
      logFailure(stage, cause);
    };
    started.on('error', retire('error'));
    started.once('exit', retire('exit'));
    return started;
  }
  async function closeChild() {
    const previous = child;
    child = undefined;
    if (!previous) return;
    if (!previous.kill()) previous.once('spawn', () => previous.kill());
    if (!signal && previous.closed) await waitUntil(previous.closed, closeBy);
  }
  async function probe(request: Request, deadline: number): Promise<ProbeResponse<Request> | null | undefined> {
    closeBy = deadline;
    if (childFailed) await closeChild();
    if (signal?.aborted || remainingMs(deadline) === 0) return undefined;
    let partial: ProbeResponse<Request> | null = null;
    let unanswered = false;
    try {
      try {
        child ??= startChild();
      } catch (error) {
        logFailure('launch', error);
        throw error;
      }
      const current = child;
      return await new Promise<ProbeResponse<Request> | null>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          interrupt = undefined;
          current.removeListener('message', receive);
          current.removeListener('exit', failed);
          current.removeListener('error', failed);
        };
        const failed = () => {
          finish();
          reject(new Error('Directory probe unavailable'));
        };
        const lookupTimedOut = () => {
          unanswered = remainingMs(deadline) > 0;
          failed();
        };
        const after = (limitMs: number, expire: () => void) => setTimeout(expire, Math.min(limitMs, remainingMs(deadline)));
        const receive = (info: ProbeResponse<Request> | { started: true } | { partial: ProbeResponse<Request> } | null) => {
          if (info && typeof info === 'object' && 'started' in info) {
            clearTimeout(timer);
            timer = after(lookupMs, () => {
              if (waitForSlowDirectory && partial === null) timer = after(RESCAN_EXTRA_MS, lookupTimedOut);
              else lookupTimedOut();
            });
            return;
          }
          if (info && typeof info === 'object' && 'partial' in info) {
            partial = Object.assign(info.partial, { incomplete: true as const });
            return;
          }
          finish();
          resolve(info);
        };
        let timer = after(START_LIMIT_MS, () => {
          logFailure('start-timeout');
          failed();
        });
        interrupt = failed;
        current.once('error', failed);
        current.once('exit', failed);
        current.on('message', receive);
        try {
          current.postMessage(request);
        } catch (error) {
          logFailure('send', error);
          failed();
        }
      });
    } catch {
      await closeChild();
      return partial ?? (unanswered ? null : undefined);
    }
  }
  const cancel = () => {
    interrupt?.();
    void closeChild();
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await run(probe);
  } finally {
    signal?.removeEventListener('abort', cancel);
    await closeChild();
  }
}

export function withDecodedProjectPaths(
  list: (ctx: ScanContext, decode: (name: string) => Promise<string | null>) => Promise<SourceListResult>,
): (ctx: ScanContext) => Promise<SourceListResult> {
  return ctx => withDirectoryProbe<{ encodedProject: string }, SourceListResult>(async probe => {
    const { probeDeadline = scanDeadline(), decodedProjects = new Map<string, string>() } = ctx;
    const unresolved = new Map<string, null | undefined>();
    return list(ctx, async name => {
      const decoded = decodedProjects.get(name)
        ?? (unresolved.has(name) ? unresolved.get(name) : await probe({ encodedProject: name }, probeDeadline));
      if (decoded) decodedProjects.set(name, decoded);
      else unresolved.set(name, decoded as null | undefined);
      if (decoded === undefined) throw new Error('Project path was not checked');
      return decoded;
    });
  });
}
