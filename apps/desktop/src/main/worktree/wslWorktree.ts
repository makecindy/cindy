import path from 'node:path';
import type { WorktreeMeta } from './types.js';
import { captureOwnerStamp, getForRead } from './worktreeStore.js';
import { gitExec } from './gitExec.js';

import { isManagedWslPath } from './wslPath.js';
export { isManagedWslPath } from './wslPath.js';

function owned(meta: WorktreeMeta, id: string, cwd: string): boolean {
  return meta.sessionId === id && isManagedWslPath(cwd) && isManagedWslPath(meta.path)
    && !!meta.ownerStamp?.dataOwnerId && meta.ownerStamp.dataOwnerId === captureOwnerStamp().dataOwnerId
    && !meta.quarantinePath && !meta.multibox
    && path.win32.resolve(cwd) === path.win32.resolve(meta.path)
    && path.win32.resolve(cwd) === path.win32.join(meta.baseRepo, '.cindy-worktrees', meta.name);
}

export async function validatedWslRoot(id: string, cwd: string): Promise<string | null> {
  if (!isManagedWslPath(cwd)) return null;
  const meta = getForRead(id);
  if (!meta || meta.pendingCommit || !owned(meta, id, cwd)) return null;
  const options = { disableFsMonitor: true, disableAutoMaintenance: true, repairSafeDirectory: false };
  const { stdout } = await gitExec(
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'],
    cwd, options,
  );
  const [root, common, admin] = stdout.trimEnd().split(/\r?\n/);
  const normalize = (p: string) => path.win32.resolve(p);
  if (!root || !common || !admin || normalize(root) !== normalize(cwd)
    || normalize(common) !== path.win32.join(meta.baseRepo, '.git')
    || path.win32.dirname(normalize(admin)) !== path.win32.join(normalize(common), 'worktrees')) return null;
  const current = getForRead(id);
  if (!current || current.pendingCommit || current.generation !== meta.generation || !owned(current, id, cwd)) return null;
  return normalize(root);
}

type Deferred = { meta: WorktreeMeta; begin: (signal: AbortSignal) => Promise<void> };
const deferred = new Map<string, Deferred>();

export function deferWslTurn(id: string, cwd: string | undefined, begin: Deferred['begin']): (() => void) | undefined {
  if (process.platform !== 'win32' || (cwd && !isManagedWslPath(cwd))) return;
  const meta = getForRead(id);
  if (!meta?.pendingCommit || !meta.generation || !owned(meta, id, cwd ?? meta.path)) return;
  if (deferred.has(id)) throw new Error('A WSL checkout is already waiting for its snapshot');
  const entry = { meta, begin };
  deferred.set(id, entry);
  return () => {
    if (deferred.get(id) === entry) deferred.delete(id);
  };
}

export async function startWslSnapshot(meta: WorktreeMeta, signal: AbortSignal): Promise<void> {
  const item = deferred.get(meta.sessionId);
  if (!item) return;
  signal.throwIfAborted();
  if (!owned(item.meta, meta.sessionId, meta.path) || item.meta.generation !== meta.generation
    || item.meta.pendingCommit !== meta.pendingCommit) throw new Error('WSL checkout ownership changed');
  deferred.delete(meta.sessionId);
  await item.begin(signal);
  signal.throwIfAborted();
}
