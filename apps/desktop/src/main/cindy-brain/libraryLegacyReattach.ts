import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertLibraryFileVersion,
  isLibraryOwnerId,
  libraryFileStamp,
  publishLibraryFile,
  readLiveDirectoryAuthorization,
  syncDirectory,
} from './libraryBinding.js';
import { samePersistedDirectoryAuthorization } from '../restartStableIdentityCore.js';

interface DirectoryIdentity {
  dev: string;
  ino: string;
  birthtimeNs?: string;
}

interface LegacyDirectoryIdentity {
  dev: number;
  ino: number;
}

interface PreciseDirectoryIdentities {
  newLibrary: DirectoryIdentity | null;
  newStaging: DirectoryIdentity | null;
}

interface ReattachJournalFields {
  fromId: string;
  toId: string;
  oldLocation: 'default' | 'custom';
  trashName: string;
}

export type LegacyLibraryReattachJournal = ReattachJournalFields & (
  | {
    version: 1;
    newLibrary: LegacyDirectoryIdentity | null;
    newStaging: LegacyDirectoryIdentity | null;
    precise?: PreciseDirectoryIdentities;
  }
  | ({ version: 2 } & PreciseDirectoryIdentities)
);

export interface LegacyLibraryReattachDeps {
  journalFile(): string;
  defaultRoot(id: string): string;
  stagingRoot(id: string): string;
  trashRoot(): string;
  relocateCustomBinding(fromId: string, toId: string): Promise<void>;
  assertCustomBindingRelocatable(fromId: string, toId: string): Promise<void>;
  customRoot(id: string): Promise<string | null>;
  relocateMeta(root: string, fromId: string, toId: string): Promise<void>;
  relocateStaging(root: string, fromId: string, toId: string): Promise<void>;
  assertCurrent(): void;
  syncDirectory?(dir: string): Promise<void>;
}

async function syncDirectoryIfPresent(dir: string): Promise<void> {
  try {
    await syncDirectory(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function directoryIdentity(dir: string): Promise<DirectoryIdentity | null> {
  try {
    const stat = await fs.promises.lstat(dir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`not a real directory: ${dir}`);
    return { dev: stat.dev.toString(), ino: stat.ino.toString(), birthtimeNs: stat.birthtimeNs.toString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isIdentity(value: unknown, version: 1 | 2): boolean {
  if (!value || typeof value !== 'object') return false;
  const identity = value as { dev?: unknown; ino?: unknown; birthtimeNs?: unknown };
  const isPart = (part: unknown): boolean => version === 2
    ? typeof part === 'string' && /^(0|-?[1-9][0-9]*)$/.test(part)
    : typeof part === 'number' && Number.isInteger(part);
  if (!isPart(identity.dev) || !isPart(identity.ino)) return false;
  if (version === 2 && identity.birthtimeNs !== undefined) {
    return typeof identity.birthtimeNs === 'string' && /^(0|[1-9][0-9]*)$/.test(identity.birthtimeNs);
  }
  return true;
}

export function isLegacyLibraryReattachJournal(value: unknown): value is LegacyLibraryReattachJournal {
  if (!value || typeof value !== 'object') return false;
  const journal = value as Partial<LegacyLibraryReattachJournal>;
  return (journal.version === 1 || journal.version === 2) &&
    isLibraryOwnerId(journal.fromId) && isLibraryOwnerId(journal.toId) &&
    journal.fromId !== journal.toId &&
    (journal.oldLocation === 'default' || journal.oldLocation === 'custom') &&
    (journal.newLibrary === null || isIdentity(journal.newLibrary, journal.version)) &&
    (journal.newStaging === null || isIdentity(journal.newStaging, journal.version)) &&
    (journal.version !== 1 || journal.precise === undefined || (
      journal.newLibrary === null && journal.newStaging === null &&
      journal.precise !== null && typeof journal.precise === 'object' &&
      (journal.precise.newLibrary === null || isIdentity(journal.precise.newLibrary, 2)) &&
      (journal.precise.newStaging === null || isIdentity(journal.precise.newStaging, 2))
    )) &&
    typeof journal.trashName === 'string' && /^[A-Za-z0-9_.-]+$/.test(journal.trashName) &&
    journal.trashName !== '.' && journal.trashName !== '..';
}

const journals = new WeakMap<LegacyLibraryReattachJournal, string>();

export async function readLegacyLibraryReattachJournal(
  file: string,
): Promise<LegacyLibraryReattachJournal | null> {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) throw new Error('library reattach journal is invalid');
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isLegacyLibraryReattachJournal(parsed)) throw new Error('library reattach journal is invalid');
  journals.set(parsed, libraryFileStamp(stat, raw));
  return parsed;
}

export type GuardedReattachDeps = LegacyLibraryReattachDeps & { assertPublication?: () => void };

async function writeJournal(file: string, journal: LegacyLibraryReattachJournal, deps: GuardedReattachDeps): Promise<void> {
  const check = () => deps.assertPublication?.();
  check();
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  journals.set(journal, await publishLibraryFile(file, JSON.stringify(journal), check, undefined, null));
}

async function assertCustomLibraryRelocatable(root: string | null): Promise<void> {
  if (root === null) throw new Error('old custom library root is unavailable');
  for (const dir of [path.dirname(root), root]) {
    const stat = await fs.promises.lstat(dir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) {
      throw new Error('old custom library cannot be moved on this volume');
    }
  }
}

export async function startLegacyLibraryReattach(
  input: { fromId: string; toId: string; oldLocation: 'default' | 'custom'; now: number },
  deps: LegacyLibraryReattachDeps,
): Promise<void> {
  if (await readLegacyLibraryReattachJournal(deps.journalFile())) {
    throw new Error('another library reattach is unfinished');
  }
  deps.assertCurrent();
  if (input.oldLocation === 'custom') {
    await assertCustomLibraryRelocatable(await deps.customRoot(input.fromId));
    await deps.assertCustomBindingRelocatable(input.fromId, input.toId);
  }
  deps.assertCurrent();
  const journal: LegacyLibraryReattachJournal = {
    version: 1,
    fromId: input.fromId,
    toId: input.toId,
    oldLocation: input.oldLocation,
    newLibrary: null,
    newStaging: null,
    precise: {
      newLibrary: await directoryIdentity(deps.defaultRoot(input.toId)),
      newStaging: await directoryIdentity(deps.stagingRoot(input.toId)),
    },
    trashName: `${input.toId}-${input.now}-replaced`,
  };
  deps.assertCurrent();
  await writeJournal(deps.journalFile(), journal, deps);
  await finishLegacyLibraryReattach(journal, deps);
}

async function trashIfSame(
  dir: string,
  identity: DirectoryIdentity | LegacyDirectoryIdentity | null,
  target: string,
  assertCurrent: () => void,
): Promise<void> {
  if (identity === null) return;
  if (await directoryIdentity(target) !== null) return;
  let current: Awaited<ReturnType<typeof readLiveDirectoryAuthorization>>;
  try {
    current = await readLiveDirectoryAuthorization(dir);
  } catch (error) {
    const stat = await fs.promises.lstat(dir, { bigint: true }).catch(() => null);
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`not a real directory: ${dir}`);
    throw error;
  }
  if (current === null) return;
  if ((typeof identity.dev === 'number' && !Number.isSafeInteger(identity.dev)) ||
      (typeof identity.ino === 'number' && !Number.isSafeInteger(identity.ino))) {
    throw new Error('library reattach directory identity has lost precision');
  }
  const birthtimeNs = 'birthtimeNs' in identity ? identity.birthtimeNs : undefined;
  const matches = samePersistedDirectoryAuthorization(current, {
    dev: identity.dev,
    ino: identity.ino,
    ...(birthtimeNs !== undefined ? { birthtimeNs } : {}),
  });
  if (!matches) return;
  assertCurrent();
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  assertCurrent();
  await fs.promises.rename(dir, target);
}

async function moveIfFree(fromDir: string, toDir: string, assertCurrent: () => void): Promise<void> {
  if (await directoryIdentity(fromDir) === null) return;
  if (await directoryIdentity(toDir) !== null) {
    throw new Error(`library reattach destination already exists: ${toDir}`);
  }
  assertCurrent();
  await fs.promises.rename(fromDir, toDir);
}

export async function finishLegacyLibraryReattach(
  journal: LegacyLibraryReattachJournal,
  deps: LegacyLibraryReattachDeps,
): Promise<void> {
  const { fromId, toId } = journal;
  const journalFile = deps.journalFile();
  const original = journals.get(journal);
  const existing = original ? undefined : await readLegacyLibraryReattachJournal(journalFile);
  if (existing && !isDeepStrictEqual(existing, journal)) {
    if (existing.version !== 1 || !existing.precise || 'precise' in journal || !isDeepStrictEqual({ ...journal, precise: existing.precise }, existing))
      throw new Error('Reattach journal changed');
  }
  const stamp = existing ? journals.get(existing) : original;
  const assertCurrent = () => {
    deps.assertCurrent();
    if (stamp) assertLibraryFileVersion(journalFile, stamp);
  };
  const trash = path.join(deps.trashRoot(), journal.trashName);
  const identities = journal.version === 1 ? journal.precise ?? journal : journal;
  assertCurrent();
  await trashIfSame(deps.defaultRoot(toId), identities.newLibrary, trash, assertCurrent);
  assertCurrent();
  await trashIfSame(deps.stagingRoot(toId), identities.newStaging, `${trash}-staging`, assertCurrent);
  assertCurrent();
  if (journal.oldLocation === 'custom') {
    await deps.relocateCustomBinding(fromId, toId);
  } else {
    await moveIfFree(deps.defaultRoot(fromId), deps.defaultRoot(toId), assertCurrent);
  }
  assertCurrent();
  await moveIfFree(deps.stagingRoot(fromId), deps.stagingRoot(toId), assertCurrent);
  assertCurrent();
  const root = journal.oldLocation === 'custom' ? await deps.customRoot(toId) : deps.defaultRoot(toId);
  assertCurrent();
  if (root === null) throw new Error('reattached custom library root is unavailable');
  await deps.relocateMeta(root, fromId, toId);
  assertCurrent();
  await deps.relocateStaging(deps.stagingRoot(toId), fromId, toId);
  assertCurrent();
  const sync = deps.syncDirectory ?? syncDirectoryIfPresent;
  for (const dir of new Set([
    deps.trashRoot(),
    path.dirname(deps.defaultRoot(toId)),
    path.dirname(deps.stagingRoot(toId)),
    path.join(root, '.cindy-library'),
    path.join(deps.stagingRoot(toId), '.cindy-library'),
  ])) {
    await sync(dir);
  }
  assertCurrent();
  if (stamp) fs.unlinkSync(journalFile);
  await sync(path.dirname(journalFile));
}

export async function relocateOrAdoptLibraryMeta(
  root: string,
  fromId: string,
  toId: string,
  relocate: (root: string, fromId: string, toId: string) => Promise<void>,
  now = Date.now(),
  assertCurrent: () => void = () => {},
): Promise<void> {
  const hostDir = path.join(root, '.cindy-library');
  const metaFile = path.join(hostDir, 'meta.json');
  const original = await directoryIdentity(hostDir);
  const hasMeta = await fs.promises.lstat(metaFile, { bigint: true }).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (hasMeta && !original) throw new Error('Library metadata appeared during adoption');
  if (await directoryIdentity(root) === null || hasMeta) {
    await relocate(root, fromId, toId);
    return;
  }
  assertCurrent();
  if (!original) await fs.promises.mkdir(hostDir);
  const identity = original ?? await directoryIdentity(hostDir);
  const check = () => {
    assertCurrent();
    const dir = fs.lstatSync(hostDir, { bigint: true });
    if (!identity || !dir.isDirectory() || !dir.ino || dir.ino.toString() !== identity.ino || dir.dev.toString() !== identity.dev)
      throw new Error('Library metadata directory changed');
  };
  check();
  if (fs.lstatSync(metaFile, { bigint: true, throwIfNoEntry: false })) throw new Error('Library metadata already exists');
  await publishLibraryFile(metaFile, JSON.stringify({ version: 1, ghostId: toId, createdAt: now }), check, undefined, null);
}

export interface PluginHoldForLibrarySwapDeps {
  stopRuntime(): Promise<{ browser: boolean; node: boolean }>;
  notifyPanels(phase: 'start' | 'done'): void;
  closePages(): Promise<void>;
  holdLibraries(on: boolean): void;
  disposeLibraries(): Promise<void>;
  clearPartitionStorage(): Promise<void>;
  restartRuntime(running: { browser: boolean; node: boolean }): void;
  warn(message: string, error: unknown): void;
}

export class LibrarySwapNeedsRestartError extends Error {
  constructor(cause: unknown) {
    super('plugin cache could not be cleared after the library swap', { cause });
  }
}

async function clearStalePluginState(deps: PluginHoldForLibrarySwapDeps): Promise<unknown> {
  let failure: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await deps.closePages();
      await deps.clearPartitionStorage();
      return null;
    } catch (error) {
      failure = error;
      deps.warn('plugin partition storage clear failed after library swap', error);
    }
  }
  return failure ?? new Error('plugin cache clear failed');
}

export async function withPluginHeldForLibrarySwap<T>(
  deps: PluginHoldForLibrarySwapDeps,
  run: () => Promise<T>,
): Promise<T> {
  const running = await deps.stopRuntime();
  deps.notifyPanels('start');
  deps.holdLibraries(true);
  let result: T;
  try {
    await deps.closePages();
    await deps.disposeLibraries();
    result = await run();
  } catch (error) {
    const failure = await clearStalePluginState(deps);
    if (failure !== null) throw new LibrarySwapNeedsRestartError(failure);
    release(deps, running);
    throw error;
  }
  const failure = await clearStalePluginState(deps);
  if (failure !== null) throw new LibrarySwapNeedsRestartError(failure);
  release(deps, running);
  return result;
}

function release(deps: PluginHoldForLibrarySwapDeps, running: { browser: boolean; node: boolean }): void {
  deps.holdLibraries(false);
  deps.restartRuntime(running);
  deps.notifyPanels('done');
}
