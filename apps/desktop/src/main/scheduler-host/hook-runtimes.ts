import { spawn } from 'node:child_process';

const PROBE_TIMEOUT_MS = 3_000;
const CACHE_TTL_MS = 5 * 60_000;

let cached: { value: boolean; at: number } | null = null;

function probeCommand(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child: ReturnType<typeof spawn>;
    const timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL');
      } catch {
      }
      settle(false);
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
    try {
      child = spawn(command, { shell: true, windowsHide: true, stdio: 'ignore' });
    } catch {
      settle(false);
      return;
    }
    child.on('error', () => settle(false));
    child.on('close', (code) => settle(code === 0));
  });
}

export async function hasSystemNode(opts?: { forceProbe?: boolean }): Promise<boolean> {
  const now = Date.now();
  if (!opts?.forceProbe && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  const value = await probeCommand('node --version');
  cached = { value, at: now };
  return value;
}

export function __resetHookRuntimeCacheForTest(): void {
  cached = null;
}
