import { receivedWindowImages } from '../shared/receivedImageHistory';
import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import type { DingTalkIM, RichChannelIM } from '@cindy/im';
import { decodeDingTalkLaneUserId } from '@cindy/im';

import { captureImContext } from '../../../shared/imMessageSource';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { DINGTALK_PERSONAL_GROUP_WINDOW } from '../shared/channelGroupWindow';
import { createLogger } from '../../logger';
import { imChannelNoteSourceFromEvent } from '../shared/channelNote';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';
import { handleDingTalkTextInteraction } from './interaction';
import { createDingTalkTurnPermissionPolicy } from './permissionPolicy';
import { ui } from './uiText';

function ensureWorkingDir(appKey: string): string {
  const dir = ownerScopedImUserDataPath('im-working-dir', dingtalkManagedWorkingDirName(appKey));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function dingtalkManagedWorkingDirName(appKey: string): string {
  if (/^[A-Za-z0-9_-]{1,128}$/.test(appKey)) return `dingtalk-${appKey}`;
  const digest = createHash('sha256').update(appKey, 'utf8').digest('hex').slice(0, 24);
  return `dingtalk-external-${digest}`;
}

export function dingtalkSessionIdFor(appKey: string, userId: string): string {
  const encodedIdentity = Buffer.from(JSON.stringify([appKey, userId]), 'utf8').toString(
    'base64url',
  );
  return `dingtalk_${encodedIdentity}`;
}

function sanitizeSpeaker(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200b]/g, ' ')
    .trim()
    .slice(0, 64);
}

const log = createLogger('im:dingtalk-adapter');

export interface DingTalkAdapterOptions {
  companionBotId?: string | (() => string | null);
}

export function buildDingTalkAdapter(
  dingtalkIm: DingTalkIM,
  config: ImOrchestratorConfig,
  options: DingTalkAdapterOptions = {},
): ImChannelAdapter {
  const isCompanion = (): boolean => Boolean(
    typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId,
  );
  return {
    channel: 'dingtalk',
    im: dingtalkIm as RichChannelIM,
    output: {
      kind: 'chunked-text',
      im: dingtalkIm,
      commitFinal: async (output) => {
        await dingtalkIm.commitFinal(output);
        const lane = decodeDingTalkLaneUserId(output.userId);
        const status = dingtalkIm.getStatus();
        const appKey = status.kind === 'connected' ? status.appId : '';
        if (!lane || !appKey || output.terminal === 'error' || !output.text.trim()) return;
        await DINGTALK_PERSONAL_GROUP_WINDOW.record({
          botId: appKey,
          chatId: lane.conversationId,
          threadId: '',
          messageId: `out:${randomUUID()}`,
          chatName: null,
          author: { name: 'bot', isBot: true },
          text: output.text,
          sentAt: Date.now(),
        }).catch((err) => log.warn(`dingtalk group window outbound record failed: ${String(err)}`));
      },
    },
    config,
    ui,
    sessions: {
      source: 'dingtalk',
      sessionIdFor: dingtalkSessionIdFor,
      defaultTitle: (userId) =>
        decodeDingTalkLaneUserId(userId)
          ? `钉钉群聊 · ${userId.slice(-6)}`
          : `钉钉 · ${userId.slice(-6)}`,
      generatedTitlePrefix: '钉钉 · ',
      workspaceKind: 'dialogue',
      ensureWorkingDir,
      extraInsertColumns: (appKey, userId) => ({
        imBotContextId: appKey,
        imUserId: userId,
      }),
    },
    processingEmoji: '',
    silentQueue: true,
    buildVendorOptions: (userId) => ({ dingtalkChatId: userId, source: 'dingtalk' }),
    companionLane: (userId) => {
      const lane = decodeDingTalkLaneUserId(userId);
      if (lane) return { kind: 'group', chatId: lane.conversationId, threadId: '' };
      const owner = dingtalkIm.getOwnerUserId();
      return owner && userId === owner ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },
    handleTextInteraction: (userId, request, options) =>
      handleDingTalkTextInteraction(dingtalkIm, userId, request, options,
        () => !!decodeDingTalkLaneUserId(userId) || userId === dingtalkIm.getOwnerUserId()),
    turnPermissionPolicyFor: (event) => {
      if (!event.speaker) return undefined;
      if (isCompanion() && event.speaker.isOwner) return undefined;
      return createDingTalkTurnPermissionPolicy(event.messageId, event.speaker.isOwner);
    },
    turnPolicyOptionalForMode: (mode, policy) =>
      mode === 'bypassPermissions' && policy.autoReviewContext?.requesterAuthority === 'owner',
    channelNoteSourceFor: (event) => imChannelNoteSourceFromEvent(event, { omitSender: true }),
    channelToolScopeFor: (event) => {
      const lane = decodeDingTalkLaneUserId(event.senderId);
      const chatId = event.chatId?.trim() || lane?.conversationId?.trim() || event.senderId?.trim() || '';
      if (!chatId) return undefined;
      const owner = dingtalkIm.getOwnerUserId?.() || '';
      const requesterIsOwner = Boolean(owner) && (
        lane
          ? event.speaker?.isOwner === true && event.speaker.id === owner
          : event.speaker
            ? event.speaker.isOwner === true && event.speaker.id === owner
            : event.senderId === owner
      );
      const companion = isCompanion();
      const initialStatus = dingtalkIm.getStatus?.();
      const initialAppId = initialStatus?.kind === 'connected' ? initialStatus.appId : null;
      return {
        channel: 'dingtalk',
        botId: event.contextId,
        laneUserId: event.senderId,
        chatId,
        chatKind: lane ? 'group' : 'direct',
        requesterIsOwner,
        companion,
        assertCurrent: () => {
          event.assertCurrent?.();
          if (isCompanion() !== companion) throw new Error('DINGTALK_SCOPE_COMPANION_CHANGED');
          if (typeof dingtalkIm.getStatus === 'function') {
            const liveStatus = dingtalkIm.getStatus();
            if (liveStatus.kind !== 'connected' || initialAppId === null || liveStatus.appId !== initialAppId) {
              throw new Error('DINGTALK_CONNECTION_CHANGED');
            }
          }
          if (requesterIsOwner && dingtalkIm.getOwnerUserId?.() !== owner) {
            throw new Error('DINGTALK_OWNER_CHANGED');
          }
        },
      };
    },
    prepareAgentTurnText: async (event) => {
      if (!event.speaker) return null;
      const speaker = sanitizeSpeaker(event.speaker.name);
      const speakerLine = `[发言人] ${speaker} · id:${event.speaker.id}${event.speaker.isOwner ? ' · 绑定用户' : ''}\n`;
      const lane = decodeDingTalkLaneUserId(event.senderId);
      if (!lane) return { agentText: `${speakerLine}${event.text}` };
      const chatName = event.interactionSource?.chatName
        ? sanitizeSpeaker(event.interactionSource.chatName) || null
        : null;
      const assembly = await (async () => {
        await DINGTALK_PERSONAL_GROUP_WINDOW.record({
          botId: event.contextId,
          chatId: lane.conversationId,
          threadId: '',
          messageId: event.messageId,
          chatName,
          author: { name: speaker || 'user' },
          text: event.text,
          ...(event.attachments.length > 0
            ? { fileNames: event.attachments.map((att) => att.originalName) }
            : {}),
          sentAt: Date.now(),
        });
        return DINGTALK_PERSONAL_GROUP_WINDOW.buildContextPrefix({
          botId: event.contextId,
          chatId: lane.conversationId,
          threadId: '',
          triggerMessageId: event.messageId,
        });
      })().catch((err: unknown) => {
        log.warn(`dingtalk group window context failed (degraded): ${String(err)}`);
        return null;
      });
      if (!assembly) return { agentText: `${speakerLine}${event.text}` };
      const images = await receivedWindowImages({ provider: DINGTALK_PERSONAL_GROUP_WINDOW.providerOf(event.contextId),
        chatId: lane.conversationId, threadId: '' }, assembly.attachmentMessageIds ?? [], event.attachments)
        .catch(() => { log.warn('dingtalk history images unavailable'); return []; });
      return {
        ...(images.length ? { contextAttachments: images } : {}),
        agentText: `${assembly.prefix}${speakerLine}${event.text}`,
        contextSnapshot: captureImContext({
          groupPrefix: assembly.prefix,
          groupMessageCount: assembly.messageCount,
        }),
        commit: async () => {
          await assembly.commit();
        },
      };
    },
  };
}
