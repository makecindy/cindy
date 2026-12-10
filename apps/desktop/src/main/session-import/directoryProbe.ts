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

type ProbeRequest = string | { encodedProject: string };
type ProbeResponse<Request> = Request extends string ? DirectoryInfo : string;

export async function withDirectoryProbe<Request extends ProbeRequest, Result>(
  run: (probe: (request: Request) => Promise<ProbeResponse<Request> | null>) => Promise<Result>,
): Promise<Result> {
  let child: Electron.UtilityProcess | undefined;
  async function probe(request: Request): Promise<ProbeResponse<Request> | null> {
    try {
      child ??= startProbe();
      const current = child;
      return await new Promise<ProbeResponse<Request> | null>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          current.removeListener('message', receive);
          current.removeListener('exit', failed);
          current.removeListener('error', failed);
        };
        const receive = (info: ProbeResponse<Request> | null) => {
          finish();
          resolve(info);
        };
        const failed = () => {
          finish();
          reject(new Error('Directory probe unavailable'));
        };
        const timer = setTimeout(failed, 2000);
        current.once('error', failed);
        current.once('exit', failed);
        current.once('message', receive);
        try {
          current.postMessage(request);
        } catch {
          failed();
        }
      });
    } catch {
      child?.kill();
      child = undefined;
      return null;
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
