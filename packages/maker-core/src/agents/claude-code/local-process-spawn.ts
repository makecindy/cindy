import { spawn, type ChildProcessWithoutNullStreams, type StdioOptions } from 'node:child_process';
import { closeSync, fstatSync, openSync } from 'node:fs';

import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

import {
  CLAUDE_OAUTH_TOKEN_DESCRIPTOR,
  CLAUDE_OAUTH_TOKEN_DESCRIPTOR_ENV,
  claudeLongLivedTokenVersionFromStats,
} from './cli-login-status.js';

const STDOUT_EXIT_GRACE_MS = 250;
const TERMINATE_GRACE_MS = 3_000;

export interface ObservedClaudeProcessExit {
  pid: number | undefined;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  abortRequested: boolean;
  stdoutDisconnected?: boolean;
}

export interface ObservedClaudeProcessOptions {
  spawnOptions: SpawnOptions;
  oauthTokenFile?: string;
  onOAuthTokenVersion?: (version: string | null) => void;
  registerProcess?: (pid: number) => void | (() => void);
  trackDebugFile?: () => () => void;
  onStderr?: (chunk: string) => void;
  onExit?: (details: ObservedClaudeProcessExit) => void;
  onStdoutEnd?: () => void;
  shouldTerminateAfterStdoutEnd?: (recheck: () => void) => boolean;
}

export function spawnObservedClaudeProcess(
  opts: ObservedClaudeProcessOptions,
): SpawnedProcess {
  const stdio: StdioOptions = ['pipe', 'pipe', 'pipe'];
  let env = opts.spawnOptions.env;
  let tokenDescriptor: number | undefined;
  let tokenVersion: string | null = null;
  if (opts.oauthTokenFile) {
    try {
      tokenDescriptor = openSync(opts.oauthTokenFile, 'r');
      tokenVersion = claudeLongLivedTokenVersionFromStats('descriptor', fstatSync(tokenDescriptor));
      stdio[CLAUDE_OAUTH_TOKEN_DESCRIPTOR] = tokenDescriptor;
      env = { ...env, [CLAUDE_OAUTH_TOKEN_DESCRIPTOR_ENV]: String(CLAUDE_OAUTH_TOKEN_DESCRIPTOR) };
    } catch {
      if (tokenDescriptor !== undefined) {
        try { closeSync(tokenDescriptor); } catch { }
        tokenDescriptor = undefined;
      }
      tokenVersion = null;
    }
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      opts.spawnOptions.command,
      opts.spawnOptions.args,
      {
        cwd: opts.spawnOptions.cwd,
        env,
        signal: opts.spawnOptions.signal,
        stdio,
        windowsHide: true,
      },
    ) as ChildProcessWithoutNullStreams;
  } finally {
    if (tokenDescriptor !== undefined) closeSync(tokenDescriptor);
  }
  opts.onOAuthTokenVersion?.(tokenVersion);
  let disposeRegistration: (() => void) | undefined;
  let disposeDebugFile: (() => void) | undefined;
  if (child.pid != null && child.pid > 0) {
    try {
      const dispose = opts.registerProcess?.(child.pid);
      if (typeof dispose === 'function') disposeRegistration = dispose;
    } catch {
    }
    try { disposeDebugFile = opts.trackDebugFile?.(); } catch { }
  }

  let stdoutDisconnected = false;
  const shouldTerminate = opts.shouldTerminateAfterStdoutEnd;
  if (shouldTerminate) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    child.once('exit', () => {
      exited = true;
      if (timer) clearTimeout(timer);
    });
    child.stdout.once('end', () => {
      opts.onStdoutEnd?.();
      if (exited) return;
      const tryTerminate = () => {
        if (exited || child.killed || child.stdin.writableEnded || opts.spawnOptions.signal?.aborted) return;
        if (!shouldTerminate(tryTerminate)) return;
        stdoutDisconnected = true;
        timer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL');
        }, TERMINATE_GRACE_MS);
        timer.unref?.();
        child.kill('SIGTERM');
      };
      timer = setTimeout(tryTerminate, STDOUT_EXIT_GRACE_MS);
      timer.unref?.();
    });
  }

  let registrationDisposed = false;
  const disposeOnce = (): void => {
    if (registrationDisposed) return;
    registrationDisposed = true;
    try { disposeRegistration?.(); } catch { }
    try { disposeDebugFile?.(); } catch { }
    disposeDebugFile = undefined;
    disposeRegistration = undefined;
  };
  child.once('exit', (exitCode, signal) => {
    disposeOnce();
    try {
      opts.onExit?.({
        pid: child.pid,
        exitCode,
        signal,
        abortRequested: opts.spawnOptions.signal?.aborted ?? false,
        ...(stdoutDisconnected ? { stdoutDisconnected } : {}),
      });
    } catch {
    }
  });
  child.once('error', disposeOnce);
  child.stderr.on('data', (chunk: Buffer) => {
    opts.onStderr?.(chunk.toString('utf8'));
  });
  return child;
}
