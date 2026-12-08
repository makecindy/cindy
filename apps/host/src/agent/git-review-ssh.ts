import type { ExecOpts, ExecResult } from '@cindy/maker-remote-ssh';
import type {
  RemoteFileBrowser,
  SshReviewBackendDeps,
  SshReviewHost,
} from '../../../desktop/src/main/git-review/sshReviewBackendCore.js';
import type { SessionReviewRow } from '../../../desktop/src/main/git-review/scopeResolverCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { GitReadAdmission } from './git-read-admission.js';

export interface GitReviewSshHost {
  exec(command: string, options?: ExecOpts): Promise<ExecResult>;
  getStatus(): string;
}

export interface GitReviewSshPool {
  get(id: string): GitReviewSshHost | undefined;
  captureAdmission(): () => void;
  connectForCatalog(id: string, signal?: AbortSignal): Promise<GitReviewSshHost>;
}

export const REMOTE_FILE_CHUNK_MAX_BYTES = 1024 * 1024;

const REMOTE_FILE_SCRIPT = [
  'unset CDPATH',
  'decode() { if printf %s "$1" | base64 --decode 2>/dev/null; then return 0; fi; printf %s "$1" | base64 -D; }',
  'mode=$(decode "$1") || exit 125',
  'wd=$(decode "$2" && printf x) || exit 125; wd=${wd%x}',
  'rel=$(decode "$3" && printf x) || exit 125; rel=${rel%x}',
  'off=$(decode "$4") || exit 125',
  'len=$(decode "$5") || exit 125',
  'case "$mode" in stat|chunk) ;; *) exit 125;; esac',
  'case "$off" in ""|*[!0-9]*) exit 125;; esac',
  'case "$len" in ""|*[!0-9]*) exit 125;; esac',
  'case "$rel" in ""|/*) exit 4;; esac',
  'case "/$rel/" in */../*|*/./*) exit 4;; esac',
  'cd -P -- "$wd" 2>/dev/null || exit 3',
  'root=$PWD',
  'case "$rel" in */*) dir=${rel%/*};; *) dir=.;; esac',
  'base=${rel##*/}',
  'case "$base" in ""|.|..) exit 4;; esac',
  'cd -P -- "$dir" 2>/dev/null || exit 3',
  'case "$PWD/" in "$root"/*) ;; *) exit 4;; esac',
  'target=$PWD/$base',
  '[ -L "$target" ] && exit 5',
  'if [ -d "$target" ]; then type=directory; elif [ -f "$target" ]; then type=file; else exit 3; fi',
  'if [ "$mode" = chunk ]; then [ "$type" = file ] || exit 6; exec 3<"$target" || exit 3; [ -L "$target" ] && exit 5; fi',
  'meta=$(stat -c "%s %Y" -- "$target" 2>/dev/null || stat -f "%z %m" -- "$target" 2>/dev/null) || exit 7',
  'printf "%s %s\\n" "$type" "$meta"',
  'if [ "$mode" = chunk ]; then { tail -c +$((off + 1)) <&3 2>/dev/null || true; } | head -c "$len" | base64 | tr -d "\\r\\n"; fi',
].join('\n');

const REMOTE_FILE_FAILURES: Readonly<Record<number, string>> = {
  3: 'Remote review file is unavailable',
  4: 'Remote preview path is outside the repository',
  5: 'Remote review file is a symbolic link',
  6: 'Remote review path is a directory',
};

export function buildRemoteFileCommand(
  mode: 'stat' | 'chunk',
  workdir: string,
  relPath: string,
  offset: number,
  length: number,
): string {
  const encoded = [mode, workdir, relPath, String(offset), String(length)]
    .map(value => `'${Buffer.from(value, 'utf8').toString('base64')}'`);
  return `bash -c '${REMOTE_FILE_SCRIPT}' -- ${encoded.join(' ')}`;
}

function parseRemoteFileResult(result: ExecResult, maxDataChars: number) {
  if (result.exitCode !== 0 || result.truncated) {
    throw new Error(REMOTE_FILE_FAILURES[result.exitCode ?? -1] ?? 'Remote review file read failed');
  }
  const newline = result.stdout.indexOf('\n');
  const header = /^(file|directory) (\d+) (\d+)$/.exec(newline < 0 ? '' : result.stdout.slice(0, newline));
  const dataBase64 = result.stdout.slice(newline + 1);
  if (!header || dataBase64.length > maxDataChars) throw new Error('Remote review file read returned an invalid response');
  const type = header[1] as 'file' | 'directory';
  return { type, size: type === 'file' ? Number(header[2]) : 0, mtimeMs: Number(header[3]) * 1000, dataBase64 };
}

export function createExecReviewFileBrowser(host: SshReviewHost): RemoteFileBrowser {
  const run = async (mode: 'stat' | 'chunk', params: Record<string, unknown>, offset: number, length: number) => {
    const { workdir, relPath } = params;
    if (typeof workdir !== 'string' || typeof relPath !== 'string') throw new Error('Remote review file request is invalid');
    const maxDataChars = Math.ceil(length / 3) * 4;
    const result = await host.exec(buildRemoteFileCommand(mode, workdir, relPath, offset, length), {
      maxOutputBytes: maxDataChars + 256,
      label: 'git-review-read',
    });
    return parseRemoteFileResult(result, maxDataChars);
  };
  return {
    async request(_hostId, method, params) {
      if (method === 'stat') {
        const { type, size, mtimeMs } = await run('stat', params, 0, 0);
        return { type, size, mtimeMs };
      }
      const { offset, length } = params;
      if (!Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(length) || (length as number) < 0) {
        throw new Error('Remote review file request is invalid');
      }
      const chunk = await run('chunk', params, offset as number, Math.min(length as number, REMOTE_FILE_CHUNK_MAX_BYTES));
      const read = Buffer.byteLength(chunk.dataBase64, 'base64');
      return { dataBase64: chunk.dataBase64, eof: (offset as number) + read >= chunk.size, size: chunk.size, mtimeMs: chunk.mtimeMs };
    },
  };
}

export interface HostSshReviewSession {
  readonly deps: SshReviewBackendDeps;
  assertLive(): void;
}

export function createHostSshReviewDeps(input: {
  pool: GitReviewSshPool | null;
  row: SessionReviewRow;
  admission: GitReadAdmission;
  signal: AbortSignal;
  deadlineAtMs: number;
}): HostSshReviewSession {
  const { pool, row, admission, signal, deadlineAtMs } = input;
  let ready: { id: string; host: GitReviewSshHost; reviewHost: SshReviewHost } | null = null;

  const remainingMs = () => {
    const remaining = Math.floor(deadlineAtMs - performance.now());
    if (remaining <= 0) throwIpcError('INTERNAL', 'Git review read exceeded its time budget');
    return remaining;
  };

  const assertLive = () => {
    admission.assertCurrent();
    signal.throwIfAborted();
    if (!ready) return;
    if (pool?.get(ready.id) !== ready.host || ready.host.getStatus() !== 'ready') {
      throwIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
    }
  };

  const wrap = (host: GitReviewSshHost): SshReviewHost => ({
    async exec(command, options = {}) {
      assertLive();
      const budget = remainingMs();
      const result = await host.exec(command, {
        ...options,
        timeoutMs: Math.min(options.timeoutMs ?? budget, budget),
        signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
        beforeDispatch: () => { options.beforeDispatch?.(); assertLive(); },
      });
      assertLive();
      return result;
    },
  });

  const deps: SshReviewBackendDeps = {
    getSessionRow: async sessionId => (sessionId === row.id ? row : null),
    async ensureHostReady(hostId) {
      if (hostId !== row.remoteHostId) throwIpcError('PRECONDITION_FAILED', 'SSH review target changed');
      if (!pool) throwIpcError('SSH_NOT_CONNECTED', 'SSH is not available on this Host');
      admission.assertCurrent();
      const assertDial = pool.captureAdmission();
      const host = await pool.connectForCatalog(hostId, AbortSignal.any([signal, AbortSignal.timeout(remainingMs())]));
      assertDial();
      ready = { id: hostId, host, reviewHost: wrap(host) };
      assertLive();
    },
    getHost(hostId) {
      if (!ready || ready.id !== hostId) throwIpcError('SSH_NOT_CONNECTED', 'SSH review host is not available');
      return ready.reviewHost;
    },
    getFileBrowser() {
      if (!ready) throwIpcError('SSH_NOT_CONNECTED', 'SSH review host is not available');
      return createExecReviewFileBrowser(ready.reviewHost);
    },
  };
  return { deps, assertLive };
}
