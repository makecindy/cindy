import { isWindowsPathLike } from '../../shared/workingDir.js';
import { importRuntime } from './sessionImportOwnership.js';
import type { DirectoryInfo } from './importDirectoryProcess.js';
import type { ScanContext, SourceListResult } from './types.js';

const DIRECTORY_TIMEOUT_MS = 2000;
const RESCAN_EXTRA_MS = 3000;

type ProbeRequest = string | { encodedProject: string };
type ProbeResponse<Request> = Request extends string ? DirectoryInfo : string;

class DirectoryProbeTimeout extends Error {}

export async function withDirectoryProbe<Request extends ProbeRequest, Result>(
  run: (probe: (request: Request) => Promise<ProbeResponse<Request> | null>) => Promise<Result>,
  waitForSlowDirectory = false,
  onMissingTimeout?: () => void,
): Promise<Result> {
  const runtime = importRuntime();
  let child: ReturnType<typeof runtime.startProbe> | undefined;
  async function closeChild() {
    const previous = child;
    child = undefined;
    previous?.kill();
    await previous?.closed;
  }
  async function probe(request: Request): Promise<ProbeResponse<Request> | null> {
    let partial: ProbeResponse<Request> | null = null;
    try {
      child ??= runtime.startProbe();
      const current = child;
      return await new Promise<ProbeResponse<Request> | null>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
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
        const timedOut = () => {
          finish();
          reject(new DirectoryProbeTimeout());
        };
        let timer = setTimeout(() => {
          if (waitForSlowDirectory && partial === null) timer = setTimeout(timedOut, RESCAN_EXTRA_MS);
          else timedOut();
        }, DIRECTORY_TIMEOUT_MS);
        current.once('error', failed);
        current.once('exit', failed);
        current.on('message', receive);
        try {
          current.postMessage(request);
        } catch {
          failed();
        }
      });
    } catch (error) {
      await closeChild();
      if (error instanceof DirectoryProbeTimeout && partial === null && typeof request === 'string' && isWindowsPathLike(request)) {
        onMissingTimeout?.();
        return { exists: false, worktreeRoot: null } as ProbeResponse<Request>;
      }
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
