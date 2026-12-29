import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { findAskQuestionContextTarget } from '@cindy/maker-shared/interaction';
import { toAskQuestionContextMessages } from '@/components/chat/AskUserQuestionBubble';
import {
  getRemoteLiveGeneration,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore, type ChatMessage, type PendingAskUser, type PendingInteractionContent } from '@/lib/makerChatStore';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import { useAgentIslandActivitiesFor } from '@/state/agentIslandActivity';
import { useBotProfiles, type BotProfile, type BotSessionProjection } from './botStore';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { useCompanionCloud } from './companionCloudStore';
import { sessionRunsOn } from './companionDecisionActions';
import {
  claimDecisionSubmissions,
  getCompanionDecisionRevision,
  getDecisionFocusVersion,
  isDecisionSettling,
  releaseDecisionChecks,
  releaseDecisionSubmissions,
  subscribeCompanionDecisionStore,
  subscribeDecisionFocus,
  syncDecisionChecks,
} from './companionDecisionStore';
import {
  decisionSourceKey,
  EMPTY_DECISION_STATE,
  hasDecisionContent,
  projectCompanionDecisions,
  type CompanionDecisionState,
  type DecisionContentState,
  type DecisionSource,
} from './companionDecisions';
import {
  isLocalSessionWaiting,
  listAttentionWorkers,
  subscribeAttentionWorkers,
  type AttentionWorker,
} from './companionWorkerWaits';
import type { RemoteBot } from './remoteBotRoster';
import { localBotActivitySessionIds } from './teammateRosterStatus';
import type { BotWorkspaceTasksSummary, SidebarPartnerDescriptor } from './useBotWorkspaceData';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';

type NestedSummary = Pick<BotWorkspaceTasksSummary, 'inbox' | 'working'>;

export interface DecisionSourceInput {
  bots: readonly BotProfile[];
  remoteBots: readonly RemoteBot[];
  activities: ReadonlyMap<string, Pick<AgentIslandSessionActivity, 'phase'>>;
  summary?: NestedSummary;
  workersByLead: ReadonlyMap<string, readonly AttentionWorker[]>;
  waitingSessionIds: ReadonlySet<string>;
}

const DECISION_SESSION_ROLES = new Set<BotSessionProjection['role']>(['canonical', 'thread', 'delegation']);

function leadKey(sessionId: string, deviceId: string | null): string {
  return `${deviceId ?? ''}:${sessionId}`;
}

export function groupWorkersByLead(workers: readonly AttentionWorker[]): Map<string, AttentionWorker[]> {
  const result = new Map<string, AttentionWorker[]>();
  for (const worker of workers) {
    const key = leadKey(worker.leadSessionId, worker.leadDeviceId);
    result.set(key, [...(result.get(key) ?? []), worker]);
  }
  return result;
}

export interface CollectedDecisionSources {
  waiting: DecisionSource[];
  failed: DecisionSource[];
}

export function collectDecisionSources(input: DecisionSourceInput): CollectedDecisionSources {
  const sources = new Map<string, DecisionSource>();
  const failed = new Map<string, DecisionSource>();
  const add = (source: DecisionSource) => {
    const target = source.waiting ? sources : failed;
    const key = decisionSourceKey(source);
    if (!target.has(key)) target.set(key, source);
  };
  const addWorkers = (sessionId: string, deviceId: string | null, title: string) => {
    for (const worker of input.workersByLead.get(leadKey(sessionId, deviceId)) ?? []) {
      add({
        sessionId: worker.workerSessionId,
        contentSessionId: worker.contentSessionId,
        deviceId: worker.deviceId,
        deviceName: worker.deviceName,
        title,
        waiting: !worker.failed,
        lead: { sessionId, deviceId },
        hostUncertain: worker.hostUncertain,
      });
    }
  };
  const tasks = [...(input.summary?.inbox ?? []), ...(input.summary?.working ?? [])];
  const localTasks = new Map<string, Session>(tasks.filter(({ session }) => !session.deviceLinkDeviceId)
    .map(({ session }) => [session.id, session]));

  for (const bot of input.bots) {
    if (bot.status === 'archived' || bot.status === 'deleting') continue;
    for (const session of bot.sessions) {
      if (!DECISION_SESSION_ROLES.has(session.role ?? (session.kind === 'chat' ? 'canonical' : undefined))) continue;
      if (session.status === 'archived' || session.status === 'deleted') continue;
      const title = session.role === 'thread' || session.role === 'delegation' ? session.title : '';
      const phase = input.activities.get(session.id)?.phase;
      const waiting = input.waitingSessionIds.has(session.id) || phase === 'needs-interaction';
      if (waiting || phase === 'error') {
        add({
          sessionId: session.id,
          contentSessionId: session.id,
          deviceId: null,
          deviceName: null,
          title,
          waiting,
          hostUncertain: Boolean(localTasks.get(session.id)?.remoteHostId),
        });
      }
      addWorkers(session.id, null, title);
    }
  }

  for (const { session, status } of tasks) {
    const deviceId = session.deviceLinkDeviceId ?? null;
    addWorkers(session.id, deviceId, session.title);
    if (status === 'awaiting' || status === 'error') {
      add({
        sessionId: session.id,
        contentSessionId: session.id,
        deviceId,
        deviceName: session.deviceLinkDeviceName ?? null,
        title: session.title,
        waiting: status === 'awaiting',
        fallback: input.workersByLead.get(leadKey(session.id, deviceId))?.some((worker) => !worker.failed) ?? false,
        hostUncertain: Boolean(session.remoteHostId),
      });
    }
  }

  for (const bot of input.remoteBots) {
    if (!bot.online || !bot.sessionId) continue;
    const phase = bot.teammateActivity?.phase;
    if (phase === 'needs-interaction' || phase === 'error') {
      add({
        sessionId: bot.sessionId,
        contentSessionId: bot.sessionId,
        deviceId: bot.deviceId,
        deviceName: bot.deviceName,
        title: '',
        waiting: phase === 'needs-interaction',
        fallback: true,
      });
    }
    addWorkers(bot.sessionId, bot.deviceId, '');
  }
  return { waiting: [...sources.values()], failed: [...failed.values()] };
}

function canReadContent(source: DecisionSource): boolean {
  return sessionRunsOn(source.contentSessionId, source.deviceId);
}

type QuestionContext = 'picture' | 'plain' | 'unseen';

const questionContexts = new WeakMap<PendingAskUser, { page: string; context: QuestionContext }>();

export function questionContext(
  messages: readonly ChatMessage[],
  ask: PendingAskUser,
  hasMoreMessages: boolean,
): QuestionContext {
  const target = findAskQuestionContextTarget(
    toAskQuestionContextMessages(messages),
    { persistId: ask.persistId, requestId: ask.requestId, questions: ask.questions, isPending: true },
  );
  if (target?.kind === 'image') return 'picture';
  return hasMoreMessages && !messages.some((message) => message.role === 'user') ? 'unseen' : 'plain';
}

function readQuestionContext(sessionId: string, content: PendingInteractionContent, ask: PendingAskUser): QuestionContext {
  const page = `${content.firstMessageId}|${content.hasMoreMessages}`;
  const known = questionContexts.get(ask);
  if (known?.page === page) return known.context;
  const context = questionContext(makerChatStore.getSnapshot(sessionId).messages, ask, content.hasMoreMessages);
  questionContexts.set(ask, { page, context });
  return context;
}

function withPictures(sessionId: string, content: PendingInteractionContent): DecisionContentState {
  if (!content.historyLoaded) return content;
  const asks = [...(content.pendingAskUser ? [content.pendingAskUser] : []), ...(content.pendingAskUserQueue ?? [])];
  return {
    ...content,
    pictureQuestions: new Set(asks.filter((ask) => readQuestionContext(sessionId, content, ask) === 'picture')),
    unseenContextQuestions: new Set(asks.filter((ask) => readQuestionContext(sessionId, content, ask) === 'unseen')),
  };
}

function sameContent(a: PendingInteractionContent | null, b: PendingInteractionContent | null): boolean {
  if (!a || !b) return a === b;
  return (Object.keys(a) as (keyof PendingInteractionContent)[]).every((key) => {
    const before = a[key];
    const after = b[key];
    return before === after || (Array.isArray(before) && Array.isArray(after)
      && before.length === after.length && before.every((item, index) => item === after[index]));
  });
}

function useDecisionContents(sources: readonly DecisionSource[]): (source: DecisionSource) => DecisionContentState | null {
  const key = JSON.stringify([...new Set(sources.filter(canReadContent).map((source) => source.contentSessionId))]);
  const cache = useRef<{ key: string; contents: ReadonlyMap<string, PendingInteractionContent | null> }>({
    key: '[]',
    contents: new Map(),
  });
  const getSnapshot = useCallback(() => {
    const previous = cache.current;
    let changed = previous.key !== key;
    const contents = new Map((JSON.parse(key) as string[]).map((id) => {
      const next = makerChatStore.peekPendingInteractions(id);
      const before = previous.contents.get(id) ?? null;
      if (previous.contents.has(id) && sameContent(before, next)) return [id, before] as const;
      changed = true;
      return [id, next] as const;
    }));
    if (changed) cache.current = { key, contents };
    return cache.current.contents;
  }, [key]);
  const contents = useSyncExternalStore(makerChatStore.subscribePendingInteractions, getSnapshot, getSnapshot);
  const projected = useMemo(() => new Map([...contents].flatMap(([id, content]) =>
    content ? [[id, withPictures(id, content)] as const] : [])), [contents]);
  return useCallback((source: DecisionSource) =>
    canReadContent(source) ? projected.get(source.contentSessionId) ?? null : null, [projected]);
}

function readAttentionWorkers(): string {
  return JSON.stringify(listAttentionWorkers());
}

function useAttentionWorkersByLead(): ReadonlyMap<string, readonly AttentionWorker[]> {
  const snapshot = useSyncExternalStore(subscribeAttentionWorkers, readAttentionWorkers, readAttentionWorkers);
  return useMemo(() => groupWorkersByLead(JSON.parse(snapshot) as AttentionWorker[]), [snapshot]);
}

function useWaitingSessionIds(sessionIds: readonly string[]): ReadonlySet<string> {
  const getSnapshot = () => JSON.stringify(sessionIds.filter(isLocalSessionWaiting));
  const snapshot = useSyncExternalStore(subscribeAttentionWorkers, getSnapshot, getSnapshot);
  return useMemo(() => new Set(JSON.parse(snapshot) as string[]), [snapshot]);
}

function groupByKey<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = result.get(key);
    if (group) group.push(item);
    else result.set(key, [item]);
  }
  return result;
}

type RowSources = readonly (readonly [rowKey: string, sources: CollectedDecisionSources])[];

export function useCompanionDecisions(
  partners: readonly SidebarPartnerDescriptor[],
  nestedTasksByPartner: ReadonlyMap<string, NestedSummary>,
): ReadonlyMap<string, CompanionDecisionState> {
  const bots = useBotProfiles();
  const remoteBots = useRemoteBots();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const localSessionIds = useMemo(() => localBotActivitySessionIds(bots), [bots]);
  const activities = useAgentIslandActivitiesFor(localSessionIds);
  const waitingSessionIds = useWaitingSessionIds(localSessionIds);
  const workersByLead = useAttentionWorkersByLead();
  const storeRevision = useSyncExternalStore(
    subscribeCompanionDecisionStore, getCompanionDecisionRevision, getCompanionDecisionRevision);
  const focusVersion = useSyncExternalStore(subscribeDecisionFocus, getDecisionFocusVersion, getDecisionFocusVersion);
  useRemoteSessionActivityRevision();
  const [owner] = useState(() => Symbol('companion-decisions'));

  const keyOf = useCallback((bot: { id: string; deviceId?: string; templateId?: string }) =>
    taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud), [cindyIds, cloud]);
  const botsByKey = useMemo(() => groupByKey(bots, keyOf), [bots, keyOf]);
  const remoteBotsByKey = useMemo(() => groupByKey(remoteBots, keyOf), [remoteBots, keyOf]);
  const snapshot = JSON.stringify(partners.flatMap((partner) => {
    const partnerKey = keyOf(partner.bot);
    const rowSources = collectDecisionSources({
      bots: botsByKey.get(partnerKey) ?? [],
      remoteBots: remoteBotsByKey.get(partnerKey) ?? [],
      activities,
      summary: nestedTasksByPartner.get(partner.rowKey),
      workersByLead,
      waitingSessionIds,
    });
    return rowSources.waiting.length + rowSources.failed.length > 0 ? [[partner.rowKey, rowSources]] : [];
  }));
  const rows = useMemo(() => JSON.parse(snapshot) as RowSources, [snapshot]);
  const sources = useMemo(() => [...new Map(rows.flatMap(([, { waiting }]) => waiting)
    .map((source) => [decisionSourceKey(source), source])).values()], [rows]);
  const contentSources = useMemo(() => [...sources, ...rows.flatMap(([, { failed }]) => failed)], [sources, rows]);
  const contentOf = useDecisionContents(contentSources);

  useEffect(() => {
    syncDecisionChecks(owner, sources.map((source) => ({
      key: decisionSourceKey(source),
      sessionId: source.contentSessionId,
      waiting: source.waiting,
      hasContent: hasDecisionContent(contentOf(source)),
      remote: source.deviceId !== null,
      reachable: canReadContent(source),
      generation: `${source.deviceId ? getRemoteLiveGeneration(source.deviceId) : 0}|${focusVersion}`,
    })));
    for (const source of sources) {
      const content = contentOf(source);
      if (content?.pendingAskUser && !content.historyLoaded) makerChatStore.ensureInitialMessages(source.contentSessionId);
    }
  }, [owner, sources, contentOf, focusVersion]);

  const decisions = useMemo(() => {
    void storeRevision;
    const result = new Map<string, CompanionDecisionState>();
    for (const [rowKey, rowSources] of rows) {
      const state = projectCompanionDecisions(rowSources.waiting, contentOf, isDecisionSettling, rowSources.failed);
      if (state !== EMPTY_DECISION_STATE) result.set(rowKey, state);
    }
    return result;
  }, [rows, contentOf, storeRevision]);
  useEffect(() => {
    claimDecisionSubmissions(owner, [...decisions.values()].flatMap((state) => state.decisions.map(({ key }) => key)));
  }, [owner, decisions]);
  useEffect(() => () => {
    releaseDecisionChecks(owner);
    releaseDecisionSubmissions(owner);
  }, [owner]);
  return decisions;
}
