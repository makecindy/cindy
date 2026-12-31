import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { sessions } from '../localDb/schema.js';
import { imRouteColumns } from './inboxBinding.js';

export const projectQueryRouteColumns = {
  ...imRouteColumns(sessions), source: sessions.source, workspaceKind: sessions.workspaceKind,
  projectDir: sessions.projectDir, orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead,
};
type LegacyQuery = Pick<typeof sessions.$inferSelect, keyof typeof projectQueryRouteColumns> & { workingDir: string };
const pendingLegacyQueries = new WeakMap<CurrentDbClientSnapshot, Map<string, LegacyQuery>>();

export function pendingLegacyQuery(owner: CurrentDbClientSnapshot, id: string) {
  return pendingLegacyQueries.get(owner)?.get(id);
}

export function rememberLegacyQuery(owner: CurrentDbClientSnapshot, id: string, query: LegacyQuery) {
  const pending = pendingLegacyQueries.get(owner) ?? new Map<string, LegacyQuery>();
  pending.set(id, query);
  pendingLegacyQueries.set(owner, pending);
}

export async function bindHookWorktree(
  id: string, from: string, project: string, destination: string, assertCurrent: () => void,
  binding?: { authorize(): Promise<unknown>; sameRoute?: SQL },
): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('Project account unavailable');
  const checkWrite = () => {
    assertCurrent();
    if (owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
  };
  if (binding) await binding.authorize();
  checkWrite();
  const storedDestination = normalizeWorkingDirForStorage(destination) ?? destination;
  const changed = await drizzleForWrite(owner.client, checkWrite).update(sessions)
    .set({ workingDir: storedDestination, worktreePath: storedDestination, sdkSessionId: null, updatedAt: Date.now() })
    .where(and(binding?.sameRoute, eq(sessions.id, id), eq(sessions.status, 'active'),
      eq(sessions.workingDir, from), isNull(sessions.remoteHostId), isNull(sessions.worktreePath),
      from === project ? undefined : eq(sessions.projectDir, project))).run();
  if (changed.changes !== 1) throw new Error('Task workspace changed during preparation');
  if (pendingLegacyQuery(owner, id)?.workingDir === from) pendingLegacyQueries.get(owner)?.delete(id);
}
