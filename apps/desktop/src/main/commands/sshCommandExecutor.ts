import { randomUUID } from 'node:crypto';
import type { ExecStreamHandle, ExecStreamOpts } from '@cindy/maker-remote-ssh';

import {
  CMD_KILL_GRACE_MS,
  CMD_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  type CmdExecutionResult,
} from './shellCommandExecutor.js';

export interface SshCommandInput {
  cmdLine: string;
  cwd: string | null;
  hostId: string;
}

export interface SshCommandDeps {
  ensureHostReady(hostId: string): Promise<void>;
  getHost(hostId: string):
    | { execStream(command: string, options?: ExecStreamOpts): Promise<ExecStreamHandle> }
    | undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function encodeForLoginShell(script: string): string {
  return Array.from(Buffer.from(script, 'utf8'), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9 ./_-]/.test(char) ? char : `\\0${byte.toString(8).padStart(3, '0')}`;
  }).join('');
}

function buildSshCommand(cmdLine: string, cwd: string, cdFailed: string): string {
  const home = /^~(?:\/+|$)/.exec(cwd)?.[0];
  const dir = home ? `"$HOME"/${shellQuote(cwd.slice(home.length))}` : shellQuote(cwd);
  const script =
    `cd -- ${dir} || { printf %s ${cdFailed} >&2; exit 1; }\n` +
    `exec /bin/sh -c ${shellQuote(cmdLine)}`;
  return `exec /bin/sh -c 'eval "$(printf %b "${encodeForLoginShell(script)}")"'`;
}

function createOutput() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk: Buffer) {
      const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - bytes);
      if (kept.length < chunk.length) truncated = true;
      if (kept.length === 0) return;
      chunks.push(Buffer.from(kept));
      bytes += kept.length;
    },
    text() {
      const value = Buffer.concat(chunks).toString('utf8');
      return truncated ? `${value}\n... (truncated, ${MAX_OUTPUT_BYTES}B cap)` : value;
    },
  };
}

export async function runSshShellCommand(
  { cmdLine, cwd, hostId }: SshCommandInput,
  deps: SshCommandDeps,
  assertCurrent: () => void,
): Promise<CmdExecutionResult> {
  const startedAt = Date.now();
  const stdout = createOutput();
  const stderr = createOutput();
  const cdFailed = `cindy-cd-failed-${randomUUID()}`;
  const result = (
    exitCode: number,
    spawnError?: string,
    timedOut = false,
  ): CmdExecutionResult => ({
    cmdLine,
    cwd: cwd ?? '',
    exitCode,
    stdout: stdout.text(),
    stderr: stderr.text().replace(cdFailed, ''),
    elapsedMs: Date.now() - startedAt,
    timedOut,
    ...(spawnError ? { spawnError } : {}),
  });

  if (!cwd || !/^(?:\/|~(?:\/|$))/.test(cwd))
    return result(-1, 'SSH task has no absolute remote working directory');

  let host: ReturnType<SshCommandDeps['getHost']>;
  try {
    await deps.ensureHostReady(hostId);
    host = deps.getHost(hostId);
  } catch (error) {
    return result(-1, error instanceof Error ? error.message : String(error));
  }
  if (!host) return result(-1, `SSH host is not available: ${hostId}`);

  return new Promise((resolve) => {
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number, spawnError?: string) => {
      clearTimeout(timeout);
      clearTimeout(grace);
      resolve(result(exitCode, spawnError, timedOut));
    };
    const onOpen = (handle: ExecStreamHandle) => {
      timeout = setTimeout(() => {
        timedOut = true;
        grace = setTimeout(() => finish(-1), CMD_KILL_GRACE_MS);
        handle.kill();
      }, CMD_TIMEOUT_MS);
      handle.onStdoutBytes((chunk) => stdout.push(chunk));
      handle.onStderr((text) => stderr.push(Buffer.from(text)));
      handle.onError((error) => finish(-1, error.message));
      handle.onClose(({ code, signal }) => {
        if (stderr.text().endsWith(cdFailed))
          return finish(-1, `remote working directory is not available: ${cwd}`);
        if (typeof code !== 'number' && !signal && !timedOut)
          return finish(-1, 'SSH connection closed before the command finished');
        finish(code ?? -1);
      });
    };
    host
      .execStream(buildSshCommand(cmdLine, cwd, cdFailed), {
        timeoutMs: CMD_TIMEOUT_MS,
        beforeDispatch: assertCurrent,
        onOpen,
      })
      .catch((error) => finish(-1, error instanceof Error ? error.message : String(error)));
  });
}
