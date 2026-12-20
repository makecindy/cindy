import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaWorkerSession, isTaskListSession } from '@/lib/orcaSessionIdentity';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { resolveOrcaWorkerTaskAttention } from './orcaWorkerTaskAttention';
import { isOrdinaryTaskListSession } from '../../../../shared/sessionSource';
import type { CompanionTarget } from '../../bots/companionAttentionTargets';
import type { RemoteSessionActivityPhase } from '../../device-link/remoteSessionActivityStore';
import { sessionRowKey } from '../sidebar/sessionRowKey';

export type AttentionTarget =
  | CompanionTarget
  | { kind: 'task'; key: string; session: Session; workerSessionId?: string };
export type NextAttentionTarget = { target: AttentionTarget; alreadyCurrent: boolean };

export interface TaskAttentionInput {
  sessions: Iterable<Session>;
  visibleSessionIds: readonly string[];
  unpromotedWorkerAttentionIds?: ReadonlySet<string>;
  localUrgentSessionIds: ReadonlySet<string>;
  localUnreadSessionIds: ReadonlySet<string>;
  attachedAttentionSessionIds: ReadonlySet<string>;
  sessionDeviceIdById: ReadonlyMap<string, string | undefined>;
  stickyDeviceBySessionId: ReadonlyMap<string, string | undefined>;
  remoteWaitingRows: ReadonlySet<string>;
  remoteUnreadScheduleRows: ReadonlySet<string>;
  remotePhaseByRow: ReadonlyMap<string, RemoteSessionActivityPhase>;
}

export function localTaskAttentionSignals(input: {
  sessions: readonly Session[];
  scheduleSessionIndex: ReadonlyMap<string, { hasUnreadRun: boolean; hasUnreadFailedRun: boolean }>;
  notifications: ReadonlySet<string>;
  orcaLeadWorkerAttention: ReadonlyMap<string, unknown>;
  islandActivity: ReadonlyMap<string, { attention: boolean }>;
}): Pick<TaskAttentionInput, 'localUrgentSessionIds' | 'localUnreadSessionIds'> {
  const localSessionIds = new Set(
    input.sessions.filter((session) => !session.deviceLinkDeviceId).map((session) => session.id),
  );
  const localUrgentSessionIds = new Set<string>();
  const localUnreadSessionIds = new Set(input.notifications);
  for (const [sessionId, info] of input.scheduleSessionIndex) {
    if (info.hasUnreadFailedRun) localUrgentSessionIds.add(sessionId);
    if (info.hasUnreadRun) localUnreadSessionIds.add(sessionId);
  }
  for (const sessionId of input.orcaLeadWorkerAttention.keys()) {
    if (localSessionIds.has(sessionId)) localUnreadSessionIds.add(sessionId);
  }
  for (const session of input.sessions) {
    if (
      !session.deviceLinkDeviceId &&
      session.source === 'plugin-page' &&
      input.islandActivity.get(session.id)?.attention
    )
      localUnreadSessionIds.add(session.id);
  }
  return { localUrgentSessionIds, localUnreadSessionIds };
}

export function unpromotedLocalWorkerAttentionIds(input: {
  sessions: Iterable<Session>;
  retainedLocalWorkerSessionIds: ReadonlySet<string>;
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  statuses: ReadonlyMap<string, SessionStatusInfo>;
}): ReadonlySet<string> {
  const result = new Set<string>();
  for (const session of input.sessions) {
    if (
      session.deviceLinkDeviceId ||
      !isOrcaWorkerSession(session) ||
      session.status === 'archived' ||
      session.status === 'deleted' ||
      input.retainedLocalWorkerSessionIds.has(session.id)
    )
      continue;
    if (
      resolveOrcaWorkerTaskAttention(
        input.attentionKinds.get(session.id),
        input.statuses.get(session.id),
      )
    )
      result.add(session.id);
  }
  return result;
}

function hasRemoteAttention(input: TaskAttentionInput, session: Session, rowKey: string): boolean {
  const phase = input.remotePhaseByRow.get(rowKey);
  return (
    phase === 'needs-interaction' ||
    phase === 'error' ||
    input.remoteWaitingRows.has(rowKey) ||
    (input.attachedAttentionSessionIds.has(session.id) &&
      input.sessionDeviceIdById.get(session.id) === session.deviceLinkDeviceId) ||
    (isTaskListSession(session) &&
      (phase === 'completed' || input.remoteUnreadScheduleRows.has(rowKey)))
  );
}

export function taskAttentionTargets(input: TaskAttentionInput): AttentionTarget[] {
  const sessions = [...input.sessions];
  const originsBySessionId = new Map<string, Set<string | undefined>>();
  for (const session of sessions) {
    const origins = originsBySessionId.get(session.id) ?? new Set<string | undefined>();
    origins.add(session.deviceLinkDeviceId);
    for (const deviceId of [
      input.stickyDeviceBySessionId.get(session.id),
      input.sessionDeviceIdById.get(session.id),
    ]) {
      if (deviceId) origins.add(deviceId);
    }
    originsBySessionId.set(session.id, origins);
  }
  const visibleIds = new Set(input.visibleSessionIds);
  const eligibleSessions = sessions.filter(
    (session) =>
      originsBySessionId.get(session.id)!.size === 1 &&
      (session.status !== 'archived' || visibleIds.has(session.id)) &&
      session.status !== 'deleted' &&
      isOrdinaryTaskListSession(session) &&
      (CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source)),
  );
  const promotedWorkerByLeadRow = new Map<string, string>();
  for (const session of eligibleSessions) {
    const { orcaLeadSessionId, deviceLinkDeviceId } = session;
    if (!isOrcaWorkerSession(session) || session.status !== 'active' || !orcaLeadSessionId)
      continue;
    const needsAttention = deviceLinkDeviceId
      ? hasRemoteAttention(input, session, sessionRowKey(session))
      : input.unpromotedWorkerAttentionIds?.has(session.id);
    if (needsAttention) {
      const leadRowKey = sessionRowKey({ id: orcaLeadSessionId, deviceLinkDeviceId });
      if (!promotedWorkerByLeadRow.has(leadRowKey)) {
        promotedWorkerByLeadRow.set(leadRowKey, session.id);
      }
    }
  }
  const candidates = new Map<string, { session: Session; workerSessionId?: string }>();
  for (const session of eligibleSessions) {
    if (!isTaskListSession(session)) continue;
    const rowKey = sessionRowKey(session);
    const needsAttention = session.deviceLinkDeviceId
      ? hasRemoteAttention(input, session, rowKey)
      : input.localUrgentSessionIds.has(session.id) || input.localUnreadSessionIds.has(session.id);
    const workerSessionId = needsAttention ? undefined : promotedWorkerByLeadRow.get(rowKey);
    if (needsAttention || workerSessionId) {
      candidates.set(rowKey, workerSessionId ? { session, workerSessionId } : { session });
    }
  }
  const byId = new Map<string, { session: Session; workerSessionId?: string }[]>();
  for (const candidate of candidates.values()) {
    const rows = byId.get(candidate.session.id) ?? [];
    rows.push(candidate);
    byId.set(candidate.session.id, rows);
  }
  const ordered = [
    ...input.visibleSessionIds.flatMap((id) => byId.get(id) ?? []),
    ...[...candidates.values()].filter((candidate) => !visibleIds.has(candidate.session.id)),
  ];
  const seen = new Set<string>();
  return ordered.flatMap(({ session, workerSessionId }) => {
    const key = 'task:' + sessionRowKey(session);
    if (seen.has(key)) return [];
    seen.add(key);
    return [
      workerSessionId
        ? { kind: 'task' as const, key, session, workerSessionId }
        : { kind: 'task' as const, key, session },
    ];
  });
}

export function currentAttentionKey(
  pathname: string,
  activeSessionId: string | null | undefined,
  companions: readonly CompanionTarget[],
  tasks: readonly AttentionTarget[],
  currentDeviceId?: string | null,
): string | null {
  const group = /^\/bots\/groups\/([^/]+)(?:\/|$)/.exec(pathname);
  if (group) return 'group:' + decodeRouteSegment(group[1]!);
  const remote = /^\/bots\/remote\/([^/]+)\/([^/]+)(?:\/session\/[^/]+)?\/?$/.exec(pathname);
  if (remote)
    return 'remote:' + decodeRouteSegment(remote[1]!) + ':' + decodeRouteSegment(remote[2]!);
  const local = /^\/bots\/([^/]+)(?:\/session\/[^/]+)?\/?$/.exec(pathname);
  if (
    local &&
    !['groups', 'remote', 'list', 'roster', 'market'].includes(decodeRouteSegment(local[1]!))
  )
    return 'local:' + decodeRouteSegment(local[1]!);
  if (pathname === '/bots' || pathname.startsWith('/bots/')) return null;
  if (!activeSessionId) return null;
  const deviceId = currentDeviceId === 'local' ? undefined : (currentDeviceId ?? undefined);
  const rowKey = sessionRowKey({ id: activeSessionId, deviceLinkDeviceId: deviceId });
  const exact = tasks.find(
    (target) => target.kind === 'task' && sessionRowKey(target.session) === rowKey,
  );
  if (exact) return exact.key;
  if (currentDeviceId) return null;
  return (
    tasks.find((target) => target.kind === 'task' && target.session.id === activeSessionId)?.key ??
    null
  );
}

function decodeRouteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function nextAttentionTarget(
  input: TaskAttentionInput & {
    companions: readonly CompanionTarget[];
    pathname: string;
    search?: string;
    activeSessionId: string | null | undefined;
    currentDeviceId?: string | null;
  },
): NextAttentionTarget | null {
  const tasks = taskAttentionTargets(input);
  const candidates = [...input.companions, ...tasks];
  if (candidates.length === 0) return null;
  const currentKey = currentAttentionKey(
    input.pathname,
    input.activeSessionId,
    input.companions,
    tasks,
    input.currentDeviceId,
  );
  const currentIndex = candidates.findIndex((target) => target.key === currentKey);
  const target = candidates[(currentIndex + 1) % candidates.length]!;
  const companionViewIsOpen =
    target.kind === 'task' ||
    (input.pathname === target.to &&
      !['settings', 'add', 'groupSettings'].some(
        (parameter) => new URLSearchParams(input.search ?? '').get(parameter) === '1',
      ));
  return { target, alreadyCurrent: target.key === currentKey && companionViewIsOpen };
}
