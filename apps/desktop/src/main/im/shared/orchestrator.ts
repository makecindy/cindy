import { isFeishuPrivateTopic } from './imBotBindingRoute.js';
import { taskFileHandoffRoot } from '../../maker-ipc/taskFileHandoff';

import { readImRuntimePorts } from './runtimePorts.js';
import fs from 'node:fs/promises';
import { createLogger } from '../../logger';
import { and, eq, isNull } from 'drizzle-orm';
import { getDbClient } from '../../localDb/client/current';
import { botProfiles, botSessionLinks, sessions as sessionsTable } from '../../localDb/schema';
import { ChannelReplyUnavailableError, onChannelTurn } from '../../maker-ipc/channelTurnSignal';
import { isOfficialCompanionRouteKey } from '../../hook-control/officialCompanionLane';
import { readChannelReplyInput } from './replyInput';
import { hasFeishuOutputAssociation } from '../feishu/notificationOrigin';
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
import { imChatMembersAllowed, readImChatSettings } from './chatSettingsStore';
import { imChatSource } from './chatSources';
import { createPersonalGuestGate, imCompanionSettingsKey } from './guestGate';
import { imText } from './imText';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { IM_CHAT_MEMBER_QUEUE_LIMIT, isImChatSettingsChannel } from '../../../shared/imChatSettings';

const log = createLogger('im:orchestrator');

export interface ImOrchestrator {
  readonly channel: ImChannelName;
  readonly adapter: ImChannelAdapter;
  readonly repo: ImSessionRepo;
  readonly cards: ImCardBuilders;
  readonly turnRunner: ImTurnRunner;
  readonly mirrorLocalTurns?: () => boolean;
  detachFromSession(sessionId: string): void;
  disposeAllSessions(): Promise<void>;
  unregister(): void;
}

export interface CreateImOrchestratorOptions {
  instanceKey?: string;
  inboundSource?: 'teammate' | 'personal';
  companionBotId?: string | ((chatId?: string) => string | null);
  guestFallbackAllowed?: (botContextId: string, chatId: string) => boolean;
  mirrorLocalTurns?: () => boolean;
}

const registry = new Map<string, ImOrchestrator>();

async function readActiveChannelLink(sessionId: string, role: 'canonical' | 'channel') {
  const [link] = await getDbClient().drizzle.select({ botId: botSessionLinks.botId, routeKey: botSessionLinks.routeKey })
    .from(botSessionLinks).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, role),
      isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'))).limit(1);
  return link;
}

const WECHAT_MIRROR_SAFE_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_READONLY',
  'SQLITE_CANTOPEN',
  'SQLITE_CONSTRAINT',
  'SQLITE_MISUSE',
  'SQLITE_NOMEM',
  'SQLITE_PROTOCOL',
  'SQLITE_ERROR',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EBUSY',
  'EMFILE',
  'ENOSPC',
  'EIO',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ABORT_ERR',
  'ERR_INVALID_STATE',
]);

const WECHAT_MIRROR_SQLITE_PRIMARY_CODES = [
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_READONLY',
  'SQLITE_CANTOPEN',
  'SQLITE_CONSTRAINT',
  'SQLITE_ERROR',
  'SQLITE_ABORT',
  'SQLITE_PROTOCOL',
] as const;

function wechatMirrorFailureCode(error: unknown): string {
  const candidates: unknown[] = [
    (error as { code?: unknown } | null | undefined)?.code,
    (error as { cause?: { code?: unknown } } | null | undefined)?.cause?.code,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const upper = candidate.trim().toUpperCase();
    if (WECHAT_MIRROR_SAFE_CODES.has(upper)) return upper;
    const primary = WECHAT_MIRROR_SQLITE_PRIMARY_CODES.find(
      (code) => upper.startsWith(`${code}_`) && /^[A-Z0-9_]{1,64}$/.test(upper),
    );
    if (primary) return primary;
  }
  return 'UNKNOWN_ERROR';
}

type ChannelTurnSession = Parameters<ImTurnRunner['attachSessionOutput']>[0];

async function mirrorWechatLocalTurn(session: ChannelTurnSession): Promise<ImOrchestrator | null> {
  const generation = captureImAccountGeneration();
  if (generation === null) return null;
  const mirrorEnabled = (o: ImOrchestrator): boolean => {
    if (o.adapter.channel !== 'wechat') return false;
    try { return o.mirrorLocalTurns?.() === true; }
    catch (error) {
      log.warn('wechat local mirror setting check failed', { code: wechatMirrorFailureCode(error) });
      return false;
    }
  };
  const candidates = [...registry.values()].filter(mirrorEnabled);
  if (candidates.length !== 1) return null;
  const orchestrator = candidates[0]!;
  const status = orchestrator.adapter.im.getStatus();
  if (status.kind !== 'connected') return null;
  const connectedBotId = orchestrator.adapter.getBotContextId?.() ?? status.appId;
  if (!connectedBotId) return null;
  let row: typeof sessionsTable.$inferSelect | undefined;
  try {
    [row] = await getDbClient().drizzle.select().from(sessionsTable)
      .where(eq(sessionsTable.id, session.id)).limit(1);
  } catch (error) {
    log.warn('wechat local mirror session lookup failed', { code: wechatMirrorFailureCode(error) });
    return null;
  }
  if (!row || row.status === 'deleted' || row.status === 'archived' || row.source !== 'wechat' ||
      typeof row.imBotContextId !== 'string' || !row.imBotContextId ||
      typeof row.imUserId !== 'string' || !row.imUserId ||
      row.imBotContextId !== connectedBotId ||
      !isImAccountGenerationCurrent(generation) ||
      orchestrator.turnRunner.hasPendingSessionInput?.(session.id) === true) return null;
  const peerId = row.imUserId;
  const finalRouteCurrent = async () => {
    if (!isImAccountGenerationCurrent(generation) || !mirrorEnabled(orchestrator)) return false;
    const liveStatus = orchestrator.adapter.im.getStatus();
    if (liveStatus.kind !== 'connected') return false;
    const liveBotId = orchestrator.adapter.getBotContextId?.() ?? liveStatus.appId;
    if (!liveBotId || liveBotId !== connectedBotId) return false;
    const [current] = await getDbClient().drizzle.select().from(sessionsTable)
      .where(eq(sessionsTable.id, session.id)).limit(1);
    return !!current && current.status !== 'deleted' && current.status !== 'archived' &&
      current.source === 'wechat' && current.imBotContextId === connectedBotId &&
      current.imUserId === peerId && isImAccountGenerationCurrent(generation);
  };
  try {
    orchestrator.turnRunner.attachSessionOutput(session, peerId, {
      attached: false, nativeChannel: true, mirrorLocal: true, finalRouteCurrent,
    }, undefined);
  } catch (error) {
    log.warn('wechat local mirror output attach failed', { code: wechatMirrorFailureCode(error) });
    return null;
  }
  return orchestrator;
}

const restoreChannelTurnOutput: Parameters<typeof onChannelTurn>[0] = async (session, phase, source, request) => {
  if (phase !== 'starting' || source === undefined || source === 'local-only') {
    const mirrored = phase === 'starting' && source === undefined ? await mirrorWechatLocalTurn(session) : null;
    const notedSource = phase === 'starting' && source === 'local-only' ? 'local-only' : undefined;
    for (const orchestrator of registry.values()) {
      if (orchestrator !== mirrored) orchestrator.turnRunner.noteChannelTurnSource(session, notedSource);
    }
    return;
  }
  if (source === 'provider-wake' || source === 'provider-wake-local') {
    const generation = captureImAccountGeneration();
    if (generation === null) return;
    let wired = false;
    for (const orchestrator of registry.values()) {
      if (orchestrator.adapter.im.getStatus().kind === 'connected') {
        const known = request ? orchestrator.turnRunner.noteChannelTurnSource(session, source, request)
          : orchestrator.turnRunner.noteChannelTurnSource(session, source);
        wired = known || wired;
      }
    }
    if (!wired && source === 'provider-wake' && await hasFeishuOutputAssociation(session.id, { includeNotifications: true }) &&
        isImAccountGenerationCurrent(generation)) {
      const adapter = [...registry.values()].find(o => o.adapter.channel === 'feishu')?.adapter;
      await adapter?.reportDeliveryFailure?.(session.id);
    }
    return;
  }
  if (source === 'other-task' || source === 'scheduled-followup') {
    for (const { adapter, turnRunner } of registry.values()) {
      if (request || (source === 'other-task' && (adapter.channel === 'wecom' || adapter.channel === 'telegram')))
        turnRunner.noteChannelTurnSource(session, 'local-only');
    }
  }
  const generation = captureImAccountGeneration();
  if (generation === null || ![...registry.values()].some((o) => o.adapter.im.getStatus().kind === 'connected')) return;
  const [row] = await getDbClient().drizzle.select().from(sessionsTable)
    .where(eq(sessionsTable.id, session.id)).limit(1);
  if (!row || row.status === 'deleted' || row.status === 'archived' || !isImAccountGenerationCurrent(generation)) return;
  let directInput:
    | { channel: 'wecom'; input: ImMessageSource; reply: NonNullable<ImMessageSource['wecomDirectReply']> }
    | { channel: 'telegram'; input: ImMessageSource; reply: NonNullable<ImMessageSource['telegramDirectReply']> }
    | { channel: 'imessage'; input: ImMessageSource; reply: NonNullable<ImMessageSource['imessageDirectReply']> }
    | null = null;
  if ((source === 'other-task' || source === 'scheduled-followup') && request?.sessionId === session.id) {
    const input = await readChannelReplyInput(request.sessionId, request.clientId, { legacyVoiceProvenance: source === 'other-task' });
    if (!isImAccountGenerationCurrent(generation)) return;
    if (source === 'other-task' && input?.im === 'wecom' && input.wecomDirectReply) {
      directInput = { channel: 'wecom', input, reply: input.wecomDirectReply };
    } else if (source === 'other-task' && input?.im === 'telegram' && input.telegramDirectReply) {
      directInput = { channel: 'telegram', input, reply: input.telegramDirectReply };
    } else if (source === 'other-task' && input?.im === 'imessage' && input.imessageDirectReply) {
      directInput = { channel: 'imessage', input, reply: input.imessageDirectReply };
    }
    if ((input?.im === 'feishu' || input?.im === 'lark') && input.feishuReply) {
      for (const { adapter, turnRunner } of registry.values()) {
        if (adapter.im.getStatus().kind !== 'connected' || !adapter.resolveReplyInput) continue;
        const route = await adapter.resolveReplyInput(session.id, input);
        if (!isImAccountGenerationCurrent(generation)) return;
        if (!route) continue;
        turnRunner.attachSessionOutput(session, route.userId, { attached: false, scopeKey: route.scopeKey, replyInputBound: true, replyRequest: request }, source);
        return;
      }
      throw new ChannelReplyUnavailableError();
    }
  }
  if (directInput && row.source !== 'bot') throw new ChannelReplyUnavailableError();
  if (row.source === 'bot') {
    const hasColdRoutes = [...registry.values()].some(({ adapter }) =>
      (directInput
        ? adapter.channel === directInput.channel && adapter.connectedOwnerChatForInput
        : adapter.connectedChatForLane) && adapter.im.getStatus().kind === 'connected');
    const role = directInput ? 'canonical' : 'channel';
    const link = hasColdRoutes ? await readActiveChannelLink(session.id, role) : undefined;
    if (!isImAccountGenerationCurrent(generation)) return;
    const requiresFeishuRoute = (source === 'other-task' || source === 'scheduled-followup') &&
      await hasFeishuOutputAssociation(session.id);
    if (!isImAccountGenerationCurrent(generation)) throw new ChannelReplyUnavailableError();
    const laneRouteChannel = link?.routeKey?.startsWith('im:wecom:') ? 'wecom'
      : link?.routeKey?.startsWith('im:telegram:') ? 'telegram' : null;
    const companionLaneRoute = laneRouteChannel !== null && link?.routeKey !== undefined &&
      !isOfficialCompanionRouteKey(link.routeKey, laneRouteChannel);
    if (source === 'other-task' && (directInput || companionLaneRoute)) {
      const targetChannel = directInput?.channel ?? laneRouteChannel ?? 'wecom';
      const currentTargets = () => {
        if (!link || requiresFeishuRoute || !isImAccountGenerationCurrent(generation)) return [];
        return [...registry.values()].flatMap(({ adapter, turnRunner }) => {
          if (adapter.channel !== targetChannel) return [];
          const chat = directInput
            ? adapter.connectedOwnerChatForInput?.(link.botId, directInput.input)
            : link.routeKey && adapter.connectedChatForLane?.(link.botId, link.routeKey);
          return chat ? [{ turnRunner, chat }] : [];
        });
      };
      const targets = currentTargets();
      for (const { turnRunner } of registry.values()) turnRunner.noteChannelTurnSource(session, 'local-only');
      if (link && targets.length === 1) {
        const [{ turnRunner, chat }] = targets;
        const finalRouteCurrent = async () => {
          if (!isImAccountGenerationCurrent(generation)) return false;
          const [currentRow] = await getDbClient().drizzle.select({ status: sessionsTable.status }).from(sessionsTable)
            .where(eq(sessionsTable.id, session.id)).limit(1);
          if (currentRow?.status !== 'active' || !isImAccountGenerationCurrent(generation)) return false;
          if (directInput && request) {
            let current: ImMessageSource | null;
            try {
              current = await readChannelReplyInput(session.id, request.clientId, { legacyVoiceProvenance: true });
            } catch (error) {
              if (error instanceof ChannelReplyUnavailableError || !isImAccountGenerationCurrent(generation)) return false;
              throw error;
            }
            if (!isImAccountGenerationCurrent(generation)) return false;
            if (directInput.channel === 'imessage') {
              const reply = current?.im === 'imessage' ? current.imessageDirectReply : undefined;
              if (!reply || reply.userId !== directInput.reply.userId || reply.botContextId !== directInput.reply.botContextId ||
                  reply.companionId !== directInput.reply.companionId ||
                  (reply.origin ?? undefined) !== (directInput.reply.origin ?? undefined)) return false;
            } else {
              const reply = directInput.channel === 'wecom'
                ? (current?.im === 'wecom' ? current.wecomDirectReply : undefined)
                : (current?.im === 'telegram' ? current.telegramDirectReply : undefined);
              if (!reply || reply.userId !== directInput.reply.userId || reply.botContextId !== directInput.reply.botContextId ||
                  reply.companionId !== directInput.reply.companionId) return false;
            }
          }
          const currentLink = await readActiveChannelLink(session.id, role);
          if (!isImAccountGenerationCurrent(generation)) return false;
          const live = currentTargets();
          return currentLink?.botId === link.botId && currentLink.routeKey === link.routeKey &&
            live.length === 1 && live[0].turnRunner === turnRunner && live[0].chat === chat;
        };
        turnRunner.attachSessionOutput(session, chat, { attached: false, finalRouteCurrent, ...(directInput
          ? { replyInputBound: true, replyRequest: request } : { companionChannel: true }) }, source);
        return;
      }
      if (directInput || targets.length > 1 || requiresFeishuRoute) throw new ChannelReplyUnavailableError();
      return;
    }
    let feishuRouteRestored = false;
    for (const { adapter, turnRunner } of registry.values()) {
      if (adapter.im.getStatus().kind !== 'connected') continue;
      const strictLaneChannel = adapter.channel === 'wecom' || adapter.channel === 'telegram';
      if (strictLaneChannel && source === 'other-task') {
        turnRunner.noteChannelTurnSource(session, 'local-only');
        continue;
      }
      const chat = !strictLaneChannel && link?.routeKey && adapter.connectedChatForLane?.(link.botId, link.routeKey);
      if (chat) {
        turnRunner.attachSessionOutput(session, chat, { attached: false, companionChannel: true }, source);
        if (adapter.channel === 'feishu') feishuRouteRestored = true;
      } else turnRunner.noteChannelTurnSource(session, requiresFeishuRoute ? undefined : source);
    }
    if (requiresFeishuRoute && !feishuRouteRestored) {
      if (source !== 'scheduled-followup' || request) throw new ChannelReplyUnavailableError();
      for (const { turnRunner } of registry.values()) turnRunner.noteChannelTurnSource(session, 'local-only');
      const adapter = [...registry.values()].find(o => o.adapter.channel === 'feishu')?.adapter;
      await adapter?.reportDeliveryFailure?.(session.id);
    }
    return;
  }
  const binding = bindingStore.findByTarget(session.id);
  if (!binding && row.source !== 'feishu' && (source === 'other-task' || source === 'scheduled-followup') &&
      await hasFeishuOutputAssociation(session.id)) {
    if (source !== 'scheduled-followup' || request) throw new ChannelReplyUnavailableError();
    for (const { adapter, turnRunner } of registry.values()) {
      turnRunner.noteChannelTurnSource(session, 'local-only');
      if (adapter.channel === 'feishu') await adapter.reportDeliveryFailure?.(session.id);
    }
    return;
  }
  const orchestrator = registry.get((binding?.channel ?? row.source) as ImChannelName);
  if (!orchestrator) return;
  const status = orchestrator.adapter.im.getStatus();
  const botId = binding?.botContextId ?? (row.source === 'feishu' ? row.feishuBotAppId : row.imBotContextId);
  if (status.kind !== 'connected') return;
  const connectedBotId = orchestrator.adapter.getBotContextId?.() ?? status.appId;
  if (!connectedBotId || connectedBotId !== botId) return;
  const userId = binding?.userId ?? (row.source === 'feishu' ? row.feishuOpenId : row.imUserId);
  if (row.source === 'feishu' && isFeishuPrivateTopic(userId) &&
      (!row.imUserId || row.imUserId !== orchestrator.adapter.replyFileTransport?.().getOwnerOpenId())) return;
  if (userId) orchestrator.turnRunner.attachSessionOutput(session, userId, {
    attached: binding !== null,
    ...(binding === null ? { nativeChannel: true } : {}),
    scopeKey: binding?.scopeKey,
  }, source);
};

onChannelTurn(async (session, phase, source, request) => {
  try {
    await restoreChannelTurnOutput(session, phase, source, request);
  } catch (error) {
    if (phase === 'starting' && (source === 'other-task' || source === 'scheduled-followup')) {
      throw new ChannelReplyUnavailableError();
    }
    throw error;
  }
});

function withPersonalChannelProject(channel: PersonalChannel, ns: ImSessionNamespace): ImSessionNamespace {
  const ownDir = ns.laneWorkingDirFor?.bind(ns);
  const ownDefaults = ns.laneProjectDefaultsFor?.bind(ns);
  const wrapped = Object.create(ns) as ImSessionNamespace;
  wrapped.laneWorkingDirFor = async (botContextId, userId) => {
    const own = ownDir ? await ownDir(botContextId, userId) : undefined;
    if (typeof own === 'string') return own;
    const projectDir = await personalChannelProjectDir(channel);
    return projectDir !== undefined ? projectDir : own;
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
    canSwitchTaskAccount, canUseBotRuntimeFallback, canUseModelGroupOverloadFallback, isChannelBoundSourceDisabled,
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

  const isDedicatedCompanion = typeof options.companionBotId === 'string' || options.inboundSource === 'teammate';
  const channelProject = !isDedicatedCompanion && isPersonalChannel(adapter.channel)
    ? adapter.channel : null;
  const chatChannel = isImChatSettingsChannel(adapter.channel) ? adapter.channel : null;
  const personalChatChannel = !isDedicatedCompanion && chatChannel ? chatChannel : null;
  const companionReplies = () => typeof options.companionBotId === 'function' && Boolean(options.companionBotId());
  const chatSessions = personalChatChannel ? withImChatOverrides(personalChatChannel, adapter.sessions, companionReplies) : adapter.sessions;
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
  const isMemberAllowedForChat = chatChannel
    ? (botContextId: string, chatId: string, companionId: string | null): boolean => {
        const settingsBotId = imCompanionSettingsKey(botContextId, companionId);
        const stored = readImChatSettings(chatChannel, settingsBotId, chatId);
        if (typeof stored?.members === 'boolean') return stored.members;
        if (options.guestFallbackAllowed) return options.guestFallbackAllowed(botContextId, chatId);
        if (!isDedicatedCompanion && !companionId && imChatSource(chatChannel)?.members) {
          return imChatSource(chatChannel)!.members!.get(chatId);
        }
        return imChatMembersAllowed(chatChannel, settingsBotId, chatId);
      }
    : undefined;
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
    ...(isChannelBoundSourceDisabled ? { isChannelBoundSourceDisabled: (sessionId) => isChannelBoundSourceDisabled(sessionId) } : {}),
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
    ...(chatChannel
      ? {
          personalGuests: {
            queueLimit: IM_CHAT_MEMBER_QUEUE_LIMIT,
            isMemberAllowed: isMemberAllowedForChat,
          },
        }
      : {}),
  });
  const unregisterVendorOptionsResolver = registerSwitchedSessionVendorOptionsResolver(
    (sessionId) => turnRunner.vendorOptionsForSession(sessionId),
  );
  const slash = createSlashHandlers(adapter, repo, cards, turnRunner);
  const source = options.inboundSource === 'teammate' ? 'teammate'
    : runtime.personalTransport?.(adapter.channel) === adapter.im ? 'personal' : undefined;
  const dispatch = runtime.runInbound;
  const runInbound: typeof dispatch = dispatch && ((channel, operation) => dispatch(channel, operation, source));
  const attachMessageHandler = createMessageHandler(adapter, slash, turnRunner, {
    runInbound,
    guestGate: chatChannel
      ? createPersonalGuestGate(chatChannel, () => imText('imBot.text.shared.membersPaused'), {
          ...(options.companionBotId !== undefined ? { companionBotId: options.companionBotId } : {}),
          ...(options.guestFallbackAllowed ? { fallbackAllowed: options.guestFallbackAllowed } : {}),
        })
      : undefined,
  });

  const offMessage = attachMessageHandler(adapter.im);
  let offCard: (() => void) | undefined;
  if (adapter.output.kind === 'rich-card') {
    const attachCardActionHandler = createCardActionHandler(adapter, cards, turnRunner, runInbound);
    offCard = attachCardActionHandler(adapter.output.im);
  }

  const stopFileRecovery = adapter.startFileRecovery?.(async payload => {
    const generation = captureImAccountGeneration();
    const status = adapter.im.getStatus();
    if (generation === null || status.kind !== 'connected') return false;
    const db = getDbClient();
    const [row] = await db.drizzle.select().from(sessionsTable).where(eq(sessionsTable.id, payload.sessionId)).limit(1);
    if (!row || row.status !== 'active' || !row.workingDir || row.remoteHostId) return false;
    const root = await fs.realpath(row.workingDir).catch(() => null);
    const handoff = taskFileHandoffRoot(row.id);
    const handoffReal = payload.root === handoff ? await fs.realpath(handoff).catch(() => null) : null;
    if (payload.root !== root && (payload.root !== handoff || handoffReal !== handoff)) return false;
    let routed = false;
    if (row.source === 'bot') {
      const [link] = await db.drizzle.select({ botId: botSessionLinks.botId, routeKey: botSessionLinks.routeKey })
        .from(botSessionLinks).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.sessionId, row.id), eq(botSessionLinks.role, 'channel'),
          isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'))).limit(1);
      routed = !!link?.routeKey && adapter.connectedChatForLane?.(link.botId, link.routeKey) === payload.lane;
    } else if (row.source === 'feishu') {
      routed = row.feishuBotAppId === (adapter.getBotContextId?.() ?? status.appId) &&
        row.feishuOpenId === payload.lane &&
        (!isFeishuPrivateTopic(payload.lane) || (!!row.imUserId && row.imUserId === adapter.replyFileTransport?.().getOwnerOpenId()));
    }
    if (!routed && isFeishuPrivateTopic(payload.lane) && adapter.resolveReplyInput) {
      const ownerId = adapter.replyFileTransport?.().getOwnerOpenId();
      const botContextId = adapter.replyFileTransport?.().getBotAppId();
      if (ownerId && botContextId) {
        const route = await adapter.resolveReplyInput(row.id, { im: 'feishu',
          feishuReply: { ownerId, botContextId, scopeKey: payload.lane } });
        routed = route?.scopeKey === payload.lane;
      }
    }
    return routed && getDbClient() === db && isImAccountGenerationCurrent(generation);
  });

  const orchestrator: ImOrchestrator = {
    channel: adapter.channel,
    adapter,
    repo,
    cards,
    turnRunner,
    ...(options.mirrorLocalTurns ? { mirrorLocalTurns: options.mirrorLocalTurns } : {}),
    detachFromSession: (sessionId) => turnRunner.detachFromSession(sessionId),
    disposeAllSessions: () => turnRunner.disposeAllSessions(),
    unregister: () => {
      offMessage();
      offCard?.();
      stopFileRecovery?.();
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

export function hasPendingImSessionInput(sessionId: string): boolean {
  return Array.from(registry.values()).some(({ turnRunner }) =>
    turnRunner.hasPendingSessionInput?.(sessionId) === true);
}
