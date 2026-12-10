import path from 'node:path';
import { utilityProcess } from 'electron';
import type { DirectoryInfo } from './importDirectoryProcess.js';
import type { ScanContext, SourceListResult } from './types.js';

function startProbe() {
  return utilityProcess.fork(path.join(__dirname, 'importDirectoryProcess.js'), [], {
    serviceName: 'cindy-session-import-directories',
    stdio: 'ignore',
  });
}

const DIRECTORY_TIMEOUT_MS = 2000;
const RESCAN_EXTRA_MS = 3000;

type ProbeRequest = string | { encodedProject: string } | { directory: string };
type ProbeResponse<Request> = Request extends string ? DirectoryInfo : Request extends { directory: string } ? boolean : string;

export async function withDirectoryProbe<Request extends ProbeRequest, Result>(
  run: (probe: (request: Request) => Promise<ProbeResponse<Request> | null>) => Promise<Result>,
  waitForSlowDirectory = false,
  signal?: AbortSignal,
): Promise<Result> {
  let child: Electron.UtilityProcess | undefined;
  async function probe(request: Request): Promise<ProbeResponse<Request> | null> {
    if (signal?.aborted) return null;
    let partial: ProbeResponse<Request> | null = null;
    try {
      child ??= startProbe();
      const current = child;
      return await new Promise<ProbeResponse<Request> | null>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', failed);
          current.removeListener('message', receive);
          current.removeListener('exit', failed);
          current.removeListener('error', failed);
        };
        const receive = (info: ProbeResponse<Request> | { partial: ProbeResponse<Request> } | null) => {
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
        let timer = setTimeout(() => {
          if (waitForSlowDirectory && partial === null) timer = setTimeout(failed, RESCAN_EXTRA_MS);
          else failed();
        }, DIRECTORY_TIMEOUT_MS);
        signal?.addEventListener('abort', failed, { once: true });
        current.once('error', failed);
        current.once('exit', failed);
        current.on('message', receive);
        try {
          current.postMessage(request);
        } catch {
          failed();
        }
      });
    } catch {
      child?.kill();
      child = undefined;
      return partial;
    }
  }
  try {
    return await run(probe);
  } finally {
    child?.kill();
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
