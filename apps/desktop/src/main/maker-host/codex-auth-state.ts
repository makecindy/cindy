import type { ChildProcess } from 'node:child_process';

import type { AuthState } from '@cindy/maker-core';

export type CodexLoginMode = 'browser' | 'device-code';

export function codexLoginArgs(mode: CodexLoginMode = 'browser'): string[] {
  return mode === 'device-code' ? ['login', '--device-auth'] : ['login'];
}

export type CodexLoginTerminationPlan =
  | { kind: 'windows-handle'; signal: 'SIGKILL' }
  | { kind: 'posix-group'; signal: 'SIGKILL' };

export function requireCodexOAuthLoginState(state: AuthState): AuthState {
  if (state.authenticated && state.authSource === 'oauth') return state;
  return {
    authenticated: false,
    errorReason: state.errorReason ?? 'no_oauth',
  };
}

export async function resolveCodexLoginCleanupPreflight(
  cleanup: () => Promise<boolean>,
  isCancelled: () => boolean,
): Promise<AuthState | null> {
  const cleanupReady = await cleanup();
  if (isCancelled()) return { authenticated: false, errorReason: 'login_cancelled' };
  if (!cleanupReady) return { authenticated: false, errorReason: 'auth_cleanup_failed' };
  return null;
}

export function resolveCodexLoginExitState(input: {
  cancelled: boolean;
  timedOut: boolean;
  exitCode: number | null;
  stderr: string;
}): AuthState | null {
  if (input.exitCode === 0) return null;
  if (input.cancelled) return { authenticated: false, errorReason: 'login_cancelled' };
  if (input.timedOut) return { authenticated: false, errorReason: 'login_timeout' };
  return {
    authenticated: false,
    errorReason: input.stderr || `codex_login_exit_${String(input.exitCode)}`,
  };
}

export function buildCodexLoginTerminationPlan(
  platform: NodeJS.Platform,
): CodexLoginTerminationPlan {
  return platform === 'win32'
    ? { kind: 'windows-handle', signal: 'SIGKILL' }
    : { kind: 'posix-group', signal: 'SIGKILL' };
}

function isLiveRoot(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

function signalLiveRoot(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (!isLiveRoot(proc)) return;
  try {
    proc.kill(signal);
  } catch {
  }
}

function signalPosixProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function terminateCodexLoginProcess(
  proc: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!isLiveRoot(proc)) return;
  const plan = buildCodexLoginTerminationPlan(platform);
  if (plan.kind === 'windows-handle') {
    signalLiveRoot(proc, plan.signal);
    return;
  }

  if (!signalPosixProcessGroup(proc.pid, plan.signal)) signalLiveRoot(proc, plan.signal);
}
