import { createLogger } from '../logger.js';
import type { DirectoryInfo } from './importDirectoryProcess.js';
import { scanStartBudget, type ProbeStartBudget } from './probeStartBudget.js';
import { importRuntime } from './sessionImportOwnership.js';
import type { ScanContext, SourceListResult } from './types.js';

const log = createLogger('session-import-probe');
const DIRECTORY_TIMEOUT_MS = 2000;
const RESCAN_EXTRA_MS = 3000;
const MIN_LOOKUP_MS = 1000;
const FAILURE_LOG_INTERVAL_MS = 60_000;
const FAILURE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'EPIPE', 'ERR_IPC_CHANNEL_CLOSED']);

type ProbeRequest = string | { encodedProject: string } | { directory: string };
type ProbeResponse<Request> = Request extends { encodedProject: string } ? string : DirectoryInfo;
type FailureStage = 'launch' | 'start-timeout' | 'send' | 'error' | 'exit';

interface ProbeOptions {
  waitForSlowDirectory?: boolean;
  minLookupMs?: number;
  startBudget?: ProbeStartBudget;
  signal?: AbortSignal;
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
  run: (
    probe: (request: Request) => Promise<ProbeResponse<Request> | null>,
    available: () => boolean,
  ) => Promise<Result>,
  { waitForSlowDirectory = false, minLookupMs = MIN_LOOKUP_MS, startBudget = scanStartBudget(), signal }: ProbeOptions = {},
): Promise<Result> {
  const runtime = importRuntime();
  let child: ReturnType<typeof runtime.startProbe> | undefined;
  let childFailed = false;
  let childReady = false;
  let interrupt: (() => void) | undefined;
  function startChild() {
    const started = runtime.startProbe();
    childFailed = false;
    childReady = false;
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
    if (!signal) await previous.closed;
  }
  const available = () => (child !== undefined && childReady && !childFailed) || startBudget.remainingMs > 0;
  async function probe(request: Request): Promise<ProbeResponse<Request> | null> {
    if (childFailed) await closeChild();
    if (signal?.aborted || !available()) return null;
    let partial: ProbeResponse<Request> | null = null;
    const requestedAt = performance.now();
    let coldStart = !child || !childReady;
    const endColdStart = () => {
      if (coldStart) startBudget.endWait();
      coldStart = false;
    };
    if (coldStart) startBudget.beginWait();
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
          endColdStart();
          interrupt = undefined;
          current.removeListener('message', receive);
          current.removeListener('exit', failed);
          current.removeListener('error', failed);
        };
        const failed = () => {
          finish();
          reject(new Error('Directory probe unavailable'));
        };
        const receive = (info: ProbeResponse<Request> | { started: true } | { partial: ProbeResponse<Request> } | null) => {
          if (info && typeof info === 'object' && 'started' in info) {
            clearTimeout(timer);
            endColdStart();
            childReady = true;
            const waited = performance.now() - requestedAt;
            const firstWindow = Math.max(minLookupMs, DIRECTORY_TIMEOUT_MS - waited);
            const fullWindow = Math.max(minLookupMs, DIRECTORY_TIMEOUT_MS + RESCAN_EXTRA_MS - waited);
            timer = setTimeout(() => {
              if (waitForSlowDirectory && partial === null && fullWindow > firstWindow) {
                timer = setTimeout(failed, fullWindow - firstWindow);
              } else failed();
            }, firstWindow);
            return;
          }
          if (info && typeof info === 'object' && 'partial' in info) {
            partial = info.partial;
            return;
          }
          finish();
          resolve(info);
        };
        const startTimedOut = () => {
          if (coldStart) startBudget.exhaust();
          logFailure('start-timeout');
          failed();
        };
        let timer = setTimeout(startTimedOut, coldStart ? startBudget.remainingMs : DIRECTORY_TIMEOUT_MS);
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
      endColdStart();
      await closeChild();
      return partial;
    }
  }
  const cancel = () => {
    interrupt?.();
    void closeChild();
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await run(probe, available);
  } finally {
    signal?.removeEventListener('abort', cancel);
    await closeChild();
  }
}

export function withDecodedProjectPaths(
  list: (ctx: ScanContext, decode: (name: string) => Promise<string | null>) => Promise<SourceListResult>,
): (ctx: ScanContext) => Promise<SourceListResult> {
  return ctx => {
    const startBudget = ctx.probeStartBudget ?? scanStartBudget();
    const { decodedProjects } = startBudget;
    return withDirectoryProbe<{ encodedProject: string }, SourceListResult>(async probe => {
      const unresolved = new Set<string>();
      return list(ctx, async name => {
        const known = decodedProjects.get(name);
        if (known !== undefined || unresolved.has(name)) return known ?? null;
        const decoded = await probe({ encodedProject: name });
        if (decoded === null) unresolved.add(name);
        else decodedProjects.set(name, decoded);
        return decoded;
      });
    }, { startBudget });
  };
}
