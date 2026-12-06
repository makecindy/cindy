import { feishuLaneFromRoute } from '../shared/imBotBindingRoute';
import { imQuestionRespondent } from '../shared/questionPresentation.js';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { captureImContext } from '../../../shared/imMessageSource';
/**
 * main/im/feishu/adapterCore.ts
 * ---------------------------------------------------------------------------
 * 飞书渠道的 ImChannelAdapter — im/shared 编排层所需的全部渠道差异在此收敛:
 *   - session 行策略: id `feishu_{botAppId}_{openId}` / source='feishu' /
 *     feishu 专属列 / im-working-dir/{botAppId} 共享工作目录
 *   - vendorOptions: { feishuChatId, source:'feishu' } → 注入 cindy_feishu_bot
 *     MCP (send_file_to_user)
 *   - ack emoji: REACTION_PROCESSING
 *   - 群 lane(senderId = `g/{chatId}[/{threadId}]`, @cindy/im feishu/codec.ts):
 *     群主流提问留在群 lane, 话题内提问留在原话题 lane, 不自动开新话题;
 *     接管绑定按完整 lane 区分, 群主流不会改道进入某个话题的接管会话;
 *     群里新建的会话一律用渠道设置「群聊新建任务权限档」(sessions.permissionModeFor,
 *     `/ctr` 新建走 cardActionHandler 读同一设置);
 *     群轮次挂「非只读即确认」策略 + 触发时按页回翻群历史(50/页, 最多 1 页,
 *     确定性预算选择), 图片/文件下载后进上下文, 统一防注入包裹
 *     (见 ./groupContext.ts)。
 *     话题任务显示「飞书 · 主题 · 群名」。
 *     (飞书有拉历史 API, 不需要 telegram 那样的本地群消息池)。
 */

import { resolveFeishuNotificationReply, resolveFeishuReplyInput } from './notificationOrigin';
import { FEISHU_MERGE_FORWARD_PLACEHOLDER, decodeFeishuLaneUserId, type FeishuIM, type FeishuLane, type IMAttachment } from '@cindy/im';

import { imChannelNoteDirectSourceFromEvent } from '../shared/channelNote';
import { receivedHistoryScope } from '../shared/receivedImageHistory';
import type { FeishuToolScope } from '../shared/channelToolScope';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { readImDefaults } from '../shared/runtimePorts';
import { createLogger } from '../../logger';
import {
  buildFeishuGroupContext,
  buildFeishuReplyContextBlock,
  boundFeishuReplyText,
  sanitizeDisplayText,
  HISTORY_IMAGE_MAX,
  HISTORY_FILE_MAX,
} from './groupContext';
import { createFeishuGroupTurnPermissionPolicy } from './permissionPolicy';
import { imChatPermissionMode } from '../shared/chatOverrides';
import type { FeishuText } from './uiTextCore';
import { REACTION_PROCESSING } from './uiTextCore';
import type { ImUiTextPack } from '../shared/types';

export interface FeishuAdapterPorts {
  ensureWorkingDir(botAppId: string): string;
  text: FeishuText;
  ui: ImUiTextPack;
  log: Pick<ReturnType<typeof createLogger>, 'warn'>;
  contextFailureDetail(error: string): string;
  /** Describe the channel tools actually available in this runtime. */
  channelToolsHint?(service: 'feishu' | 'lark'): string;
  reportDeliveryFailure(sessionId: string, text: string): Promise<void>;
  /** Host runtimes do not expose the desktop-only group history MCP. */
  historyMediaToolsAvailable?: boolean;
}

/** lane userId 含 `/`, 会话 id 场景统一替换成 `-`(telegram 同款)。 */
function sessionSafeUserId(userId: string): string {
  return userId.replace(/[/:]/g, '-');
}

// ── 群上下文: 拉取失败的 owner 可见提示(带冷却, 防刷屏) ────────────────────────

const CONTEXT_FAIL_NOTICE_COOLDOWN_MS = 10 * 60 * 1000;
const contextFailNoticeAt = new Map<string, number>();

async function notifyContextFetchFailure(
  feishuIm: FeishuIM,
  lane: FeishuLane,
  errMsg: string,
  isLark: boolean,
  feishuText: FeishuText,
): Promise<void> {
  const key = `${lane.chatId}/${lane.threadId}`;
  const now = Date.now();
  if (now - (contextFailNoticeAt.get(key) ?? 0) < CONTEXT_FAIL_NOTICE_COOLDOWN_MS) return;
  const owner = feishuIm.getOwnerOpenId();
  if (!owner) return;
  contextFailNoticeAt.set(key, now);
  const platform = isLark ? 'Lark' : feishuText('notice.platformFeishu');
  // 一键跳转当前 bot 应用的权限页; appId 拿不到(未连接)时回落平台控制台首页。
  const status = feishuIm.getStatus();
  const appId = status.kind === 'connected' ? status.appId : '';
  const domain = isLark ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  const authLink = appId ? `${domain}/app/${appId}/auth` : domain;
  await feishuIm.sendMarkdownText(
    owner,
    [
      feishuText(lane.threadId ? 'notice.contextFetchFailedThread' : 'notice.contextFetchFailedGroup'),
      feishuText('notice.contextFetchFailedHowTo', { platform }),
      feishuText('notice.contextFetchFailedDetail', { error: errMsg.slice(0, 200) }),
      feishuText('notice.contextFetchFailedLink', { link: authLink }),
    ].join('\n'),
  );
}

// ── 群名缓存(群 lane 会话标题 / 渠道说明用) ─────────────────────────────────────

const chatNames = new Map<string, string | null>();

/**
 * 拉群名并缓存(含 null — 无权限时缓存住, 避免每次建行都打一次必败的 API)。
 * 群改名后只有进程重启才刷新, 会话标题跟随重启前的名字可接受。
 */
async function resolveChatName(feishuIm: FeishuIM, chatId: string): Promise<string | null> {
  const cached = chatNames.get(chatId);
  if (cached !== undefined) return cached;
  const raw = await feishuIm.getChatName(chatId);
  const name = raw ? sanitizeDisplayText(raw) || null : null;
  chatNames.set(chatId, name);
  return name;
}

/**
 * 渠道说明里的群名是锦上添花: 只用已缓存的群名, 绝不等待网络。未缓存时后台预取,
 * 本条只写 chat_id, 之后的消息就带上群名。
 */
function cachedChatNameForNote(feishuIm: FeishuIM, chatId: string): string | null {
  const cached = chatNames.get(chatId);
  if (cached !== undefined) return cached;
  void resolveChatName(feishuIm, chatId).catch(() => undefined);
  return null;
}

export interface FeishuAdapterOptions {
  /** 伙伴自有连接: 私聊按用户 / 外部用户分落点(transport 对外开放时才会有外部私聊)。 */
  /** 交给哪位伙伴: 固定 id(伙伴自有连接), 或每次现读(设置页那份个人机器人的「谁来回复」)。 */
  companionBotId?: string | (() => string | null);
}

export function buildFeishuAdapterCore(
  feishuIm: FeishuIM,
  config: ImOrchestratorConfig,
  ports: FeishuAdapterPorts,
  options: FeishuAdapterOptions = {},
): ImChannelAdapter {
  const { text: feishuText, ui, ensureWorkingDir } = ports;
  // 交给伙伴与否按每条消息现读: 设置页那份个人机器人可以随时在「谁来回复」里切换。
  const isCompanion = (): boolean => Boolean(
    typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId,
  );
  const isLark = () => feishuIm.getService() === 'lark';
  const channelLabel = () => isLark() ? 'Lark' : '飞书';
  const conversationPrefix = () => channelLabel() + ' · ';
  const groupPrefix = (threadId: string) =>
    isLark()
      ? threadId
        ? '[Lark·话题] '
        : '[Lark·群] '
      : threadId
        ? '[飞书·话题] '
        : '[飞书·群] ';
  return {
    channel: 'feishu',
    messageSourceIm: () => feishuIm.getService(),
    resolveNotificationReply: (event) => resolveFeishuNotificationReply(feishuIm, event),
    // getter: 发送时按用户当前界面语言取文案
    notificationReplyText: {
      get unavailable() { return feishuText('notificationReply.unavailable'); },
      get commands() { return feishuText('notificationReply.commands'); },
    },
    im: feishuIm,
    output: { kind: 'rich-card', im: feishuIm },
    config,
    ui,
    sessions: {
      source: 'feishu',
      /**
       * Deterministic session id derived from feishu identity.
       *
       * Stable across restarts and credential save/load cycles: the same
       * (botAppId, openId) pair always resolves to the same DB row。Format:
       * `feishu_{botAppId}_{openId}` — long but human-readable, easy to grep。
       * 群 lane userId 含 `/`(g/{chatId}[/{threadId}]) — 替换为 `-` 后同规则,
       * 每群/每话题恒同一行。
       */
      sessionIdFor: (botAppId, userId, scopeKey) => `feishu_${botAppId}_${sessionSafeUserId(scopeKey?.startsWith('feishu-topic:') ? userId + '/' + scopeKey : userId)}`,
      defaultTitle: (userId) => {
        const lane = decodeFeishuLaneUserId(userId);
        if (!lane) return `[${channelLabel()}·DM] ${userId.slice(-6)}`;
        const anchor = lane.threadId || lane.chatId;
        return `${groupPrefix(lane.threadId)}${anchor.slice(-6)}`;
      },
      // 个人机器人和官方机器人使用同一种渠道前缀。
      generatedTitlePrefix: conversationPrefix,
      // 飞书 bot 私聊会话进侧边栏「对话」分组; workingDir 是 app 托管的
      // im-working-dir, 不该以它聚成假项目组
      workspaceKind: 'dialogue',
      ensureWorkingDir,
      extraInsertColumns: (botAppId, userId, scopeKey) => ({
        feishuBotAppId: botAppId,
        feishuOpenId: scopeKey?.startsWith('feishu-topic:') ? scopeKey : userId,
        ...(scopeKey?.startsWith('feishu-topic:') ? { imUserId: userId } : {}),
      }),
      /**
       * 群/话题里新建的会话一律用渠道设置「群聊新建任务权限档」, 不吃上面那条
       * 面向私聊的 `permissionMode`。
       *
       * 覆盖到的建会话路径(都经 sessionRepo.prepareNewSession):
       *   - 群主流 / 话题 @bot → 对应 lane 首条消息建行(turnRunner)
       *   - 群里 `/new` 重开上下文(slashCommands → resetSessionToDefaults)
       * `/ctr` 新建接管会话不走这里(它建的是 desktop 会话, 见
       * cardActionHandler), 那边读的是同一个设置项。
       *
       * DM(userId 是 open_id, decode 得 null)返回 null = 不覆写, 私聊照旧。
       * 群那档比私聊那档**宽**时同样覆写 —— 这是用户在设置里对群的显式选择,
       * 「群里的事只看这一行」是产品裁决(不看用户是否手动改过该下拉框)。
       */
      // 个人机器人还按群读「群聊」总表: 这个群单独设置的权限档优先, 其次是新任务所在项目的权限档。
      // 伙伴连接的群任务归伙伴设置管, 不读这份。按群的项目与模型由编排器统一接
      // (im/shared/chatOverrides.ts 的 withImChatOverrides, 各平台同一份)。
      permissionModeFor: (userId, projectPermissionMode) => {
        const lane = decodeFeishuLaneUserId(userId);
        if (lane === null) return null;
        return isCompanion()
          ? readImDefaults('feishu').groupPermissionMode
          : imChatPermissionMode('feishu', feishuIm.getBotAppId(), lane.chatId, projectPermissionMode ?? null);
      },
      // Main groups keep their native name. A thread's first words provide its subject.
      resolveSessionTitle: async (userId) => {
        const lane = decodeFeishuLaneUserId(userId);
        if (!lane || lane.threadId) return null;
        const name = await resolveChatName(feishuIm, lane.chatId);
        return name ? formatTaskTopicTitle(name, channelLabel()) : null;
      },
      skipOneshotTitleFor: (userId) => {
        const lane = decodeFeishuLaneUserId(userId);
        return lane !== null && lane.threadId === '';
      },
      composeGeneratedTitle: async (userId, _scopeKey, generated) => {
        const lane = decodeFeishuLaneUserId(userId);
        if (!lane) return null;
        const label = channelLabel();
        const name = await resolveChatName(feishuIm, lane.chatId);
        return lane.threadId
          ? formatTaskTopicTitle(generated, label, name ? { context: name } : undefined)
          : formatTaskTopicTitle(name || lane.chatId.slice(-6), label);
      },
    },
    processingEmoji: REACTION_PROCESSING,
    // /project: 把当前会话切到侧栏的某个项目里干活(bot 原生会话, 与个人 Telegram 同款)。
    projectSwitching: true,
    groupHistoryAccessFor: (event) => {
      const lane = event.groupContextLane ?? decodeFeishuLaneUserId(event.senderId);
      const scope = receivedHistoryScope(
        feishuIm.getService(),
        event.contextId,
        lane?.chatId ?? event.chatId,
        lane?.threadId ?? event.replyThread?.threadId ?? '',
      );
      const botId = feishuIm.getBotAppId();
      const service = feishuIm.getService();
      scope.readMessageImages = async (messageId) => {
        if (!botId || feishuIm.getBotAppId() !== botId || feishuIm.getService() !== service)
          throw new Error('HISTORY_CONNECTION_CHANGED');
        const images = await feishuIm.readHistoryImages(
          messageId,
          scope.lane!.chatId,
          scope.lane!.threadId,
        );
        if (feishuIm.getBotAppId() !== botId || feishuIm.getService() !== service)
          throw new Error('HISTORY_CONNECTION_CHANGED');
        return images;
      };
      return scope;
    },
    queuedEmoji: 'OneSecond',
    buildVendorOptions: (userId) => ({ feishuChatId: userId, source: 'feishu' }),
    // 伙伴自有连接: TOFU 认定的本人私聊进主任务; 群 / 话题按 lane 一条专线。
    // guest-dm 路由保留兼容旧专线；新陌生私信由 transport 在派发前拒绝。
    companionLane: (userId, scopeKey) => {
      if (userId === feishuIm.getOwnerOpenId() && /^feishu-topic:om_[A-Za-z0-9_-]+:omt_[A-Za-z0-9_-]+:oc_[A-Za-z0-9_-]+$/.test(scopeKey ?? '')) {
        return { kind: 'direct-topic', userId, scopeKey: scopeKey! };
      }
      const lane = decodeFeishuLaneUserId(userId);
      if (lane) return { kind: 'group', chatId: lane.chatId, threadId: lane.threadId };
      return userId === feishuIm.getOwnerOpenId() ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },

    // 群轮次(speaker 存在)统一挂强确认策略 — 群历史前缀携带成员可控文本,
    // 注入可借 owner 轮次的宽松档执行危险操作; 确认卡经 deliverToOwnerDm
    // 改投 owner 私聊, 点击也只认 owner。DM 不挂, owner 私聊保持全速。
    // 伙伴自有 bot(2026-10-16 Chris 裁决): 伙伴设置里的权限档是唯一开关。用户触发的
    // 轮次不另挂策略; 成员 / 外部用户触发的轮次只在破坏性动作上要用户确认, 口径与
    // Telegram 一致(不用飞书个人 bot 的「非只读即确认」)。
    turnPermissionPolicyFor: (event) => {
      if (!event.speaker) return undefined;
      if (isCompanion()) {
        return event.speaker.isOwner
          ? undefined
          : createFeishuGroupTurnPermissionPolicy(event.messageId, false, 'destructive');
      }
      return createFeishuGroupTurnPermissionPolicy(event.messageId, event.speaker.isOwner);
    },
    // 群护栏取缔: 用户在渠道设置里显式允许群会话用「完全访问」→ 该档位
    // 不再挂强确认策略(maker 不再拒绝, 按用户选择直接执行)。群上下文的
    // 防注入过滤/包裹在 prepareAgentTurnText 里独立生效, 不随权限档关闭;
    // acceptEdits 仍保持失败路径(错误 + 私聊修复卡)。
    // 只对用户触发的轮次放开(伙伴连接沿用伙伴权限档): 个人机器人的群成员轮次最高按自动审批,
    // 完全访问的群里由共享 runner 临时降到 Auto(「群成员也能提问」, 2026-11-24 产品裁决)。
    turnPolicyOptionalForMode: (mode, policy) => mode === 'bypassPermissions'
      && (isCompanion() || policy.autoReviewContext?.requesterAuthority === 'owner'),
    // 渠道说明: 群 lane 用真实群 id + 缓存的群名(拉不到或超时就只写 id), 发言人只有
    // open_id(飞书事件不带显示名)。私聊写 p2p chat_id。
    channelNoteSourceFor: async (event) => {
      const lane = decodeFeishuLaneUserId(event.senderId);
      const toolsHint = ports.channelToolsHint?.(feishuIm.getService());
      const tools = toolsHint ? { toolsHint } : {};
      // 私聊: 用户只写 chat_id; 对外开放后外部用户的私聊写明发言人、不是用户。
      if (!lane) return { ...imChannelNoteDirectSourceFromEvent(event), ...tools };
      const chatName = cachedChatNameForNote(feishuIm, lane.chatId);
      return {
        chatKind: 'group',
        chatId: lane.chatId,
        ...(chatName ? { chatName } : {}),
        ...(event.speaker?.id ? { senderId: event.speaker.id } : {}),
        // 群里认出用户只能靠这一句: 发言人只有 open_id, 模型无从自行核对。
        ...(event.speaker?.isOwner === true ? { senderIsOwner: true } : {}),
        ...tools,
      };
    },
    // cindy_feishu_bot 轮次内工具的逐轮作用域: 目标 chat 就是触发消息所在的 chat / 话题; 触发者
    // 是不是用户由 Main 校验过的 speaker / owner open_id 决定(不来自模型参数)。transport 就是
    // 这条连接自己的 FeishuIM —— 伙伴自有连接的工具不会串到设置页那份 bot。
    replyFileTransport: () => feishuIm,
    startFileRecovery: authorize => feishuIm.startReplyFileRecovery(authorize),
    reportDeliveryFailure: sessionId => ports.reportDeliveryFailure(sessionId, feishuText('agent.deliveryUnconfirmed')),
    resolveReplyInput: (sessionId, input) => resolveFeishuReplyInput(feishuIm, sessionId, input, typeof options.companionBotId === 'function' ? options.companionBotId() ?? undefined : options.companionBotId),
    connectedChatForLane: (botId, routeKey) => botId === (typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId) && feishuIm.getStatus().kind === 'connected'
      ? feishuLaneFromRoute(feishuIm.getBotAppId() ?? '', routeKey, feishuIm.getOwnerOpenId() ?? undefined) : undefined,
    channelToolScopeFor: (event): FeishuToolScope => {
      const lane = decodeFeishuLaneUserId(event.senderId);
      const requesterIsOwner = lane
        ? event.speaker?.isOwner === true
        : event.speaker
          ? event.speaker.isOwner
          : event.senderId === feishuIm.getOwnerOpenId();
      return {
        channel: 'feishu',
        im: feishuIm,
        respondent: lane ? event.speaker?.id : imQuestionRespondent(event),
        botId: event.contextId,
        laneUserId: event.scopeKey?.startsWith('feishu-topic:') ? event.scopeKey : event.senderId,
        chatId: lane ? lane.chatId : event.chatId,
        threadId: lane ? lane.threadId : event.replyThread?.threadId ?? '',
        chatKind: lane ? 'group' : 'direct',
        requesterIsOwner,
        triggerMessageId: event.messageId,
        ...(event.replyThread?.parentMessageId ? { parentMessageId: event.replyThread.parentMessageId } : {}),
        companion: isCompanion(),
      };
    },
    // 群 lane: 触发时按页回翻群历史拼上下文前缀(含媒体附件), 落库仍是渠道原文。
    prepareAgentTurnText: async (event) => {
      const lane = decodeFeishuLaneUserId(event.senderId);
      // 私聊/群主流引用与直接收到的合并转发由 transport 精确解析。
      // 精确引用优先，同时保留周围讨论；缺失引用不阻断群历史。
      let replyPrefix = '';
      let safeReply = event.replyContext;
      const contextAttachments: IMAttachment[] = [];
      if (event.replyContext) {
        const reply = {
          ...event.replyContext,
          text: boundFeishuReplyText(event.replyContext.text),
        };
        safeReply = reply;
        {
          let images = event.attachments.filter((a) => a.kind === 'image').length;
          let files = event.attachments.filter((a) => a.kind !== 'image').length;
          // These notes also enter messageHandler's inbound facts. Bound the
          // structured value itself, rather than only its display rendering.
          const unavailable: string[] = [];
          let unavailableChars = 2; // JSON array brackets
          let omitted = 0;
          const addUnavailable = (description: string) => {
            const note = description.slice(0, 160);
            const size = JSON.stringify(note).length + 1;
            if (unavailableChars + size > 900) {
              omitted++;
              return;
            }
            unavailable.push(note);
            unavailableChars += size;
          };
          for (const note of safeReply.unavailableAttachments ?? []) addUnavailable(note);
          for (const ref of event.feishuReplyAttachments ?? []) {
            const overLimit = ref.kind === 'image' ? images++ >= HISTORY_IMAGE_MAX : files++ >= HISTORY_FILE_MAX;
            if (!ref.messageId || overLimit) {
              omitted++;
              continue;
            }
            const label = ref.kind === 'image' ? '引用图片' : `引用文件 ${ref.fileName.slice(0, 80)}`;
            try {
              const downloaded = await feishuIm.downloadMessageAttachments(ref.messageId, [ref]);
              contextAttachments.push(...downloaded.attachments);
              for (const entry of downloaded.unsupported) addUnavailable(`${label}：${entry.label}`);
              if (!downloaded.attachments.length && !downloaded.unsupported.length) {
                addUnavailable(`${label}：未能下载`);
              }
            } catch {
              addUnavailable(`${label}：下载失败`);
            }
          }
          if (omitted) unavailable.push(`另有 ${omitted} 条引用附件未提供说明已省略（含超出数量上限或缺少来源的附件）`);
          if (contextAttachments.length) safeReply.attachmentCount = contextAttachments.length;
          if (unavailable.length) safeReply.unavailableAttachments = unavailable;
        }
        // A bare merged forward carries only a channel placeholder as its text: the user
        // typed nothing, so the forwarded messages are what they are handing over.
        const requestText = event.text === FEISHU_MERGE_FORWARD_PLACEHOLDER ? '' : event.text;
        replyPrefix = buildFeishuReplyContextBlock(safeReply, requestText);
      }
      if (!lane) return replyPrefix ? {
        agentText: `${replyPrefix}${event.text}`,
        contextSnapshot: captureImContext({ replyPrefix, replyMessageCount: 1 }),
        replyContext: safeReply,
        contextAttachments,
      } : null;
      // Ordinary inbound context follows its originating group/topic lane.
      // Retain explicit context overrides for existing callers.
      const contextLane = event.groupContextLane ?? lane;
      const built = await buildFeishuGroupContext({
        lane: contextLane,
        triggerMessageId: event.messageId,
        ...(event.replyThread?.parentMessageId ? { parentMessageId: event.replyThread.parentMessageId } : {}),
        question: event.text,
        excludeMessageId: safeReply?.messageId,
        reservedChars: replyPrefix.length,
        reservedImages: [...event.attachments, ...contextAttachments].filter((a) => a.kind === 'image').length,
        reservedFiles: [...event.attachments, ...contextAttachments].filter((a) => a.kind !== 'image').length,
        reservedMessages: safeReply ? 1 : 0,
        historyMediaToolsAvailable: ports.historyMediaToolsAvailable,
        deps: {
          fetchPage: (args) => feishuIm.fetchChatHistoryPage(args),
          download: (messageId, refs) => feishuIm.downloadMessageAttachments(messageId, refs),
          notifyFetchFailure: (errMsg) =>
            notifyContextFetchFailure(feishuIm, contextLane, ports.contextFailureDetail(errMsg), isLark(), feishuText),
          log: ports.log,
        },
      });
      if (!built && !replyPrefix) return null;
      return {
        agentText: `${built?.prefix ?? ''}${replyPrefix}${event.text}`,
        contextSnapshot: captureImContext({
          groupPrefix: built?.displayPrefix,
          groupMessageCount: built?.messageCount,
          replyPrefix,
          replyMessageCount: safeReply ? 1 : undefined,
        }),
        ...(safeReply ? { replyContext: safeReply } : {}),
        ...((contextAttachments.length || built?.contextAttachments.length) ? { contextAttachments: [...contextAttachments, ...(built?.contextAttachments ?? [])] } : {}),
      };
    },
  };
}
