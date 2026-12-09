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
import { durableOwnerScopeKey } from './ghostOwnerScope.js';
import { holdBothLibrarySlots } from './libraryDrain.js';
import { isLegacyLibraryReattachJournal, type LegacyLibraryReattachJournal } from './libraryLegacyReattach.js';
import { type LibraryOperationRequest, type LibraryOperationStore } from '../localDb/libraryOperationStore.js';
import { assertLibraryStagingRelocatable, detachLibraryStagingTmp, relocateLibraryStagingOwner, stagingRelocationEntryKind,
  type LibraryStagingTmpPlan } from './libraryStaging.js';
import { tryAcquirePluginStorageLock, type PluginStorageResources, type PluginStorageWriter } from './pluginStorageLock.js';

type Pending = NonNullable<LibraryBindingFileData['pendingRelocation']>;
type Endpoint = Parameters<typeof holdBothLibrarySlots>[1];
type Exact = { dev: string; ino: string };
type Identity = { dev: bigint; ino: bigint };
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
    return { value: JSON.parse(read.bytes.toString('utf8')),
      stamp: [read.stat.dev, read.stat.ino, read.stat.birthtimeNs, hash(read.bytes)].join(':') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function legacyIdentity(value: unknown): boolean {
  const identity = value as { dev?: unknown; ino?: unknown } | null;
  return typeof identity?.dev === 'number' && typeof identity.ino === 'number';
}

function validExact(value: unknown): value is Exact {
  const v = value as Exact | null;
  return !!v && typeof v.dev === 'string' && /^(0|[1-9]\d*)$/.test(v.dev) &&
    typeof v.ino === 'string' && /^[1-9]\d*$/.test(v.ino);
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
  return { data, pair, ids, bindingStamp: binding?.stamp, reattachStamp: reattach?.stamp };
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
      requireEvidence(stat.isDirectory() && named.isDirectory() && stat.ino > 0n && stat.dev >= 0n &&
        stat.ino === named.ino && stat.dev === named.dev && stat.birthtimeNs === named.birthtimeNs);
      return { dev: stat.dev, ino: stat.ino };
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function exact(value: Pending['libraryIdentity'] | Exact): Identity | null {
  if (value === null) return null;
  if (typeof value.dev === 'number') {
    requireEvidence(Number.isSafeInteger(value.dev) && Number.isSafeInteger(value.ino) &&
      typeof value.ino === 'number' &&
      value.dev >= 0 && value.ino > 0);
  } else requireEvidence(validExact(value));
  return { dev: BigInt(value.dev), ino: BigInt(value.ino) };
}

function sourceIdentity(old: Pending['libraryIdentity'], witness?: SourceEvidence): Identity | null {
  const identity = exact(old);
  if (witness) requireEvidence(equal(identity,exact(witness.library)));
  return identity;
}

type Rename = { from: string; to: string; identity: Identity };
type StagingRename = Rename & { parked: string; inventory: string; detached: boolean };

async function stagingInventory(root: string, check: () => void, detached = false) {
  const digest = createHash('sha256');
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
    digest.update(JSON.stringify([relative,String(stat.dev),String(stat.ino),String(stat.birthtimeNs),
      stat.isDirectory() ? null : [String(stat.size),String(stat.mtimeNs)]]));
    if (stat.isDirectory()) {
      for (const name of (await fs.promises.readdir(file)).sort()) await visit([...parts,name]);
    }
  };
  await visit([]);
  check();
  return digest.digest('hex');
}

async function publishDirectory(move: Rename, check: () => void) {
  if (process.platform === 'win32') {
    check();
    await fs.promises.rename(move.from,move.to);
    return;
  }
  await fs.promises.mkdir(move.to,{ mode: 0o700 });
  const stat = () => fs.promises.lstat(move.to,{ bigint: true });
  const reserved = await stat();
  const stillReserved = async () => {
    const current = await stat();
    return current.isDirectory() && current.dev === reserved.dev && current.ino === reserved.ino &&
      current.birthtimeNs === reserved.birthtimeNs;
  };
  try {
    requireEvidence(reserved.isDirectory() && reserved.ino > 0n && !equal(move.identity,{ dev: reserved.dev,ino: reserved.ino }));
    requireEvidence((await fs.promises.readdir(move.to)).length === 0 && await stillReserved());
    check();
    await fs.promises.rename(move.from,move.to);
  } catch (error) {
    if (await stillReserved().catch(() => false)) await fs.promises.rmdir(move.to).catch(() => {});
    throw error;
  }
}

async function planMoves(read: typeof readLibraryDirectoryIdentity, from: string, to: string, trash: string,
  source: Identity | null, occupied: Identity | null): Promise<Rename[]> {
  const [old, next, saved] = await Promise.all([read(from),read(to),read(trash)]);
  const moves: Rename[] = [];
  requireEvidence(!source || !equal(source,occupied));
  if (occupied && !saved) {
    requireEvidence(equal(next,occupied) && equal(old,source));
    moves.push({ from: to, to: trash, identity: occupied });
  } else {
    requireEvidence(equal(saved,occupied));
    if (!old && equal(next,source)) return moves;
    requireEvidence(!next);
  }
  requireEvidence(equal(old,source));
  if (source) moves.push({ from, to, identity: source });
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
      requireEvidence(stat.isDirectory() && stat.ino > 0n);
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
  const anchor = view.reattachStamp ?? hash(JSON.stringify(pending));
  const durableScope = durableOwnerScopeKey(ownerScopeKey);
  const previous = deps.operations.recovery(anchor);
  if (previous) requireEvidence(previous.ownerScopeKey === durableScope);
  let p = pending;
  if (j?.oldLocation === 'custom' && !p) {
    requireEvidence(previous?.result && typeof previous.bindingEvidence === 'string' && JSON.parse(previous.result).status === 'committed');
    p = JSON.parse(previous.bindingEvidence) as Pending;
  }
  const from = j?.fromId ?? p!.fromGhostId;
  const to = j?.toId ?? p!.toGhostId;
  const request: LibraryOperationRequest = j && pair?.source ? libraryReattachRequest(j,pair.source) : { action: 'reattach-legacy', scope: JSON.stringify([from,to]),
    target: to, fingerprint: hash(JSON.stringify([view.reattachStamp,p])) };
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
  if (p) {
    const record = p.record;
    const sourceBinding = view.data.bindings[from];
    const targetBinding = view.data.bindings[to];
    beforeCommit = equal(sourceBinding,record) && targetBinding === undefined;
    requireEvidence(beforeCommit || (sourceBinding === undefined && equal(targetBinding,record)));
    const real = await fs.promises.realpath(record.root);
    const root = await read(real);
    requireEvidence(root && real === record.realPathAtGrant && equal(root,exact(p.rootIdentity)) &&
      (!record.identity || equal(root,exact(record.identity))));
    const expected = sourceIdentity(p.libraryIdentity,witnessed);
    const sourceDir = path.join(real,from);
    library = path.join(real,to);
    const [old, next] = await Promise.all([read(sourceDir),read(library)]);
    if (expected && beforeCommit && equal(old,expected) && !next) {
      moves.push({ from: sourceDir,to: library,identity: expected });
    } else requireEvidence(!old && equal(next,expected) && (expected || record.libraryReady === false));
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
      requireEvidence(!await read(deps.defaultRoot(to)) && equal(await read(trash),exact(target.newLibrary)));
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
      const workspace = path.join(parent,'.library-recovery-stage-' + hash(anchor));
      const workspaceIdentity = await readLibraryDirectoryIdentity(workspace);
      requireEvidence(!workspaceIdentity || previous);
      const markers = workspaceIdentity ? await fs.promises.readdir(workspace) : [];
      const [old,next,saved] = await Promise.all([read(oldStaging),read(newStaging),read(stagingTrash)]);
      requireEvidence(!sourceIdentity || !equal(sourceIdentity,displacedIdentity));
      requireEvidence(!saved || equal(saved,displacedIdentity));
      requireEvidence(sourceIdentity || !old);
      const planStaging = async (side: string, original: string, destination: string, owner: string,
        identity: Identity | null, atOriginal: Identity | null, atDestination: Identity | null) => {
        const parked = path.join(workspace,side);
        const parkedIdentity = workspaceIdentity ? await readLibraryDirectoryIdentity(parked) : null;
        const stamps = markers.filter(name => name.startsWith(side + '-'));
        requireEvidence(stamps.length <= 1);
        if (!identity || equal(atDestination,identity)) {
          requireEvidence(!parkedIdentity);
          if (identity) await assertLibraryStagingRelocatable(destination,owner,to,ownerScopeKey,check);
          return;
        }
        requireEvidence(parkedIdentity ? equal(parkedIdentity,identity) && stamps.length === 1 : equal(atOriginal,identity));
        const input = parkedIdentity ? parked : original;
        const stamp = side + '-' + await stagingInventory(input,check,!!parkedIdentity);
        if (!parkedIdentity) {
          const tmp = await assertLibraryStagingRelocatable(input,owner,to,ownerScopeKey,check);
          if (tmp) stagingTmp.push(tmp);
          await assertLibraryMetaOwner(input,owner);
          requireEvidence(equal(await read(input),identity));
        }
        requireEvidence(!stamps.length || stamps[0] === stamp);
        stagingMoves.push({ from: original,to: destination,identity,parked,inventory: stamp,detached: !!parkedIdentity });
      };
      await planStaging('displaced',newStaging,stagingTrash,to,displacedIdentity,next,saved);
      await planStaging('source',oldStaging,newStaging,from,sourceIdentity,old,next);
      if (next && !equal(next,sourceIdentity) && !equal(next,displacedIdentity)) {
        requireEvidence(!sourceIdentity && displacedIdentity && previous);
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
        requireEvidence(equal(await read(move.from),move.identity) && !await readLibraryDirectoryIdentity(move.parked));
        check();
        await fs.promises.rename(move.from,move.parked);
        await syncDirectory(stagingWorkspace);
        await syncDirectory(path.dirname(move.from));
      }
      for (const move of stagingMoves) {
        const stamp = path.basename(move.parked) + '-' + await stagingInventory(move.parked,check,true);
        requireEvidence(stamp === move.inventory && !await read(move.to));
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
      requireEvidence(equal(await read(move.from),move.identity) && !await read(move.to));
      check();
      await publishDirectory(move,check);
      await syncDirectory(path.dirname(move.from));
      if (path.dirname(move.to) !== path.dirname(move.from)) await syncDirectory(path.dirname(move.to));
    }
    if (p) {
      const root = await fs.promises.realpath(p.record.root);
      requireEvidence(root === p.record.realPathAtGrant && equal(await read(root),exact(p.rootIdentity)) &&
        !await read(path.join(root,from)) && equal(await read(library),sourceIdentity(p.libraryIdentity,witnessed)));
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
