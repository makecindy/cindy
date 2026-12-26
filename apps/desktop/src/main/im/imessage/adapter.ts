import { prepareImInputReceipt } from '../shared/inputReceipt.js';
import { companionLaneRouteKey } from '../shared/imBotBindingRoute';
import { authorizedIMessageRoute, readBotImConnection } from '../shared/botImConnectionStore';
import { createHash, randomUUID } from 'node:crypto';
import { IMESSAGE_GROUP_WINDOW, sanitizeGroupWindowName } from '../shared/channelGroupWindow';
import { receivedHistoryScope, recordReceivedImageMessage } from '../shared/receivedImageHistory';
import { buildImReplyContextBlock, buildHistoryMediaNote } from '../shared/replyContext';
import { captureImContext } from '../../../shared/imMessageSource';
import { createLogger } from '../../logger';
import fs from 'node:fs';
import type { BlueBubblesIM } from '@cindy/im';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { createImOrchestrator } from '../shared/orchestrator';
import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';
import { handleDingTalkTextInteraction } from '../dingtalk/interaction';
import { directDeliveryFile, readDirectDelivery } from './directDelivery';
import { archiveDirectory, readArchive } from './archive';
import { ui } from './uiText';
import { isIMessageSteeringEnabled } from './steering';

export function wireIMessageOrchestrator(im: BlueBubblesIM, config: ImOrchestratorConfig,
  options: { instanceKey: string; companionBotId: string; connectionId: string }) {
  const groupOwner = (chatId?: string) => chatId && im.isGroup(chatId)
    ? authorizedIMessageRoute(readBotImConnection(options.connectionId), chatId, im.groupAuthorization(chatId))?.botId ?? options.companionBotId
    : options.companionBotId;
  const textInteractions = new Map<string, { cancelled: boolean }>();
  const companionLane: NonNullable<ImChannelAdapter['companionLane']> = userId => im.isGroup(userId)
    ? { kind: 'group', chatId: userId, threadId: '' }
    : userId === im.getOwnerUserId() ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
  function historyScope(event: { contextId: string; chatId: string }) {
    const origin = im.connectedOrigin;
    if (!origin) return undefined;
    const serverId = createHash('sha256').update(origin).digest('hex');
    return receivedHistoryScope('imessage', `${event.contextId}:${serverId}`, event.chatId);
  }
  const adapter: ImChannelAdapter = {
    channel: 'imessage', im, config, ui,
    getBotContextId: () => im.botContextId,
    scheduledNotificationText(text) {
      const value = text.trim();
      if (value === '[SILENT]') return null;
      if (!value.startsWith('<heartbeat>')) return undefined;
      const envelope = /^<heartbeat>\s*<automation_id>[^<>]+<\/automation_id>\s*<decision>(NOTIFY|SILENT|DONT_NOTIFY)<\/decision>\s*(?:<message>([\s\S]*)<\/message>\s*)?<\/heartbeat>$/.exec(value);
      if (!envelope || (envelope[1] === 'NOTIFY' && !envelope[2]?.trim())) {
        throw new Error('IMESSAGE_INVALID_HEARTBEAT_NOTIFICATION');
      }
      return envelope[1] === 'NOTIFY' ? envelope[2].trim() : null;
    },
    processingEmoji: '', silentQueue: true,
    output: { kind: 'chunked-text', im, commitFinal: async output => {
      await im.commitFinal(output);
      if (!im.isGroup(output.userId) || output.terminal === 'error' || !output.text.trim()) return;
      await IMESSAGE_GROUP_WINDOW.record({ botId: im.botContextId, chatId: output.userId, threadId: '',
        messageId: `out:${randomUUID()}`, chatName: null, author: { name: 'bot', isBot: true },
        text: output.text, sentAt: Date.now() }).catch(() => createLogger('im:imessage').warn('group output context unavailable'));
    } },
    sessions: {
      source: 'imessage', workspaceKind: 'dialogue',
      sessionIdFor: (contextId, userId) => `imessage_${contextId}_${Buffer.from(userId).toString('base64url')}`,
      defaultTitle: userId => `iMessage · ${userId.slice(-6)}`,
      generatedTitlePrefix: 'iMessage · ',
      ensureWorkingDir: contextId => {
        const dir = ownerScopedImUserDataPath('im-working-dir', `imessage-${contextId}`);
        fs.mkdirSync(dir, { recursive: true }); return dir;
      },
      extraInsertColumns: (imBotContextId, imUserId) => ({ imBotContextId, imUserId }),
    },
    buildVendorOptions: userId => ({ imessageChatId: userId, source: 'imessage' }),
    companionLane,
    steerWhileBusy: (botId, chatId) => groupOwner(chatId) === botId &&
      isIMessageSteeringEnabled(options.connectionId, botId, chatId),
    requiresCompanionLane: chat => groupOwner(chat) !== options.companionBotId,
    groupHistoryAccessFor: historyScope,
    connectedChatForLane(botId, routeKey) {
      return im.listChats().find(chat => {
        const lane = companionLane(chat.guid);
        return botId === groupOwner(chat.guid) && lane.kind !== 'owner-dm' && companionLaneRouteKey('imessage', im.botContextId, lane) === routeKey;
      })?.guid;
    },
    connectedOwnerChatForInput(botId, input) {
      const direct = input.imessageDirectReply;
      if (!direct || !botId) return undefined;
      const status = im.getStatus();
      const contextId = im.botContextId;
      if (status.kind !== 'connected' || !contextId || status.appId !== contextId) return undefined;
      if (botId !== options.companionBotId || direct.companionId !== botId || direct.botContextId !== contextId) return undefined;
      const ownerChat = im.getOwnerUserId();
      if (!ownerChat || ownerChat !== direct.userId || im.isGroup?.(ownerChat) === true) return undefined;
      const liveOrigin = im.connectedOrigin || undefined;
      if (liveOrigin !== direct.origin) return undefined;
      return ownerChat;
    },
    channelToolScopeFor: event => {
      let requestedDocument: { text: string; replyId: string } | undefined;
      const origin = im.connectedOrigin;
      const directory = origin && archiveDirectory(options.connectionId, origin);
      const directFile = origin && !im.isGroup(event.chatId) &&
        directDeliveryFile(options.companionBotId, options.connectionId, origin, event.chatId);
      return { channel: 'imessage', im, botId: event.contextId,
      laneUserId: event.senderId, chatId: event.chatId,
      readDirectDelivery: directFile ? after => {
        if (im.connectedOrigin !== origin) throw new Error('Connection changed');
        const record = readDirectDelivery(directFile);
        if (!record || record.createdAt < after) return null;
        const replyId = createHash('sha256').update(JSON.stringify([record.requestId, event.messageId])).digest('hex');
        requestedDocument = { text: record.text, replyId };
        return { text: record.text, createdAt: record.createdAt };
      } : undefined,
      commitChunkedFinal: directFile ? async output => {
        if (output.userId !== event.chatId || im.connectedOrigin !== origin) throw new Error('IMESSAGE_CONNECTION_CHANGED');
        const plain = (text: string) => text.replace(/[ \t]+(?=\r?\n)/g, '').trim();
        if (requestedDocument && output.terminal === 'done' && plain(output.text) === plain(requestedDocument.text)) {
          await im.sendDirectDelivery(event.chatId, requestedDocument.text, requestedDocument.replyId);
          await im.commitFinal({ ...output, text: '' });
          return;
        }
        await im.commitFinal(output);
      } : undefined,
      readArchive: directory ? (query, before, limit) => readArchive(directory, event.chatId, query, before, limit) : undefined,
      chatKind: im.isGroup(event.chatId) ? 'group' : 'direct',
      requesterIsOwner: event.speaker?.isOwner === true, companion: true };
    },
    channelNoteSourceFor: event => ({
      toolsHint: 'iMessage via local BlueBubbles. cindy_imessage tools provide connected chat history, immediate text/file sending, original attachment download (fetch_attachment, for previews and files over 64 MiB) and connection health. When asked for a report or document addressed to this private chat, use latest_direct_delivery in the current private chat. Reply with the returned original verbatim, including after a failed proactive send. Normal final replies are delivered automatically.',
      chatKind: im.isGroup(event.chatId) ? 'group' : 'direct', chatId: event.chatId,
      chatName: event.interactionSource?.chatName, senderId: event.speaker?.id,
      senderName: event.speaker?.name, senderIsOwner: event.speaker?.isOwner === true,
    }),
    ambientTurnGate: async event => {
      const record = readBotImConnection(options.connectionId);
      const route = authorizedIMessageRoute(record, event.chatId, im.groupAuthorization(event.chatId));
      if ((route?.replyMode ?? record?.groupActivation?.[event.chatId]) === 'always') return 'proceed';
      await IMESSAGE_GROUP_WINDOW.record({ botId: event.contextId, chatId: event.chatId, threadId: '',
        messageId: event.messageId, chatName: sanitizeGroupWindowName(event.interactionSource?.chatName ?? '') || null,
        author: { name: sanitizeGroupWindowName(event.speaker?.name ?? 'user') }, text: event.text,
        fileNames: event.attachments.map(file => file.originalName), sentAt: Date.now() }).catch(() => createLogger('im:imessage').warn('ambient context unavailable'));
      const scope = historyScope(event);
      if (scope) await recordReceivedImageMessage({
        scope, messageId: event.messageId, text: event.text, attachments: event.attachments,
        author: event.speaker?.name, chatName: event.interactionSource?.chatName,
      }).catch(() => createLogger('im:imessage').warn('ambient image indexing unavailable'));
      return 'skip';
    },
    prepareAgentTurnText: async event => {
      const group = im.isGroup(event.chatId);
      if (!group && !event.imessageReplyGuid) return null;
      const context = group ? await (async () => {
        await IMESSAGE_GROUP_WINDOW.record({ botId: event.contextId, chatId: event.chatId, threadId: '',
          messageId: event.messageId, chatName: sanitizeGroupWindowName(event.interactionSource?.chatName ?? '') || null,
          author: { name: sanitizeGroupWindowName(event.speaker?.name ?? 'user') },
          text: event.text, fileNames: event.attachments.map(file => file.originalName), sentAt: Date.now() });
        return IMESSAGE_GROUP_WINDOW.buildContextPrefix({ botId: event.contextId,
          chatId: event.chatId, threadId: '', triggerMessageId: event.messageId, replyMessageId: event.imessageReplyGuid });
      })().catch(() => { createLogger('im:imessage').warn('group input context unavailable'); return null; }) : null;
      const media = await im.contextMedia(event, event.ambient ? [] : context?.attachmentMessageIds ?? []);
      const replyBlock = media.reply ? buildImReplyContextBlock(media.reply, event.text) : '';
      const note = buildHistoryMediaNote({ provided: media.providedBy, unavailable: media.unavailable, directReply: !group });
      return { agentText: (context?.prefix ?? '') + replyBlock + note.modelText + event.text,
        contextSnapshot: captureImContext({ groupPrefix: [context?.prefix, note.displayText].filter(Boolean).join('\n'), groupMessageCount: context?.messageCount,
          replyPrefix: replyBlock, replyMessageCount: media.reply ? 1 : 0 }),
        ...(media.reply ? { replyContext: media.reply } : {}),
        contextAttachments: media.attachments,
        ...(context ? { commit: async () => { await context.commit(); } } : {}) };
    },
    turnPermissionPolicyFor: event => resolveImBotTurnPermissionPolicy({
      channel: 'imessage',
      isOwner: event.speaker?.isOwner === true ? true : false,
      chatKind: im.isGroup(event.chatId) ? 'group' : 'direct',
      companion: true,
      origin: { kind: 'im', channel: 'imessage', taskId: event.messageId },
    }),
    turnPolicyOptionalForMode: mode => mode === 'bypassPermissions',
    async prepareInputReceipt(event, sessionId) {
      const delivery = event.delivery;
      const ownerChat = im.getOwnerUserId();
      const group = im.isGroup(event.chatId);
      if (!delivery || event.protectedContent || event.replyThread || event.speaker?.isOwner !== true
        || (!group && event.senderId !== ownerChat)) return;
      const speakerId = event.speaker.id;
      const record = readBotImConnection(options.connectionId);
      const origin = im.connectedOrigin;
      if (!record || record.channel !== 'imessage' || !origin || record.botId !== options.companionBotId) return;
      const groupGrant = group ? im.groupAuthorization(event.chatId) : null;
      const route = groupGrant ? authorizedIMessageRoute(record, event.chatId, groupGrant) : undefined;
      if (group && !route) return;
      const authority = JSON.stringify([record.id, record.createdAt, record.botId, im.botContextId, event.senderId, event.chatId,
        ...(route && groupGrant ? [route.botId, route.revision, createHash('sha256').update(groupGrant).digest('hex'), speakerId] : [])]);
      const assertAuthorized = () => {
        event.assertCurrent?.();
        delivery.awaitPersistence();
        const current = readBotImConnection(options.connectionId);
        const currentRoute = route && authorizedIMessageRoute(current, event.chatId, im.groupAuthorization(event.chatId));
        if (event.delivery !== delivery || delivery.isCancelled?.() || im.connectedOrigin !== origin || im.getOwnerUserId() !== ownerChat
          || im.isGroup(event.chatId) !== group || event.speaker?.isOwner !== true || event.speaker.id !== speakerId
          || !current || current.id !== record.id || current.createdAt !== record.createdAt || current.botId !== record.botId
          || event.contextId !== im.botContextId || (route && (!currentRoute || currentRoute.botId !== route.botId
            || currentRoute.revision !== route.revision || im.groupAuthorization(event.chatId) !== groupGrant))) throw new Error('IM input authority changed');
      };
      return prepareImInputReceipt({ source: `imessage:${record.id}:${createHash('sha256').update(origin).digest('hex')}`,
        messageId: event.messageId, authority }, sessionId, assertAuthorized);
    },
    onUserMessagePersisted: async ({ userMessageId, persisted }) => {
      if (persisted && userMessageId) im.acknowledgeIncoming(userMessageId);
    },
    handleTextInteraction: async (userId, request, interactionOptions) => {
      const audience = request.kind === 'ask_user_question' ? 'chat' : 'owner';
      const target = audience === 'owner' ? im.getOwnerUserId() : userId;
      if (!target) {
        const reason = 'imessage_owner_not_connected';
        if (request.kind === 'plan_review') {
          const decision = { kind: 'plan_review', behavior: 'deny', dismissed: true, reason } as const;
          interactionOptions?.recordPlanSource?.(decision, 'system');
          return decision;
        }
        if (request.kind === 'ask_user_question') return { kind: 'ask_user_question', answers: {}, dismissed: true };
        return interactionOptions?.sharedPermission?.result ?? { kind: 'permission', behavior: 'deny', reason };
      }
      const requestKey = JSON.stringify([userId, request.requestId]);
      const interaction = { cancelled: false };
      textInteractions.set(requestKey, interaction);
      try {
        return await handleDingTalkTextInteraction({
          sendText: im.sendText.bind(im),
          requestTextReply: (chatId, prompt, parse, timeoutMs, shared) => {
            if (interaction.cancelled) return Promise.reject(new Error('BLUEBUBBLES_INTERACTION_CANCELLED'));
            return im.requestTextReply(chatId, prompt, parse, timeoutMs, shared, requestKey, audience);
          },
        }, target, request, interactionOptions, () => target === im.getOwnerUserId());
      } finally {
        if (textInteractions.get(requestKey) === interaction) textInteractions.delete(requestKey);
      }
    },
    cancelTextInteraction: (userId, requestId) => {
      const requestKey = JSON.stringify([userId, requestId]);
      const interaction = textInteractions.get(requestKey);
      if (interaction) interaction.cancelled = true;
      im.cancelTextReply(requestKey);
      return false;
    },
  };
  return createImOrchestrator(adapter, { ...options, companionBotId: groupOwner });
}
