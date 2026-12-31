import { createHash } from 'node:crypto';
import { captureImAccountGeneration } from '../accountBoundary';
import { feishuLaneFromRoute, hasFeishuPrivateTopicPrefix, isFeishuPrivateTopic } from '../shared/imBotBindingRoute';
import { imQuestionRespondent } from '../shared/questionPresentation.js';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { captureImContext } from '../../../shared/imMessageSource';

import { resolveFeishuNotificationReply, resolveFeishuReplyInput } from './notificationOrigin';
import { FEISHU_MERGE_FORWARD_PLACEHOLDER, decodeFeishuLaneUserId, type FeishuIM, type FeishuLane, type IMAttachment } from '@cindy/im';

import { imChannelNoteDirectSourceFromEvent } from '../shared/channelNote';
import { receivedHistoryScope } from '../shared/receivedImageHistory';
import type { FeishuToolScope } from '../shared/channelToolScope';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { personalFeishuCardGeneration } from '../shared/personalChannelStore';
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
import { readImChatSettings } from '../shared/chatSettingsStore.js';
import { imCompanionSettingsKey } from '../shared/guestGate.js';
import { imChatPermissionMode } from '../shared/chatOverrides';
import type { FeishuText } from './uiTextCore';
import { REACTION_PROCESSING } from './uiTextCore';
import type { ImUiTextPack } from '../shared/types';

export function feishuToolsHint(service: 'feishu' | 'lark'): string {
  const platform = service === 'lark' ? 'Lark' : '飞书';
  return `本轮可直接用 cindy_feishu_bot 工具操作${platform} Open API(send_text / send_markdown / send_file 发到本对话或回复某条消息, set_reaction 表情, get_chat 群信息与成员, get_message 读消息, pin_message 置顶, call_api 任意接口), 默认目标就是本条所在对话。`;
}

export interface FeishuAdapterPorts {
  ensureWorkingDir(botAppId: string): string;
  text: FeishuText;
  ui: ImUiTextPack;
  log: Pick<ReturnType<typeof createLogger>, 'warn'>;
  contextFailureDetail(error: string): string;
  channelToolsHint?(service: 'feishu' | 'lark'): string;
  reportDeliveryFailure(sessionId: string, text: string): Promise<void>;
  historyMediaToolsAvailable?: boolean;
}

function sessionSafeUserId(userId: string): string {
  return userId.replace(/[/:]/g, '-');
}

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

const chatNames = new Map<string, string | null>();

async function resolveChatName(feishuIm: FeishuIM, chatId: string): Promise<string | null> {
  const cached = chatNames.get(chatId);
  if (cached !== undefined) return cached;
  const raw = await feishuIm.getChatName(chatId);
  const name = raw ? sanitizeDisplayText(raw) || null : null;
  chatNames.set(chatId, name);
  return name;
}

function cachedChatNameForNote(feishuIm: FeishuIM, chatId: string): string | null {
  const cached = chatNames.get(chatId);
  if (cached !== undefined) return cached;
  void resolveChatName(feishuIm, chatId).catch(() => undefined);
  return null;
}

export interface FeishuAdapterOptions {
  instanceKey?: string;
  personalChannelRoot?: string;
  companionBotId?: string | (() => string | null);
}

export function buildFeishuAdapterCore(
  feishuIm: FeishuIM,
  config: ImOrchestratorConfig,
  ports: FeishuAdapterPorts,
  options: FeishuAdapterOptions = {},
): ImChannelAdapter {
  const { text: feishuText, ui, ensureWorkingDir } = ports;
  const assignmentGeneration = () => (options.instanceKey ?? 'personal') === 'personal'
    ? personalFeishuCardGeneration(options.personalChannelRoot) : undefined;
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
      sessionIdFor: (botAppId, userId, scopeKey) => `feishu_${botAppId}_${sessionSafeUserId(isFeishuPrivateTopic(scopeKey) ? userId + '/' + scopeKey : userId)}`,
      defaultTitle: (userId) => {
        const lane = decodeFeishuLaneUserId(userId);
        if (!lane) return `[${channelLabel()}·DM] ${userId.slice(-6)}`;
        const anchor = lane.threadId || lane.chatId;
        return `${groupPrefix(lane.threadId)}${anchor.slice(-6)}`;
      },
      generatedTitlePrefix: conversationPrefix,
      workspaceKind: 'dialogue',
      ensureWorkingDir,
      extraInsertColumns: (botAppId, userId, scopeKey) => ({
        feishuBotAppId: botAppId,
        feishuOpenId: isFeishuPrivateTopic(scopeKey) ? scopeKey : userId,
        ...(isFeishuPrivateTopic(scopeKey) ? { imUserId: userId } : {}),
      }),
      permissionModeFor: (userId, projectPermissionMode) => {
        const lane = decodeFeishuLaneUserId(userId);
        if (lane === null) return null;
        return isCompanion()
          ? readImDefaults('feishu').groupPermissionMode
          : imChatPermissionMode('feishu', feishuIm.getBotAppId(), lane.chatId, projectPermissionMode ?? null);
      },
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
      const readOnSameConnection = async <T>(read: () => Promise<T>): Promise<T> => {
        if (!botId || feishuIm.getBotAppId() !== botId || feishuIm.getService() !== service)
          throw new Error('HISTORY_CONNECTION_CHANGED');
        const value = await read();
        if (feishuIm.getBotAppId() !== botId || feishuIm.getService() !== service)
          throw new Error('HISTORY_CONNECTION_CHANGED');
        return value;
      };
      scope.readMessageImages = (messageId) => readOnSameConnection(() =>
        feishuIm.readHistoryImages(messageId, scope.lane!.chatId, scope.lane!.threadId));
      scope.readMessageFiles = (messageId) => readOnSameConnection(() =>
        feishuIm.readHistoryFiles(messageId, scope.lane!.chatId, scope.lane!.threadId));
      return scope;
    },
    queuedEmoji: 'OneSecond',
    buildVendorOptions: (userId) => ({ feishuChatId: userId, source: 'feishu' }),
    companionLane: (userId, scopeKey) => {
      if (userId === feishuIm.getOwnerOpenId() && isFeishuPrivateTopic(scopeKey)) {
        return { kind: 'direct-topic', userId, scopeKey };
      }
      const lane = decodeFeishuLaneUserId(userId);
      if (lane) return { kind: 'group', chatId: lane.chatId, threadId: lane.threadId };
      return userId === feishuIm.getOwnerOpenId() ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },

    turnPermissionPolicyFor: (event) => {
      if (!event.speaker) return undefined;
      if (event.speaker.isOwner === true) return undefined;
      return createFeishuGroupTurnPermissionPolicy(
        event.messageId,
        event.speaker.isOwner,
        isCompanion() ? 'destructive' : 'mutating',
      );
    },
    isCompanionBot: isCompanion,
    channelNoteSourceFor: async (event) => {
      const lane = decodeFeishuLaneUserId(event.senderId);
      const toolsHint = ports.channelToolsHint?.(feishuIm.getService());
      const tools = toolsHint ? { toolsHint } : {};
      if (!lane) return { ...imChannelNoteDirectSourceFromEvent(event), ...tools };
      const chatName = cachedChatNameForNote(feishuIm, lane.chatId);
      return {
        chatKind: 'group',
        chatId: lane.chatId,
        ...(chatName ? { chatName } : {}),
        ...(event.speaker?.id ? { senderId: event.speaker.id } : {}),
        ...(event.speaker?.isOwner === true ? { senderIsOwner: true } : {}),
        ...tools,
      };
    },
    replyFileTransport: () => feishuIm,
    startFileRecovery: authorize => feishuIm.startReplyFileRecovery(authorize),
    reportDeliveryFailure: sessionId => ports.reportDeliveryFailure(sessionId, feishuText('agent.deliveryUnconfirmed')),
    resolveReplyInput: (sessionId, input) => resolveFeishuReplyInput(feishuIm, sessionId, input, typeof options.companionBotId === 'function' ? options.companionBotId() ?? undefined : options.companionBotId),
    captureOwnerReply(botContextId, userId, expectedBinding) {
      const companion = () => typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId;
      const assignment = assignmentGeneration();
      const initialCompanion = companion();
      const service = feishuIm.getService();
      const account = captureImAccountGeneration();
      const current = () => {
        const status = feishuIm.getStatus();
        return account !== null && captureImAccountGeneration() === account &&
          status.kind === 'connected' && !!botContextId && status.appId === botContextId &&
          feishuIm.getBotAppId() === botContextId && feishuIm.getService() === service &&
          !!userId && feishuIm.getOwnerOpenId() === userId && companion() === initialCompanion &&
          assignmentGeneration() === assignment;
      };
      if (!current() || expectedBinding === null) return () => false;
      const binding = feishuIm.cardBindingGeneration(expectedBinding === undefined);
      if (!binding) {
        if (expectedBinding === undefined) ports.log.warn('FEISHU_OWNER_BINDING_UNAVAILABLE');
        return () => false;
      }
      const bindingTag = createHash('sha256').update(JSON.stringify([
        'feishu-direct-reply', account, service, botContextId, initialCompanion, userId, binding,
        ...(assignment === undefined ? [] : [assignment]),
      ])).digest('hex');
      if (expectedBinding !== undefined && bindingTag !== expectedBinding) return () => false;
      return Object.assign(() => current() && feishuIm.cardBindingGeneration() === binding, { bindingTag });
    },
    connectedOwnerChatForInput(botId, input) {
      const direct = input.feishuDirectReply;
      const companion = typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId;
      const status = feishuIm.getStatus();
      if (!direct || input.feishuReply || input.im !== feishuIm.getService() || !companion || companion !== botId ||
          direct.companionId !== botId || status.kind !== 'connected' || !status.appId ||
          direct.botContextId !== status.appId || direct.botContextId !== feishuIm.getBotAppId()) return;
      return direct.userId && direct.userId === feishuIm.getOwnerOpenId() ? direct.userId : undefined;
    },
    connectedChatForLane: (botId, routeKey) => botId === (typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId) && feishuIm.getStatus().kind === 'connected'
      ? feishuLaneFromRoute(feishuIm.getBotAppId() ?? '', routeKey, feishuIm.getOwnerOpenId() ?? undefined) : undefined,
    channelToolScopeFor: (event): FeishuToolScope | undefined => {
      const lane = decodeFeishuLaneUserId(event.senderId);
      const chatId = (lane ? lane.chatId : event.chatId)?.trim() || '';
      if (!chatId) return undefined;
      const owner = feishuIm.getOwnerOpenId?.() || '';
      const requesterIsOwner = Boolean(owner) && (
        lane
          ? event.speaker?.isOwner === true && event.speaker.id === owner
          : event.speaker
            ? event.speaker.isOwner === true && event.speaker.id === owner
            : event.senderId === owner
      );
      const companion = isCompanion();
      const initialAppId = feishuIm.getBotAppId?.() ?? null;
      const initialStatus = feishuIm.getStatus?.();
      const initialStatusAppId = initialStatus?.kind === 'connected' ? initialStatus.appId : null;
      const ownerDirect = requesterIsOwner && !lane && event.senderId === owner &&
        !hasFeishuPrivateTopicPrefix(event.scopeKey) && !!initialAppId &&
        initialAppId === event.contextId && initialStatusAppId === initialAppId;
      const initialBinding = feishuIm.cardBindingGeneration?.(ownerDirect);
      return {
        channel: 'feishu',
        im: feishuIm,
        respondent: lane ? event.speaker?.id : imQuestionRespondent(event),
        botId: event.contextId,
        laneUserId: isFeishuPrivateTopic(event.scopeKey) ? event.scopeKey : event.senderId,
        chatId,
        threadId: lane ? lane.threadId : event.replyThread?.threadId ?? '',
        chatKind: lane ? 'group' : 'direct',
        requesterIsOwner,
        triggerMessageId: event.messageId,
        ...(event.replyThread?.parentMessageId ? { parentMessageId: event.replyThread.parentMessageId } : {}),
        companion,
        assertCurrent: () => {
          event.assertCurrent?.();
          if (isCompanion() !== companion) throw new Error('FEISHU_SCOPE_COMPANION_CHANGED');
          if (typeof feishuIm.getStatus === 'function') {
            const liveStatus = feishuIm.getStatus();
            if (liveStatus.kind !== 'connected' || initialStatusAppId === null || liveStatus.appId !== initialStatusAppId) {
              throw new Error('FEISHU_CONNECTION_CHANGED');
            }
          }
          if (typeof feishuIm.getBotAppId === 'function' && feishuIm.getBotAppId() !== initialAppId) {
            throw new Error('FEISHU_BOT_CHANGED');
          }
          if (typeof feishuIm.cardBindingGeneration === 'function' && feishuIm.cardBindingGeneration() !== initialBinding) {
            throw new Error('FEISHU_BINDING_CHANGED');
          }
          if (requesterIsOwner && feishuIm.getOwnerOpenId?.() !== owner) {
            throw new Error('FEISHU_OWNER_CHANGED');
          }
        },
      };
    },
    prepareAgentTurnText: async (event) => {
      const lane = decodeFeishuLaneUserId(event.senderId);
      let replyPrefix = '';
      const parentId = event.feishuTopicParentId;
      const companionId = typeof options.companionBotId === 'function'
        ? options.companionBotId()
        : options.companionBotId;
      const canReadVideo = () => feishuIm.getBotAppId() === event.contextId &&
        readImChatSettings('feishu', imCompanionSettingsKey(event.contextId, companionId), event.chatId)?.receiveTopicVideos === true;
      let videoReply = null;
      if (parentId && lane?.threadId && lane.chatId === event.chatId && !event.groupContextLane &&
          event.invoked && !event.replyContext && !event.protectedContent && canReadVideo()) {
        event.assertCurrent?.();
        videoReply = await feishuIm.resolveTopicVideo(parentId, lane.chatId, lane.threadId);
        event.assertCurrent?.();
        if (!canReadVideo()) videoReply = null;
      }
      let safeReply = event.replyContext ?? videoReply?.replyContext;
      const contextAttachments: IMAttachment[] = [];
      if (safeReply) {
        const reply = {
          ...safeReply,
          text: boundFeishuReplyText(safeReply.text),
        };
        safeReply = reply;
        {
          let images = event.attachments.filter((a) => a.kind === 'image').length;
          let files = event.attachments.filter((a) => a.kind !== 'image').length;
          const unavailable: string[] = [];
          let unavailableChars = 2;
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
          for (const ref of videoReply?.attachments ?? event.feishuReplyAttachments ?? []) {
            const overLimit = ref.kind === 'image' ? images++ >= HISTORY_IMAGE_MAX : files++ >= HISTORY_FILE_MAX;
            if (!ref.messageId || overLimit) {
              omitted++;
              continue;
            }
            const label = ref.kind === 'image' ? '引用图片' : `引用文件 ${ref.fileName.slice(0, 80)}`;
            try {
              const downloaded = await feishuIm.downloadMessageAttachments(ref.messageId, [ref]);
              if (videoReply) {
                event.assertCurrent?.();
                if (!canReadVideo()) break;
                const video = downloaded.attachments.find((att) => att.mimeType?.startsWith('video/'));
                if (video) contextAttachments.push(video);
                else addUnavailable(downloaded.unsupported.some((item) => item.type === 'oversize')
                  ? '引用视频超过 30 MB' : '引用视频不可用或没有下载权限');
                continue;
              }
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
        const requestText = event.text === FEISHU_MERGE_FORWARD_PLACEHOLDER ? '' : event.text;
        replyPrefix = buildFeishuReplyContextBlock(safeReply, requestText);
      }
      if (!lane) return replyPrefix ? {
        agentText: `${replyPrefix}${event.text}`,
        contextSnapshot: captureImContext({ replyPrefix, replyMessageCount: 1 }),
        replyContext: safeReply,
        contextAttachments,
      } : null;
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
