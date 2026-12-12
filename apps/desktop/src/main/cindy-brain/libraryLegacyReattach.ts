import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isLibraryOwnerId, syncDirectory } from './libraryBinding.js';

interface DirectoryIdentity {
  dev: string;
  ino: string;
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
    return { dev: stat.dev.toString(), ino: stat.ino.toString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isIdentity(value: unknown, version: 1 | 2): boolean {
  if (!value || typeof value !== 'object') return false;
  const identity = value as { dev?: unknown; ino?: unknown };
  const isPart = (part: unknown): boolean => version === 2
    ? typeof part === 'string' && /^(0|-?[1-9][0-9]*)$/.test(part)
    : typeof part === 'number' && Number.isInteger(part);
  return isPart(identity.dev) && isPart(identity.ino);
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

export async function readLegacyLibraryReattachJournal(
  file: string,
): Promise<LegacyLibraryReattachJournal | null> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isLegacyLibraryReattachJournal(parsed)) throw new Error('library reattach journal is invalid');
  return parsed;
}

async function writeJournal(file: string, journal: LegacyLibraryReattachJournal): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(journal), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(temporary, file);
  await syncDirectory(path.dirname(file));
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
  await writeJournal(deps.journalFile(), journal);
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
  const current = await directoryIdentity(dir);
  if (current === null) return;
  if ((typeof identity.dev === 'number' && !Number.isSafeInteger(identity.dev)) ||
      (typeof identity.ino === 'number' && !Number.isSafeInteger(identity.ino))) {
    throw new Error('library reattach directory identity has lost precision');
  }
  if (!isDeepStrictEqual(current, { dev: String(identity.dev), ino: String(identity.ino) })) return;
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
  const assertCurrent = () => deps.assertCurrent();
  const journalFile = deps.journalFile();
  const trash = path.join(deps.trashRoot(), journal.trashName);
  const identities = journal.version === 1 ? journal.precise ?? journal : journal;
  deps.assertCurrent();
  await trashIfSame(deps.defaultRoot(toId), identities.newLibrary, trash, assertCurrent);
  deps.assertCurrent();
  await trashIfSame(deps.stagingRoot(toId), identities.newStaging, `${trash}-staging`, assertCurrent);
  deps.assertCurrent();
  if (journal.oldLocation === 'custom') {
    await deps.relocateCustomBinding(fromId, toId);
  } else {
    await moveIfFree(deps.defaultRoot(fromId), deps.defaultRoot(toId), assertCurrent);
  }
  deps.assertCurrent();
  await moveIfFree(deps.stagingRoot(fromId), deps.stagingRoot(toId), assertCurrent);
  deps.assertCurrent();
  const root = journal.oldLocation === 'custom' ? await deps.customRoot(toId) : deps.defaultRoot(toId);
  deps.assertCurrent();
  if (root === null) throw new Error('reattached custom library root is unavailable');
  await deps.relocateMeta(root, fromId, toId);
  deps.assertCurrent();
  await deps.relocateStaging(deps.stagingRoot(toId), fromId, toId);
  deps.assertCurrent();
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
  deps.assertCurrent();
  await fs.promises.rm(journalFile, { force: true });
  await sync(path.dirname(journalFile));
}

export async function relocateOrAdoptLibraryMeta(
  root: string,
  fromId: string,
  toId: string,
  relocate: (root: string, fromId: string, toId: string) => Promise<void>,
  now = Date.now(),
): Promise<void> {
  const hostDir = path.join(root, '.cindy-library');
  const metaFile = path.join(hostDir, 'meta.json');
  const hasMeta = await fs.promises.lstat(metaFile, { bigint: true }).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (await directoryIdentity(root) === null || hasMeta) {
    await relocate(root, fromId, toId);
    return;
  }
  await fs.promises.mkdir(hostDir, { recursive: true });
  const temporary = `${metaFile}.${randomUUID()}.tmp`;
  const handle = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ version: 1, ghostId: toId, createdAt: now }), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(temporary, metaFile);
  await syncDirectory(hostDir);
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
