import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { findAskQuestionContextTarget } from '@cindy/maker-shared/interaction';
import { toAskQuestionContextMessages } from '@/components/chat/AskUserQuestionBubble';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore, type ChatMessage, type PendingAskUser, type PendingInteractionContent } from '@/lib/makerChatStore';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import { useAgentIslandActivitiesFor } from '@/state/agentIslandActivity';
import type { BotFailureReason } from '../../../shared/botFailureReason';
import { canonicalBotSessionId, useBotProfiles, type BotProfile } from './botStore';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { useCompanionCloud } from './companionCloudStore';
import { isDecisionSourceOffline, sessionRunsOn } from './companionDecisionActions';
import {
  claimDecisionSubmissions,
  getCompanionDecisionRevision,
  getDecisionFocusVersion,
  hasPendingDecisionSubmission,
  isDecisionSettling,
  releaseDecisionChecks,
  releaseDecisionSubmissions,
  subscribeCompanionDecisionStore,
  subscribeDecisionFocus,
  syncDecisionChecks,
} from './companionDecisionStore';
import {
  decisionSourceKey,
  hasDecisionContent,
  projectCompanionDecisions,
  withOwnProblems,
  type CompanionDecisionState,
  type DecisionContentState,
  type DecisionProblemCause,
  type DecisionSource,
  type OwnCompanionProblem,
} from './companionDecisions';
import {
  listAttentionWorkers,
  subscribeAttentionWorkers,
  type AttentionWorker,
} from './companionWorkerWaits';
import type { RemoteBot } from './remoteBotRoster';
import { useWaitingSessionIds } from './localSessionWaits';
import { isActiveCompanionSession, localBotActivitySessionIds } from './teammateRosterStatus';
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
  mainSessionId: string;
  remotePhaseOf: (sessionId: string, deviceId: string) => string | undefined;
}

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

const FAILURE_CAUSES: Partial<Record<BotFailureReason, DecisionProblemCause>> = {
  agent_blocked: 'blocked',
  missing_config: 'config',
  provider_auth_or_access: 'signIn',
  provider_quota_limit: 'quota',
};

export function ownCompanionProblem(bot: BotProfile | RemoteBot): OwnCompanionProblem[] {
  const remote = 'deviceId' in bot;
  const sessionId = remote ? bot.sessionId : canonicalBotSessionId(bot);
  if (!bot.needsAttention || !sessionId) return [];
  return [{
    sessionId,
    deviceId: remote ? bot.deviceId : null,
    deviceName: remote ? bot.deviceName || null : null,
    cause: (!remote && bot.failureReason && FAILURE_CAUSES[bot.failureReason]) || 'attention',
  }];
}

export interface CollectedDecisionSources {
  waiting: DecisionSource[];
  failed: DecisionSource[];
}

function companionTasks(summary: DecisionSourceInput['summary']) {
  return [...(summary?.inbox ?? []), ...(summary?.working ?? [])];
}

export function collectDecisionSources(input: DecisionSourceInput): CollectedDecisionSources {
  const sources = new Map<string, DecisionSource>();
  const failed = new Map<string, DecisionSource>();
  const add = (source: DecisionSource) => {
    if (!source.waiting && source.contentSessionId === input.mainSessionId) return;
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
  const tasks = companionTasks(input.summary);
  const localTasks = new Map<string, Session>(tasks.filter(({ session }) => !session.deviceLinkDeviceId)
    .map(({ session }) => [session.id, session]));

  for (const bot of input.bots) {
    if (bot.status === 'archived' || bot.status === 'deleting') continue;
    for (const session of bot.sessions) {
      if (!isActiveCompanionSession(session)) continue;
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
    const waiting = status === 'awaiting' || (!deviceId && input.waitingSessionIds.has(session.id));
    if (waiting || status === 'error') {
      add({
        sessionId: session.id,
        contentSessionId: session.id,
        deviceId,
        deviceName: session.deviceLinkDeviceName ?? null,
        title: session.title,
        waiting,
        fallback: input.workersByLead.get(leadKey(session.id, deviceId))?.some((worker) => !worker.failed) ? 'lead' : undefined,
        hostUncertain: Boolean(session.remoteHostId),
      });
    }
  }

  for (const bot of input.remoteBots) {
    if ((!bot.online && bot.connectionKnown !== false) || !bot.sessionId) continue;
    const phase = bot.teammateActivity?.phase;
    if (phase === 'needs-interaction' || phase === 'error') {
      add({
        sessionId: bot.sessionId,
        contentSessionId: bot.sessionId,
        deviceId: bot.deviceId,
        deviceName: bot.deviceName,
        title: '',
        waiting: phase === 'needs-interaction',
        fallback: input.remotePhaseOf(bot.sessionId, bot.deviceId) === phase ? undefined : 'roster',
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
  if (!hasMoreMessages) return 'plain';
  const askIndex = messages.findIndex((message) => message.askUserRequestId === ask.requestId
    || Boolean(ask.persistId) && (message.id === ask.persistId || message.clientId === ask.persistId));
  const before = askIndex >= 0 ? messages.slice(0, askIndex) : messages;
  return before.some((message) => message.role === 'user') ? 'plain' : 'unseen';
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

export function useCompanionDecisions(
  companion: SidebarPartnerDescriptor['bot'],
  summary: NestedSummary | undefined,
  mainSessionId: string,
): CompanionDecisionState {
  const bots = useBotProfiles();
  const remoteBots = useRemoteBots();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const [owner] = useState(() => Symbol('companion-decisions'));

  const keyOf = useCallback((bot: { id: string; deviceId?: string; templateId?: string }) =>
    taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud), [cindyIds, cloud]);
  const companionKey = keyOf(companion);
  const ownBots = useMemo(() => bots.filter((bot) => keyOf(bot) === companionKey), [bots, keyOf, companionKey]);
  const ownRemoteBots = useMemo(() => remoteBots.filter((bot) => keyOf(bot) === companionKey), [remoteBots, keyOf, companionKey]);
  const localSessionIds = useMemo(() => localBotActivitySessionIds(ownBots), [ownBots]);
  const activities = useAgentIslandActivitiesFor(localSessionIds);
  const waitCandidates = useMemo(() => [...new Set([...localSessionIds, ...companionTasks(summary)
    .filter(({ session }) => !session.deviceLinkDeviceId).map(({ session }) => session.id)])], [localSessionIds, summary]);
  const waitingSessionIds = useWaitingSessionIds(waitCandidates);
  const workersByLead = useAttentionWorkersByLead();
  const storeRevision = useSyncExternalStore(
    subscribeCompanionDecisionStore, getCompanionDecisionRevision, getCompanionDecisionRevision);
  const focusVersion = useSyncExternalStore(subscribeDecisionFocus, getDecisionFocusVersion, getDecisionFocusVersion);
  const remoteRevision = useRemoteSessionActivityRevision();
  const devices = useRemoteDevices();
  const previousChecks = useRef<{ companionKey: string; sources: readonly DecisionSource[] } | null>(null);

  const snapshot = JSON.stringify(collectDecisionSources({
    bots: ownBots, remoteBots: ownRemoteBots, activities, summary, workersByLead, waitingSessionIds, mainSessionId,
    remotePhaseOf: (sessionId, deviceId) => getRemoteSessionActivity(sessionId, deviceId)?.phase,
  }));
  const { waiting: sources, failed } = useMemo(() => JSON.parse(snapshot) as CollectedDecisionSources, [snapshot]);
  const contentSources = useMemo(() => [...sources, ...failed], [sources, failed]);
  const contentOf = useDecisionContents(contentSources);

  useEffect(() => {
    const checkSources = new Map(sources.map((source) => [decisionSourceKey(source), source]));
    if (previousChecks.current?.companionKey === companionKey) {
      for (const source of previousChecks.current.sources) {
        const key = decisionSourceKey(source);
        if (!checkSources.has(key) && hasPendingDecisionSubmission(key)) {
          checkSources.set(key, { ...source, waiting: false });
        }
      }
    }
    previousChecks.current = { companionKey, sources: [...checkSources.values()] };
    syncDecisionChecks(owner, previousChecks.current.sources.map((source) => ({
      key: decisionSourceKey(source),
      sessionId: source.contentSessionId,
      waiting: source.waiting,
      hasContent: hasDecisionContent(contentOf(source)),
      deviceId: source.deviceId,
      reachable: canReadContent(source) && !isDecisionSourceOffline(source.deviceId),
      generation: `${focusVersion}`,
    })));
  }, [owner, companionKey, sources, contentOf, focusVersion, remoteRevision, devices, storeRevision]);

  useEffect(() => {
    for (const source of sources) {
      const content = contentOf(source);
      if (content?.pendingAskUser && !content.historyLoaded) makerChatStore.ensureInitialMessages(source.contentSessionId);
    }
  }, [sources, contentOf, focusVersion]);

  const state = useMemo(() => {
    void storeRevision;
    return withOwnProblems(
      projectCompanionDecisions(sources, contentOf, isDecisionSettling, failed),
      [...ownBots, ...ownRemoteBots].flatMap(ownCompanionProblem),
    );
  }, [sources, failed, contentOf, storeRevision, ownBots, ownRemoteBots]);
  useEffect(() => {
    claimDecisionSubmissions(owner, state.decisions.map(({ key }) => key));
  }, [owner, state]);
  useEffect(() => () => {
    releaseDecisionChecks(owner);
    releaseDecisionSubmissions(owner);
  }, [owner]);
  return state;
}
