import { receivedHistoryScope, receivedWindowImages } from '../shared/receivedImageHistory';
import { createWecomGuestTurnPermissionPolicy } from './permissionPolicy';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import type { IMMessageEvent, WecomIM } from '@cindy/im';
import { decodeWecomLane, encodeWecomGroupLane } from '@cindy/im';

import { companionConnectionRouteKeyPrefix } from '../shared/imBotBindingRoute';
import { captureImContext } from '../../../shared/imMessageSource';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import {
  sanitizeGroupWindowName,
  WECOM_PERSONAL_GROUP_WINDOW,
} from '../shared/channelGroupWindow';
import { buildImReplyContextBlock } from '../shared/replyContext';
import { createLogger } from '../../logger';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';
import { ui } from './uiText';
import type { WecomTextInteractions } from './textInteractions';

function ensureWorkingDir(botId: string): string {
  const safeBotId = Buffer.from(botId, 'utf8').toString('base64url').slice(0, 96);
  const dir = ownerScopedImUserDataPath('im-working-dir', `wecom-${safeBotId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionSafeUserId(userId: string): string {
  return Buffer.from(userId, 'utf8').toString('base64url');
}

const log = createLogger('im:wecom-adapter');

function groupChatIdOf(userId: string): string | null {
  try {
    const lane = decodeWecomLane(userId);
    return lane.kind === 'group' ? lane.targetId : null;
  } catch {
    return null;
  }
}

function replyContextParts(event: IMMessageEvent): {
  replyBlock: string;
  replyContext?: IMMessageEvent['replyContext'];
} {
  if (!event.replyContext) return { replyBlock: '' };
  return { replyBlock: buildImReplyContextBlock(event.replyContext, event.text), replyContext: event.replyContext };
}

export interface WecomAdapterOptions {
  companionBotId?: string | (() => string | null);
}

export function buildWecomAdapter(
  wecomIm: WecomIM,
  _interactions: WecomTextInteractions | null,
  config: ImOrchestratorConfig,
  options: WecomAdapterOptions = {},
): ImChannelAdapter {
  const connectedBotContext = (botId: string) => {
    const companion = typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId;
    const status = wecomIm.getStatus();
    return botId && companion === botId && status.kind === 'connected' && wecomIm.getOwnerUserId() ? status.appId : null;
  };
  const laneBotIds = new Map<string, string>();
  const botIdForLane = (userId: string): string => {
    const known = laneBotIds.get(userId);
    if (known) return known;
    const status = wecomIm.getStatus();
    return status.kind === 'connected' ? status.appId : '';
  };
  return {
    channel: 'wecom',
    im: wecomIm,
    output: {
      kind: 'rich-card',
      im: wecomIm,
      commitFinal: async (output) => {
        await wecomIm.commitFinal(output);
        const chatId = groupChatIdOf(output.userId);
        const botId = chatId ? botIdForLane(output.userId) : '';
        if (!chatId || !botId || output.terminal === 'error' || !output.text.trim()) return;
        await WECOM_PERSONAL_GROUP_WINDOW.record({
          botId,
          chatId,
          threadId: '',
          messageId: `out:${randomUUID()}`,
          chatName: null,
          author: { name: 'bot', isBot: true },
          text: output.text,
          sentAt: Date.now(),
        }).catch((err) => log.warn(`wecom group window outbound record failed: ${String(err)}`));
      },
    },
    config,
    ui,
    sessions: {
      source: 'wecom',
      sessionIdFor: (botId, userId) =>
        `wecom_${sessionSafeUserId(botId)}_${sessionSafeUserId(userId)}`,
      defaultTitle: (userId) =>
        userId.startsWith('group/')
          ? `企微群 · ${userId.slice(-6)}`
          : `企业微信 · ${userId.slice(-6)}`,
      generatedTitlePrefix: '企业微信 · ',
      workspaceKind: 'dialogue',
      ensureWorkingDir,
      extraInsertColumns: (botId, userId) => ({
        imBotContextId: botId,
        imUserId: userId,
      }),
    },
    processingEmoji: '',
    projectSwitching: true,
    groupHistoryAccessFor: (event) => {
      const chatId = groupChatIdOf(event.senderId);
      if (!chatId) return undefined;
      return receivedHistoryScope('wecom', event.contextId, chatId, '');
    },
    buildVendorOptions: (userId) => ({
      source: 'wecom',
      wecomConversationId: userId,
    }),
    connectedOwnerChatForInput(botId, input) {
      const direct = input.wecomDirectReply;
      const appId = connectedBotContext(botId);
      return appId && direct?.companionId === botId && direct.botContextId === appId &&
        direct.userId === wecomIm.getOwnerUserId() ? direct.userId : undefined;
    },
    connectedChatForLane(botId, routeKey) {
      const appId = connectedBotContext(botId);
      if (!appId) return undefined;
      const prefix = companionConnectionRouteKeyPrefix('wecom', appId) + 'g:';
      if (!routeKey.startsWith(prefix)) return undefined;
      const chatId = routeKey.slice(prefix.length);
      return /^[A-Za-z0-9_-]+$/.test(chatId) ? encodeWecomGroupLane(chatId) : undefined;
    },
    companionLane: (userId) => {
      let lane: ReturnType<typeof decodeWecomLane> | null = null;
      try {
        lane = decodeWecomLane(userId);
      } catch {
        lane = null;
      }
      if (lane?.kind === 'group') return { kind: 'group', chatId: lane.targetId, threadId: '' };
      const owner = wecomIm.getOwnerUserId();
      return owner && userId === owner ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },
    turnPermissionPolicyFor: (event) =>
      event.speaker && event.speaker.isOwner !== true
        ? createWecomGuestTurnPermissionPolicy(event.messageId)
        : undefined,
    channelToolScopeFor: (event) => {
      let lane: ReturnType<typeof decodeWecomLane> | null = null;
      try {
        lane = decodeWecomLane(event.senderId);
      } catch {
        lane = null;
      }
      const chatId = event.chatId?.trim() || lane?.targetId?.trim() || event.senderId?.trim() || '';
      if (!chatId) return undefined;
      const isGroup = lane?.kind === 'group';
      const owner = wecomIm.getOwnerUserId?.() || '';
      const requesterIsOwner = Boolean(owner) && (
        isGroup
          ? event.speaker?.isOwner === true && event.speaker.id === owner
          : event.speaker
            ? event.speaker.isOwner === true && event.speaker.id === owner
            : event.senderId === owner
      );
      const isCompanion = () => Boolean(
        typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId,
      );
      const companion = isCompanion();
      const initialStatus = wecomIm.getStatus?.();
      const initialAppId = initialStatus?.kind === 'connected' ? initialStatus.appId : null;
      return {
        channel: 'wecom',
        botId: event.contextId,
        laneUserId: event.senderId,
        chatId,
        chatKind: isGroup ? 'group' : 'direct',
        requesterIsOwner,
        companion,
        assertCurrent: () => {
          event.assertCurrent?.();
          if (isCompanion() !== companion) throw new Error('WECOM_SCOPE_COMPANION_CHANGED');
          if (typeof wecomIm.getStatus === 'function') {
            const liveStatus = wecomIm.getStatus();
            if (liveStatus.kind !== 'connected' || initialAppId === null || liveStatus.appId !== initialAppId) {
              throw new Error('WECOM_CONNECTION_CHANGED');
            }
          }
          if (requesterIsOwner && wecomIm.getOwnerUserId?.() !== owner) {
            throw new Error('WECOM_OWNER_CHANGED');
          }
        },
      };
    },
    prepareAgentTurnText: async (event) => {
      const { replyBlock, replyContext } = replyContextParts(event);
      const chatId = groupChatIdOf(event.senderId);
      if (!chatId) {
        if (!replyBlock) return null;
        return {
          agentText: `${replyBlock}${event.text}`,
          contextSnapshot: captureImContext({ replyPrefix: replyBlock, replyMessageCount: 1 }),
          ...(replyContext ? { replyContext } : {}),
        };
      }
      const botId = event.contextId;
      laneBotIds.delete(event.senderId);
      laneBotIds.set(event.senderId, botId);
      if (laneBotIds.size > 256) {
        const oldest = laneBotIds.keys().next().value;
        if (oldest !== undefined) laneBotIds.delete(oldest);
      }
      const assembly = await (async () => {
        await WECOM_PERSONAL_GROUP_WINDOW.record({
          botId,
          chatId,
          threadId: '',
          messageId: event.messageId,
          chatName: null,
          author: { name: sanitizeGroupWindowName(event.speaker?.name ?? '') || 'user' },
          text: event.text,
          ...(event.attachments.length > 0
            ? { fileNames: event.attachments.map((att) => att.originalName) }
            : {}),
          sentAt: Date.now(),
        });
        return WECOM_PERSONAL_GROUP_WINDOW.buildContextPrefix({
          botId,
          chatId,
          threadId: '',
          triggerMessageId: event.messageId,
          replyMessageId: replyContext?.messageId,
          reservedChars: replyBlock.length,
          reservedMessages: replyContext ? 1 : 0,
        });
      })().catch((err: unknown) => {
        log.warn(`wecom group window context failed (degraded): ${String(err)}`);
        return null;
      });
      if (!assembly) {
        return {
          agentText: `${replyBlock}${event.text}`,
          ...(replyBlock
            ? { contextSnapshot: captureImContext({ replyPrefix: replyBlock, replyMessageCount: 1 }) }
            : {}),
          ...(replyContext ? { replyContext } : {}),
        };
      }
      const images = await receivedWindowImages({ provider: WECOM_PERSONAL_GROUP_WINDOW.providerOf(event.contextId),
        chatId: chatId, threadId: '' }, assembly.attachmentMessageIds ?? [], event.attachments)
        .catch(() => { log.warn('wecom history images unavailable'); return []; });
      return {
        ...(images.length ? { contextAttachments: images } : {}),
        agentText: `${assembly.prefix}${replyBlock}${event.text}`,
        contextSnapshot: captureImContext({
          groupPrefix: assembly.prefix,
          groupMessageCount: assembly.messageCount,
          replyPrefix: replyBlock,
          replyMessageCount: 1,
        }),
        ...(replyContext ? { replyContext } : {}),
        commit: async () => {
          await assembly.commit();
        },
      };
    },
  };
}
