import { isSharedTaskPeer } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { orcaWorkerSessionRoute } from '@/lib/orcaSessionIdentity';
import type { CompanionTarget } from '../../bots/companionAttentionTargets';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import type { NextAttentionTarget } from './nextAttentionTarget';

export function mergeAttentionSessionRows(
  ...collections: readonly (readonly Session[])[]
): Session[] {
  const rows = new Map<string, Session>();
  for (const collection of collections) {
    for (const session of collection) rows.set(sessionRowKey(session), session);
  }
  return [...rows.values()];
}

export function dispatchNextAttentionTarget(
  result: NextAttentionTarget,
  actions: {
    openTask: (session: Session, workerSessionId?: string) => void;
    openCompanion: (target: CompanionTarget) => void;
  },
): void {
  if (result.target.kind === 'task') {
    if (result.target.workerSessionId) {
      actions.openTask(result.target.session, result.target.workerSessionId);
    } else {
      actions.openTask(result.target.session);
    }
  } else if (!result.alreadyCurrent) actions.openCompanion(result.target);
}

export function consumeSidebarSessionAttention(
  target: Session | undefined,
  actions: {
    hold: (session: Session | undefined) => void;
    clear: (session: Session) => void;
  },
): void {
  actions.hold(target);
  if (target && target.source !== 'plugin-page') actions.clear(target);
}

export interface SidebarSessionNavigationActions {
  activeSessionId: string | null | undefined;
  currentDeviceId?: string | null;
  workerSessionId?: string;
  pendingWorkerQuestion: (
    session: Session,
  ) => { workerSessionId: string; chatSessionId: string } | undefined;
  expandQuestion: (sessionId: string) => void;
  hasPendingQuestion: (sessionId: string) => boolean;
  resolveRoute: (sessionId: string, session: Session | undefined) => Promise<string>;
  navigate: (route: string) => void;
}

export async function openSidebarSession(
  sessionId: string,
  target: Session | undefined,
  actions: SidebarSessionNavigationActions,
): Promise<void> {
  const sameId = sessionId === actions.activeSessionId;
  const targetDeviceId = target?.deviceLinkDeviceId;
  const routeDeviceId = isSharedTaskPeer(targetDeviceId) ? undefined : targetDeviceId;
  const sameDevice = !actions.currentDeviceId || actions.currentDeviceId === (targetDeviceId ?? 'local');
  if (target?.orcaRole === 'lead') {
    const worker = actions.pendingWorkerQuestion(target);
    if (worker) {
      actions.expandQuestion(worker.chatSessionId);
      const search = routeDeviceId ? new URLSearchParams({ device: routeDeviceId }).toString() : '';
      actions.navigate(orcaWorkerSessionRoute(sessionId, worker.workerSessionId, search));
      return;
    }
    if (actions.hasPendingQuestion(sessionId)) actions.expandQuestion(sessionId);
    if (actions.workerSessionId) {
      const search = routeDeviceId ? new URLSearchParams({ device: routeDeviceId }).toString() : '';
      actions.navigate(orcaWorkerSessionRoute(sessionId, actions.workerSessionId, search));
      return;
    }
  }
  if (sameId && (!target || sameDevice)) return;
  const route = await actions.resolveRoute(sessionId, target);
  if (routeDeviceId && route.startsWith('/cc-agent/')) {
    const url = new URL(route, 'https://cindy.invalid');
    if (!url.searchParams.has('device')) url.searchParams.set('device', routeDeviceId);
    actions.navigate(url.pathname + url.search + url.hash);
    return;
  }
  actions.navigate(route);
}
