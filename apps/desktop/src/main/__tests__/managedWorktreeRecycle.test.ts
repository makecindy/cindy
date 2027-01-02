import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import type { WorktreeMeta } from '../worktree/types';
import { formatDirectoryIdentity } from '../worktree/resourceSafety';
import type { LocalWorktreeReference } from '../localDb/worker/worktreeReferences';

const state = vi.hoisted(() => ({ root: '', userData: '', refs: [] as LocalWorktreeReference[], runtimes: new Set<string>(), registry: new Map<string, WorktreeMeta>() }));
const snapshot = vi.hoisted(() => vi.fn());
const baselineMatches = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());
const git = vi.hoisted(() => vi.fn());
const physicalRm = vi.hoisted(() => vi.fn());
const logWarn = vi.hoisted(() => vi.fn());

vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: logWarn, error: vi.fn() }),
}));

vi.mock('original-fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs') & { default?: typeof import('node:fs') }>('node:fs');
  const base = actual.default ?? actual;
  const promises = {
    ...base.promises,
    rm: (...args: Parameters<typeof actual.promises.rm>) => {
      physicalRm(...args);
      return fs.rm(...args);
    },
  };
  return { ...base, promises, default: { ...base, promises } };
});
vi.mock('electron', () => ({ app: { getPath: (name: string) => name === 'appData' ? path.join(state.root, 'app-data') : (state.userData || state.root) } }));
vi.mock('../userDataPath', () => ({ getUserDataDir: () => state.userData || state.root, getAppDataDir: () => path.join(state.root, 'app-data') }));
vi.mock('../worktree/worktreeStore', () => ({
  get: (id: string) => state.registry.get(id) ?? null,
  getAll: () => [...state.registry.values()], getAllPaths: () => [...state.registry.values()].map((m) => m.path),
  set: async (id: string, meta: WorktreeMeta) => { state.registry.set(id, meta); },
  del: async (id: string) => { state.registry.delete(id); },
}));
vi.mock('../localDb/client/current', () => ({ getDbClient: () => ({ readLocalWorktreeReferences: query }) }));
vi.mock('../worktree/runtimeLeases', async (original) => ({
  ...await original<typeof import('../worktree/runtimeLeases')>(),
  readWorktreeRuntimePaths: vi.fn(async () => state.runtimes),
}));
const unmergedDiscardCapture = vi.hoisted(() => vi.fn());
const unmergedDiscardMatches = vi.hoisted(() => vi.fn());
const unmergedHeadIndexMatches = vi.hoisted(() => vi.fn());
const releaseSnapshot = vi.hoisted(() => vi.fn(async () => true));
const discardablePaths = vi.hoisted(() => vi.fn(async (): Promise<string[] | null> => null));
const savedTreePaths = vi.hoisted(() => vi.fn(async (): Promise<Set<string>> => new Set()));
const savedTreeEntries = vi.hoisted(() =>
  vi.fn(async (): Promise<Map<string, { mode: string; type: string; oid: string }>> => new Map()),
);
function gitBlobEntry(content: string, mode = '100644'): { mode: string; type: string; oid: string } {
  const buf = Buffer.from(content, 'utf8');
  const oid = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
  return { mode, type: 'blob', oid };
}
vi.mock('../worktree/contentSnapshot', () => ({
  SNAPSHOT_REF_PREFIX: 'refs/cindy/worktree-recovery/',
  WorktreeUnmergedIndexError: class WorktreeUnmergedIndexError extends Error {
    readonly code = 'WORKTREE_UNMERGED_INDEX';
    constructor() { super('worktree index contains unmerged conflict entries'); this.name = 'WorktreeUnmergedIndexError'; }
  },
  listSnapshotRefs: vi.fn(async () => new Map()),
  captureWorktreeContent: snapshot, worktreeContentMatches: baselineMatches,
  captureUnmergedDiscardBaseline: unmergedDiscardCapture,
  unmergedDiscardBaselineMatches: unmergedDiscardMatches,
  unmergedDiscardHeadAndIndexMatches: unmergedHeadIndexMatches,
  worktreeStagedContentMatches: vi.fn(async () => true), releaseSnapshotRef: releaseSnapshot,
  discardableWorktreePaths: discardablePaths,
  snapshotTreePaths: savedTreePaths,
  snapshotTreeEntries: savedTreeEntries,
  filesMatchSnapshotBlobs: vi.fn(async () => false),
}));
vi.mock('../worktree/gitExec', () => ({ gitExec: git }));

import { checkpointWorktreeForReuse, recycleManagedWorktree, requestWorktreeRecycle } from '../worktree/managedRecycle';
import {
  listPresentRecoveryArchives,
  pruneUnreferencedRecoveryArchives,
  readRecycleRecord,
  removeObsoleteRecoveryArchive,
  writeRecycleRecord,
} from '../worktree/recycleJournal';
import { releaseObsoleteRecoverySnapshots } from '../worktree/recycleMaintenance';
import * as resourceLock from '../worktree/resourceLock';
import { readWorktreeRuntimePaths } from '../worktree/runtimeLeases';
import { releaseWorktreeRuntimeLease } from '../worktree/runtimeLeases';
import { createLinkedWorktreeMetadata } from './fixtures/linkedWorktree';
import { seedLegacySharedRuntimeLease } from './fixtures/legacySharedRuntimeLease';

const { physicalWorktreeKey } = resourceLock;

describe('shared worktree recycling', () => {
  let meta: WorktreeMeta;
  let removable: boolean;
  beforeEach(async () => {
    state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recycle-test-'));
    state.userData = '';
    meta = { sessionId: 'owner', generation: 'generation-one', name: 'one', path: path.join(state.root, 'repo', '.cindy-worktrees', 'one'), baseRepo: path.join(state.root, 'repo'), branch: 'cindy/one', sourceBranch: 'main', createdAt: '2026-09-08T00:00:00Z' };
    await fs.mkdir(meta.path, { recursive: true });
    await createLinkedWorktreeMetadata(meta.path);
    await fs.writeFile(path.join(meta.path, 'draft.txt'), 'uncommitted contents');
    state.registry.clear(); state.registry.set(meta.sessionId, meta);
    state.runtimes.clear();
    vi.mocked(readWorktreeRuntimePaths).mockReset().mockImplementation(async () => state.runtimes);
    state.refs = [{ id: meta.sessionId, status: 'archived', source: 'desktop', workingDir: meta.path, worktreePath: meta.path, currentDatabase: true }];
    removable = true;
    query.mockReset().mockImplementation(async () => state.refs);
    physicalRm.mockReset();
    logWarn.mockReset();
    snapshot.mockReset().mockResolvedValue({ head: 'actual-head', tree: 'file-tree', indexTree: 'index-tree', commit: 'saved-commit', ref: 'saved-ref', untracked: true });
    baselineMatches.mockReset().mockResolvedValue(true);
    unmergedDiscardCapture.mockReset().mockResolvedValue({ head: 'actual-head', headRef: 'refs/heads/cindy/one', indexHash: 'idx-hash', tree: 'unmerged-tree' });
    unmergedDiscardMatches.mockReset().mockResolvedValue(true);
    unmergedHeadIndexMatches.mockReset().mockResolvedValue(true);
    releaseSnapshot.mockReset().mockResolvedValue(true);
    discardablePaths.mockReset().mockResolvedValue(null);
    savedTreePaths.mockReset().mockResolvedValue(new Set());
    savedTreeEntries.mockReset().mockResolvedValue(
      new Map([['draft.txt', gitBlobEntry('uncommitted contents')]]),
    );
    git.mockReset().mockImplementation(async (args: string[]) => {
      if (args.includes('--show-toplevel')) return { stdout: meta.path };
      if (args.includes('--git-common-dir')) return { stdout: path.join(meta.baseRepo, '.git') };
      if (args.includes('--git-dir')) return { stdout: path.join(meta.baseRepo, '.git', 'worktrees', 'one') };
      if (args.includes('remove')) await fs.rm(meta.path, { recursive: true });
      return { stdout: '' };
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(state.root, { recursive: true, force: true });
  });
  const recycle = () => recycleManagedWorktree(meta, { canRemove: async () => removable });

  it('does not retake failed snapshots after the durable budget is exhausted', async () => {
    snapshot.mockRejectedValue(new Error('temporary filesystem failure'));
    for (let attempt = 0; attempt < 5; attempt++) expect(await recycle()).toBe(false);
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect((await readRecycleRecord(meta.path))?.retryPolicy?.state).toBe('paused');
    await expect(checkpointWorktreeForReuse(meta)).rejects.toThrow('recycling is paused');
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect((await fs.stat(meta.path)).isDirectory()).toBe(true);
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });

  it.each(['owner', 'borrower'] as const)('preserves uncommitted files across later recycle attempts after %s project removal', async (role) => {
    await requestWorktreeRecycle(meta.sessionId);
    await requestWorktreeRecycle(role === 'owner' ? meta.sessionId : 'borrower', [meta.path], 'keep');
    await requestWorktreeRecycle(meta.sessionId);
    expect((await readRecycleRecord(meta.path))?.retryPolicy?.state).toBe('kept');
    expect(await recycle()).toBe(false);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });

  it('limits simultaneous recycling of distinct resources to one', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let active = 0;
    let peak = 0;
    let checked = 0;
    const enteredPaths: string[] = [];
    vi.spyOn(resourceLock, 'withWorktreeResourceLock').mockImplementation(async (value) => {
      enteredPaths.push(value);
      active++; peak = Math.max(peak, active); checked++;
      markEntered();
      try { await gate; return false; } finally { active--; }
    });
    const candidates = Array.from({ length: 12 }, (_, index) => ({
      ...meta, sessionId: `batch-${index}`, path: path.join(path.dirname(meta.path), `batch-${index}`),
    }));
    const jobs = candidates.map(candidate => recycleManagedWorktree(candidate, { canRemove: async () => false }));
    const settled = Promise.allSettled(jobs);
    try {
      await Promise.race([entered, settled]);
      await setImmediate();
      expect(active).toBe(1);
      expect(checked).toBe(1);
    } finally {
      release();
      await settled;
    }
    expect(await Promise.all(jobs)).toEqual(Array(12).fill(false));
    expect(checked).toBe(12); expect(peak).toBe(1);
    expect(enteredPaths).toEqual(candidates.map(candidate => candidate.path));
  });

  it('saves new files in the Git snapshot, writes no archive, and drops registration after deletion', async () => {
    expect(await recycle()).toBe(true);
    expect(snapshot).toHaveBeenCalledWith(meta.path, expect.any(String), { includeUntracked: true, captureConflictState: true });
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.registry.has(meta.sessionId)).toBe(false);
    const record = await readRecycleRecord(meta.path);
    expect(record?.phase).toBe('removed');
    expect(record?.archive).toBeUndefined();
    expect((await fs.readdir(path.join(state.root, 'worktree-recycle'))).filter((name) => name.endsWith('.enc'))).toEqual([]);
  });
  it('finishes a request whose directory is already gone, even while another task names the path', async () => {
    state.refs.push({ ...state.refs[0], id: 'borrower', status: 'active' });
    await fs.rm(meta.path, { recursive: true });
    expect(await recycle()).toBe(true);
    expect(snapshot).not.toHaveBeenCalled();
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
    expect(state.registry.has(meta.sessionId)).toBe(false);
    expect(git).toHaveBeenCalledWith(['worktree', 'prune'], meta.baseRepo);
  });
  const emptyWorktreeContents = async (): Promise<void> => {
    await requestWorktreeRecycle(meta.sessionId);
    for (const entry of await fs.readdir(meta.path)) await fs.rm(path.join(meta.path, entry), { recursive: true });
    await fs.mkdir(path.join(meta.path, 'src', 'nested'), { recursive: true });
    await fs.mkdir(path.join(meta.path, 'docs'));
  };
  it('ends the recycle alert for a worktree emptied down to bare folders without deleting or unregistering it', async () => {
    await emptyWorktreeContents();
    expect(await recycle()).toBe(false);
    expect(await fs.readdir(path.join(meta.path, 'src', 'nested'))).toEqual([]);
    expect(snapshot).not.toHaveBeenCalled();
    expect(physicalRm).not.toHaveBeenCalled();
    expect(await readRecycleRecord(meta.path)).toMatchObject({
      phase: 'pending', reason: 'git-metadata-missing', retryPolicy: { state: 'kept' },
    });
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });
  it('leaves an emptied worktree waiting if the owner no longer allows recycling after inspection', async () => {
    await emptyWorktreeContents();
    const canRemove = vi.fn(async () => false).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    const onRemoved = vi.fn();
    expect(await recycleManagedWorktree(meta, { canRemove, onRemoved })).toBe(false);
    expect(await readRecycleRecord(meta.path)).toMatchObject({
      reason: 'referenced-before-removal', retryPolicy: { state: 'waiting' },
    });
    expect(await fs.readdir(path.join(meta.path, 'src', 'nested'))).toEqual([]);
    expect(state.registry.has(meta.sessionId)).toBe(true);
    expect(onRemoved).not.toHaveBeenCalled();
  });
  it('pauses for missing Git data if a draft appears while rechecking the owner of an emptied worktree', async () => {
    await emptyWorktreeContents();
    const record = (await readRecycleRecord(meta.path))!;
    await writeRecycleRecord({ ...record, attempts: 2,
      retryPolicy: { state: 'retrying', failures: 2, failedWorkMs: 0 },
    });
    const draft = path.join(meta.path, 'src', 'nested', 'notes.txt');
    const canRemove = vi.fn(async () => {
      await fs.writeFile(draft, 'new draft');
      return true;
    }).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    expect(await recycleManagedWorktree(meta, { canRemove })).toBe(false);
    expect(await readRecycleRecord(meta.path)).toMatchObject({
      phase: 'pending', reason: 'git-metadata-missing', retryPolicy: { state: 'paused' },
    });
    expect(await fs.readFile(draft, 'utf8')).toBe('new draft');
    expect(physicalRm).not.toHaveBeenCalled();
  });
  it.each([
    ['a file', (folder: string) => fs.writeFile(path.join(folder, 'notes.txt'), 'still here')],
    ['a link to a folder', async (folder: string) => {
      const outside = path.join(state.root, 'outside');
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(folder, 'link'), 'junction');
    }],
  ])('keeps a worktree without Git data that still holds %s and names the missing Git data', async (_label, add) => {
    await emptyWorktreeContents();
    await add(path.join(meta.path, 'src', 'nested'));
    const before = await fs.readdir(path.join(meta.path, 'src', 'nested'));
    for (let attempt = 0; attempt < 3; attempt++) expect(await recycle()).toBe(false);
    const record = await readRecycleRecord(meta.path);
    expect(record?.retryPolicy?.state).toBe('paused');
    expect(record?.reason).toBe('git-metadata-missing');
    expect(await fs.readdir(path.join(meta.path, 'src', 'nested'))).toEqual(before);
    expect((await fs.stat(path.join(meta.path, 'docs'))).isDirectory()).toBe(true);
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });
  it('deletes only old recovery archives that no record references, and none when a record is unreadable', async () => {
    await requestWorktreeRecycle(meta.sessionId);
    const record = (await readRecycleRecord(meta.path))!;
    const journal = path.join(state.root, 'worktree-recycle');
    const archives = { referenced: 'aaaa', orphan: 'bbbb', young: 'cccc' };
    const name = (kind: keyof typeof archives) => `${record.id}-${archives[kind]}.tar.gz.enc`;
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    for (const kind of ['referenced', 'orphan', 'young'] as const) {
      await fs.writeFile(path.join(journal, name(kind)), 'encrypted bytes');
      if (kind !== 'young') await fs.utimes(path.join(journal, name(kind)), old, old);
    }
    await writeRecycleRecord({ ...record, archive: { file: name('referenced'), encryptedKey: '', iv: '', tag: '', files: {} } });
    const unreadable = path.join(journal, `${'f'.repeat(64)}.json`);
    await fs.writeFile(unreadable, '{');
    expect(await pruneUnreferencedRecoveryArchives()).toBe(0);
    await fs.rm(unreadable);

    expect(await pruneUnreferencedRecoveryArchives()).toBe(1);
    expect((await fs.readdir(journal)).filter((entry) => entry.endsWith('.enc')).sort())
      .toEqual([name('referenced'), name('young')].sort());
    expect([...(await listPresentRecoveryArchives())].sort())
      .toEqual([name('referenced'), name('young')].sort());
    expect(await removeObsoleteRecoveryArchive('../outside.tar.gz.enc')).toBe(false);
    expect(await removeObsoleteRecoveryArchive(name('referenced'))).toBe(true);
    expect(await removeObsoleteRecoveryArchive(name('referenced'))).toBe(false);
  });

  it('reconciles real on-disk journal and history files under resource locks without deleting shared or multi-DB non-deleted archives', async () => {
    await requestWorktreeRecycle(meta.sessionId);
    const baseRecord = (await readRecycleRecord(meta.path))!;
    const journal = path.join(state.root, 'worktree-recycle');
    const sharedEnc = `${baseRecord.id}-a111.tar.gz.enc`;
    const soloDeletedEnc = `${baseRecord.id}-b222.tar.gz.enc`;
    await fs.writeFile(path.join(journal, sharedEnc), 'shared encrypted bytes');
    await fs.writeFile(path.join(journal, soloDeletedEnc), 'deleted encrypted bytes');

    const secondPath = path.join(meta.baseRepo, '.cindy-worktrees', 'two');
    await fs.mkdir(secondPath, { recursive: true });
    await requestWorktreeRecycle(meta.sessionId, [secondPath]);
    const secondMeta = { ...meta, sessionId: 'second-owner', name: 'two', path: secondPath };
    const secondRecord = {
      ...baseRecord,
      id: (await import('../worktree/resourceLock')).worktreeResourceId(await physicalWorktreeKey(secondPath)),
      generation: 'second-owner:2026-09-08T00:00:00Z',
      meta: secondMeta,
    };

    await writeRecycleRecord({
      ...baseRecord,
      phase: 'removed',
      snapshot: { head: 'a'.repeat(40), tree: 'b'.repeat(40), indexTree: 'c'.repeat(40), commit: 'd'.repeat(40), ref: 'refs/cindy/worktree-recovery/one', indexHash: 'e'.repeat(64) },
      archive: { file: sharedEnc, encryptedKey: '', iv: '', tag: '', files: {} },
    });
    await writeRecycleRecord({
      ...baseRecord,
      phase: 'restored',
      archive: { file: sharedEnc, encryptedKey: '', iv: '', tag: '', files: {} },
    });
    await writeRecycleRecord({
      ...secondRecord,
      phase: 'removed',
      snapshot: { head: 'a'.repeat(40), tree: 'b'.repeat(40), indexTree: 'c'.repeat(40), commit: 'f'.repeat(40), ref: 'refs/cindy/worktree-recovery/two', indexHash: 'e'.repeat(64) },
      archive: { file: sharedEnc, encryptedKey: '', iv: '', tag: '', files: {} },
    });

    const thirdPath = path.join(meta.baseRepo, '.cindy-worktrees', 'three');
    await fs.mkdir(thirdPath, { recursive: true });
    const thirdRecord = {
      ...baseRecord,
      id: (await import('../worktree/resourceLock')).worktreeResourceId(await physicalWorktreeKey(thirdPath)),
      generation: 'third-owner:2026-09-08T00:00:00Z',
      meta: { ...meta, sessionId: 'third-owner', name: 'three', path: thirdPath },
      phase: 'removed' as const,
      snapshot: { head: 'a'.repeat(40), tree: 'b'.repeat(40), indexTree: 'c'.repeat(40), commit: '1'.repeat(40), ref: 'refs/cindy/worktree-recovery/three', indexHash: 'e'.repeat(64) },
      archive: { file: soloDeletedEnc, encryptedKey: '', iv: '', tag: '', files: {} },
    };
    await writeRecycleRecord(thirdRecord);

    expect(
      await releaseObsoleteRecoverySnapshots(async () => [
        { id: meta.sessionId, status: 'deleted', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null },
        { id: 'second-owner', status: 'archived', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null },
        { id: 'third-owner', status: 'deleted', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null },
        { id: 'third-owner', status: 'archived', source: 'desktop', currentDatabase: false, workingDir: null, worktreePath: null },
      ]),
    ).toBe(0);
    expect([...(await listPresentRecoveryArchives())].sort()).toEqual([sharedEnc, soloDeletedEnc].sort());

    expect(
      await releaseObsoleteRecoverySnapshots(async () => [
        { id: meta.sessionId, status: 'deleted', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null },
        { id: 'second-owner', status: 'archived', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null },
        { id: 'third-owner', status: 'deleted', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null },
        { id: 'third-owner', status: 'deleted', source: 'desktop', currentDatabase: false, workingDir: null, worktreePath: null },
      ]),
    ).toBe(1);
    expect([...(await listPresentRecoveryArchives())]).toEqual([sharedEnc]);
  });
  it('keeps a request waiting when the owner task is no longer archived, even if the directory is gone', async () => {
    removable = false;
    await fs.rm(meta.path, { recursive: true });
    expect(await recycle()).toBe(false);
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });
  it.each(['active', null, 'unknown'])('protects a %s reference in another local database', async (status) => {
    state.refs.push({ ...state.refs[0], id: 'borrower', status, currentDatabase: false });
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });
  it('does not exclude an identical task id in another database', async () => {
    state.refs.push({ ...state.refs[0], status: 'active', currentDatabase: false });
    expect(await recycle()).toBe(false);
  });
  it('terminal references release the shared resource once all runtimes have stopped', async () => {
    state.refs.push({ ...state.refs[0], id: 'borrower', currentDatabase: false });
    expect(await recycle()).toBe(true);
  });
  it('protects a terminal task with an active runtime lease', async () => {
    state.runtimes.add(await physicalWorktreeKey(meta.path));
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('protects a worktree borrowed by another isolated profile until release', async () => {
    const actual = await vi.importActual<typeof import('../worktree/runtimeLeases')>('../worktree/runtimeLeases');
    vi.mocked(readWorktreeRuntimePaths).mockImplementation(actual.readWorktreeRuntimePaths);
    const borrowerProfile = path.join(state.root, 'profile-a');
    const ownerProfile = path.join(state.root, 'profile-b');
    for (const profile of [borrowerProfile, ownerProfile]) {
      await fs.mkdir(path.join(profile, '.dev-instances'), { recursive: true });
    }
    state.userData = borrowerProfile;
    const lease = await seedLegacySharedRuntimeLease(path.join(state.root, 'app-data'), meta.path, path.join(meta.baseRepo, '.git', 'worktrees', 'one', 'locked'));
    const release = lease ? () => releaseWorktreeRuntimeLease(lease) : null;
    expect(release).not.toBeNull();
    try {
      state.userData = ownerProfile;
      expect(await recycle()).toBe(false);
      expect(snapshot).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
      expect(await readWorktreeRuntimePaths()).toEqual(new Set([await physicalWorktreeKey(meta.path)]));

      await release!();
      expect(await readWorktreeRuntimePaths()).toEqual(new Set());
      expect(await recycle()).toBe(true);
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await release?.();
    }
  });
  it('protects borrowed source when the owner still reads only profile-local leases', async () => {
    const borrowerProfile = path.join(state.root, 'profile-a');
    const ownerProfile = path.join(state.root, 'legacy-profile');
    vi.mocked(readWorktreeRuntimePaths).mockImplementation(async () => {
      const directory = path.join(state.userData, 'worktree-runtime-leases');
      const names = await fs.readdir(directory).catch(() => [] as string[]);
      return new Set(await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) =>
        JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')).path as string)));
    });
    state.userData = borrowerProfile;
    const lease = await seedLegacySharedRuntimeLease(path.join(state.root, 'app-data'), meta.path, path.join(meta.baseRepo, '.git', 'worktrees', 'one', 'locked'));
    const release = lease ? () => releaseWorktreeRuntimeLease(lease) : null;
    try {
      state.userData = ownerProfile;
      expect(await readWorktreeRuntimePaths()).toEqual(new Set());
      expect(await recycle()).toBe(false);
      expect(snapshot).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
      await release!();
      expect(await recycle()).toBe(true);
    } finally { await release?.(); }
  });
  it('protects a borrower running in a subdirectory', async () => {
    state.refs.push({ ...state.refs[0], id: 'borrower', status: 'active', workingDir: path.join(meta.path, 'src'), worktreePath: null });
    expect(await recycle()).toBe(false);
  });
  it('preserves when any local reference source is unreadable', async () => {
    query.mockRejectedValue(new Error('database locked'));
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('keeps the sentinel outside the snapshot/removal flow', async () => {
    await fs.writeFile(path.join(meta.path, '.worktree-keep'), '');
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('never snapshots the parent repository when .git is missing', async () => {
    await fs.rm(path.join(meta.path, '.git'));
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('keeps the live index/files when Git snapshot creation fails', async () => {
    snapshot.mockRejectedValue(new Error('unmerged index'));
    expect(await recycle()).toBe(false);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
  });
  it('cancels without reapplying a stash when the task becomes active during snapshotting', async () => {
    snapshot.mockImplementation(async () => { removable = false; return { head: 'head' }; });
    expect(await recycle()).toBe(false);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
    expect(git.mock.calls.some(([args]) => args.includes('stash'))).toBe(false);
  });
  it('rechecks a newly active borrower after the snapshot', async () => {
    snapshot.mockImplementation(async () => { state.refs.push({ ...state.refs[0], id: 'new', status: 'active' }); return { head: 'head' }; });
    expect(await recycle()).toBe(false);
  });
  it('supports a changed branch or detached HEAD by recording the actual content baseline', async () => {
    meta.branch = 'cindy/old-name';
    expect(await recycle()).toBe(true);
    expect((await readRecycleRecord(meta.path))?.snapshot?.head).toBe('actual-head');
  });
  it('records the request before removal and survives re-reading the journal', async () => {
    await requestWorktreeRecycle(meta.sessionId);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('pending');
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
  });
  it('old requests cannot replace a newer generation journal', async () => {
    const old = meta;
    meta = { ...meta, generation: 'successor' }; state.registry.set(meta.sessionId, meta);
    await requestWorktreeRecycle(meta.sessionId);
    expect(await recycleManagedWorktree(old, { canRemove: async () => true })).toBe(false);
    expect((await readRecycleRecord(meta.path))?.generation).toBe('successor');
  });
  it('a recreated directory at the same path does not satisfy an old request', async () => {
    await requestWorktreeRecycle(meta.sessionId);
    await fs.rename(meta.path, `${meta.path}-old`);
    await fs.mkdir(meta.path);
    await fs.writeFile(path.join(meta.path, 'replacement.txt'), 'keep');
    expect(await recycle()).toBe(false);
    expect((await readRecycleRecord(meta.path))?.reason).toBe('directory-replaced');
  });
  it('pauses and preserves a directory when the old inode was rounded', async () => {
    await requestWorktreeRecycle(meta.sessionId);
    const record = (await readRecycleRecord(meta.path))!;
    await writeRecycleRecord({ ...record, directoryIdentity: '1:19140298416496220:1700000000000' });
    expect(await recycle()).toBe(false);
    expect(await readRecycleRecord(meta.path)).toMatchObject({
      reason: 'legacy-identity-unprovable', retryPolicy: { state: 'paused' },
    });
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
  });
  it.each(['saved file', 'empty folders'])('resumes a partial EBUSY deletion with %s remaining', async (residue) => {
    const actual = await vi.importActual<typeof import('../worktree/runtimeLeases')>('../worktree/runtimeLeases');
    vi.mocked(readWorktreeRuntimePaths).mockImplementation(actual.readWorktreeRuntimePaths);
    const borrowerProfile = path.join(state.root, 'borrower-profile');
    for (const profile of [state.root, borrowerProfile]) {
      await fs.mkdir(path.join(profile, '.dev-instances'), { recursive: true });
    }
    const rm = fs.rm;
    const draft = path.join(meta.path, 'draft.txt');
    const nestedFolder = path.join(meta.path, 'src', 'nested');
    await fs.mkdir(nestedFolder, { recursive: true });
    const fail = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === meta.path) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return rm(target, options);
    });
    git.mockImplementation(async (args: string[]) => {
      if (args.includes('--show-toplevel')) return { stdout: meta.path };
      if (args.includes('--git-common-dir')) return { stdout: path.join(meta.baseRepo, '.git') };
      if (args.includes('--git-dir')) return { stdout: path.join(meta.baseRepo, '.git', 'worktrees', 'one') };
      if (args.includes('remove')) {
        await rm(path.join(meta.path, '.git'), { force: true });
        if (residue === 'empty folders') await rm(draft, { force: true });
        throw new Error('EBUSY');
      }
      return { stdout: '' };
    });
    expect(await recycle()).toBe(false);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removing');
    expect(state.registry.has(meta.sessionId)).toBe(true);
    await expect(fs.stat(path.join(meta.path, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    state.userData = borrowerProfile;
    if (residue === 'saved file') expect(await fs.readFile(draft, 'utf8')).toBe('uncommitted contents');
    else expect(await fs.readdir(meta.path)).toEqual(['src']);
    state.userData = '';
    fail.mockRestore();
    expect(await recycle()).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
    expect(state.registry.has(meta.sessionId)).toBe(false);
  });
  it('does not report success when Git returns success but the directory remains', async () => {
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => args.includes('remove') ? { stdout: '' } : originalGit(args));
    expect(await recycle()).toBe(false);
    expect(state.registry.has(meta.sessionId)).toBe(true);
    expect((await readRecycleRecord(meta.path))?.reason).toBe('directory-still-present');
  });
  it('retains a new HEAD or staged change arriving after snapshotting', async () => {
    baselineMatches.mockResolvedValue(false);
    expect(await recycle()).toBe(false);
    expect((await readRecycleRecord(meta.path))?.reason).toBe('git-baseline-changed');
    expect(git.mock.calls.some(([args]) => args.includes('remove'))).toBe(false);
  });
  it('rechecks content after marking removal and preserves a late editor write', async () => {
    baselineMatches.mockImplementationOnce(async () => {
      await fs.writeFile(path.join(meta.path, 'late-editor-write.txt'), 'keep me');
      return true;
    }).mockResolvedValueOnce(false);
    expect(await recycle()).toBe(false);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('snapshotted');
    expect((await readRecycleRecord(meta.path))?.reason).toBe('git-baseline-changed-before-removal');
    expect(git.mock.calls.some(([args]) => args.includes('remove'))).toBe(false);
    expect(await fs.readFile(path.join(meta.path, 'late-editor-write.txt'), 'utf8')).toBe('keep me');
    expect(state.registry.has(meta.sessionId)).toBe(true);
  });
  it('persists a shared owner request before the last borrower status write', async () => {
    await requestWorktreeRecycle('borrower', [meta.path]);
    expect((await readRecycleRecord(meta.path))?.meta.sessionId).toBe(meta.sessionId);
  });
  it('protects an unknown registration sharing the physical directory', async () => {
    state.registry.set('unknown', { ...meta, sessionId: 'unknown' });
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('preserves an externally locked Git worktree', async () => {
    const gitDir = path.join(meta.baseRepo, '.git', 'worktrees', 'one');
    await fs.mkdir(gitDir, { recursive: true });
    await fs.writeFile(path.join(gitDir, 'locked'), 'external use');
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('pauses immediately as submodule-unsupported when an indexed submodule directory is non-empty', async () => {
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => args.includes('--stage')
      ? { stdout: `160000 ${'a'.repeat(40)} 0\tchild\0` } : originalGit(args));
    await fs.mkdir(path.join(meta.path, 'child'), { recursive: true });
    await fs.writeFile(path.join(meta.path, 'child', '.git'), 'gitdir: ../modules/child\n');
    expect(await recycle()).toBe(false);
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
    expect(state.registry.has(meta.sessionId)).toBe(true);
    const paused = (await readRecycleRecord(meta.path))!;
    expect(paused.reason).toBe('submodule-unsupported');
    expect(paused.retryPolicy?.state).toBe('paused');
    expect(paused.attempts).toBe(1);
  });
  it('recycles worktrees whose indexed submodule placeholder directory is uninitialized and empty', async () => {
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => args.includes('--stage')
      ? { stdout: `160000 ${'a'.repeat(40)} 0\tchild\0` } : originalGit(args));
    await fs.mkdir(path.join(meta.path, 'child'), { recursive: true });
    expect(await recycle()).toBe(true);
    expect(snapshot).toHaveBeenCalledOnce();
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
  });
  it('pauses as submodule-unsupported when an indexed submodule path is a regular file or symlink', async () => {
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => args.includes('--stage')
      ? { stdout: `160000 ${'a'.repeat(40)} 0\tchild\0` } : originalGit(args));
    await fs.writeFile(path.join(meta.path, 'child'), 'not a directory');
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
    const paused = (await readRecycleRecord(meta.path))!;
    expect(paused.reason).toBe('submodule-unsupported');
    expect(paused.retryPolicy?.state).toBe('paused');
  });
  it('preserves submodule metadata even after its gitlink was removed from the index', async () => {
    await fs.mkdir(path.join(meta.baseRepo, '.git', 'worktrees', 'one', 'modules', 'child'), { recursive: true });
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
    expect(state.registry.has(meta.sessionId)).toBe(true);
    const paused = (await readRecycleRecord(meta.path))!;
    expect(paused.reason).toBe('submodule-unsupported');
    expect(paused.retryPolicy?.state).toBe('paused');
  });
  it('rejects a Git link pointing at another repository', async () => {
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[], cwd: string) => args.includes('--git-common-dir') && cwd === meta.path
      ? { stdout: path.join(state.root, 'different-repo', '.git') } : originalGit(args, cwd));
    expect(await recycle()).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('tolerates cross-reboot stat.dev drift on the same volume when inode and birthtime match', async () => {
    await requestWorktreeRecycle(meta.sessionId);
    const stat = await fs.lstat(meta.path, { bigint: true });
    const record = (await readRecycleRecord(meta.path))!;
    await writeRecycleRecord({ ...record, directoryIdentity: formatDirectoryIdentity({ ...stat, dev: stat.dev + 77n }) });
    expect(await recycle()).toBe(true);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
  });

  it('pauses immediately as unmerged-conflict without retrying or modifying conflicted files', async () => {
    const { WorktreeUnmergedIndexError } = await import('../worktree/contentSnapshot');
    snapshot.mockRejectedValue(new WorktreeUnmergedIndexError());
    expect(await recycle()).toBe(false);
    expect(await recycle()).toBe(false);
    expect(snapshot).toHaveBeenCalledTimes(1);
    const record = (await readRecycleRecord(meta.path))!;
    expect(record.reason).toBe('unmerged-conflict');
    expect(record.retryPolicy?.state).toBe('paused');
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('uncommitted contents');
  });

  it('allows explicit discard on an unmerged worktree when unchanged, and aborts safely if edited', async () => {
    const { WorktreeUnmergedIndexError } = await import('../worktree/contentSnapshot');
    snapshot.mockRejectedValue(new WorktreeUnmergedIndexError());
    await requestWorktreeRecycle(meta.sessionId);
    await requestWorktreeRecycle(meta.sessionId, [meta.path], true);
    const frozen = (await readRecycleRecord(meta.path))!;
    expect(frozen.discardRecovery).toBe(true);
    expect(frozen.discardUnmerged).toMatchObject({ head: 'actual-head', tree: 'unmerged-tree' });

    unmergedDiscardMatches.mockResolvedValueOnce(false);
    expect(await recycle()).toBe(false);
    const edited = (await readRecycleRecord(meta.path))!;
    expect(edited.discardRecovery).toBeUndefined();
    expect(edited.discardUnmerged).toBeUndefined();
    expect(edited.reason).toBe('unmerged-conflict');
    expect(edited.retryPolicy?.state).toBe('paused');

    await requestWorktreeRecycle(meta.sessionId, [meta.path], true);
    const resumed = (await readRecycleRecord(meta.path))!;
    expect(resumed.retryPolicy?.state).toBe('retrying');
    expect(resumed.reason).toBeUndefined();
    unmergedDiscardMatches.mockResolvedValue(true);
    expect(await recycle()).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    const done = (await readRecycleRecord(meta.path))!;
    expect(done.phase).toBe('removed');
    expect(done.discardUnmerged).toBeUndefined();
    expect(done.snapshot).toBeUndefined();
  });

  it('CAS-deletes a zero-commit managed branch and pins HEAD after releasing the synthetic commit', async () => {
    const headSha = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);
    const commitSha = 'c'.repeat(40);
    const recoveryRef = 'refs/cindy/worktree-recovery/test/clean';
    snapshot.mockResolvedValue({
      head: headSha, headRef: 'refs/heads/cindy/one', tree: treeSha, indexTree: treeSha,
      commit: commitSha, ref: recoveryRef, indexHash: 'd'.repeat(64), untracked: true,
    });
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes(`${headSha}^{tree}`)) return { stdout: `${treeSha}\n` };
      if (args[0] === 'for-each-ref' && args.includes('--contains')) {
        return { stdout: 'refs/heads/cindy/one\nrefs/heads/main\n' };
      }
      if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)') {
        return { stdout: `${args[2]}\0${headSha}\0\0\n` };
      }
      return originalGit(args);
    });

    expect(await recycle()).toBe(true);
    expect(git).toHaveBeenCalledWith(['update-ref', '-d', 'refs/heads/cindy/one', headSha, '--no-deref'], meta.baseRepo);
    expect(git).toHaveBeenCalledWith(['update-ref', `${recoveryRef}-head`, headSha, '0'.repeat(40)], meta.baseRepo);
    expect(releaseSnapshot).toHaveBeenCalledWith(meta.baseRepo, { ref: recoveryRef, commit: commitSha });
    const record = (await readRecycleRecord(meta.path))!;
    expect(record.snapshot).toMatchObject({ head: headSha, commit: headSha, ref: `${recoveryRef}-head` });
    expect(record.discardedSnapshot).toEqual({ ref: recoveryRef, commit: commitSha });
  });

  it('preserves a clean managed branch that still has unique commits not contained in any other ref', async () => {
    const headSha = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);
    const commitSha = 'c'.repeat(40);
    const recoveryRef = 'refs/cindy/worktree-recovery/test/unique';
    snapshot.mockResolvedValue({
      head: headSha, headRef: 'refs/heads/cindy/one', tree: treeSha, indexTree: treeSha,
      commit: commitSha, ref: recoveryRef, indexHash: 'd'.repeat(64), untracked: true,
    });
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes(`${headSha}^{tree}`)) return { stdout: `${treeSha}\n` };
      if (args[0] === 'for-each-ref' && args.includes('--contains')) {
        return { stdout: 'refs/heads/cindy/one\n' };
      }
      if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)') {
        return { stdout: `${args[2]}\0${headSha}\0\0\n` };
      }
      return originalGit(args);
    });

    expect(await recycle()).toBe(true);
    expect(git).not.toHaveBeenCalledWith(['update-ref', '-d', 'refs/heads/cindy/one', headSha, '--no-deref'], meta.baseRepo);
    expect(releaseSnapshot).toHaveBeenCalledWith(meta.baseRepo, { ref: recoveryRef, commit: commitSha });
  });

  it('removes fallback residual directories including .asar archives via physical original-fs', async () => {
    const asarDir = path.join(meta.path, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Resources');
    await fs.mkdir(asarDir, { recursive: true });
    await fs.writeFile(path.join(asarDir, 'default_app.asar'), 'physical-asar-bytes');
    discardablePaths.mockResolvedValueOnce(['node_modules/']);
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => {
      if (args.includes('remove')) {
        await fs.rm(path.join(meta.path, '.git'), { force: true });
        throw new Error('git worktree remove failed');
      }
      return originalGit(args);
    });
    expect(await recycle()).toBe(true);
    expect(physicalRm).toHaveBeenCalledWith(meta.path, { recursive: true, force: true });
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
    expect(state.registry.has(meta.sessionId)).toBe(false);
  });

  it('bounds fallback physical rm retries on EBUSY without nested maxRetries and defers promptly', async () => {
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => {
      if (args.includes('remove')) {
        await fs.rm(path.join(meta.path, '.git'), { force: true });
        throw new Error('git worktree remove failed');
      }
      return originalGit(args);
    });
    const busyErr = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    physicalRm.mockImplementation(() => {
      throw busyErr;
    });
    try {
      expect(await recycle()).toBe(false);
      expect(physicalRm).toHaveBeenCalledTimes(3);
      for (const call of physicalRm.mock.calls) {
        expect(call[1]).toEqual({ recursive: true, force: true });
      }
      const record = await readRecycleRecord(meta.path);
      expect(record?.phase).toBe('removing');
      expect(record?.reason).toBe('EBUSY');
    } finally {
      physicalRm.mockReset();
    }
  });

  it('never treats a snapshot with conflictTree as clean even when tree matches HEAD', async () => {
    const headSha = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);
    const conflictTreeSha = 'e'.repeat(40);
    const commitSha = 'c'.repeat(40);
    const recoveryRef = 'refs/cindy/worktree-recovery/test/conflict-op';
    snapshot.mockResolvedValue({
      head: headSha, headRef: 'refs/heads/cindy/one', tree: treeSha, indexTree: treeSha,
      conflictTree: conflictTreeSha, commit: commitSha, ref: recoveryRef, indexHash: 'd'.repeat(64), untracked: true,
    });
    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes(`${headSha}^{tree}`)) return { stdout: `${treeSha}\n` };
      if (args[0] === 'for-each-ref' && args.includes('--contains')) return { stdout: 'refs/heads/cindy/one\nrefs/heads/main\n' };
      if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)') {
        return { stdout: `${args[2]}\0${headSha}\0\0\n` };
      }
      return originalGit(args);
    });

    expect(await recycle()).toBe(true);
    expect(git).not.toHaveBeenCalledWith(['update-ref', '-d', 'refs/heads/cindy/one', headSha, '--no-deref'], meta.baseRepo);
    expect(releaseSnapshot).not.toHaveBeenCalled();
    const record = (await readRecycleRecord(meta.path))!;
    expect(record.snapshot).toMatchObject({ commit: commitSha, ref: recoveryRef, conflictTree: conflictTreeSha });
  });

  it('accepts in-worktree snapshotted directory links during fallback removal but still rejects external links', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const realSkillDir = path.join(meta.path, '.agents', 'skills', 'demo');
    const claudeSkillsDir = path.join(meta.path, '.claude', 'skills');
    await fs.mkdir(realSkillDir, { recursive: true });
    await fs.mkdir(claudeSkillsDir, { recursive: true });
    await fs.writeFile(path.join(realSkillDir, 'SKILL.md'), '# skill');
    await fs.symlink(realSkillDir, path.join(claudeSkillsDir, 'demo'), linkType);

    discardablePaths.mockResolvedValueOnce(['unity/Library/']);
    savedTreeEntries.mockResolvedValueOnce(
      new Map([
        ['draft.txt', gitBlobEntry('uncommitted contents')],
        ['.agents/skills/demo/SKILL.md', gitBlobEntry('# skill')],
        ['.claude/skills/demo/SKILL.md', gitBlobEntry('# skill')],
      ]),
    );

    const originalGit = git.getMockImplementation()!;
    git.mockImplementation(async (args: string[]) => {
      if (args.includes('remove')) {
        throw new Error('git worktree remove failed');
      }
      return originalGit(args);
    });

    expect(await recycle()).toBe(true);
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');

    const secondPath = path.join(meta.baseRepo, '.cindy-worktrees', 'two');
    const outsideDir = path.join(state.root, 'outside-skill');
    await fs.mkdir(secondPath, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'SKILL.md'), '# external');
    await createLinkedWorktreeMetadata(secondPath);
    await fs.mkdir(path.join(secondPath, '.claude', 'skills'), { recursive: true });
    await fs.symlink(outsideDir, path.join(secondPath, '.claude', 'skills', 'ext'), linkType);

    const meta2: WorktreeMeta = { ...meta, sessionId: 's2', name: 'two', path: secondPath, generation: 'g2' };
    state.registry.set('s2', meta2);
    git.mockImplementation(async (args: string[]) => {
      if (args.includes('--show-toplevel')) return { stdout: secondPath };
      if (args.includes('--git-common-dir')) return { stdout: path.join(meta.baseRepo, '.git') };
      if (args.includes('--git-dir')) return { stdout: path.join(meta.baseRepo, '.git', 'worktrees', 'two') };
      if (args.includes('remove')) throw new Error('git worktree remove failed');
      return { stdout: '' };
    });
    discardablePaths.mockResolvedValueOnce(['unity/Library/']);
    savedTreeEntries.mockResolvedValueOnce(
      new Map([['.claude/skills/ext/SKILL.md', gitBlobEntry('# external')]]),
    );

    expect(
      await recycleManagedWorktree(meta2, { canRemove: async () => true, isSessionRuntimeAlive: () => false }),
    ).toBe(false);
    expect((await readRecycleRecord(secondPath))?.reason).toBe('residual-files-changed');
  });

  it('classifies stale Git lock files as git-locked with structured logs, recovers once cleared, and pauses if persistent', async () => {
    const gitDir = path.join(meta.baseRepo, '.git', 'worktrees', 'one');
    const indexLock = path.join(gitDir, 'index.lock');
    await fs.writeFile(indexLock, '');

    expect(await recycle()).toBe(false);
    const afterFirst = await readRecycleRecord(meta.path);
    expect(afterFirst).toMatchObject({
      phase: 'pending',
      reason: 'git-locked',
      retryPolicy: { state: 'retrying', failures: 1 },
    });
    expect(logWarn).toHaveBeenCalledWith('worktree recycle attempt failed', expect.objectContaining({
      resourceId: afterFirst!.id,
      phase: 'pending',
      reason: 'git-locked',
      state: 'retrying',
      failures: 1,
      lockName: 'index.lock',
      errorCode: 'WORKTREE_GIT_LOCKED',
    }));

    expect(await recycle()).toBe(false);
    expect(await recycle()).toBe(false);
    expect(await readRecycleRecord(meta.path)).toMatchObject({
      phase: 'pending',
      reason: 'git-locked',
      retryPolicy: { state: 'paused', failures: 3 },
    });
    expect(snapshot).not.toHaveBeenCalled();

    const transientPath = path.join(meta.baseRepo, '.cindy-worktrees', 'transient-lock');
    await fs.mkdir(transientPath, { recursive: true });
    await createLinkedWorktreeMetadata(transientPath);
    const transientGitDir = path.join(meta.baseRepo, '.git', 'worktrees', 'transient-lock');
    const transientLock = path.join(transientGitDir, 'HEAD.lock');
    await fs.writeFile(transientLock, '');
    const transientMeta: WorktreeMeta = { ...meta, sessionId: 's-transient', name: 'transient-lock', path: transientPath, generation: 'g-transient' };
    state.registry.set('s-transient', transientMeta);
    state.refs.push({ id: 's-transient', status: 'archived', source: 'desktop', workingDir: transientPath, worktreePath: transientPath, currentDatabase: true });
    git.mockImplementation(async (args: string[]) => {
      if (args.includes('--show-toplevel')) return { stdout: transientPath };
      if (args.includes('--git-common-dir')) return { stdout: path.join(meta.baseRepo, '.git') };
      if (args.includes('--git-dir')) return { stdout: transientGitDir };
      if (args.includes('remove')) await fs.rm(transientPath, { recursive: true });
      return { stdout: '' };
    });

    expect(await recycleManagedWorktree(transientMeta, { canRemove: async () => true })).toBe(false);
    expect(await readRecycleRecord(transientPath)).toMatchObject({
      reason: 'git-locked',
      retryPolicy: { state: 'retrying', failures: 1 },
    });
    await fs.rm(transientLock);
    expect(await recycleManagedWorktree(transientMeta, { canRemove: async () => true })).toBe(true);
    expect((await readRecycleRecord(transientPath))?.phase).toBe('removed');
  });
});
