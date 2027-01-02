import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { isLibraryExtraDirSlot, libraryExtraDirSlot, libraryRootFromSlot } from '../maker-ipc/extraDirsValidator.js';
import {
  isRealPathWithinRoot,
  readBoundedFileNoFollowSyncWithStat,
  readBoundedFileNoFollowWithStat,
} from '../utils/readBoundedFile.js';
import { samePersistedIdentity } from '../restartStableIdentityCore.js';

export const LIBRARY_GRANT_REVOCATIONS_FILE = 'library-grant-revocations.json';
export const LIBRARY_GRANT_REVOCATIONS_VERSION = 1;

const MAX_REVOCATION_BYTES = 2 * 1024 * 1024;
const MAX_BINDING_BYTES = 8 * 1024 * 1024;
const MAX_REVOCATION_ENTRIES = 2048;
const FORBIDDEN_PATH_CHARS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

export interface PendingLibraryGrantRevocationBefore {
  readonly bindingGeneration: number | null;
  readonly bindingRealPath: string | null;
  readonly rootPhysicalId: string | null;
}

export interface PendingLibraryGrantRevocation {
  readonly id: string;
  readonly ghostId: string;
  readonly ownerId: string;
  readonly root: string;
  readonly recordedAt: number;
  readonly expectedBefore: PendingLibraryGrantRevocationBefore;
  readonly committed?: boolean;
}

export interface LibraryGrantRevocationsFileData {
  readonly version: 1;
  readonly entries: readonly PendingLibraryGrantRevocation[];
}

export interface BindingRevocationSnapshot {
  readonly generation?: unknown;
  readonly realPathAtGrant?: unknown;
}

export type LibraryGrantRevocationsReadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly data: LibraryGrantRevocationsFileData }
  | { readonly kind: 'corrupt' };

export type EffectiveRevokedLibrarySlotsResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'slots'; readonly slots: ReadonlySet<string> }
  | { readonly kind: 'fail-closed' };

export type VerifiedRevokedLibrarySlotsResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'slots'; readonly slots: ReadonlySet<string> }
  | { readonly kind: 'unverified' };

export function libraryGrantRevocationsPath(ownerBaseDir: string): string {
  return path.join(ownerBaseDir, LIBRARY_GRANT_REVOCATIONS_FILE);
}

function isSafeAbsolutePath(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 4096
    && path.isAbsolute(value)
    && !FORBIDDEN_PATH_CHARS.test(value);
}

export function readPhysicalDirectoryId(dir: string): string | null {
  try {
    const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory() || stat.ino === 0n) return 'non-directory';
    return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
  } catch {
    return 'unreadable';
  }
}

function isValidExpectedBefore(value: unknown): value is PendingLibraryGrantRevocationBefore {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const validGen = candidate.bindingGeneration === null
    || (typeof candidate.bindingGeneration === 'number' && Number.isSafeInteger(candidate.bindingGeneration) && candidate.bindingGeneration >= 0);
  const validRealPath = candidate.bindingRealPath === null || isSafeAbsolutePath(candidate.bindingRealPath);
  const validPhys = candidate.rootPhysicalId === null
    || (typeof candidate.rootPhysicalId === 'string' && candidate.rootPhysicalId.length > 0 && candidate.rootPhysicalId.length <= 256);
  return validGen && validRealPath && validPhys;
}

function isValidRevocationEntry(value: unknown): value is PendingLibraryGrantRevocation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.id === 'string'
    && entry.id.length > 0
    && entry.id.length <= 128
    && typeof entry.ghostId === 'string'
    && isPluginInstanceKey(entry.ghostId)
    && typeof entry.ownerId === 'string'
    && entry.ownerId.length > 0
    && entry.ownerId.length <= 256
    && isSafeAbsolutePath(entry.root)
    && typeof entry.recordedAt === 'number'
    && Number.isFinite(entry.recordedAt)
    && isValidExpectedBefore(entry.expectedBefore)
    && (entry.committed === undefined || typeof entry.committed === 'boolean');
}

export function parseLibraryGrantRevocations(raw: unknown): LibraryGrantRevocationsFileData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== LIBRARY_GRANT_REVOCATIONS_VERSION) return null;
  if (!Array.isArray(record.entries) || record.entries.length > MAX_REVOCATION_ENTRIES) return null;
  if (!record.entries.every(isValidRevocationEntry)) return null;
  return {
    version: LIBRARY_GRANT_REVOCATIONS_VERSION,
    entries: record.entries,
  };
}

export function sameExpectedPhysicalDirectoryId(
  live: string | null,
  expected: string | null,
): boolean {
  if (live === expected) return true;
  if (!live || !expected) return false;
  return samePersistedIdentity(live, expected, {
    separator: '/',
    expectedParts: 3,
    requirePositiveBirthtimeIndex: 2,
  });
}

export function isPendingLibraryGrantRevocationEffective(
  entry: PendingLibraryGrantRevocation,
  bindings: Readonly<Record<string, BindingRevocationSnapshot | undefined>>,
  readPhys: (dir: string) => string | null = readPhysicalDirectoryId,
): boolean {
  if (entry.committed === true) return true;
  const current = Object.hasOwn(bindings, entry.ghostId) ? bindings[entry.ghostId] : null;
  const currentGen = current && typeof current.generation === 'number' && Number.isSafeInteger(current.generation)
    ? current.generation
    : null;
  const currentRealPath = current && typeof current.realPathAtGrant === 'string'
    ? current.realPathAtGrant
    : null;
  if (currentGen !== entry.expectedBefore.bindingGeneration || currentRealPath !== entry.expectedBefore.bindingRealPath) {
    return true;
  }
  return !sameExpectedPhysicalDirectoryId(readPhys(entry.root), entry.expectedBefore.rootPhysicalId);
}

function verifyOwnerBaseContainmentSync(
  ownerBaseDir: string,
  containWithinRoot?: string,
): { readonly ok: true; readonly realBase: string; readonly exists: boolean } | { readonly ok: false } {
  if (containWithinRoot !== undefined) {
    let realRoot: string;
    try {
      realRoot = realpathSync.native(containWithinRoot);
    } catch {
      return { ok: false };
    }
    const rel = path.relative(path.resolve(containWithinRoot), path.resolve(ownerBaseDir));
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { ok: false };
    }
    const parts = rel === '' || rel === '.' ? [] : rel.split(path.sep);
    let cursor = realRoot;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
      } catch {
        return { ok: false };
      }
      if (!stat) return { ok: true, realBase: realRoot, exists: false };
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false };
    }
    try {
      const realBase = realpathSync.native(cursor);
      if (!isRealPathWithinRoot(realBase, realRoot)) return { ok: false };
      return { ok: true, realBase, exists: true };
    } catch {
      return { ok: false };
    }
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(ownerBaseDir, { bigint: true, throwIfNoEntry: false });
  } catch {
    return { ok: false };
  }
  if (!stat) return { ok: true, realBase: ownerBaseDir, exists: false };
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false };
  try {
    return { ok: true, realBase: realpathSync.native(ownerBaseDir), exists: true };
  } catch {
    return { ok: false };
  }
}

export function revokedLibrarySlots(entries: readonly { readonly root: string }[]): Set<string> {
  const slots = new Set<string>();
  for (const entry of entries) {
    slots.add(libraryExtraDirSlot(entry.root));
    try {
      const real = realpathSync.native(entry.root);
      if (real !== entry.root) slots.add(libraryExtraDirSlot(real));
    } catch {
    }
  }
  return slots;
}

export function isLibrarySlotRevoked(dir: string, revokedSlots: ReadonlySet<string>): boolean {
  if (!isLibraryExtraDirSlot(dir)) return false;
  if (revokedSlots.has(dir)) return true;
  try {
    const real = realpathSync.native(libraryRootFromSlot(dir));
    return revokedSlots.has(libraryExtraDirSlot(real));
  } catch {
    return false;
  }
}

async function readBoundedJsonWithRetry(
  filePath: string,
  realBase: string,
  maxBytes: number,
): Promise<{ kind: 'missing' } | { kind: 'ok'; value: unknown } | { kind: 'corrupt' }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const read = await readBoundedFileNoFollowWithStat(filePath, maxBytes, {
        rejectHardLinks: true,
        verifyContentStability: true,
        nonBlocking: true,
        containWithin: realBase,
      });
      if (!read) return { kind: 'corrupt' };
      return { kind: 'ok', value: JSON.parse(read.bytes.toString('utf8')) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return { kind: 'missing' };
      if ((code === 'FILE_CONTENT_CHANGED' || code === 'EIO') && attempt === 0) continue;
      return { kind: 'corrupt' };
    }
  }
  return { kind: 'corrupt' };
}

function readBoundedJsonSyncWithRetry(
  filePath: string,
  realBase: string,
  maxBytes: number,
): { kind: 'missing' } | { kind: 'ok'; value: unknown } | { kind: 'corrupt' } {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const read = readBoundedFileNoFollowSyncWithStat(filePath, maxBytes, {
        containWithin: realBase,
      });
      if (!read || read.stat.nlink !== 1n) return { kind: 'corrupt' };
      return { kind: 'ok', value: JSON.parse(read.bytes.toString('utf8')) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return { kind: 'missing' };
      if ((code === 'FILE_CONTENT_CHANGED' || code === 'EIO') && attempt === 0) continue;
      return { kind: 'corrupt' };
    }
  }
  return { kind: 'corrupt' };
}

function parseBindingMapValue(
  value: unknown,
): { readonly ok: true; readonly bindings: Record<string, BindingRevocationSnapshot> } | { readonly ok: false } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || !data.bindings || typeof data.bindings !== 'object' || Array.isArray(data.bindings)) {
    return { ok: false };
  }
  return { ok: true, bindings: data.bindings as Record<string, BindingRevocationSnapshot> };
}

export async function readLibraryGrantRevocationsFile(
  ownerBaseDir: string,
  ownerId: string,
  containWithinRoot?: string,
): Promise<LibraryGrantRevocationsReadResult> {
  const containment = verifyOwnerBaseContainmentSync(ownerBaseDir, containWithinRoot);
  if (!containment.ok) return { kind: 'corrupt' };
  if (!containment.exists) return { kind: 'missing' };
  const read = await readBoundedJsonWithRetry(
    libraryGrantRevocationsPath(containment.realBase),
    containment.realBase,
    MAX_REVOCATION_BYTES,
  );
  if (read.kind !== 'ok') return read;
  const parsed = parseLibraryGrantRevocations(read.value);
  if (!parsed || parsed.entries.some(entry => entry.ownerId !== ownerId)) {
    return { kind: 'corrupt' };
  }
  return { kind: 'ok', data: parsed };
}

export function readLibraryGrantRevocationsFileSync(
  ownerBaseDir: string,
  ownerId: string,
  containWithinRoot?: string,
): LibraryGrantRevocationsReadResult {
  const containment = verifyOwnerBaseContainmentSync(ownerBaseDir, containWithinRoot);
  if (!containment.ok) return { kind: 'corrupt' };
  if (!containment.exists) return { kind: 'missing' };
  const read = readBoundedJsonSyncWithRetry(
    libraryGrantRevocationsPath(containment.realBase),
    containment.realBase,
    MAX_REVOCATION_BYTES,
  );
  if (read.kind !== 'ok') return read;
  const parsed = parseLibraryGrantRevocations(read.value);
  if (!parsed || parsed.entries.some(entry => entry.ownerId !== ownerId)) {
    return { kind: 'corrupt' };
  }
  return { kind: 'ok', data: parsed };
}

export async function readLibraryBindingMapForRevocations(
  ownerBaseDir: string,
  containWithinRoot?: string,
): Promise<{ readonly ok: true; readonly bindings: Record<string, BindingRevocationSnapshot> } | { readonly ok: false }> {
  const containment = verifyOwnerBaseContainmentSync(ownerBaseDir, containWithinRoot);
  if (!containment.ok) return { ok: false };
  if (!containment.exists) return { ok: true, bindings: {} };
  const read = await readBoundedJsonWithRetry(
    path.join(containment.realBase, 'libraries-binding.json'),
    containment.realBase,
    MAX_BINDING_BYTES,
  );
  if (read.kind === 'missing') return { ok: true, bindings: {} };
  if (read.kind !== 'ok') return { ok: false };
  return parseBindingMapValue(read.value);
}

export function readLibraryBindingMapForRevocationsSync(
  ownerBaseDir: string,
  containWithinRoot?: string,
): { readonly ok: true; readonly bindings: Record<string, BindingRevocationSnapshot> } | { readonly ok: false } {
  const containment = verifyOwnerBaseContainmentSync(ownerBaseDir, containWithinRoot);
  if (!containment.ok) return { ok: false };
  if (!containment.exists) return { ok: true, bindings: {} };
  const read = readBoundedJsonSyncWithRetry(
    path.join(containment.realBase, 'libraries-binding.json'),
    containment.realBase,
    MAX_BINDING_BYTES,
  );
  if (read.kind === 'missing') return { ok: true, bindings: {} };
  if (read.kind !== 'ok') return { ok: false };
  return parseBindingMapValue(read.value);
}

export async function readEffectiveRevokedLibrarySlots(
  ownerBaseDir: string,
  ownerId: string,
  containWithinRoot?: string,
): Promise<EffectiveRevokedLibrarySlotsResult> {
  const revocations = await readLibraryGrantRevocationsFile(ownerBaseDir, ownerId, containWithinRoot);
  if (revocations.kind === 'missing') return { kind: 'none' };
  if (revocations.kind === 'corrupt') return { kind: 'fail-closed' };
  if (revocations.data.entries.length === 0) return { kind: 'none' };
  const bindingMap = await readLibraryBindingMapForRevocations(ownerBaseDir, containWithinRoot);
  const effectiveEntries: PendingLibraryGrantRevocation[] = [];
  for (const entry of revocations.data.entries) {
    if (!bindingMap.ok || isPendingLibraryGrantRevocationEffective(entry, bindingMap.bindings)) {
      effectiveEntries.push(entry);
    }
  }
  return effectiveEntries.length > 0 ? { kind: 'slots', slots: revokedLibrarySlots(effectiveEntries) } : { kind: 'none' };
}

export function readVerifiedRevokedLibrarySlotsSync(
  ownerBaseDir: string,
  ownerId: string,
  containWithinRoot?: string,
): VerifiedRevokedLibrarySlotsResult {
  const containment = verifyOwnerBaseContainmentSync(ownerBaseDir, containWithinRoot);
  if (!containment.ok) return { kind: 'unverified' };
  if (!containment.exists) return { kind: 'none' };
  const revocations = readLibraryGrantRevocationsFileSync(containment.realBase, ownerId, containment.realBase);
  if (revocations.kind === 'missing') return { kind: 'none' };
  if (revocations.kind === 'corrupt') return { kind: 'unverified' };
  if (revocations.data.entries.length === 0) return { kind: 'none' };
  const bindingMap = readLibraryBindingMapForRevocationsSync(containment.realBase, containment.realBase);
  if (!bindingMap.ok) return { kind: 'unverified' };
  const effectiveEntries: PendingLibraryGrantRevocation[] = [];
  for (const entry of revocations.data.entries) {
    if (entry.committed === true) {
      effectiveEntries.push(entry);
      continue;
    }
    const current = Object.hasOwn(bindingMap.bindings, entry.ghostId) ? bindingMap.bindings[entry.ghostId] : null;
    const currentGen = current && typeof current.generation === 'number' && Number.isSafeInteger(current.generation)
      ? current.generation
      : null;
    const currentRealPath = current && typeof current.realPathAtGrant === 'string'
      ? current.realPathAtGrant
      : null;
    if (currentGen !== entry.expectedBefore.bindingGeneration || currentRealPath !== entry.expectedBefore.bindingRealPath) {
      effectiveEntries.push(entry);
      continue;
    }
    const phys = readPhysicalDirectoryId(entry.root);
    if (phys === 'unreadable') return { kind: 'unverified' };
    if (!sameExpectedPhysicalDirectoryId(phys, entry.expectedBefore.rootPhysicalId)) {
      effectiveEntries.push(entry);
    }
  }
  return effectiveEntries.length > 0 ? { kind: 'slots', slots: revokedLibrarySlots(effectiveEntries) } : { kind: 'none' };
}

export async function filterPendingRevokedLibrarySlotsForOwner(
  dirs: readonly string[],
  ownerBaseDir: string,
  ownerId: string,
  containWithinRoot?: string,
): Promise<string[]> {
  if (!dirs.some(isLibraryExtraDirSlot)) return [...dirs];
  const effective = await readEffectiveRevokedLibrarySlots(ownerBaseDir, ownerId, containWithinRoot);
  if (effective.kind === 'none') return [...dirs];
  if (effective.kind === 'fail-closed') {
    return dirs.filter(dir => !isLibraryExtraDirSlot(dir));
  }
  return dirs.filter(dir => !isLibrarySlotRevoked(dir, effective.slots));
}
