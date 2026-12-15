import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { listMessagesForAgentHandoff } from '../localDb/agentHandoffHistory.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { buildHandoffText } from '../maker-ipc/agentHandoff.js';
import type { createAgentHandoffPending } from '../maker-ipc/agentHandoffPending.js';
import { prepareHandoffWorktree, type HandoffWorktreeDeps } from '../maker-ipc/handoffWorktree.js';
import { bindHookWorktree } from './bindHookWorktree.js';
import { hasInboxBinding, imRouteColumns, isInboxImSource } from './inboxBinding.js';
import { queryRoot } from './projectAccess.js';

interface OrdinarySendPorts {
  maker: Pick<Maker, 'getSession' | 'closeSessionIfCurrent'>;
  routeHeld?: boolean;
  requestedDir?: string;
  assertCurrent?(): void;
  pending: Pick<ReturnType<typeof createAgentHandoffPending>, 'set' | 'readGeneration'>;
  worktree(assertCurrent: () => void): Omit<HandoffWorktreeDeps, 'createId'>;
  discard(path: string, guards: { canRemove(): Promise<boolean>; assertWriteAllowed(): void }): Promise<unknown>;
  activated(patch: { workingDir: string; worktreePath: string; sdkSessionId: null }): void;
}

const routeColumns = {
  ...imRouteColumns(sessions), source: sessions.source, workspaceKind: sessions.workspaceKind,
  orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead,
};
const routeKeys = Object.keys(routeColumns) as (keyof typeof routeColumns)[];
type LegacyQuery = Pick<typeof sessions.$inferSelect, keyof typeof routeColumns> & { workingDir: string };
const pendingLegacyQueries = new WeakMap<CurrentDbClientSnapshot, Map<string, LegacyQuery>>();

export async function promoteProjectQuery(
  id: string, signal: AbortSignal | undefined, ports: OrdinarySendPorts,
): Promise<string | undefined> {
  const live = ports.maker.getSession(id);
  if (live?.workDir && getManagedWorktreeBasePath(live.workDir.replaceAll('\\', '/'))) return;
  const owner = getCurrentDbClientSnapshot();
  const retry = owner && pendingLegacyQueries.get(owner)?.get(id);
  const requestedDir = ports.requestedDir || live?.workDir || retry?.workingDir;
  const scratch = (dir: string | undefined) => !!dir && path.basename(dir) === id
    && /^\d{4}-\d{2}-\d{2}$/.test(path.basename(path.dirname(dir)));
  if (!retry && !live?.imProjectQuery && requestedDir && !scratch(requestedDir) && !scratch(live?.workDir)) return;
  if (!owner && !live?.imProjectQuery) return;
  const checkOwner = () => {
    ports.assertCurrent?.();
    if (!owner || owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
  };
  const check = () => {
    signal?.throwIfAborted();
    checkOwner();
  };
  check();
  const read = async () => owner!.client.drizzle.select({
    id: sessions.id, ...routeColumns,
    workingDir: sessions.workingDir, projectDir: sessions.projectDir, status: sessions.status,
    worktreePath: sessions.worktreePath, remoteHostId: sessions.remoteHostId,
  }).from(sessions).where(eq(sessions.id, id)).get();
  const original = await read();
  check();
  if (retry && (!original || original.workingDir !== retry.workingDir || routeKeys.some(key => original[key] !== retry[key])
    || (live && !live.imProjectQuery))) throw new Error('The project query binding changed');
  const legacyLocation = (live?.imProjectQuery || retry) && original?.workingDir
    && (!live || original.workingDir === live.workDir) && original.workingDir === requestedDir
    && original.projectDir === null && original.worktreePath === null && !scratch(original.workingDir)
    && original.status === 'active' && !original.remoteHostId && !original.orcaRole && !original.orcaRemoteLead
    && original.workspaceKind !== 'dialogue' && isInboxImSource(original)
    ? { workingDir: original.workingDir, requireExactWorkspaceRoot: true }
    : undefined;
  const root = queryRoot(id, original ?? null)
    ?? (legacyLocation && hasInboxBinding(id, legacyLocation) ? legacyLocation.workingDir : undefined);
  if (!root) {
    if (live?.imProjectQuery || retry) throw new Error('The project query binding changed');
    if (original?.worktreePath && original.workingDir === original.worktreePath
      && scratch(requestedDir) && requestedDir !== original.workingDir
      && isInboxImSource(original)) {
      const base = getManagedWorktreeBasePath(original.workingDir.replaceAll('\\', '/'));
      if (!base) return;
      if (!original.projectDir || path.resolve(base) !== path.resolve(original.projectDir)
        || original.status !== 'active' || original.remoteHostId || original.orcaRole || original.orcaRemoteLead
        || !hasInboxBinding(id, original)) throw new Error('Project authorization changed');
      return original.workingDir;
    }
    return;
  }
  if (!original || (!live?.imProjectQuery && !isInboxImSource(original))) return;
  const authorized = async () => {
    check();
    const row = await read();
    check();
    if (!row || row.workingDir !== original.workingDir || row.remoteHostId || row.orcaRole || row.orcaRemoteLead
      || routeKeys.some(key => row[key] !== original[key])
      || row.status !== 'active'
      || (legacyLocation ? row.projectDir !== null || row.worktreePath !== null : queryRoot(id, row) !== root)
      || !isInboxImSource(row) || !hasInboxBinding(id, legacyLocation ?? row)) {
      throw new Error('Project authorization changed');
    }
    return row;
  };
  const promote = async () => {
    const row = await authorized();
    check();
    if (!row.workingDir) throw new Error('The project query binding changed');
    const current = ports.maker.getSession(id);
    if (legacyLocation && owner) {
      if (current && current !== live) throw new Error('The project query restarted during checkout');
      const pending = pendingLegacyQueries.get(owner) ?? new Map<string, LegacyQuery>();
      pending.set(id, { ...row, workingDir: row.workingDir });
      pendingLegacyQueries.set(owner, pending);
    }
    if (current && (current.workDir !== row.workingDir ||
      await ports.maker.closeSessionIfCurrent(current, 'runtime-refresh', { onlyIfIdle: true }) !== 'closed')) {
      throw new Error('The project query is busy');
    }
    check();
    const generation = ports.pending.readGeneration(id);
    const history = await listMessagesForAgentHandoff(id, 400);
    const handoff = history.length ? buildHandoffText(history, { fromLabel: 'Cindy', toLabel: 'Cindy' }) : '';
    await authorized();
    const assertAuthorized = () => {
      check();
      if (!hasInboxBinding(id, legacyLocation ?? row)) throw new Error('Project authorization changed');
    };
    const worktree = ports.worktree(assertAuthorized);
    const verifyRepo = async (baseRepo: string) => {
      if (!path.isAbsolute(root) || !path.isAbsolute(baseRepo) || path.resolve(baseRepo) !== path.resolve(root)
        || await realpath(root) !== path.resolve(root) || await realpath(baseRepo) !== path.resolve(root)) {
        throw new Error('The repository root does not match the authorized project');
      }
      await authorized();
    };
    const prepared = await prepareHandoffWorktree({
      ...worktree,
      createId: () => id,
      suggestName: async baseRepo => {
        await verifyRepo(baseRepo);
        assertAuthorized();
        return worktree.suggestName(baseRepo);
      },
      createWorktree: async (req, opts) => {
        if (req.sessionId !== id) throw new Error('The project query binding changed');
        await verifyRepo(req.baseRepo);
        assertAuthorized();
        return worktree.createWorktree(req, opts);
      },
    }, undefined, root, { signal });
    if (!prepared.ok) throw new Error(prepared.message);
    const destination = prepared.meta.path;
    const managed = getManagedWorktreeBasePath(path.resolve(destination).replace(/\\/g, '/'));
    try {
      if (prepared.sessionId !== id || !managed || path.resolve(managed) !== path.resolve(root)
        || path.resolve(destination) === path.resolve(root)) {
        throw new Error('Unable to isolate the project checkout');
      }
      await authorized();
      const assertReady = () => {
        assertAuthorized();
        if (ports.maker.getSession(id)) throw new Error('The project query restarted during checkout');
      };
      const sameRoute = and(
        ...routeKeys.map(key => sql`${routeColumns[key]} is ${original[key]}`),
        legacyLocation ? isNull(sessions.projectDir) : undefined,
      );
      await bindHookWorktree(id, row.workingDir, root, destination, assertReady, sameRoute);
      if (legacyLocation && owner) pendingLegacyQueries.get(owner)?.delete(id);
    } catch (error) {
      const canRemove = async () => {
        checkOwner();
        const current = await read();
        checkOwner();
        return ![current?.worktreePath, current?.workingDir, ports.maker.getSession(id)?.workDir]
          .some(dir => dir && path.relative(dir, destination) === '');
      };
      if (owner === getCurrentDbClientSnapshot() && prepared.sessionId === id && managed
        && path.resolve(managed) === path.resolve(root) && path.resolve(destination) !== path.resolve(root)) {
        await ports.discard(destination, { canRemove, assertWriteAllowed: checkOwner }).catch(() => undefined);
      }
      throw error;
    }
    if (owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
    if (handoff) ports.pending.set(id, handoff, generation);
    ports.activated({ workingDir: destination, worktreePath: destination, sdkSessionId: null });
    check();
    return destination;
  };
  return ports.routeHeld ? promote() : withSessionRouteLock(id, promote, signal);
}
