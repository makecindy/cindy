import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { isArchiveInstanceKey } from '../../shared/pluginIdentity.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { assertLibraryMetaOwner, isLibraryBindingRecord, isLibraryOwnerId, relocateLibraryMetaOwner, syncDirectory,
  type LibraryBindingFileData } from './libraryBinding.js';
import {
  isVolumeRootDirectory,
  samePersistedDigest,
  samePersistedDirectoryAuthorization,
  type PersistedDirectoryAuthorization,
} from '../restartStableIdentityCore.js';
import { durableOwnerScopeKey } from './ghostOwnerScope.js';
import { holdBothLibrarySlots } from './libraryDrain.js';
import { sameLibraryFilesystemEntry } from './libraryFilesystemIdentity.js';
import { isLegacyLibraryReattachJournal, type LegacyLibraryReattachJournal } from './libraryLegacyReattach.js';
import { type LibraryOperationRequest, type LibraryOperationStore } from '../localDb/libraryOperationStore.js';
import { assertLibraryStagingRelocatable, detachLibraryStagingTmp, relocateLibraryStagingOwner, stagingRelocationEntryKind,
  type LibraryStagingTmpPlan } from './libraryStaging.js';
import { tryAcquirePluginStorageLock, type PluginStorageResources, type PluginStorageWriter } from './pluginStorageLock.js';

type Pending = NonNullable<LibraryBindingFileData['pendingRelocation']>;
type Endpoint = Parameters<typeof holdBothLibrarySlots>[1];
type Exact = { dev: string; ino: string; birthtimeNs?: string };
type Identity = { dev: bigint; ino: bigint; birthtimeNs?: bigint; isVolumeRoot?: boolean };
type Paths = {
  bindingFile: string; reattachFile: string;
  defaultRoot(id: string): string; stagingRoot(id: string): string; trashRoot: string;
};
type SourceEvidence = { owner: string; fromId: string; toId: string; operationId: string; bindingGeneration: number | null;
  library: Exact | null; staging: Exact | null };
type Reattach = { journal: LegacyLibraryReattachJournal; source?: SourceEvidence };

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error('Library recovery evidence is insufficient');
}

function hash(value: string | Buffer) { return createHash('sha256').update(value).digest('hex'); }

async function jsonSnapshot(file: string) {
  try {
    const read = await readBoundedFileNoFollowWithStat(file, 8 * 1024 * 1024,
      { rejectHardLinks: true, verifyContentStability: true, nonBlocking: true, containWithin: path.dirname(file) });
    requireEvidence(read?.stat.ino);
    const contentHash = hash(read.bytes);
    const stamp = [read.stat.dev, read.stat.ino, read.stat.birthtimeNs, contentHash].join(':');
    const anchor = process.platform !== 'win32' && read.stat.birthtimeNs > 0n
      ? ['v2', read.stat.ino, read.stat.birthtimeNs, contentHash].join(':')
      : stamp;
    return { value: JSON.parse(read.bytes.toString('utf8')), stamp, anchor };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function legacyIdentity(value: unknown): boolean {
  const identity = value as { dev?: unknown; ino?: unknown; birthtimeNs?: unknown } | null;
  return typeof identity?.dev === 'number' && typeof identity.ino === 'number' &&
    (identity.birthtimeNs === undefined || (typeof identity.birthtimeNs === 'string' && /^(0|[1-9]\d*)$/.test(identity.birthtimeNs)));
}

function validExact(value: unknown): value is Exact {
  const v = value as Exact | null;
  return !!v && typeof v.dev === 'string' && /^(0|[1-9]\d*)$/.test(v.dev) &&
    typeof v.ino === 'string' && /^-?[1-9]\d*$/.test(v.ino) &&
    (v.birthtimeNs === undefined || (typeof v.birthtimeNs === 'string' && /^(0|[1-9]\d*)$/.test(v.birthtimeNs)));
}

export function libraryReattachRequest(journal: LegacyLibraryReattachJournal, source: Omit<SourceEvidence,'operationId'>): LibraryOperationRequest {
  return { action: 'reattach-legacy', scope: JSON.stringify([journal.fromId,journal.toId]), target: journal.toId,
    fingerprint: hash(JSON.stringify([journal,source.owner,source.fromId,source.toId,source.bindingGeneration,
      source.library?.dev,source.library?.ino,source.staging?.dev,source.staging?.ino])) };
}

function parseReattach(raw: unknown): Reattach {
  if (isLegacyLibraryReattachJournal(raw)) return { journal: raw };
  const r = raw as Partial<Reattach> & { version?: number };
  requireEvidence(r?.version === 3 && isLegacyLibraryReattachJournal(r.journal) && r.source &&
    r.source.fromId === r.journal.fromId && r.source.toId === r.journal.toId &&
    (r.journal.oldLocation === 'default' ? r.source.bindingGeneration === null : Number.isSafeInteger(r.source.bindingGeneration)) &&
    typeof r.source.owner === 'string' && typeof r.source.operationId === 'string' && r.source.operationId &&
    (r.source.library === null || validExact(r.source.library)) &&
    (r.source.staging === null || validExact(r.source.staging)));
  return { journal: r.journal, source: r.source };
}

export async function discoverLibraryRecovery(paths: Paths) {
  const [binding, reattach] = await Promise.all([jsonSnapshot(paths.bindingFile), jsonSnapshot(paths.reattachFile)]);
  const data: LibraryBindingFileData = binding ? binding.value : { version: 1, bindings: {} };
  requireEvidence(data?.version === 1 && data.bindings && typeof data.bindings === 'object' &&
    !Array.isArray(data.bindings) && Object.entries(data.bindings).every(([id,r]) => isLibraryOwnerId(id) && isLibraryBindingRecord(r)));
  const pending = data.pendingRelocation;
  if (pending !== undefined) requireEvidence(
    legacyIdentity(pending?.rootIdentity) && (pending.libraryIdentity === null || legacyIdentity(pending.libraryIdentity)) &&pending?.version === 1 && pending.ownerFile === path.resolve(paths.bindingFile) &&
    isLibraryOwnerId(pending.fromGhostId) && isLibraryOwnerId(pending.toGhostId) &&
    pending.fromGhostId !== pending.toGhostId && isLibraryBindingRecord(pending.record));
  const pair = reattach ? parseReattach(reattach.value) : null;
  const journal = pair?.journal;
  const ids = [...new Set([pending?.fromGhostId,pending?.toGhostId,journal?.fromId,journal?.toId].filter(
    (id): id is string => id !== undefined))];
  return {
    data,
    pair,
    ids,
    bindingStamp: binding?.stamp,
    reattachStamp: reattach?.stamp,
    reattachAnchor: reattach?.anchor,
  };
}

export function readUnaffectedLibraryBinding(view: Awaited<ReturnType<typeof discoverLibraryRecovery>>, id: string) {
  requireEvidence(isLibraryOwnerId(id) && !view.ids.includes(id));
  return Object.hasOwn(view.data.bindings,id) ? view.data.bindings[id]! : null;
}

export async function readLibraryDirectoryIdentity(dir: string): Promise<Identity | null> {
  try {
    const handle = await fs.promises.open(dir, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat({ bigint: true });
      const named = await fs.promises.lstat(dir, { bigint: true });
      requireEvidence(stat.isDirectory() && named.isDirectory() && stat.ino !== 0n && stat.dev >= 0n &&
        sameLibraryFilesystemEntry(stat,named));
      const parentDir = path.dirname(dir);
      let parentStat: fs.BigIntStats | null = null;
      if (parentDir !== dir) {
        try {
          const candidate = await fs.promises.lstat(parentDir, { bigint: true });
          if (!candidate.isSymbolicLink() && candidate.isDirectory()) parentStat = candidate;
        } catch {
          parentStat = null;
        }
      }
      return {
        dev: stat.dev,
        ino: stat.ino,
        birthtimeNs: stat.birthtimeNs,
        isVolumeRoot: isVolumeRootDirectory(dir, stat, parentStat),
      };
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function exact(value: Pending['libraryIdentity'] | Exact | { dev: number; ino: number }): PersistedDirectoryAuthorization | null {
  if (value === null) return null;
  if (typeof value.dev === 'number') {
    const legacy = value as NonNullable<Pending['libraryIdentity']>;
    if (legacy.exact) {
      requireEvidence(Array.isArray(legacy.exact) && legacy.exact.length === 2 &&
        /^-?\d+$/.test(legacy.exact[0]) && /^-?[1-9]\d*$/.test(legacy.exact[1]));
      return {
        dev: legacy.exact[0],
        ino: legacy.exact[1],
        ...(legacy.birthtimeNs !== undefined ? { birthtimeNs: legacy.birthtimeNs } : {}),
      };
    }
    requireEvidence(Number.isSafeInteger(legacy.dev) && Number.isSafeInteger(legacy.ino) &&
      typeof legacy.ino === 'number' &&
      legacy.dev >= 0 && legacy.ino > 0);
    return {
      dev: BigInt(legacy.dev),
      ino: BigInt(legacy.ino),
      ...(legacy.birthtimeNs !== undefined ? { birthtimeNs: legacy.birthtimeNs } : {}),
    };
  }
  requireEvidence(validExact(value));
  return {
    dev: value.dev,
    ino: value.ino,
    ...(value.birthtimeNs !== undefined ? { birthtimeNs: value.birthtimeNs } : {}),
  };
}

function sameRecordedExact(
  a: PersistedDirectoryAuthorization | null,
  b: PersistedDirectoryAuthorization | null,
): boolean {
  if (!a || !b) return a === b;
  if (BigInt(a.dev) !== BigInt(b.dev) || BigInt(a.ino) !== BigInt(b.ino)) return false;
  if (a.birthtimeNs !== undefined && a.birthtimeNs !== null && b.birthtimeNs !== undefined && b.birthtimeNs !== null) {
    return BigInt(a.birthtimeNs) === BigInt(b.birthtimeNs);
  }
  return true;
}

function sameLiveIdentity(a: Identity | null, b: Identity | null): boolean {
  if (!a || !b) return a === b;
  if (a.dev !== b.dev || a.ino !== b.ino) return false;
  if (a.birthtimeNs !== undefined && b.birthtimeNs !== undefined) {
    return a.birthtimeNs === b.birthtimeNs;
  }
  return true;
}

function matchesPersistedIdentity(
  live: Identity | null,
  saved: PersistedDirectoryAuthorization | null,
): boolean {
  if (!live || !saved) return live === saved;
  return samePersistedDirectoryAuthorization(
    {
      dev: live.dev,
      ino: live.ino,
      birthtimeNs: live.birthtimeNs ?? 0n,
      isVolumeRoot: live.isVolumeRoot ?? true,
    },
    saved,
  );
}

function sourceIdentity(old: Pending['libraryIdentity'], witness?: SourceEvidence): PersistedDirectoryAuthorization | null {
  const identity = exact(old);
  if (witness) {
    const witnessedIdentity = exact(witness.library);
    requireEvidence(sameRecordedExact(identity, witnessedIdentity));
    if (identity && witnessedIdentity && identity.birthtimeNs === undefined && witnessedIdentity.birthtimeNs !== undefined) {
      return witnessedIdentity;
    }
  }
  return identity;
}

type Rename = { from: string; to: string; identity: Identity };
type StagingRename = Rename & { parked: string; inventory: string; liveInventory: string; detached: boolean };

async function stagingInventory(root: string, check: () => void, detached = false) {
  const legacyDigest = createHash('sha256');
  const stableDigest = createHash('sha256');
  let stableUsable = process.platform !== 'win32';
  const visit = async (parts: string[]) => {
    const kind = stagingRelocationEntryKind(parts);
    requireEvidence(kind);
    const relative = parts.length ? path.join(...parts) : '';
    const file = path.join(root,relative);
    const stat = await fs.promises.lstat(file,{ bigint: true });
    check();
    if (kind === 'tmp') {
      if (!stat.isDirectory() || detached && (await fs.promises.readdir(file)).length) {
        throw new Error('staging temporary directory is not empty or cannot be verified');
      }
      return;
    }
    requireEvidence(kind === 'file' ? stat.isFile() && stat.nlink === 1n : stat.isDirectory());
    const fileMeta = stat.isDirectory() ? null : [String(stat.size),String(stat.mtimeNs)];
    legacyDigest.update(JSON.stringify([relative,String(stat.dev),String(stat.ino),String(stat.birthtimeNs),fileMeta]));
    if (stat.birthtimeNs <= 0n) stableUsable = false;
    stableDigest.update(JSON.stringify(['v2',relative,String(stat.ino),String(stat.birthtimeNs),fileMeta]));
    if (stat.isDirectory()) {
      for (const name of (await fs.promises.readdir(file)).sort()) await visit([...parts,name]);
    }
  };
  await visit([]);
  check();
  const legacy = legacyDigest.digest('hex');
  return { legacy, stable: stableUsable ? stableDigest.digest('hex') : legacy };
}

function occupiedRecoveryDestination() {
  return Object.assign(new Error('Library recovery destination already exists'),{ code: 'EEXIST' });
}

async function publishDirectory(move: Rename, check: () => void) {
  try {
    await fs.promises.lstat(move.to,{ bigint: true });
    throw occupiedRecoveryDestination();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  check();
  await fs.promises.rename(move.from,move.to);
}

async function planMoves(read: typeof readLibraryDirectoryIdentity, from: string, to: string, trash: string,
  source: PersistedDirectoryAuthorization | null, occupied: PersistedDirectoryAuthorization | null): Promise<Rename[]> {
  const [old, next, saved] = await Promise.all([read(from),read(to),read(trash)]);
  const moves: Rename[] = [];
  requireEvidence(!source || !sameRecordedExact(source,occupied));
  if (occupied && !saved) {
    requireEvidence(matchesPersistedIdentity(next,occupied) && matchesPersistedIdentity(old,source));
    moves.push({ from: to, to: trash, identity: next! });
  } else {
    requireEvidence(matchesPersistedIdentity(saved,occupied));
    if (!old && matchesPersistedIdentity(next,source)) return moves;
    requireEvidence(!next);
  }
  requireEvidence(matchesPersistedIdentity(old,source));
  if (source) moves.push({ from, to, identity: old! });
  return moves;
}

interface RecoveryPorts extends Paths {
  writer: PluginStorageWriter;
  currentWriter(): PluginStorageWriter | null;
  captureOwnerScope(): string | null;
  records(): NonNullable<PluginStorageResources['bindings']>['records'];
  host: Endpoint;
  desktop: Endpoint;
  operations: LibraryOperationStore;
  readIdentity?: typeof readLibraryDirectoryIdentity;
}

type View = Awaited<ReturnType<typeof discoverLibraryRecovery>>;

async function writeBindings(file: string, data: LibraryBindingFileData, check: () => void) {
  const temporary = stageExclusiveFileSync(file, JSON.stringify(data, null, 2), 0o600);
  try {
    check();
    await fs.promises.rename(temporary,file);
    await syncDirectory(path.dirname(file));
  } finally { await fs.promises.rm(temporary,{ force: true }); }
}

async function pathFootprint(file: string) {
  const links: string[] = [];
  const ancestors = new Set<string>();
  let leaf: string | undefined;
  async function resolve(parts: string[], root: string): Promise<string> {
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part === '.') continue;
      current = part === '..' ? path.dirname(current) : path.join(current,part);
      let stat;
      try { stat = await fs.promises.lstat(current,{ bigint: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        leaf = undefined;
        const rest = parts.slice(i+1);
        requireEvidence(!rest.includes('..'));
        return path.join(current,...rest);
      }
      if (stat.isSymbolicLink()) {
        requireEvidence(links.length < 40);
        links.push(current);
        const target = await fs.promises.readlink(current);
        const base = path.parse(target).root;
        return resolve([...target.slice(base.length).split(path.sep).filter(Boolean),...parts.slice(i+1)],
          base || path.dirname(current));
      }
      requireEvidence(stat.isDirectory() && stat.ino !== 0n);
      leaf = stat.dev + '/' + stat.ino;
      ancestors.add(leaf);
    }
    return current;
  }
  requireEvidence(path.isAbsolute(file));
  const base = path.parse(file).root;
  const canonical = await resolve(file.slice(base.length).split(path.sep).filter(Boolean),base);
  return { canonical, links, ancestors, leaf };
}

function contains(parent: string, child: string) {
  const relative = path.relative(parent.normalize().toLowerCase(),child.normalize().toLowerCase());
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function protectOtherLibraries(deps: RecoveryPorts, view: View, changedPaths: string[]) {
  if (!changedPaths.length) return;
  const changed = await Promise.all([...new Set(changedPaths)].map(pathFootprint));
  const other = new Set([...Object.keys(view.data.bindings),...deps.records().map(record => record.instanceKey)]);
  for (const id of other) {
    if (view.ids.includes(id)) continue;
    const binding = view.data.bindings[id];
    const protectedPaths = [binding ? path.join(binding.root,id) : deps.defaultRoot(id),deps.stagingRoot(id)];
    if (binding) protectedPaths.push(binding.root,binding.realPathAtGrant);
    for (const [index,file] of protectedPaths.entries()) {
      const reference = await pathFootprint(file);
      for (const changedDir of changed) {
        const movedReference = (changedDir.leaf && reference.ancestors.has(changedDir.leaf)) ||
          [reference.canonical,...reference.links].some(name => contains(changedDir.canonical,name));
        const insideLibrary = index < 2 && ((reference.leaf && changedDir.ancestors.has(reference.leaf)) ||
          contains(reference.canonical,changedDir.canonical));
        if (movedReference || insideLibrary) throw new Error('Library recovery would move another installation’s data');
      }
    }
  }
}

async function executeLocked(deps: RecoveryPorts, view: View, ownerScopeKey: string, check: () => void) {
  const read = deps.readIdentity ?? readLibraryDirectoryIdentity;
  const pair = view.pair;
  const j = pair?.journal;
  const pending = view.data.pendingRelocation;
  const stableAnchor = view.reattachAnchor ?? hash(JSON.stringify(pending));
  const legacyAnchor = view.reattachStamp ?? hash(JSON.stringify(pending));
  const durableScope = durableOwnerScopeKey(ownerScopeKey);
  const previousStable = deps.operations.recovery(stableAnchor);
  const previousLegacy = legacyAnchor !== stableAnchor ? deps.operations.recovery(legacyAnchor) : undefined;
  requireEvidence(!(previousStable && previousLegacy));
  const previous = previousStable ?? previousLegacy;
  const anchor = previousLegacy ? legacyAnchor : stableAnchor;
  if (previous) requireEvidence(previous.ownerScopeKey === durableScope);
  let p = pending;
  if (j?.oldLocation === 'custom' && !p) {
    requireEvidence(previous?.result && typeof previous.bindingEvidence === 'string' && JSON.parse(previous.result).status === 'committed');
    p = JSON.parse(previous.bindingEvidence) as Pending;
  }
  const from = j?.fromId ?? p!.fromGhostId;
  const to = j?.toId ?? p!.toGhostId;
  const request: LibraryOperationRequest = j && pair?.source ? libraryReattachRequest(j,pair.source) : { action: 'reattach-legacy', scope: JSON.stringify([from,to]),
    target: to, fingerprint: hash(JSON.stringify([anchor,p])) };
  const clearReattach = async () => {
    const file = await jsonSnapshot(deps.reattachFile);
    requireEvidence(file && file.stamp === view.reattachStamp);
    check();
    await fs.promises.unlink(deps.reattachFile);
    await syncDirectory(path.dirname(deps.reattachFile));
  };
  const witnessed = pair?.source;
  if (witnessed) requireEvidence(witnessed.owner === deps.writer.ownerId &&
    witnessed.bindingGeneration === (p?.record.generation ?? null));
  if (p && j) requireEvidence(j.oldLocation === 'custom' && p.fromGhostId === from && p.toGhostId === to);
  const moves: Rename[] = [];
  const stagingTmp: LibraryStagingTmpPlan[] = [];
  const stagingMoves: StagingRename[] = [];
  let stagingWorkspace: string | null = null;
  let library = deps.defaultRoot(to);
  let beforeCommit = false;
  let verifiedCustomRoot: Identity | null = null;
  let verifiedCustomLibrary: Identity | null = null;
  if (p) {
    const record = p.record;
    const sourceBinding = view.data.bindings[from];
    const targetBinding = view.data.bindings[to];
    beforeCommit = equal(sourceBinding,record) && targetBinding === undefined;
    requireEvidence(beforeCommit || (sourceBinding === undefined && equal(targetBinding,record)));
    const real = await fs.promises.realpath(record.root);
    const root = await read(real);
    requireEvidence(root && real === record.realPathAtGrant && matchesPersistedIdentity(root,exact(p.rootIdentity)) &&
      (!record.identity || !record.identity.ino || matchesPersistedIdentity(root,exact(record.identity))));
    verifiedCustomRoot = root;
    const expected = sourceIdentity(p.libraryIdentity,witnessed);
    const sourceDir = path.join(real,from);
    library = path.join(real,to);
    const [old, next] = await Promise.all([read(sourceDir),read(library)]);
    if (expected && beforeCommit && matchesPersistedIdentity(old,expected) && !next) {
      verifiedCustomLibrary = old!;
      moves.push({ from: sourceDir,to: library,identity: old! });
    } else {
      requireEvidence(!old && matchesPersistedIdentity(next,expected) && (expected || record.libraryReady === false));
      verifiedCustomLibrary = next;
    }
  } else {
    requireEvidence(j && witnessed && j.oldLocation === 'default' && !view.data.bindings[from] && !view.data.bindings[to]);
  }
  if (j) {
    const target = j.version === 1 ? j.precise ?? j : j;
    const trash = path.join(deps.trashRoot,j.trashName);
    if (j.oldLocation === 'default') {
      moves.push(...await planMoves(read,deps.defaultRoot(from),library,trash,
        exact(witnessed!.library),exact(target.newLibrary)));
    } else {
      requireEvidence(!await read(deps.defaultRoot(to)) && matchesPersistedIdentity(await read(trash),exact(target.newLibrary)));
    }
    if (!witnessed) requireEvidence(!target.newStaging && !await read(deps.stagingRoot(from)) &&
      !await read(deps.stagingRoot(to)) && !await read(trash + '-staging'));
    else {
      const oldStaging = deps.stagingRoot(from);
      const newStaging = deps.stagingRoot(to);
      const stagingTrash = trash + '-staging';
      const sourceIdentity = exact(witnessed.staging);
      const displacedIdentity = exact(target.newStaging);
      const parent = await fs.promises.realpath(deps.writer.contentRoot);
      const stableWorkspace = path.join(parent,'.library-recovery-stage-' + hash(stableAnchor));
      const legacyWorkspace = legacyAnchor !== stableAnchor
        ? path.join(parent,'.library-recovery-stage-' + hash(legacyAnchor))
        : null;
      const stableWorkspaceIdentity = await readLibraryDirectoryIdentity(stableWorkspace);
      const legacyWorkspaceIdentity = legacyWorkspace ? await readLibraryDirectoryIdentity(legacyWorkspace) : null;
      requireEvidence(!(stableWorkspaceIdentity && legacyWorkspaceIdentity));
      requireEvidence(!stableWorkspaceIdentity || previousStable);
      requireEvidence(!legacyWorkspaceIdentity || previousLegacy);
      const workspace = anchor === legacyAnchor && legacyWorkspace ? legacyWorkspace : stableWorkspace;
      const workspaceIdentity = workspace === legacyWorkspace ? legacyWorkspaceIdentity : stableWorkspaceIdentity;
      requireEvidence(!workspaceIdentity || previous);
      const markers = workspaceIdentity ? await fs.promises.readdir(workspace) : [];
      const [old,next,saved] = await Promise.all([read(oldStaging),read(newStaging),read(stagingTrash)]);
      requireEvidence(!sourceIdentity || !sameRecordedExact(sourceIdentity,displacedIdentity));
      requireEvidence(!saved || matchesPersistedIdentity(saved,displacedIdentity));
      requireEvidence(sourceIdentity || !old);
      const planStaging = async (side: string, original: string, destination: string, owner: string,
        identity: PersistedDirectoryAuthorization | null, atOriginal: Identity | null, atDestination: Identity | null) => {
        const parked = path.join(workspace,side);
        const parkedIdentity = workspaceIdentity ? await readLibraryDirectoryIdentity(parked) : null;
        const stamps = markers.filter(name => name.startsWith(side + '-'));
        requireEvidence(stamps.length <= 1);
        if (!identity || matchesPersistedIdentity(atDestination,identity)) {
          requireEvidence(!parkedIdentity);
          if (identity) await assertLibraryStagingRelocatable(destination,owner,to,ownerScopeKey,check);
          return;
        }
        requireEvidence(parkedIdentity
          ? matchesPersistedIdentity(parkedIdentity,identity) && stamps.length === 1
          : matchesPersistedIdentity(atOriginal,identity));
        const liveIdentity = (parkedIdentity ?? atOriginal)!;
        const input = parkedIdentity ? parked : original;
        const inv = await stagingInventory(input,check,!!parkedIdentity);
        const stableStamp = side + '-' + inv.stable;
        const legacyStamp = side + '-' + inv.legacy;
        if (!parkedIdentity) {
          const tmp = await assertLibraryStagingRelocatable(input,owner,to,ownerScopeKey,check);
          if (tmp) stagingTmp.push(tmp);
          await assertLibraryMetaOwner(input,owner);
          requireEvidence(sameLiveIdentity(await read(input),liveIdentity));
        }
        requireEvidence(!stamps.length || samePersistedDigest(stableStamp,legacyStamp,stamps[0]));
        stagingMoves.push({
          from: original,
          to: destination,
          identity: liveIdentity,
          parked,
          inventory: stamps[0] ?? stableStamp,
          liveInventory: inv.legacy,
          detached: !!parkedIdentity,
        });
      };
      await planStaging('displaced',newStaging,stagingTrash,to,displacedIdentity,next,saved);
      await planStaging('source',oldStaging,newStaging,from,sourceIdentity,old,next);
      if (next && !matchesPersistedIdentity(next,sourceIdentity) && !matchesPersistedIdentity(next,displacedIdentity)) {
        throw occupiedRecoveryDestination();
      }
      if (stagingMoves.length) {
        const parentIdentity = await readLibraryDirectoryIdentity(parent);
        requireEvidence(parentIdentity && stagingMoves.every(move => move.identity.dev === parentIdentity.dev));
        stagingWorkspace = workspace;
      }
    }
  }
  const movedPaths = [...moves,...stagingMoves].flatMap(move => [move.from,move.to]);
  let quarantine: string | null = null;
  if (stagingTmp.some(tmp => tmp.streams.length)) {
    const parent = await fs.promises.realpath(deps.writer.contentRoot);
    const identity = await readLibraryDirectoryIdentity(parent);
    requireEvidence(identity && stagingTmp.every(tmp => !tmp.streams.length || tmp.identity.dev === identity.dev));
    quarantine = path.join(parent,'.library-recovery-streams-' + randomUUID());
  }
  const privatePaths = [quarantine,stagingWorkspace].filter((entry): entry is string => entry !== null);
  if (privatePaths.length) for (const protectedPath of [library,deps.trashRoot,path.dirname(deps.stagingRoot(from)),
    path.dirname(deps.stagingRoot(to)),...movedPaths]) {
    const reference = await pathFootprint(protectedPath);
    requireEvidence(privatePaths.every(entry => !contains(reference.canonical,entry)));
  }
  await protectOtherLibraries(deps,view,[...movedPaths,...privatePaths]);
  for (const move of moves) {
    const displaced = j && (move.from === deps.defaultRoot(to) || move.from === deps.stagingRoot(to));
    await assertLibraryMetaOwner(move.from,displaced ? to : from);
  }
  for (const destination of [library,...(witnessed?.staging ? [deps.stagingRoot(to)] : [])]) {
    if (![...moves,...stagingMoves].some(move => move.from === destination || move.to === destination) && await read(destination)) {
      await assertLibraryMetaOwner(destination,to,from);
    }
  }
  check();
  const op = deps.operations.acceptRecovery(anchor,request,durableScope,p ? JSON.stringify(p) : null,witnessed?.operationId);
  if (op.committed) requireEvidence(!moves.length && !stagingMoves.length && !beforeCommit);
  if (quarantine) {
    check();
    await fs.promises.mkdir(quarantine,{ mode: 0o700 });
    await syncDirectory(path.dirname(quarantine));
  }
  for (const tmp of stagingTmp) await detachLibraryStagingTmp(tmp,quarantine,check);
  if (!op.committed) {
    if (stagingWorkspace) {
      check();
      if (!await readLibraryDirectoryIdentity(stagingWorkspace)) {
        check();
        await fs.promises.mkdir(stagingWorkspace,{ mode: 0o700 });
      }
      await syncDirectory(path.dirname(stagingWorkspace));
      for (const move of stagingMoves) {
        if (move.detached) continue;
        check();
        await fs.promises.mkdir(path.join(stagingWorkspace,move.inventory),{ recursive: true,mode: 0o700 });
        await syncDirectory(stagingWorkspace);
        requireEvidence(sameLiveIdentity(await read(move.from),move.identity) && !await readLibraryDirectoryIdentity(move.parked));
        check();
        await fs.promises.rename(move.from,move.parked);
        await syncDirectory(stagingWorkspace);
        await syncDirectory(path.dirname(move.from));
      }
      for (const move of stagingMoves) {
        const inv = await stagingInventory(move.parked,check,true);
        const side = path.basename(move.parked);
        requireEvidence(
          samePersistedDigest(side + '-' + inv.stable,side + '-' + inv.legacy,move.inventory) &&
          inv.legacy === move.liveInventory,
        );
        if (await read(move.to)) throw occupiedRecoveryDestination();
        const tmp = path.join(move.parked,'.cindy-library','tmp');
        check();
        if (await fs.promises.rmdir(tmp).then(() => true,(error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        })) await syncDirectory(path.dirname(tmp));
      }
    }
    moves.push(...stagingMoves.map(move => ({ ...move,from: move.parked })));
    for (const move of moves) {
      check();
      await fs.promises.mkdir(path.dirname(move.to),{ recursive: true });
      requireEvidence(sameLiveIdentity(await read(move.from),move.identity));
      check();
      await publishDirectory(move,check);
      await syncDirectory(path.dirname(move.from));
      if (path.dirname(move.to) !== path.dirname(move.from)) await syncDirectory(path.dirname(move.to));
    }
    if (p) {
      const root = await fs.promises.realpath(p.record.root);
      requireEvidence(root === p.record.realPathAtGrant && sameLiveIdentity(await read(root),verifiedCustomRoot) &&
        !await read(path.join(root,from)) && sameLiveIdentity(await read(library),verifiedCustomLibrary));
    }
    if (p && beforeCommit) {
      view.data.bindings[to] = p.record;
      delete view.data.bindings[from];
      await writeBindings(deps.bindingFile,view.data,check);
    }
    if (j) {
      check();
      await relocateLibraryMetaOwner(library,from,to,check);
      if (witnessed?.staging) await relocateLibraryStagingOwner(deps.stagingRoot(to),from,to,ownerScopeKey,check);
    }
    check();
    const result = { status: 'committed' as const, generation: deps.writer.generation,
      binding: hash(JSON.stringify(view.data.bindings[to] ?? null)) };
    deps.operations.publish(op.id,request,result);
  }
  if (pending) {
    delete view.data.pendingRelocation;
    await writeBindings(deps.bindingFile,view.data,check);
  }
  if (j) await clearReattach();
  check();
  deps.operations.finishCleanup(op.id,durableScope);
  return op.id;
}

export function beginLibraryRecovery(deps: RecoveryPorts, discovered: View) {
  const writer = { ...deps.writer };
  const ownerScopeKey = deps.captureOwnerScope();
  if (!ownerScopeKey) return null;
  const isCurrent = () => equal(writer,deps.currentWriter()) && deps.captureOwnerScope() === ownerScopeKey;
  if (!discovered.ids.length) {
    const durableScope = durableOwnerScopeKey(ownerScopeKey);
    const id = deps.operations.nextCommittedCleanup(durableScope);
    if (!id) return null;
    const check = () => requireEvidence(isCurrent());
    return { finish: (signal?: AbortSignal) => withCrossProcessLock(deps.bindingFile + '.lock',
      { label: 'library-binding', waitMs: 0, beforeAttempt: check },async status => {
        requireEvidence(status.held && !(await discoverLibraryRecovery(deps)).ids.length);
        check();
        deps.operations.finishCleanup(id,durableScope);
        return id;
      },signal) };
  }
  const ids = [...discovered.ids];
  const resources = (): PluginStorageResources => ({ bindings: { storageParts: ids.filter(id => !isArchiveInstanceKey(id)),
    records: deps.records() }, archiveIds: ids.filter(isArchiveInstanceKey) });
  const lock = tryAcquirePluginStorageLock(writer,deps.currentWriter,resources());
  if (!lock) return null;
  let holds: ReturnType<typeof holdBothLibrarySlots>;
  try {
    holds = holdBothLibrarySlots({ operationId: discovered.reattachStamp ?? discovered.bindingStamp!,
      ids, generation: writer.generation },deps.desktop,deps.host);
  } catch (error) { lock.release(); throw error; }
  let work: Promise<string> | undefined;
  const finish = async (signal?: AbortSignal) => {
    const retire = () => { holds.retire(); lock.release(); };
    try {
      requireEvidence(isCurrent());
      await holds.drain(signal);
    } catch (error) {
      if (!isCurrent()) retire();
      throw error;
    }
    const check = () => { requireEvidence(isCurrent()); lock.assertCovers(writer,resources()); holds.assertDrained(); };
    try {
      check();
      return await withCrossProcessLock(deps.bindingFile + '.lock',
        { label: 'library-binding', waitMs: 0, beforeAttempt: check },async status => {
          requireEvidence(status.held);
          const locked = await discoverLibraryRecovery(deps);
          requireEvidence(equal(locked,discovered));
          check();
          return executeLocked(deps,locked,ownerScopeKey,check);
        });
    } finally {
      if (!isCurrent()) retire();
      else try { holds.release(); } finally { lock.release(); }
    }
  };
  return { finish(signal?: AbortSignal) {
    work ??= finish(signal).catch(error => { work = undefined; throw error; });
    return work;
  } };
}
