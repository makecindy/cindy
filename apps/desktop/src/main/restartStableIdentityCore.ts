import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';

type Entry = Pick<BigIntStats, 'ino' | 'birthtimeNs'>;

export function restartStableIdentity(stat: Entry): string {
  return [stat.ino, stat.birthtimeNs].join('/');
}

export function restartStableLocation(path: string, stat: Entry): string[] {
  return [path, String(stat.ino), String(stat.birthtimeNs)];
}

export function restartStableScope(path: string, stat: Entry): string {
  return createHash('sha256').update(JSON.stringify(restartStableLocation(path, stat))).digest('hex');
}
