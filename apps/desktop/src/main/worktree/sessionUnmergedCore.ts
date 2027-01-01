import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  WorktreeUnmergedState,
  WorktreeUnmergedStatusRequest,
  WorktreeUnmergedStatusResponse,
} from '../../shared/worktreeUnmerged.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import { readBranchMergeState } from './branchMergeState.js';
import { resolveWorktreeGitDirFast } from './conflictSnapshot.js';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits.js';
import { assertReadOnlyGitReady, createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from './readOnlyGit.js';
import { readRecycleRecord, type WorktreeRecycleRecord } from './recycleJournal.js';
import { matchesRegisteredGitCheckout } from './sessionWorktreeSizeCore.js';
import type { WorktreeMeta } from './types.js';
import { WorktreeProbeCache, WorktreeProbeQueue } from './worktreeProbeQueue.js';

const log = createLogger('sessionUnmerged');

const LIVE_TTL_MS = 5 * 60_000;
const ARCHIVED_TTL_MS = 30 * 60_000;
const ARCHIVED_MERGED_TTL_MS = 24 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;
const REFRESH_INTERVAL_MS = 10_000;
const PROBE_TIMEOUT_MS = 20_000;
export const UNMERGED_REQUEST_BUDGET_MS = 45_000;

type SettledState = Exclude<WorktreeUnmergedState, 'unknown'>;
interface Measured {
  state: SettledState;
  archived: boolean;
  measuredAt: number;
}

const probeQueue = new WorktreeProbeQueue();
const probeCache = new WorktreeProbeCache<Measured>(
  probeQueue,
  value => value.archived ? value.state === 'none' ? ARCHIVED_MERGED_TTL_MS : ARCHIVED_TTL_MS : LIVE_TTL_MS,
  RETRY_MS,
);

export interface SessionUnmergedDeps {
  readRegistry(): readonly WorktreeMeta[];
  isCurrent(): boolean;
  readRecord?(worktreePath: string, sessionId: string): Promise<WorktreeRecycleRecord | null>;
  statusArgs?(cwd: string, budget: ReadOnlyGitBudget): Promise<string[]>;
  cache?: WorktreeProbeCache<Measured>;
}

export function createSessionUnmergedCache(isBusy?: () => boolean): WorktreeProbeCache<Measured> {
  return new WorktreeProbeCache<Measured>(new WorktreeProbeQueue(isBusy), LIVE_TTL_MS, RETRY_MS);
}

async function readCandidates(owner: CurrentDbClientSnapshot, sessionIds: readonly string[]) {
  const rows = await owner.client.query<{ id: string; worktreePath: string }>(
    `SELECT s.id AS id, s.worktree_path AS worktreePath FROM sessions s
      WHERE s.id IN (${sessionIds.map(() => '?').join(', ')})
        AND s.remote_host_id IS NULL AND s.status <> 'deleted' AND s.worktree_path <> ''
        AND NOT EXISTS (
          SELECT 1 FROM sessions peer JOIN session_pr_refs ref ON ref.session_id = peer.id
          WHERE peer.worktree_path = s.worktree_path
            AND ref.removed_at IS NULL AND ref.association_source = 'explicit'
        )`,
    [...sessionIds],
  );
  return new Map(rows.map(row => [row.id, row.worktreePath]));
}

function samePath(left: string, right: string): boolean {
  return path.isAbsolute(left) && path.isAbsolute(right) && path.relative(left, right) === '';
}

async function fileIdentity(file: string): Promise<string> {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

async function readStartCommit(gitDir: string): Promise<string | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path.join(gitDir, 'logs', 'HEAD'), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
    return /^[a-f0-9]+ ([a-f0-9]{40}|[a-f0-9]{64}) /.exec(buffer.toString('latin1', 0, bytesRead))?.[1] ?? null;
  } finally {
    await handle.close();
  }
}

function parseStatus(stdout: string): { head: string | null; dirty: boolean } {
  let head: string | null = null;
  for (const entry of stdout.split('\0')) {
    if (!entry) continue;
    if (!entry.startsWith('# ')) return { head, dirty: true };
    if (entry.startsWith('# branch.oid ')) head = entry.slice('# branch.oid '.length).trim();
  }
  return { head: head && /^[a-f0-9]+$/.test(head) ? head : null, dirty: false };
}

async function probeLive(
  meta: WorktreeMeta,
  directory: string,
  gitDir: string,
  budget: ReadOnlyGitBudget,
  statusArgs: SessionUnmergedDeps['statusArgs'],
): Promise<SettledState | null> {
  await assertReadOnlyGitReady(directory, budget);
  const command = await statusArgs?.(directory, budget) ?? ['status', '--ignore-submodules=none'];
  const { stdout } = await readOnlyGitExec(
    [...command, '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'],
    directory, budget, { maxBuffer: GIT_LISTING_MAX_BUFFER },
  );
  const status = parseStatus(stdout);
  if (status.dirty) return 'uncommitted';
  if (!status.head) return null;
  return settle(await readBranchMergeState({
    baseRepo: meta.baseRepo, head: status.head, branch: meta.branch, sourceBranch: meta.sourceBranch,
    startCommit: await readStartCommit(gitDir), budget,
  }));
}

async function probeArchived(record: WorktreeRecycleRecord, budget: ReadOnlyGitBudget): Promise<SettledState | null> {
  const { meta, snapshot } = record;
  if (!snapshot) return 'none';
  await assertReadOnlyGitReady(meta.baseRepo, budget);
  const { stdout } = await readOnlyGitExec(['rev-parse', '--verify', `${snapshot.head}^{tree}`], meta.baseRepo, budget);
  const headTree = stdout.trim();
  if (snapshot.tree !== headTree || snapshot.indexTree !== headTree) return 'uncommitted';
  return settle(await readBranchMergeState({
    baseRepo: meta.baseRepo, head: snapshot.head, branch: meta.branch, sourceBranch: meta.sourceBranch, budget,
  }));
}

function settle(verdict: Awaited<ReturnType<typeof readBranchMergeState>>): SettledState | null {
  return verdict === 'merged' ? 'none' : verdict === 'unmerged' ? 'unmerged' : null;
}

async function resolveLiveCheckout(meta: WorktreeMeta, signal: AbortSignal) {
  let directory: string;
  try {
    if (!(await fs.lstat(meta.path, { bigint: true })).isDirectory()) return null;
    directory = await fs.realpath(meta.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!(await matchesRegisteredGitCheckout(directory, meta.baseRepo, signal))) return null;
  const gitDir = await resolveWorktreeGitDirFast(directory);
  return gitDir ? { directory, gitDir } : null;
}

function isUnprovisioned(meta: WorktreeMeta): boolean {
  return Boolean(meta.pendingCommit || meta.ephemeral || meta.quarantinePath || meta.backgroundCheckoutPending
    || meta.pendingSessionTransfer);
}

async function readSessionState(
  owner: CurrentDbClientSnapshot,
  sessionId: string,
  worktreePath: string,
  registry: readonly WorktreeMeta[],
  refresh: boolean,
  signal: AbortSignal,
  deps: SessionUnmergedDeps,
): Promise<WorktreeUnmergedState> {
  const owned = (meta: WorktreeMeta) => meta.ownerStamp === undefined || meta.ownerStamp.dataOwnerId === owner.userId;
  const cache = deps.cache ?? probeCache;
  const measure = async (
    key: string, identity: string, archived: boolean, probe: (budget: ReadOnlyGitBudget) => Promise<SettledState | null>,
  ): Promise<WorktreeUnmergedState> => {
    const previous = cache.peek(key, identity);
    const recent = previous !== null && Date.now() - previous.measuredAt < REFRESH_INTERVAL_MS;
    const measured = await cache.read(key, identity, async (shared, _admission, markAttemptStarted) => {
      if (!deps.isCurrent()) return undefined;
      markAttemptStarted();
      const budget = createReadOnlyGitBudget({
        signal: shared, timeoutMs: PROBE_TIMEOUT_MS, assertBeforeSpawn: () => {
          if (!deps.isCurrent()) throw new Error('data owner changed');
        },
      });
      try {
        const state = await probe(budget);
        return state ? { state, archived, measuredAt: Date.now() } : null;
      } catch (error) {
        if (!shared.aborted) log.warn('could not read merge state', { error: error instanceof Error ? error.name : 'unknown' });
        return null;
      }
    }, { wait: true, signal, refresh: refresh && !archived && !recent });
    return (measured ?? cache.peek(key, identity))?.state ?? 'unknown';
  };

  const meta = registry.find(entry => entry.sessionId === sessionId);
  if (meta) {
    if (!owned(meta) || isUnprovisioned(meta) || !samePath(meta.path, worktreePath)) return 'none';
    const checkout = await resolveLiveCheckout(meta, signal);
    if (!checkout) return 'unknown';
    const identity = JSON.stringify([
      meta.baseRepo, meta.branch, meta.sourceBranch, checkout.gitDir,
      await fileIdentity(path.join(checkout.gitDir, 'index')),
      await fileIdentity(path.join(checkout.gitDir, 'logs', 'HEAD')),
    ]);
    return measure(JSON.stringify([owner.userId, sessionId]), identity, false,
      budget => probeLive(meta, checkout.directory, checkout.gitDir, budget, deps.statusArgs));
  }
  if (registry.some(entry => samePath(entry.path, worktreePath))) return 'none';
  const record = await (deps.readRecord ?? readRecycleRecord)(worktreePath, sessionId);
  if (!record || !owned(record.meta) || record.meta.ephemeral) return 'none';
  if (record.phase !== 'removed') return 'unknown';
  return measure(JSON.stringify([owner.userId, sessionId]),
    JSON.stringify([record.id, record.generation, record.meta.sourceBranch, record.snapshot?.commit ?? null]), true,
    budget => probeArchived(record, budget));
}

export async function readSessionUnmergedStatus(
  owner: CurrentDbClientSnapshot | null,
  request: WorktreeUnmergedStatusRequest,
  signal: AbortSignal,
  deps: SessionUnmergedDeps,
): Promise<WorktreeUnmergedStatusResponse> {
  const sessionIds = [...new Set(request.sessionIds)];
  const allUnknown = () => ({ items: sessionIds.map(sessionId => ({ sessionId, state: 'unknown' as const })) });
  const isCurrent = () => !signal.aborted && deps.isCurrent() && owner === getCurrentDbClientSnapshot();
  if (!owner || !sessionIds.length || !isCurrent()) return allUnknown();
  const candidates = await readCandidates(owner, sessionIds);
  if (!isCurrent()) return allUnknown();
  const registry = candidates.size ? deps.readRegistry() : [];
  const items = await Promise.all(sessionIds.map(async sessionId => {
    const worktreePath = candidates.get(sessionId);
    if (!worktreePath) return { sessionId, state: 'none' as const };
    try {
      return {
        sessionId,
        state: await readSessionState(owner, sessionId, worktreePath, registry, request.refresh === true, signal, deps),
      };
    } catch (error) {
      log.warn('could not inspect worktree', { error: error instanceof Error ? error.name : 'unknown' });
      return { sessionId, state: 'unknown' as const };
    }
  }));
  return deps.isCurrent() && owner === getCurrentDbClientSnapshot() ? { items } : allUnknown();
}
