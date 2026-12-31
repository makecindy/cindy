import fs from 'node:fs';
import path from 'node:path';
import { samePersistedIdentity } from '../restartStableIdentityCore.js';
import { getUserDataDir } from '../userDataPath';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import type { StoredInstall } from './registry/types';
import type { SkillActivationSnapshot } from './activationPreferences';
import { isSkillMutationToken } from './sharedMutationLease';

export interface NativeSkillTrashReceipt {
  readonly document: string;
  readonly ownerGeneration: number;
  readonly holdGeneration: number;
  readonly expiresAt: number;
  readonly parentIdentity: string;
  readonly hostInstance: string;
  readonly claimed: boolean;
  readonly lockNonce?: string;
  readonly stageIdentity?: string;
  readonly project?: string;
}

export interface UninstallCleanup {
  version: 1 | 2;
  token: string;
  ownerId: string;
  phase: 'prepared' | 'pending-trash' | 'removed' | 'completed';
  nativeTrash?: NativeSkillTrashReceipt;
  lockNames: string[];
  skillName: string;
  resolved: string;
  sourceIdentity: string;
  operationPath: string;
  operationIdentity: string;
  linkOnly: boolean;
  registryMatch: { skillName: string; installPath: string; entry: StoredInstall } | null;
  links: Array<{ path: string; value: string; identity: string }>;
  activation: SkillActivationSnapshot | null;
  undoIgnore: boolean;
  deferIgnore?: true;
  cancelledBeforeTrash?: true;
  cloudUserId: string | null;
}

export function fileIdentity(file: string, follow = false): string | null {
  try {
    const stat = follow
      ? fs.statSync(file, { bigint: true })
      : fs.lstatSync(file, { bigint: true });
    if (stat.ino === 0n) throw new Error('Skill file identity is unavailable');
    return JSON.stringify([
      'bigint-v1',
      String(stat.dev),
      String(stat.ino),
      String(stat.birthtimeNs),
      stat.isSymbolicLink(),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function parseBigIntIdentity(raw: string): [string, string, string, boolean] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    Array.isArray(parsed) &&
    parsed.length === 5 &&
    parsed[0] === 'bigint-v1' &&
    parsed.slice(1, 4).every((item) => typeof item === 'string' && /^(?:0|-?[1-9]\d*)$/.test(item)) &&
    parsed[2] !== '0' &&
    typeof parsed[4] === 'boolean'
  ) {
    return [parsed[1], parsed[2], parsed[3], parsed[4]];
  }
  return null;
}

export function fileIdentityDev(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = parseBigIntIdentity(raw);
  return parsed ? parsed[0] : null;
}

export function samePersistedFileIdentity(
  live: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (!live || !expected) return false;
  if (live === expected) return true;
  const liveParts = parseBigIntIdentity(live);
  const recParts = parseBigIntIdentity(expected);
  if (!liveParts || !recParts) return false;
  return samePersistedIdentity(
    [liveParts[0], liveParts[1], liveParts[2], String(liveParts[3])].join(':'),
    [recParts[0], recParts[1], recParts[2], String(recParts[3])].join(':'),
    { expectedParts: 4, requirePositiveBirthtimeIndex: 2 },
  );
}

export function inspectFileIdentity(
  file: string,
  expected: string,
  follow = false,
  options?: { readonly allowRebootDevDrift?: boolean },
): { readonly state: 'same' | 'different' | 'missing' | 'unknown'; readonly live: string | null } {
  const current = fileIdentity(file, follow);
  if (current === null) return { state: 'missing', live: null };
  const allowRebootDevDrift = Boolean(options?.allowRebootDevDrift);
  let old: unknown;
  try {
    old = JSON.parse(expected);
  } catch {
    return { state: 'unknown', live: current };
  }
  if (!Array.isArray(old)) return { state: 'unknown', live: current };
  if (
    old.length === 5 &&
    old[0] === 'bigint-v1' &&
    old.slice(1, 4).every((item) => typeof item === 'string' && /^(?:0|-?[1-9]\d*)$/.test(item)) &&
    old[2] !== '0' &&
    typeof old[4] === 'boolean'
  ) {
    if (current === expected) return { state: 'same', live: current };
    return {
      state: allowRebootDevDrift && samePersistedFileIdentity(current, expected)
        ? 'same'
        : 'different',
      live: current,
    };
  }
  if (
    old.length !== 4 ||
    !Number.isInteger(old[0]) ||
    !Number.isInteger(old[1]) ||
    old[1] === 0 ||
    typeof old[2] !== 'number' ||
    !Number.isFinite(old[2]) ||
    typeof old[3] !== 'boolean'
  )
    return { state: 'unknown', live: current };
  const [, dev, ino, birthtimeNs, symlink] = JSON.parse(current) as [
    string,
    string,
    string,
    string,
    boolean,
  ];
  const ns = BigInt(birthtimeNs);
  const remainder = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  const legacyMs = Number((ns - remainder) / 1_000_000_000n) * 1000 + Number(remainder) / 1e6;
  if (old[1] !== Number(ino) || old[2] !== legacyMs || old[3] !== symlink)
    return { state: 'different', live: current };
  if (old[0] !== Number(dev)) {
    if (
      !allowRebootDevDrift ||
      process.platform === 'win32' ||
      !Number.isSafeInteger(old[0]) ||
      !Number.isSafeInteger(old[1]) ||
      old[2] <= 0
    ) {
      return { state: 'different', live: current };
    }
    return { state: BigInt(old[1]) === BigInt(ino) ? 'same' : 'different', live: current };
  }
  if (!Number.isSafeInteger(old[0]) || !Number.isSafeInteger(old[1])) {
    return { state: 'unknown', live: current };
  }
  return {
    state: BigInt(old[0]) === BigInt(dev) &&
      BigInt(old[1]) === BigInt(ino) &&
      old[2] === legacyMs &&
      old[3] === symlink
      ? 'same'
      : 'different',
    live: current,
  };
}

export function compareFileIdentity(
  file: string,
  expected: string,
  follow = false,
  options?: { readonly allowRebootDevDrift?: boolean },
): 'same' | 'different' | 'missing' | 'unknown' {
  return inspectFileIdentity(file, expected, follow, options).state;
}

function journalDir(): string {
  return path.join(getUserDataDir(), 'skillhub', 'uninstall-cleanups');
}

function journalPath(token: string): string {
  if (!isSkillMutationToken(token)) throw new Error('Invalid uninstall receipt');
  return path.join(journalDir(), `${token}.json`);
}

function checkJournalStorage(file?: string): void {
  for (const dir of [path.dirname(journalDir()), journalDir()]) {
    const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Unexpected Skill uninstall journal directory');
  }
  if (!file) return;
  for (const candidate of [file, file + '.bak']) {
    const stat = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('Unexpected Skill uninstall journal file');
  }
}

export function writeUninstallCleanup(cleanup: UninstallCleanup): void {
  const file = journalPath(cleanup.token);
  if (cleanup.nativeTrash) checkJournalStorage(file);
  atomicWriteFileSync(file, JSON.stringify(cleanup), { durable: Boolean(cleanup.nativeTrash) });
}

export function readUninstallCleanup(token: string, repair = true): UninstallCleanup | null {
  const file = journalPath(token);
  if (!repair) checkJournalStorage(file);
  const raw = readAtomicFileSync(file, { repair });
  if (raw === null) return null;
  const value = JSON.parse(raw) as UninstallCleanup;
  if (
    (value.version !== 1 && value.version !== 2) ||
    (value.deferIgnore !== undefined && (value.version !== 2 || value.deferIgnore !== true)) ||
    (value.cancelledBeforeTrash !== undefined &&
      (value.version !== 2 || value.cancelledBeforeTrash !== true)) ||
    value.token !== token ||
    typeof value.ownerId !== 'string' ||
    !['prepared', 'pending-trash', 'removed', 'completed'].includes(value.phase) ||
    (value.phase === 'pending-trash' && !value.nativeTrash) ||
    (value.nativeTrash && (
      value.version !== 2 || value.linkOnly || value.resolved !== value.operationPath ||
      !/^[0-9A-Za-z_-]{1,64}$/.test(value.nativeTrash.document) ||
      !Number.isSafeInteger(value.nativeTrash.ownerGeneration) ||
      !Number.isSafeInteger(value.nativeTrash.holdGeneration) ||
      !Number.isSafeInteger(value.nativeTrash.expiresAt) ||
      typeof value.nativeTrash.parentIdentity !== 'string' ||
      typeof value.nativeTrash.hostInstance !== 'string' ||
      typeof value.nativeTrash.claimed !== 'boolean' ||
      (value.nativeTrash.lockNonce !== undefined && (!value.nativeTrash.claimed || !isSkillMutationToken(value.nativeTrash.lockNonce))) ||
      (value.nativeTrash.stageIdentity !== undefined && (typeof value.nativeTrash.stageIdentity !== 'string' || !value.nativeTrash.claimed)) ||
      (value.nativeTrash.project !== undefined && !path.isAbsolute(value.nativeTrash.project))
    )) ||
    !Array.isArray(value.lockNames) ||
    !value.lockNames.length ||
    value.lockNames.some((name) => typeof name !== 'string') ||
    ![
      value.resolved,
      value.operationPath,
      ...value.links.map((link) => link.path),
      ...(value.registryMatch ? [value.registryMatch.installPath] : []),
    ].every((file) => typeof file === 'string' && path.isAbsolute(file)) ||
    typeof value.sourceIdentity !== 'string' ||
    typeof value.operationIdentity !== 'string'
  ) {
    throw new Error('Invalid uninstall journal');
  }
  return value;
}

export function listUninstallCleanups({ repair = true } = {}): UninstallCleanup[] {
  if (!repair) checkJournalStorage();
  let files: string[];
  try { files = fs.readdirSync(journalDir()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return [...new Set(files.filter((file) => /\.json(?:\.bak)?$/.test(file))
    .map((file) => file.replace(/\.json(?:\.bak)?$/, '')))]
    .flatMap((token) => { const record = readUninstallCleanup(token, repair); return record ? [record] : []; });
}

export function deleteUninstallCleanup(token: string): void {
  for (const file of [`${journalPath(token)}.bak`, journalPath(token)]) {
    try { fs.unlinkSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
