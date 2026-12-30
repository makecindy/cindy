import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  initialMemoryMeta, localMemoryPathIdentity, memoryScopeDirNames, parseBotMemoryScopeKey, SSH_SCOPE_KEY_PREFIX,
} from './storage.js';
import { MemoryError } from './types.js';

export const SUBSCOPE_MERGE_RECEIPT = '.cindy-memory-merged-v1.json';

function storedScope(json: string, name?: string): string | null {
  const meta: unknown = JSON.parse(json);
  const key = meta && typeof meta === 'object' && 'absPath' in meta ? meta.absPath : null;
  if (typeof key !== 'string' || !key || key.includes('\0')) return null;
  if (!path.isAbsolute(key) && !key.startsWith(SSH_SCOPE_KEY_PREFIX) && !parseBotMemoryScopeKey(key)) return null;
  if (name === undefined) return key;
  const names = memoryScopeDirNames(key);
  if (path.isAbsolute(key) && name.replace(/~[1-9]\d*$/, '') === names[0]) return key;
  const matches = names.some((candidate) => process.platform === 'win32'
    ? candidate.toLowerCase() === name.toLowerCase()
    : candidate === name);
  return matches ? key : null;
}

export async function readStoredScope(dir: string, options?: { includeMerged?: boolean; name?: string }): Promise<string | null> {
  try {
    if (!options?.includeMerged && fs.existsSync(path.join(dir, SUBSCOPE_MERGE_RECEIPT))) return null;
    if (!(await fs.promises.lstat(dir)).isDirectory()) return null;
    const file = path.join(dir, 'meta.json');
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    return storedScope(await fs.promises.readFile(file, 'utf8'), options?.name ?? path.basename(dir));
  } catch {
    return null;
  }
}

export function unknownMemoryScope(dir: string): MemoryError {
  return new MemoryError('not-ready', `cannot determine memory scope for ${path.basename(dir)}; data preserved`);
}

export function activeMemoryScopeDirNames(root: string, key: string, check?: (dir: string) => void): string[] {
  const names = memoryScopeDirNames(key);
  if (!path.isAbsolute(key)) return names;
  const base = names[0];
  for (let generation = 0; generation < 10_000; generation++) {
    const name = generation ? `${base}~${generation}` : base;
    const dir = path.join(root, name);
    check?.(dir);
    if (!fs.existsSync(path.join(dir, SUBSCOPE_MERGE_RECEIPT))) {
      names[0] = name;
      return names;
    }
  }
  throw unknownMemoryScope(path.join(root, base));
}

export function localScopeDirectory(root: string, key: string, check?: (dir: string) => void): string {
  const [current, legacy] = activeMemoryScopeDirNames(root, key, check);
  const target = path.join(root, current);
  if (legacy === undefined || fs.existsSync(target)) return target;
  const previous = path.join(root, legacy);
  check?.(previous);
  return ownsDirectory(previous, key) ? previous : target;
}

function ownsDirectory(dir: string, key: string): boolean {
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    if (fs.existsSync(path.join(dir, SUBSCOPE_MERGE_RECEIPT))) return false;
    const file = path.join(dir, 'meta.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return false;
    const stored = storedScope(fs.readFileSync(file, 'utf8'));
    return stored !== null && localMemoryPathIdentity(stored) === localMemoryPathIdentity(key);
  } catch {
    return false;
  }
}

export function prepareLocalScopeDirectory(dir: string, key: string): void {
  if (fs.mkdirSync(dir, { recursive: true }) !== undefined) {
    fs.writeFileSync(path.join(dir, 'meta.json'), initialMemoryMeta(key), { flag: 'wx', mode: 0o600 });
  } else assertLocalScopeDirectory(dir, key);
}

export function assertLocalScopeDirectory(dir: string, key: string): void {
  if (!ownsDirectory(dir, key)) throw unknownMemoryScope(dir);
}
