import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { listMessagesForAgentHandoff } from '../localDb/agentHandoffHistory.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { buildHandoffText } from '../maker-ipc/agentHandoff.js';
import type { createAgentHandoffPending } from '../maker-ipc/agentHandoffPending.js';
import { prepareHandoffWorktree, type HandoffWorktreeDeps } from '../maker-ipc/handoffWorktree.js';
import { bindHookWorktree } from './bindHookWorktree.js';
import { hasInboxBinding, imRouteColumns, isBoundInboxSession, isInboxImSource } from './inboxBinding.js';
import { queryRoot } from './projectAccess.js';

interface OrdinarySendPorts {
  maker: Pick<Maker, 'getSession' | 'closeSessionIfCurrent'>;
  routeHeld?: boolean;
  requestedDir?: string;
  assertCurrent?(): void;
  pending: Pick<ReturnType<typeof createAgentHandoffPending>, 'set' | 'readGeneration'>;
  worktree(assertCurrent: () => void): Omit<HandoffWorktreeDeps, 'createId'>;
  discard(path: string, assertCurrent: () => void | Promise<void>): Promise<unknown>;
  activated(patch: { workingDir: string; worktreePath: string; sdkSessionId: null }): void;
}

export async function promoteProjectQuery(
  id: string, signal: AbortSignal | undefined, ports: OrdinarySendPorts,
): Promise<string | undefined> {
  const live = ports.maker.getSession(id);
  if (live?.workDir && getManagedWorktreeBasePath(live.workDir.replaceAll('\\', '/'))) return;
  const requestedDir = ports.requestedDir || live?.workDir;
  const scratch = (dir: string | undefined) => !!dir && path.basename(dir) === id
    && /^\d{4}-\d{2}-\d{2}$/.test(path.basename(path.dirname(dir)));
  if (!live?.imProjectQuery && requestedDir && !scratch(requestedDir) && !scratch(live?.workDir)) return;
  const owner = getCurrentDbClientSnapshot();
  if (!owner && !live?.imProjectQuery) return;
  const check = () => {
    ports.assertCurrent?.();
    signal?.throwIfAborted();
    if (!owner || owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
  };
  check();
  const read = async () => await owner!.client.drizzle.select({
    id: sessions.id, ...imRouteColumns(sessions),
    workingDir: sessions.workingDir, projectDir: sessions.projectDir, status: sessions.status, source: sessions.source,
    workspaceKind: sessions.workspaceKind, worktreePath: sessions.worktreePath, remoteHostId: sessions.remoteHostId,
    orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead,
  }).from(sessions).where(eq(sessions.id, id)).get();
  const original = await read();
  check();
  const root = queryRoot(id, original ?? null);
  if (!root) {
    if (live?.imProjectQuery) throw new Error('The project query binding changed');
    if (original?.worktreePath && original.workingDir === original.worktreePath
      && scratch(requestedDir) && requestedDir !== original.workingDir
      && getManagedWorktreeBasePath(original.workingDir.replace(/\\/g, '/')) && isBoundInboxSession(original)) {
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
      || row.status !== 'active' || queryRoot(id, row) !== root || !isInboxImSource(row) || !hasInboxBinding(id, row)) {
      throw new Error('Project authorization changed');
    }
    return row;
  };
  const promote = async () => {
    const row = await authorized();
    if (!row.workingDir) throw new Error('The project query binding changed');
    const current = ports.maker.getSession(id);
    if (current && (current.workDir !== row.workingDir ||
      await ports.maker.closeSessionIfCurrent(current, 'runtime-refresh', { onlyIfIdle: true }) !== 'closed')) {
      throw new Error('The project query is busy');
    }
    check();
    const generation = ports.pending.readGeneration(id);
    const history = await listMessagesForAgentHandoff(id, 400);
    const handoff = history.length ? buildHandoffText(history, { fromLabel: 'Cindy', toLabel: 'Cindy' }) : '';
    await authorized();
    const worktree = ports.worktree(check);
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
        return worktree.suggestName(baseRepo);
      },
      createWorktree: async (req, opts) => {
        if (req.sessionId !== id) throw new Error('The project query binding changed');
        await verifyRepo(req.baseRepo);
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
      if (ports.maker.getSession(id)) throw new Error('The project query restarted during checkout');
      await bindHookWorktree(id, row.workingDir, root, destination, async () => { await authorized(); });
    } catch (error) {
      const cleanupGuard = async () => {
        ports.assertCurrent?.();
        if (owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
        const current = await read();
        ports.assertCurrent?.();
        if (owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
        if (current?.worktreePath === destination || current?.workingDir === destination) {
          throw new Error('The checkout is already in use');
        }
      };
      if (owner === getCurrentDbClientSnapshot() && prepared.sessionId === id && managed
        && path.resolve(destination) !== path.resolve(root)) {
        await ports.discard(destination, cleanupGuard).catch(() => undefined);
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
