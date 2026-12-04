import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

import { OLLAMA_LOOPBACK_ORIGIN } from '../../shared/localModelRuntime.js';
import { killProcessTree } from '../scheduler-host/proc-util.js';

const MAX_WALK_DEPTH = 3;

export function ollamaRuntimeRoot(userDataDir: string): string {
  return path.join(userDataDir, 'ollama-runtime');
}

export function sidecarManifestPath(userDataDir: string): string {
  return path.join(ollamaRuntimeRoot(userDataDir), 'current.json');
}

export function sidecarBinaryPath(userDataDir: string, version: string): string {
  return path.join(ollamaRuntimeRoot(userDataDir), `v${version}`, 'ollama');
}

export function findOllamaBinary(root: string, depth = 0): string | null {
  if (depth > MAX_WALK_DEPTH) return null;
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  const files: string[] = [];
  const dirs: string[] = [];
  for (const name of entries) {
    const next = path.join(root, name);
    let stat;
    try {
      stat = statSync(next);
    } catch {
      continue;
    }
    if (stat.isFile() && (name === 'ollama' || name === 'ollama.exe')) files.push(next);
    else if (stat.isDirectory() && !name.startsWith('.')) dirs.push(next);
  }
  const preferredName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  const preferred = files.find((file) => path.basename(file) === preferredName);
  if (preferred) return preferred;
  if (files[0]) return files[0];
  for (const dir of dirs) {
    const hit = findOllamaBinary(dir, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function findInstalledSidecarBinary(userDataDir: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(sidecarManifestPath(userDataDir), 'utf8')) as {
      binary?: unknown;
    };
    if (typeof raw.binary === 'string' && existsSync(raw.binary)) return raw.binary;
  } catch {
    /* missing or invalid */
  }
  return null;
}

let sidecarChild: ChildProcess | null = null;

export function stopManagedSidecar(): void {
  if (!sidecarChild || sidecarChild.killed) {
    sidecarChild = null;
    return;
  }
  sidecarChild.kill('SIGTERM');
  sidecarChild = null;
}

export async function stopManagedSidecarAndWait(timeoutMs = 3_000): Promise<void> {
  const active = sidecarChild;
  if (!active || active.killed || active.exitCode !== null || active.signalCode !== null) {
    sidecarChild = null;
    return;
  }
  sidecarChild = null;
  await new Promise<void>((resolve) => {
    const windows = process.platform === 'win32';
    let settled = false;
    let exited = false;
    let treeSettled = !windows;
    let hardKillTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      active.off('exit', onExit);
      resolve();
    };
    const maybeDone = () => {
      if (exited && treeSettled) finish();
    };
    const onExit = () => {
      exited = true;
      maybeDone();
    };
    const timer = setTimeout(() => {
      if (windows) {
        finish();
        return;
      }
      // Escalate to SIGKILL on the process tree, then wait briefly for 'exit'
      // so the loopback port and old binary files are released before restart.
      try {
        killProcessTree(active.pid, active);
      } catch {
        try {
          active.kill('SIGKILL');
        } catch {
          /* already exited */
        }
      }
      hardKillTimer = setTimeout(finish, 1_500);
    }, timeoutMs);
    active.once('exit', onExit);
    if (windows) {
      killProcessTree(active.pid, active, () => {
        treeSettled = true;
        maybeDone();
      });
    } else {
      try {
        active.kill('SIGTERM');
      } catch {
        finish();
      }
    }
  });
}

export function spawnManagedSidecar(
  binary: string,
  spawnImpl: typeof spawn = spawn,
): ChildProcess {
  // All callers use the same loopback service. A delayed failed probe must not
  // replace a child another session has already started. Each caller still owns
  // its readiness timeout/cancellation; only an explicit stop or exit allows a restart.
  if (
    sidecarChild
    && !sidecarChild.killed
    && sidecarChild.exitCode === null
    && sidecarChild.signalCode === null
  ) {
    return sidecarChild;
  }
  const child = spawnImpl(binary, ['serve'], {
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      OLLAMA_HOST: OLLAMA_LOOPBACK_ORIGIN.replace(/^https?:\/\//, ''),
    },
  });
  child.on('exit', () => {
    if (sidecarChild === child) sidecarChild = null;
  });
  sidecarChild = child;
  return child;
}

let sidecarQuitHooked = false;

export function registerManagedSidecarQuitHook(register: (stop: () => void) => void): void {
  if (sidecarQuitHooked) return;
  sidecarQuitHooked = true;
  register(() => stopManagedSidecar());
}
