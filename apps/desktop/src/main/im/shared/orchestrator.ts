import { readImRuntimePorts } from './runtimePorts.js';
import { createLogger } from '../../logger';
import { and, eq, isNull } from 'drizzle-orm';
import { getDbClient } from '../../localDb/client/current';
import { botSessionLinks, sessions } from '../../localDb/schema';
import { onChannelTurn } from '../../maker-ipc/channelTurnSignal';
import { captureImAccountGeneration, isImAccountGenerationCurrent } from '../accountBoundary';
import { bindingStore } from '../binding';
import { createImChannelDefaultRouteSync } from './channelDefaultRouteSync';
import { createImSessionRepo, type ImSessionRepo } from './sessionRepo';
import { createCardBuilders, type ImCardBuilders } from './cardBuilders';
import { createTurnRunner, type ImTurnRunner } from './turnRunner';
import { createSlashHandlers } from './slashCommands';
import { createMessageHandler } from './messageHandler';
import { createCardActionHandler } from './cardActionHandler';
import type { ImChannelAdapter, ImChannelName, ImSessionNamespace } from './types';
import { personalChannelProjectDefaults, personalChannelProjectDir } from './imProjectPorts';
import { isPersonalChannel, type PersonalChannel } from './personalChannelStore';
import { withImChatOverrides } from './chatOverrides';
import { createPersonalGuestGate } from './guestGate';
import { imText } from './imText';
import { IM_CHAT_MEMBER_QUEUE_LIMIT, isImChatSettingsChannel } from '../../../shared/imChatSettings';

const log = createLogger('im:orchestrator');

export interface ImOrchestrator {
  readonly channel: ImChannelName;
  readonly adapter: ImChannelAdapter;
  readonly repo: ImSessionRepo;
  readonly cards: ImCardBuilders;
  readonly turnRunner: ImTurnRunner;
  detachFromSession(sessionId: string): void;
  disposeAllSessions(): Promise<void>;
  unregister(): void;
}

export interface CreateImOrchestratorOptions {
  instanceKey?: string;
  companionBotId?: string | ((chatId?: string) => string | null);
}

const registry = new Map<string, ImOrchestrator>();

onChannelTurn(async (session, phase, source) => {
  if (phase !== 'starting') {
    for (const orchestrator of registry.values()) orchestrator.turnRunner.noteChannelTurnSource(session, undefined);
    return;
  }
  if (source === 'provider-wake' || source === 'provider-wake-local') {
    if (captureImAccountGeneration() === null) return;
    for (const orchestrator of registry.values()) {
      if (orchestrator.adapter.im.getStatus().kind === 'connected') orchestrator.turnRunner.noteChannelTurnSource(session, source);
    }
    return;
  }
  const generation = captureImAccountGeneration();
  if (generation === null || ![...registry.values()].some((o) => o.adapter.im.getStatus().kind === 'connected')) return;
  const [row] = await getDbClient().drizzle.select().from(sessions)
    .where(eq(sessions.id, session.id)).limit(1);
  if (!row || row.status === 'deleted' || row.status === 'archived' || !isImAccountGenerationCurrent(generation)) return;
  if (row.source === 'bot') {
    const hasColdRoutes = [...registry.values()].some(({ adapter }) =>
      adapter.connectedChatForLane && adapter.im.getStatus().kind === 'connected');
    const [link] = hasColdRoutes ? await getDbClient().drizzle
      .select({ botId: botSessionLinks.botId, routeKey: botSessionLinks.routeKey })
      .from(botSessionLinks).where(and(eq(botSessionLinks.sessionId, session.id),
        eq(botSessionLinks.role, 'channel'), isNull(botSessionLinks.archivedAt))).limit(1) : [];
    if (!isImAccountGenerationCurrent(generation)) return;
    for (const { adapter, turnRunner } of registry.values()) {
      if (adapter.im.getStatus().kind !== 'connected') continue;
      const chat = link?.routeKey && adapter.connectedChatForLane?.(link.botId, link.routeKey);
      if (chat) turnRunner.attachSessionOutput(session, chat, { attached: false, companionChannel: true }, source);
      else turnRunner.noteChannelTurnSource(session, source);
    }
    return;
  }
  const binding = bindingStore.findByTarget(session.id);
  const orchestrator = registry.get((binding?.channel ?? row.source) as ImChannelName);
  if (!orchestrator) return;
  const status = orchestrator.adapter.im.getStatus();
  const botId = binding?.botContextId ?? (row.source === 'feishu' ? row.feishuBotAppId : row.imBotContextId);
  if (status.kind !== 'connected') return;
  const connectedBotId = orchestrator.adapter.getBotContextId?.() ?? status.appId;
  if (!connectedBotId || connectedBotId !== botId) return;
  const userId = binding?.userId ?? (row.source === 'feishu' ? row.feishuOpenId : row.imUserId);
  if (userId) orchestrator.turnRunner.attachSessionOutput(session, userId, {
    attached: binding !== null,
    scopeKey: binding?.scopeKey,
  }, source);
});

function withPersonalChannelProject(channel: PersonalChannel, ns: ImSessionNamespace): ImSessionNamespace {
  const ownDir = ns.laneWorkingDirFor?.bind(ns);
  const ownDefaults = ns.laneProjectDefaultsFor?.bind(ns);
  const wrapped = Object.create(ns) as ImSessionNamespace;
  wrapped.laneWorkingDirFor = async (botContextId, userId) => {
    const own = ownDir ? await ownDir(botContextId, userId) : undefined;
    if (typeof own === 'string') return own;
    const projectDir = await personalChannelProjectDir(channel);
    return typeof projectDir === 'string' ? projectDir : own;
  };
  wrapped.laneProjectDefaultsFor = (botContextId, userId, workingDir) =>
    ownDefaults?.(botContextId, userId, workingDir) ?? personalChannelProjectDefaults(channel, workingDir);
  return wrapped;
}

export function createImOrchestrator(
  adapter: ImChannelAdapter,
  options: CreateImOrchestratorOptions = {},
): ImOrchestrator {
  const runtime = readImRuntimePorts();
  const {
    acquirePendingAgentSwitchForDirectSend, acquirePendingAgentSwitchForImSend,
    canSwitchTaskAccount, canUseBotRuntimeFallback, canUseModelGroupOverloadFallback,
    prepareUnhealthySessionForSend, registerSwitchedSessionVendorOptionsResolver,
    startSessionRuntimeFallbackTurn, tryChannelModelGroupOverloadFallback,
  } = runtime.sessionControl;
  const instanceKey = options.instanceKey ?? adapter.channel;
  if (registry.has(instanceKey)) {
    throw new Error(`im orchestrator ${instanceKey} already created`);
  }
  if (options.companionBotId && !adapter.companionLane) {
    throw new Error(`im orchestrator ${instanceKey}: companionBotId requires adapter.companionLane`);
  }
  if (
    adapter.threadScoped &&
    (adapter.output.kind !== 'rich-card' ||
      !adapter.ui.thread ||
      !adapter.output.im.threadKeyForMessage)
  ) {
    throw new Error(
      `im orchestrator channel=${adapter.channel}: threadScoped requires ui.thread + im.threadKeyForMessage`,
    );
  }
  if (adapter.projectSwitching && !adapter.ui.cards.project) {
    throw new Error(
      `im orchestrator channel=${adapter.channel}: projectSwitching requires ui.cards.project`,
    );
  }

  const channelProject = typeof options.companionBotId !== 'string' && isPersonalChannel(adapter.channel)
    ? adapter.channel : null;
  const chatChannel = typeof options.companionBotId !== 'string' && isImChatSettingsChannel(adapter.channel)
    ? adapter.channel : null;
  const companionReplies = () => typeof options.companionBotId === 'function' && Boolean(options.companionBotId());
  const chatSessions = chatChannel ? withImChatOverrides(chatChannel, adapter.sessions, companionReplies) : adapter.sessions;
  const sessions = channelProject ? withPersonalChannelProject(channelProject, chatSessions) : chatSessions;
  const repo = createImSessionRepo(adapter.config, sessions, {
    projectSwitching: adapter.projectSwitching === true,
  });
  const cards = createCardBuilders(adapter.ui, repo.getDefaultEffortFor);
  const routeOverrideFor = sessions.routeOverrideFor?.bind(sessions);
  const laneProjectDefaultsFor = sessions.laneProjectDefaultsFor?.bind(sessions);
  const defaultRouteSync = createImChannelDefaultRouteSync({
    source: adapter.sessions.source,
    config: adapter.config,
    isRouteUsable: (route) => turnRunner.hasAuthForRoute(route),
    ...(routeOverrideFor ? { routeOverrideFor } : {}),
    ...(laneProjectDefaultsFor ? { laneProjectDefaultsFor } : {}),
    ...(channelProject
      ? { channelProjectDefaultsFor: (workingDir: string) => personalChannelProjectDefaults(channelProject, workingDir) }
      : {}),
  });
  const turnRunner = createTurnRunner(adapter, repo, cards, {
    acquirePendingAgentSwitch: (sessionId, opts) =>
      opts?.channelOwned
        ? acquirePendingAgentSwitchForImSend(
            sessionId,
            () => defaultRouteSync.syncUnderLock(sessionId),
            opts?.hasImages ? { hasImages: true } : undefined,
          )
        : acquirePendingAgentSwitchForDirectSend(
            sessionId,
            undefined,
            undefined,
            undefined,
            opts?.hasImages || opts?.skipPrepareUnhealthySession
              ? {
                  ...(opts.hasImages ? { hasImages: true } : {}),
                  ...(opts.skipPrepareUnhealthySession ? { skipPrepareUnhealthySession: true } : {}),
                }
              : undefined,
          ),
    channelDefaultRoute: defaultRouteSync,
    canSwitchAccount: (sessionId) => canSwitchTaskAccount(sessionId),
    prepareUnhealthySession: (sessionId, retry) => prepareUnhealthySessionForSend(sessionId, retry),
    ...(canUseModelGroupOverloadFallback
      ? { canUseModelGroupOverloadFallback: (sessionId) => canUseModelGroupOverloadFallback(sessionId) }
      : {}),
    ...(canUseBotRuntimeFallback
      ? { canUseBotRuntimeFallback: (sessionId) => canUseBotRuntimeFallback(sessionId) }
      : {}),
    ...(tryChannelModelGroupOverloadFallback
      ? { tryModelGroupOverloadFallback: (sessionId, opts) => tryChannelModelGroupOverloadFallback(sessionId, opts) }
      : {}),
    ...(startSessionRuntimeFallbackTurn
      ? { startSessionRuntimeFallbackTurn: (sessionId) => startSessionRuntimeFallbackTurn(sessionId) }
      : {}),
    ...(options.companionBotId
      ? { companion: runtime.companionRoutes?.(options.companionBotId) }
      : {}),
    ...(chatChannel ? { personalGuests: { queueLimit: IM_CHAT_MEMBER_QUEUE_LIMIT } } : {}),
  });
  const unregisterVendorOptionsResolver = registerSwitchedSessionVendorOptionsResolver(
    (sessionId) => turnRunner.vendorOptionsForSession(sessionId),
  );
  const slash = createSlashHandlers(adapter, repo, cards, turnRunner);
  const attachMessageHandler = createMessageHandler(adapter, slash, turnRunner, chatChannel
    ? { guestGate: createPersonalGuestGate(chatChannel, () => imText('imBot.text.shared.membersPaused')) }
    : {});

  const offMessage = attachMessageHandler(adapter.im);
  let offCard: (() => void) | undefined;
  if (adapter.output.kind === 'rich-card') {
    const attachCardActionHandler = createCardActionHandler(adapter, cards, turnRunner);
    offCard = attachCardActionHandler(adapter.output.im);
  }

  const orchestrator: ImOrchestrator = {
    channel: adapter.channel,
    adapter,
    repo,
    cards,
    turnRunner,
    detachFromSession: (sessionId) => turnRunner.detachFromSession(sessionId),
    disposeAllSessions: () => turnRunner.disposeAllSessions(),
    unregister: () => {
      offMessage();
      offCard?.();
      unregisterVendorOptionsResolver();
      if (registry.get(instanceKey) === orchestrator) registry.delete(instanceKey);
    },
  };
  registry.set(instanceKey, orchestrator);
  log.info(`im orchestrator wired for ${instanceKey}`);
  return orchestrator;
}

export function getImOrchestrator(channel: string): ImOrchestrator | undefined {
  return registry.get(channel);
}

export function listImOrchestrators(): ImOrchestrator[] {
  return Array.from(registry.values());
}
