import { z } from 'zod';
import { canStopBotGroupPlan, isBotGroupAssistantDeviceWait, isBotGroupAssistantWaitPrivate, type BotGroupDetail, type BotGroupSpeaker } from '@cindy/maker-shared/botGroupChat';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createChatGroupQuote } from '../../../desktop/src/main/maker-ipc/chatGroupQuote.js';
import { projectChatServerPlan } from '../../../desktop/src/main/maker-ipc/chatGroupPlanView.js';
import { createChatMessageEdits } from '../../../desktop/src/main/maker-ipc/chatMessageEditCore.js';
import { createChatGroupSend } from '../../../desktop/src/main/maker-ipc/chatGroupSend.js';
import type { BotGroupOutboxSendAuthority } from '../../../desktop/src/main/maker-ipc/botGroupOutboxCore.js';
import { createChatExecutionPlans, discussionSource } from '../../../desktop/src/main/maker-ipc/chatExecutionPlans.js';
import { ordinaryExecution } from '../../../desktop/src/main/maker-ipc/chatExecutionRequests.js';
import type { ChatExecutionCorePorts, RoomExecution, ServerPlan } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import type { BotGroupChatServiceDeps } from '../../../desktop/src/main/maker-ipc/botGroupChatService.js';
import { chatGroupFailure } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { chatId, type ChatMe, type ChatRequest, type Snapshot, type createChatGroupProjection } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { createGroupProjectFolders } from '../../../desktop/src/main/maker-ipc/groupProjectFolder.js';
import {
  assistantKeyRoomId,
  createGroupAssistantSessionIdsLookup,
  findAssistantSessionRoomId,
} from '../../../desktop/src/main/maker-ipc/groupAssistantSessionIdsCore.js';
import type { createHostGroupExecutionLocal } from './group-execution-local.js';
import { createHostGroupExecutor } from './group-executor.js';
import type { createHostGroupChanges } from './group-changes.js';

export interface HostGroupExecutionScope {
  owner: CurrentDbClientSnapshot;
  endpoint: string;
  deviceId: string;
  actorId: string;
  current(): boolean;
  request: ChatRequest;
}

export type HostGroupExecutionBindings = {
  local: ReturnType<typeof createHostGroupExecutionLocal>;
  runtime: ChatExecutionCorePorts['runtime'];
  companion: ChatExecutionCorePorts['companion'];
  projects: Omit<Parameters<typeof createGroupProjectFolders>[0], 'chosen'>;
  decidePlan: BotGroupChatServiceDeps['decidePlan'];
  prepareAttachments?: BotGroupChatServiceDeps['prepareAttachments'];
};

type Executor = ReturnType<typeof createHostGroupExecutor>;
type Directory = Awaited<ReturnType<Parameters<typeof createHostGroupExecutor>[1]['refreshActors']>>;
type Projection = ChatExecutionCorePorts['projection'] & Pick<ReturnType<typeof createChatGroupProjection>, 'isCompanion'>;
const active = (execution: RoomExecution) => ['queued', 'running', 'needs_input', 'stopping'].includes(execution.status);
const open = (plan: ServerPlan) => ['proposed', 'running', 'waiting'].includes(plan.status);

export function supportsHostGroupExecution(me: ChatMe, id: string): boolean {
  return me.deviceId === id && me.capabilities?.companionHome === true
    && me.capabilities?.workAvailabilityVersion === 1 && me.capabilities.workNotificationsVersion === 1;
}

export function createHostGroupExecutionEntry(scope: HostGroupExecutionScope, ports: HostGroupExecutionBindings & {
  me: ChatMe;
  assistant: string | null;
  projection: Projection;
  controllerRequest: ChatRequest;
  assertController?(): void;
  outboxReceipt(): BotGroupOutboxSendAuthority['acknowledge'] | undefined;
  rethrowOutboxError(error: unknown): void;
  snapshot(roomId: string): Promise<Snapshot>;
  controllerSnapshot(roomId: string): Promise<Snapshot>;
  controllerDirectSnapshot(roomId: string): Promise<Snapshot>;
  feed: ReturnType<typeof createHostGroupChanges>;
  changed(roomId: string): void;
  directory: Directory;
  refreshActors(): Promise<Directory>;
}) {
  const { me, local, runtime, feed, changed, assistant, projection, snapshot, controllerSnapshot, controllerRequest } = ports;
  const { actorId: selfId, deviceId, endpoint, request, current } = scope;
  const groupRoom = async (roomId: string) => (await snapshot(chatId.parse(roomId))).room.id;
  const assistantBound = me.capabilities?.groupAssistantDevice === 1;
  const singleSpeaker = me.capabilities?.groupSingleSpeaker === 1;
  const independentReplies = me.capabilities?.independentReplies === 1;
  let teammateMentions = me.capabilities?.groupTeammateMentions === 1;
  const projectFolders = createGroupProjectFolders({ ...ports.projects, chosen: id => local.workspaces().read(id)?.projectDir ?? null });
  const localBot = (id: string) => ports.directory.localBot(id);
  const quoteSnapshot = createChatGroupQuote(request, projection);
  const controllerRoom = async (id: string) => (await controllerSnapshot(chatId.parse(id))).room.id;
  const edits = createChatMessageEdits({
    current, self: () => selfId, resolveRoomId: id => id, validateRoom: controllerSnapshot,
    api: controllerRequest, changed,
    checkRoomLeases: room => executor.core.checkRoomLeases(room),
    hasSourcePlanning: (room, sourceId) => send.planning.get(room)?.sourceMessageId === sourceId,
    retirePlanning: (room, sourceId) => send.retirePlanning(room, sourceId),
  });
  const send = createChatGroupSend({
    preloadJournalRooms: false,
    endpoint, current, self: () => selfId, api: controllerRequest, changed, localBot,
    isCompanion: projection.isCompanion, memberName: projection.memberName, publicMemberName: projection.publicMemberName,
    resolveGroup: async id => chatId.parse(id), resumeSend: async (id, direct) => {
      await (direct ? ports.controllerDirectSnapshot(id) : controllerRoom(id));
    },
    groupSnapshot: controllerSnapshot, directSnapshot: ports.controllerDirectSnapshot,
    snapshotNeedsConfirmation: () => true, quoteSnapshot: createChatGroupQuote(controllerRequest, projection), media: local.media,
    markStartedHere: (...args) => executor.core.markStartedHere(...args),
    outboxReceipt: ports.outboxReceipt,
    runtime: { ...runtime, decidePlan: ports.decidePlan, prepareAttachments: ports.prepareAttachments },
    caps: () => ({ groupDiscussionParity: me.capabilities?.groupDiscussionParity === 1, independentReplies, singleSpeaker,
      supportsMemberMentionAll: me.capabilities?.groupMemberMentionAll === 1,
      supportsMentionAudiences: me.capabilities?.groupMentionAudiences === 1,
      supportsPersonalMentionHistory: me.capabilities?.personalMentionHistory === 1 }),
    safe: async (fn, failure) => {
      try { return await fn(); }
      catch (error) {
        ports.rethrowOutboxError(error);
        return failure(error instanceof z.ZodError ? new Error('INVALID_PARAMS') : error);
      }
    },
  });
  const bindings = {
    onMessageChanged: edits.observeMessageChange,
    ...local, current, runtime, selfId, selfDeviceId: deviceId, request, feed, changed,
    readSnapshot: snapshot, snapshot, recentSnapshot: snapshot, groupRoom, quoteSnapshot, projection, projectFolders,
    refreshActors: async () => (ports.directory = await ports.refreshActors()),
    hasPlanning: send.hasPlanning, replacePlanIntent: send.replacePlanIntent,
    assistantActorId: assistant, boundAssistantDevice: assistantBound, singleSpeaker,
    supportsExecutor: me.capabilities?.executionExecutor === 1,
    mayRunClaimedActor: (actor: Directory['actors'][number]) =>
      !actor.disabled && actor.kind === 'bot' && localBot(actor.id)?.status === 'active',
    abortClaimedInput: (sessionId: string, clientId: string) => runtime.abortLane(sessionId, clientId),
    get supportsTeammateMentions() { return teammateMentions; },
    disableTeammateMentions() { teammateMentions = false; },
    companionHome: true, directRoomClaims: false, personalMask: false, personalMaskTools: false,
    companion: ports.companion,
  };
  const executor: Executor = createHostGroupExecutor(ports.directory, bindings);
  const control = createChatExecutionPlans({
    ...bindings, request: controllerRequest, recentSnapshot: controllerSnapshot,
    groupRoom: controllerRoom, get actors() { return ports.directory.actors; },
    replacePlanIntent(room) { ports.assertController?.(); return send.replacePlanIntent(room); },
  }, (id, epoch) => { ports.assertController?.(); return executor.core.cancelLocalRun(id, epoch); });
  const action = (fn: () => Promise<{ ok: true }>) => fn().catch(error => chatGroupFailure(error instanceof z.ZodError ? new Error('INVALID_PARAMS') : error));
  const createAssistantSessionIdsLookup = (getRevision?: () => number) => {
    if (!current()) return Object.assign((): string[] => [], { trackedRoomIds: (): string[] => [] });
    let cardsLoaded = false;
    let cachedCards: ReturnType<typeof local.taskCardStore> | undefined;
    let cachedAssistantSessions: ReturnType<ReturnType<typeof local.assistantSessionStore>['read']> | undefined;
    let cachedCardEntries: ReturnType<ReturnType<typeof local.taskCardStore>['read']> | undefined;
    const taskCards = () => {
      if (!cardsLoaded) {
        cardsLoaded = true;
        cachedCards = local.taskCardStore();
      }
      return cachedCards;
    };
    const readAssistantSessions = () => (cachedAssistantSessions ??= local.assistantSessionStore().read());
    const readTaskCards = () => (cachedCardEntries ??= taskCards()?.read() ?? {});
    const lookup = createGroupAssistantSessionIdsLookup({
      assistantActorId: assistant,
      selfDeviceId: deviceId,
      isLocalBot: (botId) => Boolean(localBot(botId)),
      readAssistantSessions,
      readTaskCards,
      readPendingCards: () => taskCards()?.readPendingCards() ?? {},
      readPrivateOpeners: () => taskCards()?.readPrivateOpeners() ?? {},
      getRevision,
    });
    return Object.assign((roomId: string) => current() ? lookup(roomId) : [], {
      trackedRoomIds: () => [
        ...Object.keys(readAssistantSessions()).map(assistantKeyRoomId),
        ...Object.values(readTaskCards()).map(card => card.roomId),
      ],
    });
  };
  async function cleanupDetachedRoom(roomId: string, canCleanup = current) {
    if (!canCleanup()) return;
    await executor.core.abortRoomRuns(roomId).catch(() => undefined);
    if (!canCleanup()) return;
    local.workspaces().remove?.(roomId);
    local.taskCardStore().removeRoom?.(roomId);
    const removedAssistantSessions = local.assistantSessionStore().remove?.(roomId) ?? [];
    const archivedLaneSessions = await local.archiveGroupLanes?.(roomId).catch(() => []) ?? [];
    if (!canCleanup()) return;
    const sessionsToClose = [...new Set([...removedAssistantSessions, ...archivedLaneSessions])];
    if (sessionsToClose.length) void runtime.closeLanes?.(sessionsToClose).catch(() => {});
    changed(roomId);
  }
  async function collectLocalCloudRoomIds(sessionRoomIds: readonly string[]) {
    const tracked = new Set<string>([...executor.core.activeRooms(), ...local.workspaces().listRooms(), ...sessionRoomIds]);
    for (const id of await local.listActiveCloudLaneRoomIds().catch(() => [])) tracked.add(id);
    return [...tracked].filter(id => chatId.safeParse(id).success);
  }
  async function reconcileRooms(
    candidates: readonly string[],
    joinedRoomIds: ReadonlySet<string>,
    dissolvedRoomIds: ReadonlySet<string>,
    isHidden: (roomId: string) => boolean,
    rosterCurrent: () => boolean,
  ) {
    const canCleanup = () => current() && rosterCurrent();
    for (const roomId of candidates) {
      if (!canCleanup()) return;
      if (dissolvedRoomIds.has(roomId) || (!joinedRoomIds.has(roomId) && !isHidden(roomId))) {
        await cleanupDetachedRoom(roomId, canCleanup);
      }
    }
  }
  return {
    current, refreshOwnership: executor.refreshOwnership,
    cleanupDetachedRoom,
    checkRoomLeases: executor.core.checkRoomLeases,
    collectLocalCloudRoomIds, reconcileRooms,
    threadMentions: { namesNobody: send.namesNobody, withReplyRecipient: send.withReplyRecipient,
      resolveMentions: send.resolveMentions, namedBroadcastMentions: send.namedBroadcastMentions },
    sendMessage: send.sendMessage, editMessage: edits.editMessage, cancelMessageEdits: edits.cancelMessage,
    continueRound: (id: string) => action(() => control.continueRound(id)),
    stopRound: (id: string, scope?: unknown) => action(async () => {
      await edits.beforeStop(id, scope, ports.assertController);
      return control.stopRound(id, scope);
    }),
    actPlan: (input: unknown, name: string) => action(() => control.actPlan(input, name)),
    settleLaneTurn: executor.core.settleLaneTurn,
    isTaskCardOpener: executor.core.isTaskCardOpener,
    noteTaskReturn: executor.core.noteTaskReturn,
    assistantSessions: () => local.assistantSessionStore().read(),
    createAssistantSessionIdsLookup,
    assistantSessionIdsForRoom(roomId: string): string[] {
      return createAssistantSessionIdsLookup()(roomId);
    },
    defaultGroupForSession(sessionId: string): string | undefined {
      const assistantRoomId = findAssistantSessionRoomId(local.assistantSessionStore().read(), sessionId);
      if (assistantRoomId && chatId.safeParse(assistantRoomId).success) return assistantRoomId;
      const rooms = new Set<string>();
      for (const card of Object.values(local.taskCardStore().read())) {
        if (card.deviceId === null && card.taskId === sessionId && chatId.safeParse(card.roomId).success) {
          rooms.add(card.roomId);
        }
      }
      return rooms.size === 1 ? [...rooms][0] : undefined;
    },
    setAutoContinue(roomId: string, autoContinue: boolean) {
      local.workspaces().save(roomId, { projectDir: null, plans: {}, ...local.workspaces().read(roomId), autoContinue });
      executor.trackAutoContinueRoom(roomId, autoContinue);
      changed(roomId);
    },
    async detail(value: Snapshot): Promise<Partial<BotGroupDetail>> {
      const id = value.room.id;
      const readonly = Boolean(value.room.archived || value.room.dissolved_at);
      const ownerMembers = value.room.assistant === false ? value.members.filter(member => !projection.isAssistant(member)) : value.members;
      const executionRead = request<RoomExecution[]>(`/conversations/${id}/executions`);
      const [executions, serverPlans, executionFailures] = await Promise.all([
        executionRead,
        request<ServerPlan[]>(`/conversations/${id}/plans`),
        executor.core.failureSnapshot(id, value.members, value.messages.map(message => message.id), () => executionRead, undefined, false, member => projection.memberName(member, ownerMembers)),
      ]);
      const workspace = local.workspaces().read(id);
      const { mayStopWork, startedHere } = executor.core;
      const plans = serverPlans.map(plan => ({
        ...projectChatServerPlan({ selfId, localBot, mayStopWork, startedHere }, plan, value.members, workspace, readonly),
        revision: plan.revision,
      }));
      const openPlan = plans.find(plan => ['proposed', 'running', 'waiting'].includes(plan.status));
      const members = new Map(value.members.map(member => [member.id, member]));
      const messages = new Map(value.messages.map(message => [message.id, message]));
      const speakers: BotGroupSpeaker[] = [];
      const assistantDeviceWaits: NonNullable<BotGroupDetail['assistantDeviceWaits']> = [];
      const live = executions.filter(active).filter(execution => {
        const wait = { assistant: execution.bot_id === assistant, requesterId: execution.requester_id, status: execution.status };
        if (isBotGroupAssistantWaitPrivate(wait, selfId)) return false;
        const source = messages.get(execution.source_message_id);
        const run = executor.core.runLocation(execution.id);
        if (assistantBound && !run && !execution.executor?.deviceId && isBotGroupAssistantDeviceWait(wait, selfId, value.room.assistant_device_id)) {
          assistantDeviceWaits.push({ executionId: execution.id, sourceMessageId: execution.source_message_id,
            requestText: source?.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('').slice(0, 120) ?? '' });
          return false;
        }
        const reporter = wait.assistant && wait.requesterId === selfId ? run?.executor ?? execution.executor : undefined;
        const timelineAt = execution.created_at ? Date.parse(execution.created_at) : NaN;
        const requester = wait.requesterId ? members.get(wait.requesterId) : undefined;
        speakers.push({
          botId: localBot(execution.bot_id)?.id ?? execution.bot_id, sessionId: null, executionId: execution.id,
          sourceMessageId: execution.source_message_id, isSelfRequested: execution.requester_id === selfId,
          ...(wait.assistant && requester ? { requesterName: projection.memberName(requester, ownerMembers) } : {}),
          ...(execution.plan_id || source ? { threadRootId: execution.plan_id ? null : source?.threadRootId ?? null } : {}),
          ...(Number.isFinite(timelineAt) ? { timelineAt } : {}),
          ...(run?.started ? { startedAt: run.started } : {}),
          stopping: execution.status === 'stopping', activity: execution.plan_id ? 'step' : 'reply',
          executionStatus: execution.status as BotGroupSpeaker['executionStatus'],
          ...(reporter?.deviceId ? { executor: { ...reporter, deviceId: reporter.deviceId, here: reporter.deviceId === deviceId } } : {}),
        });
        return true;
      });
      const deciding = send.planning.get(id);
      if (deciding) speakers.push({ botId: deciding.botId, sessionId: null, activity: 'planning', isSelfRequested: true,
        sourceMessageId: deciding.sourceMessageId, threadRootId: null, timelineAt: deciding.timelineAt });
      const mayStop = (execution: RoomExecution) => mayStopWork(value.members, execution.bot_id, execution.requester_id);
      const listed = value.assistantComputers?.slice() ?? [];
      if (assistantBound && !listed.some(device => device.id === deviceId)) listed.unshift({ id: deviceId, name: local.deviceName() || deviceId });
      return {
        supportsOwnedStop: true, canStopAll: false, singleSpeaker,
        ...(singleSpeaker ? { autoContinue: workspace?.autoContinue === true, ...(independentReplies ? {} : { supportsDivision: true }) } : {}),
        ...(assistantBound ? { assistantComputers: listed, assistantDeviceId: value.room.assistant_device_id ?? null } : {}),
        ...(assistantDeviceWaits.length ? { assistantDeviceWaits } : {}),
        plans, executionFailures, speakingBotIds: speakers.map(speaker => speaker.botId), planningBotId: deciding?.botId ?? null,
        openPlan: openPlan ? { id: openPlan.id, status: openPlan.status, currentStep: openPlan.currentStep, stepCount: openPlan.steps.length,
          currentBotName: openPlan.steps[openPlan.currentStep ?? 0]?.botName ?? null, currentStepStatus: openPlan.steps[openPlan.currentStep ?? 0]?.status ?? null,
          ...(openPlan.kind ? { kind: openPlan.kind } : {}) } : null,
        round: { status: deciding || live.length ? 'running' : 'idle', speakers,
          canStop: !readonly && (!!deciding || live.some(execution => execution.status !== 'stopping' && mayStop(execution))
            || serverPlans.some(plan => open(plan) && canStopBotGroupPlan(plan, selfId, (bot, requester) => mayStopWork(value.members, bot, requester)))),
          canContinue: !readonly && !openPlan && !deciding && !live.length
            && (executions.some(execution => !execution.plan_id && ordinaryExecution(execution)) || value.messages.some(discussionSource)),
          othersActive: live.some(execution => execution.status !== 'stopping' && !mayStop(execution)) },
      };
    },
    dispose() { edits.dispose(); executor.dispose(); send.dispose(); },
  };
}
