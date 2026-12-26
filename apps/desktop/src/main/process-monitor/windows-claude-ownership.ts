import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { userDataPath } from '../userDataPath.js';
import type { RegisteredProcessIdentity } from './codex-process-registry.js';

function fingerprint(owner: number, pid: number, identity: RegisteredProcessIdentity): string {
  const { start, executable, commandHash } = identity;
  return createHash('sha256').update(JSON.stringify([owner, pid, start, executable, commandHash])).digest('hex');
}

function forget(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Claude ownership cleanup failed');
  }
}

// Keep only a digest on disk. The selected executable may also run outside Cindy.
export function rememberClaudeProcess(pid: number, identity: RegisteredProcessIdentity): (() => void) | undefined {
  try {
    const dir = userDataPath('claude-processes');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, [process.pid, pid, fingerprint(process.pid, pid, identity)].join('-'));
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    return () => forget(file);
  } catch {
    console.warn('Claude ownership registration failed');
    return undefined;
  }
}

export function historicalClaudeProcesses() {
  try {
    const dir = userDataPath('claude-processes');
    return readdirSync(dir).flatMap(name => {
      const match = /^([1-9]\d{0,9})-([1-9]\d{0,9})-([a-f0-9]{64})$/.exec(name);
      if (!match) return [];
      const owner = Number(match[1]);
      const pid = Number(match[2]);
      if (owner > 0xffffffff || pid > 0xffffffff) return [];
      return [{
        owner, pid,
        matches: (identity: RegisteredProcessIdentity) => fingerprint(owner, pid, identity) === match[3],
        forget: () => forget(path.join(dir, name)),
      }];
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Claude ownership scan failed');
    return [];
  }
}
