import { isSharedTaskPeer, type SharedTaskListItem } from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { mobileHomeSessionItems, type MobileHomePresentation, type MobileHomeSessionLike } from '@cindy/maker-shared/mobile-home';
import type { RemoteSessionListItem } from './sessionList';

export type SharedHomeRow =
  | { key: string; item: RemoteSessionListItem; role: SharedHomeRole; task?: never }
  | { key: string; role: 'owned'; task: SharedTaskListItem; item?: never };

export type SharedHomeRole = 'owned' | 'joined';

const sharedHomeSessionKey = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);
const NO_OWNED_SHARED_SESSIONS: ReadonlySet<string> = new Set();

export function indexOwnedSharedHomeSessions(
  owned: readonly Pick<SharedTaskListItem, 'hostDeviceId' | 'sessionId'>[],
): ReadonlySet<string> {
  return owned.length ? new Set(owned.map(task => sharedHomeSessionKey(task.hostDeviceId, task.sessionId)))
    : NO_OWNED_SHARED_SESSIONS;
}

type SharedSessionIdentity = Pick<MobileHomeSessionLike, 'id' | 'deviceLinkDeviceId'>;

function isOwnedSharedHomeSession(session: SharedSessionIdentity, owned: ReadonlySet<string> | undefined) {
  return !!session.deviceLinkDeviceId && !!owned?.size && owned.has(sharedHomeSessionKey(session.deviceLinkDeviceId, session.id));
}

export function isSharedHomeSession(session: SharedSessionIdentity, owned?: ReadonlySet<string>) {
  return isSharedTaskPeer(session.deviceLinkDeviceId) || isOwnedSharedHomeSession(session, owned);
}

/** Group presentation only: routing IDs, store contents and grants stay untouched. */
export function splitSharedHomeGroup(home: MobileHomePresentation, owned: readonly (SharedTaskListItem & { source?: string | null })[], options: {
  sessions: readonly MobileHomeSessionLike[];
  searchQuery: string;
  statusFilter: string;
}): { home: MobileHomePresentation; rows: SharedHomeRow[] } {
  const owns = (session: MobileHomeSessionLike, task: SharedTaskListItem) =>
    session.id === task.sessionId && session.deviceLinkDeviceId === task.hostDeviceId;
  const ownedKeys = indexOwnedSharedHomeSessions(owned);
  const isShared = (item: RemoteSessionListItem) => isSharedHomeSession(item.session, ownedKeys);
  const all = mobileHomeSessionItems(home);
  const rows: SharedHomeRow[] = all.filter(isShared)
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
    .map(item => {
      const session = item.session as MobileHomeSessionLike;
      const role: SharedHomeRole = isOwnedSharedHomeSession(session, ownedKeys) ? 'owned' : 'joined';
      return { key: `shared:${session.deviceLinkDeviceId}:${session.id}`, item, role };
    });
  // Discovery is account-level even before same-account remote control is allowed.
  // Don't recreate a row that the active search/status filter intentionally hid.
  for (const task of owned) {
    if (!CINDY_MAKE_ENABLED && (task.source === undefined || isCindyMakeSource(task.source))) continue;
    if (options.sessions.some(session => owns(session, task))) continue;
    if (home.selectedDeviceId && home.selectedDeviceId !== task.hostDeviceId) continue;
    if (options.statusFilter !== 'active' && options.statusFilter !== 'all') continue;
    if (!task.title.toLocaleLowerCase().includes(options.searchQuery.trim().toLocaleLowerCase())) continue;
    rows.push({ key: `shared:${task.sharedTaskId}`, role: 'owned', task });
  }
  return {
    rows,
    home: {
      ...home,
      pinned: home.pinned.filter(item => !isShared(item)),
      chats: home.chats.filter(item => !isShared(item)),
      projects: home.projects.map(project => {
        const sessions = project.sessions.filter(item => !isShared(item));
        return { ...project, sessions, sessionCount: sessions.reduce((count, item) => count + (item.automationGroup?.sessionCount ?? 1), 0) };
      }).filter(project => project.sessions.length > 0),
    },
  };
}
