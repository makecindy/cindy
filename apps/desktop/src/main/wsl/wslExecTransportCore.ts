import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { FileServiceStream } from '@cindy/remote-file-service/client';

import type { RemoteFsHost } from '../file-browser/remote.js';
import { capAppend, killProcessTree } from '../scheduler-host/proc-util.js';
import { isSafePosixPath, isValidWslDistroName } from './wslPathCore.js';

export interface WslExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

export interface WslExecOpts {
  readonly cwdPosix?: string;
  readonly input?: string | Buffer;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly env?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly coldStart?: boolean;
}

export interface WslExecTransport extends RemoteFsHost {
  readonly distro: string;
  execArgv(argv: readonly string[], opts?: WslExecOpts): Promise<WslExecResult>;
  exec(cmd: string, opts?: WslExecOpts): Promise<WslExecResult>;
  execStream(
    cmd: string,
    opts?: { env?: Record<string, string>; cwdPosix?: string },
  ): Promise<FileServiceStream>;
}

export type WslSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type WslKillTreeFn = (pid: number | undefined, child: ChildProcess) => void;

export interface WslExecTransportDeps {
  readonly spawnFn?: WslSpawnFn;
  readonly killTreeFn?: WslKillTreeFn;
  readonly wslExePath?: string;
  readonly gracefulShutdownMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_COLD_START_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 500;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function buildWslChildEnv(
  requestedEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    SYSTEMROOT: baseEnv.SYSTEMROOT,
    SystemRoot: baseEnv.SystemRoot,
    WINDIR: baseEnv.WINDIR,
    PATH: baseEnv.PATH,
    Path: baseEnv.Path,
    PATHEXT: baseEnv.PATHEXT,
    COMSPEC: baseEnv.COMSPEC,
    USERPROFILE: baseEnv.USERPROFILE,
    LOCALAPPDATA: baseEnv.LOCALAPPDATA,
    APPDATA: baseEnv.APPDATA,
    TEMP: baseEnv.TEMP,
    TMP: baseEnv.TMP,
    WSL_UTF8: '1',
  };
  for (const key of Object.keys(childEnv)) {
    if (childEnv[key] === undefined) delete childEnv[key];
  }
  if (!requestedEnv) {
    return childEnv;
  }
  const forwardedKeys: string[] = [];
  for (const [key, value] of Object.entries(requestedEnv)) {
    if (!SAFE_ENV_KEY_RE.test(key)) continue;
    if (key === 'WSLENV' || key === 'WSL_UTF8') continue;
    if (typeof value !== 'string' || value.includes('\0')) continue;
    childEnv[key] = value;
    forwardedKeys.push(`${key}/u`);
  }
  if (forwardedKeys.length > 0) {
    childEnv.WSLENV = forwardedKeys.join(':');
  }
  return childEnv;
}

export function buildWslExecArgs(
  distro: string,
  argv: readonly string[],
  cwdPosix?: string,
): string[] {
  if (!isValidWslDistroName(distro)) {
    throw new Error('WSL_INVALID_DISTRO: invalid distro name');
  }
  if (argv.length === 0) {
    throw new Error('WSL_INVALID_ARGV: argv must not be empty');
  }
  const args = ['-d', distro];
  if (cwdPosix !== undefined) {
    if (!isSafePosixPath(cwdPosix)) {
      throw new Error('WSL_INVALID_CWD: unsafe cwdPosix');
    }
    args.push('--cd', cwdPosix);
  }
  args.push('--exec', ...argv);
  return args;
}

function terminateChildGracefully(
  child: ChildProcess,
  killTreeFn: WslKillTreeFn,
  graceMs: number,
): void {
  try {
    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  } catch {
    void 0;
  }
  if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return;
  if (graceMs <= 0) {
    killTreeFn(child.pid, child);
    return;
  }
  const timer = setTimeout(() => {
    if (typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string') {
      killTreeFn(child.pid, child);
    }
  }, graceMs);
  timer.unref?.();
  child.once('exit', () => clearTimeout(timer));
}

export function createWslExecTransport(
  distro: string,
  deps: WslExecTransportDeps = {},
): WslExecTransport {
  if (!isValidWslDistroName(distro)) {
    throw new Error('WSL_INVALID_DISTRO: invalid distro name');
  }

  const spawnFn: WslSpawnFn =
    deps.spawnFn ?? ((cmd, args, options) => nodeSpawn(cmd, [...args], options));
  const killTreeFn: WslKillTreeFn = deps.killTreeFn ?? ((pid, child) => killProcessTree(pid, child));
  const wslExePath = deps.wslExePath ?? 'wsl.exe';
  const gracefulShutdownMs = deps.gracefulShutdownMs ?? DEFAULT_GRACEFUL_SHUTDOWN_MS;

  const execArgv = (argv: readonly string[], opts: WslExecOpts = {}): Promise<WslExecResult> => {
    const args = buildWslExecArgs(distro, argv, opts.cwdPosix);
    const timeoutMs =
      opts.timeoutMs ?? (opts.coldStart ? DEFAULT_COLD_START_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

    if (opts.signal?.aborted) {
      return Promise.resolve({
        stdout: '',
        stderr: 'Aborted before launch',
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
      });
    }

    return new Promise((resolve, reject) => {
      const child = spawnFn(wslExePath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: buildWslChildEnv(opts.env),
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (result: WslExecResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              terminateChildGracefully(child, killTreeFn, gracefulShutdownMs);
            }, timeoutMs)
          : null;
      timer?.unref?.();

      const onAbort = (): void => {
        aborted = true;
        terminateChildGracefully(child, killTreeFn, gracefulShutdownMs);
      };
      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        stdout = capAppend(stdout, text, maxOutputBytes);
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        stderr = capAppend(stderr, text, maxOutputBytes);
      });

      child.on('error', (err) => fail(err));
      child.on('close', (code, signal) => {
        finish({
          stdout,
          stderr,
          exitCode: code,
          signal,
          timedOut,
          aborted,
        });
      });

      child.stdin?.on('error', () => undefined);
      if (opts.input !== undefined) {
        child.stdin?.end(opts.input);
      } else {
        child.stdin?.end();
      }
    });
  };

  const exec = (cmd: string, opts?: WslExecOpts): Promise<WslExecResult> =>
    execArgv(['/bin/sh', '-c', cmd], opts);

  const execStream = async (
    cmd: string,
    opts?: { env?: Record<string, string>; cwdPosix?: string },
  ): Promise<FileServiceStream> => {
    const args = buildWslExecArgs(distro, ['/bin/sh', '-c', cmd], opts?.cwdPosix);
    const child = spawnFn(wslExePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      env: buildWslChildEnv(opts?.env),
    });

    child.stdin?.on('error', () => undefined);

    return {
      write(data: string | Buffer): void {
        if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
        child.stdin.write(data);
      },
      onStdout(cb: (chunk: string) => void): () => void {
        const handler = (chunk: Buffer | string): void => {
          cb(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        };
        child.stdout?.on('data', handler);
        return () => {
          child.stdout?.off('data', handler);
        };
      },
      onStdoutBytes(cb: (chunk: Buffer) => void): () => void {
        const handler = (chunk: Buffer | string): void => {
          cb(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        };
        child.stdout?.on('data', handler);
        return () => {
          child.stdout?.off('data', handler);
        };
      },
      onStderr(cb: (chunk: string) => void): () => void {
        const handler = (chunk: Buffer | string): void => {
          cb(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        };
        child.stderr?.on('data', handler);
        return () => {
          child.stderr?.off('data', handler);
        };
      },
      onClose(cb: (info: { code: number | null; signal: string | null }) => void): () => void {
        const handler = (code: number | null, signal: NodeJS.Signals | null): void => {
          cb({ code, signal });
        };
        child.on('close', handler);
        return () => {
          child.off('close', handler);
        };
      },
      onError(cb: (err: Error) => void): () => void {
        child.on('error', cb);
        return () => {
          child.off('error', cb);
        };
      },
      kill(): void {
        terminateChildGracefully(child, killTreeFn, gracefulShutdownMs);
      },
    };
  };

  return {
    distro,
    execArgv,
    exec,
    execStream,
  };
}
