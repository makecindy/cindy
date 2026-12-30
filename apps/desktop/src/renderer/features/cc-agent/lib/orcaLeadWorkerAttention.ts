import { useSyncExternalStore } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { sessionsStore } from '@/lib/sessionsStore';
import { remoteProjectsStore } from '../../device-link/remoteProjectsStore';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import {
  getRemoteSessionActivity,
  getRemoteSessionActivityRevision,
  subscribeRemoteSessionActivity,
} from '../../device-link/remoteSessionActivityStore';
import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import {
  isLocalOrcaWorkerTask,
  localOrcaWorkerSessionIds,
  resolveOrcaWorkerTaskAttention,
  subscribeOrcaWorkerPendingInteractions,
} from './orcaWorkerTaskAttention';

import {
  getSessionAttentionKinds,
  subscribeSessionAttention,
  type AttentionKind,
} from '@/lib/sessionAttentionStore';
import {
  getAllWorkerProjectionVersion,
  listRetainedWorkerProjections,
  subscribeAllWorkerProjections,
} from '../hooks/workerProjectionStore';

export type OrcaLeadWorkerAttentionKind = 'error' | 'awaiting';

type LeadWorkerSessions = readonly [leadSessionId: string, workerSessionIds: readonly string[]];

const ATTENTION_RANK: Record<AttentionKind, number> = { done: 1, awaiting: 2, error: 3 };

export function deriveOrcaLeadWorkerAttention(
  leads: Iterable<LeadWorkerSessions>,
  attentionKinds: ReadonlyMap<string, AttentionKind>,
  statuses: ReadonlyMap<string, SessionStatusInfo> = new Map(),
): Map<string, OrcaLeadWorkerAttentionKind> {
  const result = new Map<string, OrcaLeadWorkerAttentionKind>();
  for (const [leadSessionId, workerSessionIds] of leads) {
    let kind: OrcaLeadWorkerAttentionKind | undefined;
    for (const workerSessionId of workerSessionIds) {
      const workerKind = resolveOrcaWorkerTaskAttention(
        attentionKinds.get(workerSessionId),
        statuses.get(workerSessionId),
      );
      if (workerKind === 'error') {
        kind = 'error';
        break;
      }
      if (workerKind === 'awaiting') kind = 'awaiting';
    }
    if (kind) result.set(leadSessionId, kind);
  }
  return result;
}

export function pendingOrcaWorkerQuestion(leadId: string): { workerSessionId: string; chatSessionId: string } | undefined {
  refreshCache();
  if (cachedStatuses?.get(leadId)?.hasPendingAskUser ||
    remoteQuestionPending(leadId, remoteProjectsStore.getSessionDeviceId(leadId))) return undefined;
  return cachedQuestionTargets.get(leadId);
}

export function mergeOrcaLeadAttentionKind(
  own: AttentionKind | undefined,
  worker: OrcaLeadWorkerAttentionKind | undefined,
): AttentionKind | undefined {
  if (!worker) return own;
  if (!own) return worker;
  return ATTENTION_RANK[worker] > ATTENTION_RANK[own] ? worker : own;
}

export function mergeOrcaLeadAttentionKinds(
  attentionKinds: ReadonlyMap<string, AttentionKind>,
  leadAttention: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>,
): ReadonlyMap<string, AttentionKind> {
  let merged: Map<string, AttentionKind> | null = null;
  for (const [leadSessionId, workerKind] of leadAttention) {
    const own = attentionKinds.get(leadSessionId);
    const next = mergeOrcaLeadAttentionKind(own, workerKind);
    if (next === own || next === undefined) continue;
    merged ??= new Map(attentionKinds);
    merged.set(leadSessionId, next);
  }
  return merged ?? attentionKinds;
}

export function mergeOrcaLeadNotifications(
  notifications: ReadonlySet<string>,
  leadAttention: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>,
): ReadonlySet<string> {
  let merged: Set<string> | null = null;
  for (const leadSessionId of leadAttention.keys()) {
    if (notifications.has(leadSessionId)) continue;
    merged ??= new Set(notifications);
    merged.add(leadSessionId);
  }
  return merged ?? notifications;
}

function sameLeadAttention(
  a: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>,
  b: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

const EMPTY_LEAD_ATTENTION: ReadonlyMap<string, OrcaLeadWorkerAttentionKind> = new Map();
const EMPTY_ROW_SET: ReadonlySet<string> = new Set();
const subscribeNever = () => () => {};
let cachedAttentionKinds: ReadonlyMap<string, AttentionKind> | null = null;
let cachedProjectionVersion = -1;
let cachedStatuses: ReadonlyMap<string, SessionStatusInfo> | null = null;
let cachedLeadAttention: ReadonlyMap<string, OrcaLeadWorkerAttentionKind> = EMPTY_LEAD_ATTENTION;
let cachedMergedKinds: ReadonlyMap<string, AttentionKind> = new Map();
let cachedActionableMergedKinds: ReadonlyMap<string, OrcaLeadWorkerAttentionKind> = EMPTY_LEAD_ATTENTION;

let cachedLocalSessions: readonly Session[] | null = null;
let cachedRemoteSessions: readonly Session[] | null = null;
let listedWorkers: readonly Session[] = [];
let cachedRemoteRevision = -1;
let cachedQuestionTargets = new Map<string, { workerSessionId: string; chatSessionId: string }>();
let cachedRemoteQuestionLeadRows: ReadonlySet<string> = new Set();

function remoteQuestionPending(id: string, device?: string): boolean {
  const activity = getRemoteSessionActivity(id, device);
  return activity?.phase === 'needs-interaction' && activity.interactionKind === 'ask_user_question';
}

function listedWorkerWaiting(worker: Session): boolean {
  return worker.orcaHasPendingQuestion ?? remoteQuestionPending(worker.id, worker.deviceLinkDeviceId);
}

function refreshCache(): void {
  const attentionKinds = getSessionAttentionKinds();
  const projectionVersion = getAllWorkerProjectionVersion();
  const statuses = makerChatStore.getRunningSnapshot();
  const localSessions = sessionsStore.getByFilter('active') ?? sessionsStore.getByFilter('all');
  const remoteSessions = remoteProjectsStore.getVisibleMergedRemoteSessions();
  const remoteRevision = getRemoteSessionActivityRevision();
  if (
    localSessions === cachedLocalSessions &&
    remoteSessions === cachedRemoteSessions &&
    remoteRevision === cachedRemoteRevision &&
    attentionKinds === cachedAttentionKinds &&
    projectionVersion === cachedProjectionVersion &&
    statuses === cachedStatuses
  ) {
    return;
  }
  const leads: LeadWorkerSessions[] = [];
  const targets = new Map<string, { workerSessionId: string; chatSessionId: string }>();
  const remoteQuestionLeadRows = new Set<string>();
  for (const [leadId, snapshot] of listRetainedWorkerProjections()) {
    const localIds = localOrcaWorkerSessionIds(snapshot.workers, leadId);
    leads.push([leadId, localIds]);
    const worker = snapshot.workers.find(worker => {
      if (!worker.executionDevice && !localIds.includes(worker.sessionId)) return false;
      const chatId = worker.executionDevice?.remoteSessionId ?? worker.sessionId;
      return statuses.get(chatId)?.hasPendingAskUser ||
        (worker.executionDevice && remoteQuestionPending(chatId, worker.executionDevice.deviceId));
    });
    if (!worker) continue;
    targets.set(leadId, {
      workerSessionId: worker.sessionId,
      chatSessionId: worker.executionDevice?.remoteSessionId ?? worker.sessionId,
    });
    if (snapshot.leadDeviceId) {
      remoteQuestionLeadRows.add(sessionRowKey({ id: leadId, deviceLinkDeviceId: snapshot.leadDeviceId }));
    }
  }
  if (localSessions !== cachedLocalSessions || remoteSessions !== cachedRemoteSessions) {
    const isWorker = (session: Session) => session.status === 'active' && session.orcaRole === 'worker';
    listedWorkers = [...(localSessions?.filter(isWorker) ?? []), ...remoteSessions.filter(isWorker)];
  }
  for (const worker of listedWorkers) {
    const leadId = worker.orcaLeadSessionId;
    if (!leadId) continue;
    if (!listedWorkerWaiting(worker)) continue;
    if (worker.deviceLinkDeviceId) {
      remoteQuestionLeadRows.add(sessionRowKey({ id: leadId, deviceLinkDeviceId: worker.deviceLinkDeviceId }));
    }
    if (!targets.has(leadId) && remoteProjectsStore.getSessionDeviceId(leadId) === worker.deviceLinkDeviceId) {
      targets.set(leadId, { workerSessionId: worker.id, chatSessionId: worker.id });
    }
  }
  if (remoteQuestionLeadRows.size !== cachedRemoteQuestionLeadRows.size ||
    [...remoteQuestionLeadRows].some(row => !cachedRemoteQuestionLeadRows.has(row))) {
    cachedRemoteQuestionLeadRows = remoteQuestionLeadRows;
  }
  cachedLocalSessions = localSessions;
  cachedRemoteSessions = remoteSessions;
  cachedRemoteRevision = remoteRevision;
  cachedQuestionTargets = targets;
  const next = deriveOrcaLeadWorkerAttention(leads, attentionKinds, statuses);
  for (const id of targets.keys()) if (!next.has(id)) next.set(id, 'awaiting');
  const leadAttention = sameLeadAttention(next, cachedLeadAttention) ? cachedLeadAttention : next;
  if (leadAttention !== cachedLeadAttention || attentionKinds !== cachedAttentionKinds) {
    cachedMergedKinds = mergeOrcaLeadAttentionKinds(attentionKinds, leadAttention);
    const nextActionable = new Map<string, OrcaLeadWorkerAttentionKind>();
    for (const [id, kind] of cachedMergedKinds) {
      if (kind === 'awaiting' || kind === 'error') nextActionable.set(id, kind);
    }
    if (!sameLeadAttention(nextActionable, cachedActionableMergedKinds)) {
      cachedActionableMergedKinds = nextActionable.size === 0 ? EMPTY_LEAD_ATTENTION : nextActionable;
    }
  }
  cachedStatuses = statuses;
  cachedAttentionKinds = attentionKinds;
  cachedProjectionVersion = projectionVersion;
  cachedLeadAttention = leadAttention;
}

const leadAttentionListeners = new Set<() => void>();
const mergedKindsListeners = new Set<() => void>();
const actionableMergedKindsListeners = new Set<() => void>();
let unsubscribeUpstream: (() => void) | null = null;

function onUpstreamChange(): void {
  const previousLeadAttention = cachedLeadAttention;
  const previousMergedKinds = cachedMergedKinds;
  const previousActionableMergedKinds = cachedActionableMergedKinds;
  const previousRemoteQuestionLeadRows = cachedRemoteQuestionLeadRows;
  refreshCache();
  if (cachedLeadAttention !== previousLeadAttention || cachedRemoteQuestionLeadRows !== previousRemoteQuestionLeadRows) {
    for (const listener of [...leadAttentionListeners]) listener();
  }
  if (cachedMergedKinds !== previousMergedKinds) {
    for (const listener of [...mergedKindsListeners]) listener();
  }
  if (cachedActionableMergedKinds !== previousActionableMergedKinds) {
    for (const listener of [...actionableMergedKindsListeners]) listener();
  }
}

function subscribeDerived(listeners: Set<() => void>, listener: () => void): () => void {
  if (!unsubscribeUpstream) {
    refreshCache();
    const unsubscribeLocal = sessionsStore.subscribe(onUpstreamChange);
    const unsubscribeRemote = remoteProjectsStore.subscribe(onUpstreamChange);
    const unsubscribeActivity = subscribeRemoteSessionActivity(onUpstreamChange);
    const unsubscribeAttention = subscribeSessionAttention(onUpstreamChange);
    const unsubscribeProjections = subscribeAllWorkerProjections(onUpstreamChange);
    const unsubscribePending = subscribeOrcaWorkerPendingInteractions(
      () =>
        listRetainedWorkerProjections().flatMap(([, snapshot]) =>
          snapshot.workers.map(worker => worker.executionDevice?.remoteSessionId ?? worker.sessionId),
        ),
      onUpstreamChange,
    );
    unsubscribeUpstream = () => {
      unsubscribeLocal();
      unsubscribeRemote();
      unsubscribeActivity();
      unsubscribePending();
      unsubscribeAttention();
      unsubscribeProjections();
    };
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (
      leadAttentionListeners.size === 0
      && mergedKindsListeners.size === 0
      && actionableMergedKindsListeners.size === 0
    ) {
      unsubscribeUpstream?.();
      unsubscribeUpstream = null;
    }
  };
}

export function subscribeOrcaLeadWorkerAttention(listener: () => void): () => void {
  return subscribeDerived(leadAttentionListeners, listener);
}

export function subscribeSessionAttentionKindsWithOrcaLeads(listener: () => void): () => void {
  return subscribeDerived(mergedKindsListeners, listener);
}

export function getOrcaLeadWorkerAttention(): ReadonlyMap<string, OrcaLeadWorkerAttentionKind> {
  refreshCache();
  return cachedLeadAttention;
}

export function getSessionAttentionKindsWithOrcaLeads(): ReadonlyMap<string, AttentionKind> {
  refreshCache();
  return cachedMergedKinds;
}

export function listOrcaLeadWorkerSignals(leadId: string, leadDeviceId?: string | null): string[] {
  refreshCache();
  const statuses = makerChatStore.getRunningSnapshot();
  const signals = new Set<string>();
  const localIds = new Set<string>();
  const snapshot = listRetainedWorkerProjections().find(([id]) => id === leadId)?.[1];
  const projected = !snapshot?.leadDeviceId || snapshot.leadDeviceId === leadDeviceId;
  for (const worker of projected ? (snapshot?.workers ?? []) : []) {
    const { sessionId, executionDevice } = worker;
    if (isLocalOrcaWorkerTask(worker, leadId)) {
      localIds.add(sessionId);
      if (getSessionAttentionKinds().get(sessionId) === 'error') signals.add(`${sessionId}:error`);
      for (const request of statuses.get(sessionId)?.pendingRequestKeys ?? []) {
        signals.add(`${sessionId}:${request}`);
      }
    } else if (
      executionDevice &&
      (statuses.get(executionDevice.remoteSessionId)?.hasPendingAskUser ||
        remoteQuestionPending(executionDevice.remoteSessionId, executionDevice.deviceId))
    ) {
      signals.add(`${sessionId}:question`);
    }
  }
  for (const worker of listedWorkers) {
    if (worker.orcaLeadSessionId !== leadId || localIds.has(worker.id)) continue;
    if ((worker.deviceLinkDeviceId ?? null) !== (leadDeviceId ?? null)) continue;
    if (listedWorkerWaiting(worker)) signals.add(`${worker.id}:question`);
  }
  return [...signals];
}

export function shouldNotifyOrcaWorkerEvent(
  kind: 'done' | 'error' | 'needs-reply',
  worker: { deviceLinkDeviceId?: string | null },
): boolean {
  return kind !== 'done' && !worker.deviceLinkDeviceId;
}

export function formatOrcaWorkerNotificationTitle(
  workerTitle: string,
  leadTitle: string | null,
): string {
  return leadTitle ? `${leadTitle} · ${workerTitle}` : workerTitle;
}

export function findOrcaLeadSessionIdForWorker(workerSessionId: string): string | null {
  for (const [leadSessionId, snapshot] of listRetainedWorkerProjections()) {
    if (snapshot.workers.some((worker) => worker.sessionId === workerSessionId)) {
      return leadSessionId;
    }
  }
  return null;
}

export function useOrcaLeadWorkerAttentionKind(
  sessionId: string,
): OrcaLeadWorkerAttentionKind | undefined {
  const getSnapshot = () => getOrcaLeadWorkerAttention().get(sessionId);
  return useSyncExternalStore(subscribeOrcaLeadWorkerAttention, getSnapshot, getSnapshot);
}

export function useOrcaLeadWorkerAttention(
  enabled = true,
): ReadonlyMap<string, OrcaLeadWorkerAttentionKind> {
  return useSyncExternalStore(
    enabled ? subscribeOrcaLeadWorkerAttention : subscribeNever,
    enabled ? getOrcaLeadWorkerAttention : getEmptyLeadAttention,
    enabled ? getOrcaLeadWorkerAttention : getEmptyLeadAttention,
  );
}

export function subscribeActionableAttentionKindsWithOrcaLeads(listener: () => void): () => void {
  return subscribeDerived(actionableMergedKindsListeners, listener);
}

export function getActionableAttentionKindsWithOrcaLeads(): ReadonlyMap<string, OrcaLeadWorkerAttentionKind> {
  refreshCache();
  return cachedActionableMergedKinds;
}

function getEmptyLeadAttention(): ReadonlyMap<string, OrcaLeadWorkerAttentionKind> {
  return EMPTY_LEAD_ATTENTION;
}

function getEmptyRowSet(): ReadonlySet<string> {
  return EMPTY_ROW_SET;
}

export function getRemoteOrcaQuestionLeadRows(): ReadonlySet<string> {
  refreshCache();
  return cachedRemoteQuestionLeadRows;
}

export function useRemoteOrcaQuestionLeadRows(enabled = true): ReadonlySet<string> {
  return useSyncExternalStore(
    enabled ? subscribeOrcaLeadWorkerAttention : subscribeNever,
    enabled ? getRemoteOrcaQuestionLeadRows : getEmptyRowSet,
    enabled ? getRemoteOrcaQuestionLeadRows : getEmptyRowSet,
  );
}

export function useSessionAttentionKindsWithOrcaLeads(): ReadonlyMap<string, AttentionKind> {
  return useSyncExternalStore(
    subscribeSessionAttentionKindsWithOrcaLeads,
    getSessionAttentionKindsWithOrcaLeads,
    getSessionAttentionKindsWithOrcaLeads,
  );
}

export function useActionableAttentionKindsWithOrcaLeads(
  enabled = true,
): ReadonlyMap<string, OrcaLeadWorkerAttentionKind> {
  return useSyncExternalStore(
    enabled ? subscribeActionableAttentionKindsWithOrcaLeads : subscribeNever,
    enabled ? getActionableAttentionKindsWithOrcaLeads : getEmptyLeadAttention,
    enabled ? getActionableAttentionKindsWithOrcaLeads : getEmptyLeadAttention,
  );
}
