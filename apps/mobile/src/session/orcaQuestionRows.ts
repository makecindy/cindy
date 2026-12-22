import { useMemo, useRef } from 'react';
import { useStableValue } from '@/utils/useStableValue';
import { mapContentEqual } from '@/utils/valueEquality';
import { remoteSessionStore, useRemoteDeviceDirectory } from './remoteSessionStore';
import type { RemoteSession } from './types';

type SessionSignals = Pick<typeof remoteSessionStore,
  'getPendingInteractions' | 'getSessionLiveActivity'>
  & Partial<Pick<typeof remoteSessionStore, 'hasKnownPendingInteractions'>>;

function isUnhandledInteraction(kind: string | undefined): boolean {
  return kind === 'permission' || kind === 'plan_review' || kind === 'input_handoff';
}

export function projectOrcaQuestionRows(
  sessions: readonly RemoteSession[],
  signals: SessionSignals,
  canReadSignals?: (session: RemoteSession) => boolean,
  showOrphanRemoteWorkers = false,
  isLeadAvailable?: (session: RemoteSession) => boolean,
) {
  const pendingCounts = new Map<string, number>();
  const workerTargets = new Map<string, RemoteSession>();
  const approvalTargets = new Map<string, RemoteSession>();
  const visibleWorkers = new Set<string>();
  const leads = new Map(sessions.filter(s => s.orcaRole === 'lead' && s.status === 'active').map(s => [s.id, s]));
  const ownQuestions = new Set<string>();
  for (const session of sessions) {
    if (canReadSignals && !canReadSignals(session)) continue;
    const device = session.deviceLinkDeviceId;
    const pending = signals.getPendingInteractions(session.id, device);
    if (pending.length) pendingCounts.set(session.id, (pendingCounts.get(session.id) ?? 0) + pending.length);
    const remote = session.orcaRemoteLead;
    if (session.status !== 'active' || (!session.orcaRole && !remote)) continue;
    if (!showOrphanRemoteWorkers && session.orcaHasPendingQuestion === false) continue;
    const live = signals.getSessionLiveActivity(session.id, device);
    const leadId = remote?.leadSessionId ?? session.orcaLeadSessionId;
    const ownerDevice = remote?.leadDeviceId ?? device;
    const candidate = leadId ? leads.get(leadId) : undefined;
    const lead = candidate &&
      (candidate.deviceLinkDeviceId === ownerDevice || candidate.canonicalDeviceId === ownerDevice)
      ? candidate : undefined;
    const listRemoteWorker = showOrphanRemoteWorkers && remote && remote.releasedAt == null;
    const pendingIsKnown = listRemoteWorker && signals.hasKnownPendingInteractions?.(session.id, device);
    const waiting = !pendingIsKnown && !(listRemoteWorker && live?.phase === 'error')
      && ((listRemoteWorker && live?.phase === 'needs-interaction' && live.interactionKind === 'ask_user_question')
        || (session.orcaHasPendingQuestion ??
          (live?.phase === 'needs-interaction' && (!live.interactionKind || live.interactionKind === 'ask_user_question'))));
    const questions = pending.filter(item => item.request.kind === 'ask_user_question').length || Number(waiting);
    if (showOrphanRemoteWorkers && !remote && session.orcaRole === 'worker' && !questions
        && live?.phase === 'needs-interaction' && isUnhandledInteraction(live.interactionKind)) {
      const answeredHere = pending.length === 0 && signals.hasKnownPendingInteractions?.(session.id, device);
      if (answeredHere) continue;
      const approvals = pending.filter(item => isUnhandledInteraction(item.request.kind)).length || 1;
      if (!lead) {
        visibleWorkers.add(session.id);
        pendingCounts.set(session.id, Math.max(approvals, pending.length));
      } else if (isLeadAvailable?.(lead) !== false) {
        pendingCounts.set(lead.id, (pendingCounts.get(lead.id) ?? 0) + approvals);
        if (!approvalTargets.has(lead.id)) approvalTargets.set(lead.id, session);
      }
      continue;
    }
    if (listRemoteWorker) {
      const hasUnhandledInteraction = pending.some(item => isUnhandledInteraction(item.request.kind))
        || (!pendingIsKnown && live?.phase === 'needs-interaction' && isUnhandledInteraction(live.interactionKind));
      const hasUnhandledError = live?.phase === 'error' && live.attention !== false;
      const canReachLead = lead && canReadSignals?.(lead) !== false && isLeadAvailable?.(lead) !== false;
      if (hasUnhandledInteraction || hasUnhandledError || (questions > 0 && !canReachLead)) {
        visibleWorkers.add(session.id);
      }
      if (!canReachLead) {
        if (questions > 0 && pending.length === 0) pendingCounts.set(session.id, questions);
        continue;
      }
    } else if (session.orcaHasPendingQuestion === false
        && !(showOrphanRemoteWorkers && session.orcaRole === 'lead' && questions > 0)) continue;
    if (!questions) continue;
    if (session.orcaRole === 'lead') {
      ownQuestions.add(session.id);
      continue;
    }
    if (showOrphanRemoteWorkers ? remote?.releasedAt != null : Boolean(remote?.releasedAt)) continue;
    if (!lead) {
      if (session.orcaRole === 'worker') {
        visibleWorkers.add(session.id);
        pendingCounts.set(session.id, Math.max(questions, pending.length));
      }
      continue;
    }
    pendingCounts.set(lead.id, (pendingCounts.get(lead.id) ?? 0) + questions);
    if (!workerTargets.has(lead.id)) workerTargets.set(lead.id, session);
  }
  for (const [id, worker] of approvalTargets) {
    const lead = leads.get(id)!;
    const leadIsWaiting = signals.getPendingInteractions(id, lead.deviceLinkDeviceId).length > 0
      || signals.getSessionLiveActivity(id, lead.deviceLinkDeviceId)?.phase === 'needs-interaction';
    if (!workerTargets.has(id) && !leadIsWaiting) workerTargets.set(id, worker);
  }
  for (const id of ownQuestions) workerTargets.delete(id);
  return { pendingCounts, workerTargets, visibleWorkers };
}

export function useOrcaQuestionRows(
  sessions: readonly RemoteSession[],
  homeStatusVersion: number,
  isLeadVisible: (session: RemoteSession) => boolean,
  sessionFilter?: (session: RemoteSession) => boolean,
) {
  const devices = useRemoteDeviceDirectory();
  const rows = useMemo(() => {
    const offline = new Set(devices?.devices.filter(device => device.online === false).map(device => device.deviceId));
    return projectOrcaQuestionRows(sessions, remoteSessionStore, undefined, true, row =>
      isLeadVisible(row) && sessionFilter?.(row) !== false
      && !offline.has(row.deviceLinkDeviceId ?? '') && !offline.has(row.canonicalDeviceId ?? ''));
  }, [sessions, homeStatusVersion, devices, isLeadVisible, sessionFilter]);
  const pendingInteractionIndex = useStableValue(rows.pendingCounts, mapContentEqual);
  const visibleWorkerIds = useStableValue(rows.visibleWorkers, (a, b) => a.size === b.size && [...a].every(id => b.has(id)));
  const workerTargets = useRef(rows.workerTargets);
  workerTargets.current = rows.workerTargets;
  return { pendingInteractionIndex, visibleWorkerIds, workerTargets };
}
