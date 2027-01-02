import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { AuthAdapter, AuthAdapterOptions } from '@cindy/maker-core';
import { ensureMacPackageManagerPath } from '../../desktop/src/main/agentToolPath.js';

const SYSTEM_DIRS = new Set(['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']);
const CSH_SHELLS = new Set(['tcsh', 'csh']);
const MARK = '__CINDY_PATH__';
const OUTPUT_LIMIT = 1024 * 1024;

function userShell(env: NodeJS.ProcessEnv): string | null {
  if (env.SHELL) return env.SHELL;
  try { return os.userInfo().shell; } catch { return null; }
}

function loginShellArgs(shell: string): [string, string] {
  const printPath = `printf '${MARK}%s${MARK}' "$PATH"`;
  if (CSH_SHELLS.has(path.posix.basename(shell))) {
    return ['-ic', `if (-r ~/.login) source ~/.login\n${printPath}`];
  }
  return ['-ilc', printPath];
}

function loginShellPath(shell: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string[]> {
  return new Promise(resolve => {
    const child = spawn(shell, loginShellArgs(shell), {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, DISABLE_AUTO_UPDATE: 'true' },
    });
    let output = '';
    const finish = () => {
      clearTimeout(timer);
      child.stdout?.destroy();
      child.unref();
      resolve(output.split(MARK)[1]?.split(':').filter(directory => path.posix.isAbsolute(directory)) ?? []);
    };
    const stop = () => {
      output = '';
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      finish();
    };
    const timer = setTimeout(stop, timeoutMs);
    child.once('error', finish);
    child.once('close', finish);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.split(MARK).length > 2) finish();
      else if (output.length > OUTPUT_LIMIT) stop();
    });
  });
}

export async function restoreServicePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  timeoutMs = 5_000): Promise<void> {
  const current = env.PATH?.split(':').filter(Boolean) ?? [];
  if (platform === 'win32' || !current.every(directory => SYSTEM_DIRS.has(directory))) return;
  const shell = userShell(env);
  const found = shell ? await loginShellPath(shell, env, timeoutMs).catch(() => []) : [];
  env.PATH = [...new Set([...found, ...current])].join(':');
  ensureMacPackageManagerPath(env, platform);
}

export function withServicePath<T extends AuthAdapter>(adapter: T, ready: Promise<void> | undefined): T {
  if (!ready) return adapter;
  return {
    ...adapter,
    peekState: options => (adapter.peekState ? adapter.peekState(options) : adapter.getState(options)),
    async getState(options?: AuthAdapterOptions) {
      await ready;
      return adapter.getState(options);
    },
  };
}
