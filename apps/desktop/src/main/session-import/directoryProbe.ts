import { importRuntime } from './sessionImportOwnership.js';
import type { DirectoryInfo } from './importDirectoryProcess.js';
import type { ScanContext, SourceListResult } from './types.js';

const PROBE_START_TIMEOUT_MS = 20_000;
const DIRECTORY_TIMEOUT_MS = 2000;
const RESCAN_EXTRA_MS = 3000;

type ProbeRequest = string | { encodedProject: string } | { directory: string };
type ProbeResponse<Request> = Request extends { encodedProject: string } ? string : DirectoryInfo;

export async function withDirectoryProbe<Request extends ProbeRequest, Result>(
  run: (probe: (request: Request) => Promise<ProbeResponse<Request> | null>) => Promise<Result>,
  { waitForSlowDirectory = false, signal }: { waitForSlowDirectory?: boolean; signal?: AbortSignal } = {},
): Promise<Result> {
  const runtime = importRuntime();
  let child: ReturnType<typeof runtime.startProbe> | undefined;
  let childFailed = false;
  let startTimeoutMs = PROBE_START_TIMEOUT_MS;
  function startChild() {
    const started = runtime.startProbe();
    childFailed = false;
    const retire = () => { if (child === started) childFailed = true; };
    started.on('error', retire);
    started.once('exit', retire);
    return started;
  }
  async function closeChild() {
    const previous = child;
    child = undefined;
    if (!previous) return;
    if (!previous.kill()) previous.once('spawn', () => previous.kill());
    if (!signal) await previous.closed;
  }
  async function probe(request: Request): Promise<ProbeResponse<Request> | null> {
    if (signal?.aborted) return null;
    let partial: ProbeResponse<Request> | null = null;
    try {
      if (childFailed) await closeChild();
      child ??= startChild();
      const current = child;
      return await new Promise<ProbeResponse<Request> | null>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          current.removeListener('message', receive);
          current.removeListener('exit', failed);
          current.removeListener('error', failed);
          signal?.removeEventListener('abort', failed);
        };
        const receive = (info: ProbeResponse<Request> | { started: true } | { partial: ProbeResponse<Request> } | null) => {
          if (info && typeof info === 'object' && 'started' in info) {
            clearTimeout(timer);
            startTimeoutMs = PROBE_START_TIMEOUT_MS;
            timer = setTimeout(lookupTimedOut, DIRECTORY_TIMEOUT_MS);
            return;
          }
          if (info && typeof info === 'object' && 'partial' in info) {
            partial = info.partial;
            return;
          }
          finish();
          resolve(info);
        };
        const failed = () => {
          finish();
          reject(new Error('Directory probe unavailable'));
        };
        const lookupTimedOut = () => {
          if (waitForSlowDirectory && partial === null) timer = setTimeout(failed, RESCAN_EXTRA_MS);
          else failed();
        };
        let timer = setTimeout(() => {
          startTimeoutMs = DIRECTORY_TIMEOUT_MS;
          failed();
        }, startTimeoutMs);
        current.once('error', failed);
        current.once('exit', failed);
        current.on('message', receive);
        signal?.addEventListener('abort', failed, { once: true });
        try {
          current.postMessage(request);
        } catch {
          failed();
        }
      });
    } catch {
      await closeChild();
      return partial;
    }
  }
  try {
    return await run(probe);
  } finally {
    await closeChild();
  }
}

export function withDecodedProjectPaths(
  list: (ctx: ScanContext, decode: (name: string) => Promise<string | null>) => Promise<SourceListResult>,
): (ctx: ScanContext) => Promise<SourceListResult> {
  return ctx => withDirectoryProbe<{ encodedProject: string }, SourceListResult>(async probe => {
    const cache = new Map<string, string | null>();
    return list(ctx, async name => {
      if (!cache.has(name)) cache.set(name, await probe({ encodedProject: name }));
      return cache.get(name) ?? null;
    });
  });
}
