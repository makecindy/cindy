import type { OrcaRole, Session } from '@/lib/ccAgent.types';
import { getSessionFor, orcaWorkflowsFor } from '@/lib/makerTransport';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { botRouteForOwnedSession, readLoadedBotProfiles } from '@/features/bots/botSessionOwners';

export function isOrcaLeadSession(session: { orcaRole?: OrcaRole | null }): boolean {
  return session.orcaRole === 'lead';
}

export function isOrcaWorkerSession(session: { orcaRole?: OrcaRole | null }): boolean {
  return session.orcaRole === 'worker';
}

export function isArchivedOrcaWorkerSession(session: { orcaRole?: OrcaRole | null; status?: string }): boolean {
  return isOrcaWorkerSession(session) && session.status === 'archived';
}

export function isTaskListSession(session: { orcaRole?: OrcaRole | null }): boolean {
  return !isOrcaWorkerSession(session);
}

export function isSearchableSession(session: { orcaRole?: OrcaRole | null; status?: string }): boolean {
  return !isOrcaWorkerSession(session) || isArchivedOrcaWorkerSession(session);
}

export function formatOrcaLeadTitle(title: string | null | undefined): string {
  const t = (title ?? '').trim();
  return t || 'Orca Session';
}

export function formatOrcaWorkerTitle(title: string | null | undefined): string {
  const t = (title ?? '').trim();
  return t ? `Orca Worker: ${t}` : 'Orca Worker: Ready';
}

export function getSessionRouteOwnerId(route: string): string | null {
  const pathname = route.split(/[?#]/, 1)[0];
  const match =
    /^\/cc-agent\/([^/]+)$/.exec(pathname) ??
    /^\/bots\/(?:remote\/[^/]+\/[^/]+\/|[^/]+\/)(?:session|history)\/([^/]+)$/.exec(pathname);
  const sessionId = match?.[1];
  if (!sessionId) return null;
  try {
    return decodeURIComponent(sessionId);
  } catch {
    return sessionId;
  }
}

export function orcaWorkerSessionRoute(leadSessionId: string, workerSessionId: string, search = ''): string {
  const params = new URLSearchParams(search);
  params.set('worker', workerSessionId);
  return `/cc-agent/${encodeURIComponent(leadSessionId)}?${params}`;
}

function loadedBotChatRoute(sessionId: string): string | null {
  const profiles = readLoadedBotProfiles();
  if (!profiles) return null;
  const route = botRouteForOwnedSession(profiles, sessionId)?.route;
  return route && !route.startsWith('/cc-agent/') ? route : null;
}

export async function resolveSessionRoute(
  sessionId: string,
  session?: Pick<Session, 'orcaRole'> & Partial<Pick<Session, 'source' | 'status'>> | null,
  options?: { remote?: boolean },
): Promise<string> {
  const targetSession = session ?? (await getSessionFor(sessionId).catch(() => null));
  if (!CINDY_MAKE_ENABLED && isCindyMakeSource(targetSession?.source)) return '/cc-agent';

  if (targetSession && isOrcaLeadSession(targetSession)) {
    return `/cc-agent/${sessionId}`;
  }

  if (targetSession && isOrcaWorkerSession(targetSession)) {
    if (isArchivedOrcaWorkerSession(targetSession)) return standardSessionRoute(sessionId);
    const workflow = await orcaWorkflowsFor(sessionId)
      .getByWorkerSession(sessionId)
      .catch(() => null);
    return workflow ? orcaWorkerSessionRoute(workflow.leadSessionId, sessionId) : '/cc-agent';
  }

  const botRoute = options?.remote ? null : loadedBotChatRoute(sessionId);
  if (botRoute) return botRoute;

  return `/cc-agent/${sessionId}`;
}

export function standardSessionRoute(sessionId: string, deviceId?: string | null): string {
  return `/cc-agent/${encodeURIComponent(sessionId)}${deviceId ? `?device=${encodeURIComponent(deviceId)}` : ''}`;
}
