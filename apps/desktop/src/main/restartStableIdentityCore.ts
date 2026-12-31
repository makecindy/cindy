import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { dirname } from 'node:path';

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

export interface PersistedIdentityMatchOptions {
  readonly separator?: ':' | '/';
  readonly expectedParts?: number | readonly number[];
  readonly requirePositiveBirthtimeIndex?: number;
  readonly platform?: NodeJS.Platform;
}

export function samePersistedIdentity(
  live: string,
  recorded: string | null | undefined,
  options?: PersistedIdentityMatchOptions,
): boolean {
  if (!live || !recorded) return false;
  if (live === recorded) return true;
  if ((options?.platform ?? process.platform) === 'win32') return false;
  const separator = options?.separator ?? ':';
  const liveParts = live.split(separator);
  const recParts = recorded.split(separator);
  if (liveParts.length !== recParts.length) return false;
  const expected = options?.expectedParts;
  if (expected !== undefined) {
    const allowed = typeof expected === 'number'
      ? liveParts.length === expected
      : expected.includes(liveParts.length);
    if (!allowed) return false;
  } else if (liveParts.length < 3) {
    return false;
  }
  if (!/^-?\d+$/.test(liveParts[0]!) || !/^-?\d+$/.test(recParts[0]!)) return false;
  if (!/^-?[1-9]\d*$/.test(liveParts[1]!) || liveParts[1] !== recParts[1]) return false;
  for (let i = 2; i < liveParts.length; i += 1) {
    if (!liveParts[i] || liveParts[i] !== recParts[i]) return false;
  }
  const birthIndex = options?.requirePositiveBirthtimeIndex;
  if (birthIndex !== undefined) {
    const birth = liveParts[birthIndex];
    if (!birth || !/^[1-9]\d*$/.test(birth)) return false;
  }
  return true;
}

export function samePersistedDigest(
  liveStable: string,
  liveLegacy: string,
  recorded: string | null | undefined,
  options?: { readonly platform?: NodeJS.Platform },
): boolean {
  if (!recorded) return false;
  if ((options?.platform ?? process.platform) === 'win32') return recorded === liveLegacy;
  return recorded === liveStable || recorded === liveLegacy;
}

export function isVolumeRootDirectory(
  dirPath: string,
  stat: Pick<BigIntStats, 'dev'>,
  parentStat: Pick<BigIntStats, 'dev'> | null | undefined,
): boolean {
  const parent = dirname(dirPath);
  if (parent === dirPath) return true;
  if (!parentStat) return true;
  return parentStat.dev !== stat.dev;
}

export interface PersistedDirectoryAuthorization {
  readonly dev: string | number | bigint;
  readonly ino: string | number | bigint;
  readonly birthtimeNs?: string | number | bigint | null;
}

export interface LiveDirectoryAuthorization {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly isVolumeRoot: boolean;
}

export interface PersistedDirectoryAuthorizationOptions {
  readonly platform?: NodeJS.Platform;
}

function parseSignedBigInt(value: string | number | bigint): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') return /^-?\d+$/.test(value) ? BigInt(value) : null;
  return null;
}

function parseNonNegativeBigInt(value: string | number | bigint): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') return /^\d+$/.test(value) ? BigInt(value) : null;
  return null;
}

export function samePersistedDirectoryAuthorization(
  live: LiveDirectoryAuthorization,
  recorded: PersistedDirectoryAuthorization | null | undefined,
  options?: PersistedDirectoryAuthorizationOptions,
): boolean {
  if (!recorded) return false;
  const recDev = parseSignedBigInt(recorded.dev);
  const recIno = parseSignedBigInt(recorded.ino);
  if (recDev === null || recIno === null || recIno === 0n || live.ino === 0n) return false;
  if (live.ino !== recIno) return false;
  let recBirth: bigint | undefined;
  if (recorded.birthtimeNs !== undefined && recorded.birthtimeNs !== null) {
    const parsed = parseNonNegativeBigInt(recorded.birthtimeNs);
    if (parsed === null) return false;
    recBirth = parsed;
  }
  if (live.dev === recDev) {
    if (recBirth !== undefined && recBirth > 0n && live.birthtimeNs !== recBirth) return false;
    return true;
  }
  if ((options?.platform ?? process.platform) === 'win32') return false;
  if (live.birthtimeNs <= 0n) return false;
  if (recBirth !== undefined) {
    return recBirth > 0n && live.birthtimeNs === recBirth;
  }
  return !live.isVolumeRoot;
}
