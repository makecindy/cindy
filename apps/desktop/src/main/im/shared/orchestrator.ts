import { taskFileHandoffRoot } from '../../maker-ipc/taskFileHandoff';
/**
 * main/im/shared/orchestrator.ts
 * ---------------------------------------------------------------------------
 * IM 渠道编排器组合根:按 adapter 实例化 sessionRepo / cardBuilders /
 * turnRunner / slash / messageHandler / cardActionHandler, 并维护全局注册表
 * 供 main/im/index.ts 的 binding cleanup hook / dispose 路径按渠道名取用。
 *
 * 一个渠道一个 orchestrator 实例;实例内部状态(sessionStates / userLocks)
 * 互相隔离。pendingInteractions / controlState 是跨渠道共享的模块级单例
 * (key 全局唯一, 见各自文件头)。
 */

import { readImRuntimePorts } from './runtimePorts.js';
import fs from 'node:fs/promises';
import { createLogger } from '../../logger';
import { and, eq, isNull } from 'drizzle-orm';
import { getDbClient } from '../../localDb/client/current';
import { botProfiles, botSessionLinks, sessions as sessionsTable } from '../../localDb/schema';
import { ChannelReplyUnavailableError, onChannelTurn } from '../../maker-ipc/channelTurnSignal';
import { hasFeishuOutputAssociation, readFeishuReplyInput } from '../feishu/notificationOrigin';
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
  /** 接管 detach 清理 — binding cleanup hook 调用。 */
  detachFromSession(sessionId: string): void;
  /** Stop IM-owned turns and release all account-scoped session hooks. */
  disposeAllSessions(): Promise<void>;
  /** 从注册表摘掉并注销跨模块挂钩(伙伴自有连接移除 / 停止时)。 */
  unregister(): void;
}

export interface CreateImOrchestratorOptions {
  /**
   * 注册表键。缺省 = 渠道名(设置页那份个人连接, 每渠道一份); 伙伴自有连接每条一个
   * 独立键(`<channel>#<connectionId>`), 与设置页那份并存。
   */
  instanceKey?: string;
  /**
   * 这条连接属于哪位伙伴: 本人私聊进伙伴主任务, 群 / 话题 / 外部私聊进伙伴的隐藏
   * 专线(需 adapter.companionLane)。缺省 = 渠道自己的路由。
   */
  companionBotId?: string | ((chatId?: string) => string | null);
}

/**
 * 注册表 — composition root (im/index.ts) 按渠道名查设置页那份; 伙伴自有连接按
 * instanceKey 登记, `listImOrchestrators` 两者都含。
 */
const registry = new Map<string, ImOrchestrator>();

// Background sends can be the first activity after restart: restore only output
// routing from the saved channel identity, without creating/resuming a session.
onChannelTurn(async (session, phase, source, request) => {
  // Normal IM input already owns an admitted reply route. Restoring its persisted
  // lane here can encode the same private topic differently and trip the live
  // destination-change guard before the provider starts. Only background sources
  // need recovery; unmarked desktop/internal input must not acquire a cold route.
  if (phase !== 'starting' || source === undefined) {
    for (const orchestrator of registry.values()) orchestrator.turnRunner.noteChannelTurnSource(session, undefined);
    return;
  }
  if (source === 'provider-wake' || source === 'provider-wake-local') {
    // No send precedes a harness wake-up: its first event fans out right after this synchronous
    // call. Only output already wired for a channel can be marked in time; a cold route restored
    // after the row query would relay from mid-turn, so it is not attempted. Same admission as
    // below: a logged-out or replaced account, or a disconnected channel, relays nothing.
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
    // A cold provider wake has already started. Do not attach halfway through it or
    // guess an external destination; persist only an account-bound local failure.
    if (!wired && source === 'provider-wake' && await hasFeishuOutputAssociation(session.id) &&
        isImAccountGenerationCurrent(generation)) {
      const adapter = [...registry.values()].find(o => o.adapter.channel === 'feishu')?.adapter;
      await adapter?.reportDeliveryFailure?.(session.id);
    }
    return;
  }
  const generation = captureImAccountGeneration();
  if (generation === null || ![...registry.values()].some((o) => o.adapter.im.getStatus().kind === 'connected')) return;
  const [row] = await getDbClient().drizzle.select().from(sessionsTable)
    .where(eq(sessionsTable.id, session.id)).limit(1);
  if (!row || row.status === 'deleted' || row.status === 'archived' || !isImAccountGenerationCurrent(generation)) return;
  if ((source === 'other-task' || source === 'scheduled-followup') && request?.sessionId === session.id) {
    const input = await readFeishuReplyInput(request.sessionId, request.clientId);
    if (!isImAccountGenerationCurrent(generation)) return;
    if (input?.feishuReply) {
      // Retire any earlier topic before resolving this exact callback. No last-topic fallback.
      for (const { turnRunner } of registry.values()) turnRunner.noteChannelTurnSource(session, undefined);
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
  if (row.source === 'bot') {
    // The canonical session can span many channels. Only a dedicated, active
    // session link can restore a cold route before the first incoming message.
    const hasColdRoutes = [...registry.values()].some(({ adapter }) =>
      adapter.connectedChatForLane && adapter.im.getStatus().kind === 'connected');
    const [link] = hasColdRoutes ? await getDbClient().drizzle
      .select({ botId: botSessionLinks.botId, routeKey: botSessionLinks.routeKey })
      .from(botSessionLinks).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(eq(botSessionLinks.sessionId, session.id),
        eq(botSessionLinks.role, 'channel'), isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'))).limit(1) : [];
    if (!isImAccountGenerationCurrent(generation)) return;
    const requiresFeishuRoute = (source === 'other-task' || source === 'scheduled-followup') &&
      await hasFeishuOutputAssociation(session.id);
    if (!isImAccountGenerationCurrent(generation)) throw new ChannelReplyUnavailableError();
    let feishuRouteRestored = false;
    for (const { adapter, turnRunner } of registry.values()) {
      if (adapter.im.getStatus().kind !== 'connected') continue;
      const chat = link?.routeKey && adapter.connectedChatForLane?.(link.botId, link.routeKey);
      if (chat) {
        turnRunner.attachSessionOutput(session, chat, { attached: false, companionChannel: true }, source);
        if (adapter.channel === 'feishu') feishuRouteRestored = true;
      } else turnRunner.noteChannelTurnSource(session, requiresFeishuRoute ? undefined : source);
    }
    if (requiresFeishuRoute && !feishuRouteRestored) {
      if (source !== 'scheduled-followup' || request) throw new ChannelReplyUnavailableError();
      // Old schedules can still compute their result locally. No route is inferred
      // from recent activity and the missing delivery remains visible in the task.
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
  if (row.source === 'feishu' && userId?.startsWith('feishu-topic:') &&
      (!row.imUserId || row.imUserId !== orchestrator.adapter.replyFileTransport?.().getOwnerOpenId())) return;
  if (userId) orchestrator.turnRunner.attachSessionOutput(session, userId, {
    attached: binding !== null,
    ...(binding === null ? { nativeChannel: true } : {}),
    scopeKey: binding?.scopeKey,
  }, source);
});

/**
 * 在渠道自己的路由键项目(个人飞书的按群项目)之上补平台默认项目: 路由键选了项目就用它;
 * 没选(对话目录或不按路由键指定)时, 平台设了默认项目就放进那个项目, 否则保持渠道原样。
 */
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

/**
 * 创建并接线一个渠道编排器:所有渠道订阅 im.onMessage；只有 rich-card
 * 渠道订阅 onCardAction。每个渠道只允许调一次(重复调说明 wiring 层 bug,
 * 直接抛)。
 */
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
  // threadScoped 渠道的能力配对断言 — thread 文案组与 messageId→threadKey
  // 提取能力缺一不可, 接线期 fail-fast 好过运行时静默坏掉。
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
  // projectSwitching 渠道的能力配对断言 — /project 卡文案缺失会在按钮回流时
  // 静默失效, 接线期 fail-fast。
  if (adapter.projectSwitching && !adapter.ui.cards.project) {
    throw new Error(
      `im orchestrator channel=${adapter.channel}: projectSwitching requires ui.cards.project`,
    );
  }

  // 设置页那份个人机器人: 新任务放进平台的默认项目(设置 → IM 机器人 → 某平台 →「项目」),
  // 模型与权限跟随这个项目在「项目与模型」里的那一行。伙伴自有连接(固定归属)不读。
  const channelProject = typeof options.companionBotId !== 'string' && isPersonalChannel(adapter.channel)
    ? adapter.channel : null;
  // 同一份个人机器人的「群聊」总表(按群的项目、模型、权限、群成员也能提问)。交给伙伴回复期间不读。
  const chatChannel = typeof options.companionBotId !== 'string' && isImChatSettingsChannel(adapter.channel)
    ? adapter.channel : null;
  const companionReplies = () => typeof options.companionBotId === 'function' && Boolean(options.companionBotId());
  const chatSessions = chatChannel ? withImChatOverrides(chatChannel, adapter.sessions, companionReplies) : adapter.sessions;
  const sessions = channelProject ? withPersonalChannelProject(channelProject, chatSessions) : chatSessions;
  const repo = createImSessionRepo(adapter.config, sessions, {
    // 归属能否按路径推断, 取决于这个渠道有没有 `/project` —— 唯一真相在 adapter 上,
    // 不在 sessions 里再抄一份, 免得两处漂移。
    projectSwitching: adapter.projectSwitching === true,
  });
  const cards = createCardBuilders(adapter.ui, repo.getDefaultEffortFor);
  const routeOverrideFor = sessions.routeOverrideFor?.bind(sessions);
  const laneProjectDefaultsFor = sessions.laneProjectDefaultsFor?.bind(sessions);
  const defaultRouteSync = createImChannelDefaultRouteSync({
    source: adapter.sessions.source,
    config: adapter.config,
    isRouteUsable: (route) => turnRunner.hasAuthForRoute(route),
    // 个人机器人的「群聊」总表: 群里仍跟随默认的任务跟随这个群固定的模型, 或群所在项目的设置。
    ...(routeOverrideFor ? { routeOverrideFor } : {}),
    ...(laneProjectDefaultsFor ? { laneProjectDefaultsFor } : {}),
    // 落在平台默认项目里的任务跟随这个项目的设置。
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
    // 发送前故障恢复与桌面直发同源；健康上下文交给 Session 原生压缩。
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
    // 伙伴自有连接: 消息落在伙伴的主任务 / 隐藏专线上。
    ...(options.companionBotId
      ? { companion: runtime.companionRoutes?.(options.companionBotId) }
      : {}),
    ...(chatChannel ? { personalGuests: { queueLimit: IM_CHAT_MEMBER_QUEUE_LIMIT } } : {}),
  });
  // 切换引擎重建会话时补回本渠道的 vendorOptions(bot 专属工具依赖它)。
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
        (!payload.lane.startsWith('feishu-topic:') || (!!row.imUserId && row.imUserId === adapter.replyFileTransport?.().getOwnerOpenId()));
    }
    if (!routed && payload.lane.startsWith('feishu-topic:') && adapter.resolveReplyInput) {
      const ownerId = adapter.replyFileTransport?.().getOwnerOpenId();
      const botContextId = adapter.replyFileTransport?.().getBotAppId();
      // A registered notification can belong to a shared task. Its durable receipt,
      // not a canonical-task default or a remembered last topic, authorizes recovery.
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

/** 设置页那份个人连接的编排器(按渠道名); 伙伴自有连接不在这里查。 */
export function getImOrchestrator(channel: string): ImOrchestrator | undefined {
  return registry.get(channel);
}

export function listImOrchestrators(): ImOrchestrator[] {
  return Array.from(registry.values());
}
