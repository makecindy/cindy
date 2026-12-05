import fs from 'node:fs';
import path from 'node:path';
import { getUserDataDir } from '../userDataPath';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import type { StoredInstall } from './registry/types';
import type { SkillActivationSnapshot } from './activationPreferences';
import { isSkillMutationToken } from './sharedMutationLease';

/** A durable operation receipt, never a Renderer-provided path or authorization. */
export interface UninstallCleanup {
  version: 1 | 2;
  token: string;
  ownerId: string;
  phase: 'prepared' | 'removed' | 'completed';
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
  /** New receipts commit the opt-out only after a durable removed outcome. */
  deferIgnore?: true;
  /** Known no-trash outcome: retry only this operation's preference rollback. */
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

/** Unknown legacy precision is not evidence that an entry was replaced or removed. */
export function compareFileIdentity(
  file: string,
  expected: string,
  follow = false,
): 'same' | 'different' | 'missing' | 'unknown' {
  const current = fileIdentity(file, follow);
  if (current === null) return 'missing';
  let old: unknown;
  try {
    old = JSON.parse(expected);
  } catch {
    return 'unknown';
  }
  if (!Array.isArray(old)) return 'unknown';
  if (
    old.length === 5 &&
    old[0] === 'bigint-v1' &&
    old.slice(1, 4).every((item) => typeof item === 'string' && /^(?:0|-?[1-9]\d*)$/.test(item)) &&
    old[2] !== '0' &&
    typeof old[4] === 'boolean'
  )
    return current === expected ? 'same' : 'different';
  if (
    old.length !== 4 ||
    !Number.isInteger(old[0]) ||
    !Number.isInteger(old[1]) ||
    old[1] === 0 ||
    typeof old[2] !== 'number' ||
    !Number.isFinite(old[2]) ||
    typeof old[3] !== 'boolean'
  )
    return 'unknown';
  const [, dev, ino, birthtimeNs, symlink] = JSON.parse(current) as [
    string,
    string,
    string,
    string,
    boolean,
  ];
  // Node's Number Stats uses seconds * 1000 + nanoseconds / 1e6, not the
  // truncated BigInt birthtimeMs, nor Number(birthtimeNs) / 1e6 (double rounding).
  const ns = BigInt(birthtimeNs);
  const remainder = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  const legacyMs = Number((ns - remainder) / 1_000_000_000n) * 1000 + Number(remainder) / 1e6;
  // Equal rounded IDs do not prove sameness, but unequal legacy projections
  // still disprove it. Check all retained evidence before keeping a barrier.
  if (old[0] !== Number(dev) || old[1] !== Number(ino) || old[2] !== legacyMs || old[3] !== symlink)
    return 'different';
  if (!Number.isSafeInteger(old[0]) || !Number.isSafeInteger(old[1])) return 'unknown';
  return BigInt(old[0]) === BigInt(dev) &&
    BigInt(old[1]) === BigInt(ino) &&
    old[2] === legacyMs &&
    old[3] === symlink
    ? 'same'
    : 'different';
}

function journalDir(): string {
  return path.join(getUserDataDir(), 'skillhub', 'uninstall-cleanups');
}

function journalPath(token: string): string {
  if (!isSkillMutationToken(token)) throw new Error('Invalid uninstall receipt');
  return path.join(journalDir(), `${token}.json`);
}

export function writeUninstallCleanup(cleanup: UninstallCleanup): void {
  atomicWriteFileSync(journalPath(cleanup.token), JSON.stringify(cleanup));
}

export function readUninstallCleanup(token: string, repair = true): UninstallCleanup | null {
  const raw = readAtomicFileSync(journalPath(token), { repair });
  if (raw === null) return null;
  const value = JSON.parse(raw) as UninstallCleanup;
  if (
    (value.version !== 1 && value.version !== 2) ||
    (value.deferIgnore !== undefined && (value.version !== 2 || value.deferIgnore !== true)) ||
    (value.cancelledBeforeTrash !== undefined &&
      (value.version !== 2 || value.cancelledBeforeTrash !== true)) ||
    value.token !== token ||
    typeof value.ownerId !== 'string' ||
    !['prepared', 'removed', 'completed'].includes(value.phase) ||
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
  // Delete the backup first: a failed final unlink must not resurrect an older phase.
  for (const file of [`${journalPath(token)}.bak`, journalPath(token)]) {
    try { fs.unlinkSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
