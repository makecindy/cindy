import { decodeDiscordLaneUserId, type DiscordIM } from '@cindy/im';

import type { ImChannelAdapter, ImOrchestratorConfig, ImUiTextPack } from '../shared/types';
import type { GroupHistoryAccessScope } from '../shared/groupHistoryAccess';
import { receivedHistoryScope } from '../shared/receivedImageHistory';
import { createDiscordChannelTurnPermissionPolicy } from './permissionPolicy';
import { createDiscordContext } from './context';
import { imChannelNoteSourceFromEvent } from '../shared/channelNote';

function pathSafe(value: string): string {
  return value.replace(/\//g, '-');
}

export function discordWorkingDirectoryLeaf(appId: string, userId?: string): string {
  const lane = userId ? decodeDiscordLaneUserId(userId) : null;
  return lane ? `discord-${appId}-g-${lane.guildId}-${lane.channelId}${lane.threadId ? `-${lane.threadId}` : ''}` : `discord-${appId}`;
}

export interface DiscordAdapterPorts {
  ensureWorkingDir(appId: string, userId?: string): string;
  ui: ImUiTextPack;
  log: { warn(message: string): void };
  supportsChannelTools: boolean;
}

export interface DiscordAdapterOptions {
  companionBotId?: string | (() => string | null);
  connectionKey?: string;
}

export function buildDiscordAdapterCore(
  discordIm: DiscordIM,
  config: ImOrchestratorConfig,
  ports: DiscordAdapterPorts,
  options: DiscordAdapterOptions = {},
): ImChannelAdapter {
  const isCompanion = (): boolean => Boolean(
    typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId,
  );
  const ownerTurnPolicies = new WeakSet<object>();
  const prepareContext = createDiscordContext(discordIm, options.connectionKey, ports.supportsChannelTools);
  return {
    channel: 'discord',
    im: discordIm,
    getBotContextId: () => discordIm.botContextId,
    output: { kind: 'rich-card', im: discordIm, commitFinal: async result => {
      const receipt = await discordIm.commitFinalText(result.inputMessageId, result.userId, result.text, result.progressMessageId);
      if (receipt.state !== 'delivered') return;
      const media = discordIm.captureTools(result.userId, receipt.assertCurrent);
      for (const file of new Set([...(receipt.imageAbsPaths ?? []), ...(result.mediaAbsPaths ?? [])])) {
        receipt.assertCurrent();
        try { await media.sendFile(result.userId, file); }
        catch {
          receipt.assertCurrent();
          ports.log.warn('Discord final media upload failed');
        }
      }
      receipt.assertCurrent();
    } },
    config,
    ui: ports.ui,
    sessions: {
      source: 'discord',
      sessionIdFor: (appId, userId) => `discord_${appId}_${pathSafe(userId)}`,
      defaultTitle: (userId) =>
        decodeDiscordLaneUserId(userId) ? `Discord 频道 · ${userId.slice(-6)}` : `Discord · ${userId.slice(-6)}`,
      resolveSessionTitle: async (userId) => {
        const name = discordIm.describeLane(userId);
        return name ? `Discord · ${name}` : null;
      },
      skipOneshotTitleFor: (userId) => decodeDiscordLaneUserId(userId) !== null,
      generatedTitlePrefix: 'Discord · ',
      workspaceKind: 'dialogue',
      ensureWorkingDir: ports.ensureWorkingDir,
      extraInsertColumns: (appId, userId) => ({
        imBotContextId: appId,
        imUserId: userId,
      }),
    },
    processingEmoji: '👩🏻‍💻',
    queuedEmoji: '👀',
    buildVendorOptions: (userId) => ({ discordChatId: userId, source: 'discord' }),
    channelNoteSourceFor: event => ({
      ...imChannelNoteSourceFromEvent(event),
      ...(ports.supportsChannelTools
        ? { toolsHint: '本轮可使用 cindy_discord 的 status / list_tools / call_tool；频道和 thread 工具仅限当前 lane。' }
        : {}),
    }),
    channelToolScopeFor: event => {
      const chatId = event.chatId?.trim() || event.senderId?.trim() || '';
      if (!chatId) return undefined;
      const lane = decodeDiscordLaneUserId(event.senderId);
      const ownerUserId = discordIm.getOwnerUserId();
      const requesterBotUserId = event.speaker?.isBot === true ? event.speaker.id : undefined;
      const requesterIsOwner = !requesterBotUserId && Boolean(ownerUserId) && (
        lane
          ? event.speaker?.isOwner === true && event.speaker.id === ownerUserId
          : event.speaker
            ? event.speaker.isOwner === true && event.speaker.id === ownerUserId
            : event.senderId === ownerUserId
      );
      const companion = isCompanion();
      const origin = discordIm.captureTools(event.senderId, event.assertCurrent, requesterIsOwner, requesterBotUserId);
      const assertCurrent = () => {
        origin.assertCurrent();
        if (isCompanion() !== companion) throw new Error('DISCORD_SCOPE_COMPANION_CHANGED');
        if (requesterIsOwner && discordIm.getOwnerUserId() !== ownerUserId) {
          throw new Error('DISCORD_OWNER_CHANGED');
        }
      };
      if (!ports.supportsChannelTools) {
        return {
          channel: 'discord',
          botId: event.contextId,
          laneUserId: event.senderId,
          chatId,
          chatKind: lane ? 'group' : 'direct',
          requesterIsOwner,
          companion,
          assertCurrent,
        };
      }
      return {
        channel: 'discord', im: discordIm, botId: event.contextId,
        laneUserId: event.senderId, chatId,
        chatKind: lane ? 'group' : 'direct', requesterIsOwner,
        triggerMessageId: event.messageId.split('|').at(-1) ?? '', companion,
        assertCurrent,
      };
    },
    companionLane: (userId) => {
      const lane = decodeDiscordLaneUserId(userId);
      if (lane) return { kind: 'group', chatId: lane.channelId, threadId: lane.threadId };
      const owner = discordIm.getOwnerUserId();
      return owner && userId === owner ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },
    blocksLocalTaskAccess: (userId) => decodeDiscordLaneUserId(userId) !== null,
    turnPermissionPolicyFor: (event) => {
      if (!event.speaker || !decodeDiscordLaneUserId(event.senderId)) return undefined;
      if (isCompanion()) {
        return event.speaker.isOwner ? undefined : createDiscordChannelTurnPermissionPolicy(event.messageId, false);
      }
      const policy = createDiscordChannelTurnPermissionPolicy(event.messageId, event.speaker.isOwner);
      if (event.speaker.isOwner) ownerTurnPolicies.add(policy);
      return policy;
    },
    turnPolicyOptionalForMode: (mode, policy) =>
      mode === 'bypassPermissions' && (isCompanion() || ownerTurnPolicies.has(policy)),
    groupHistoryAccessFor: (event): GroupHistoryAccessScope | undefined => {
      const lane = decodeDiscordLaneUserId(event.senderId);
      return lane ? receivedHistoryScope('discord', event.contextId, lane.channelId, lane.threadId) : undefined;
    },
    prepareAgentTurnText: async (event) => {
      if (!event.speaker || !decodeDiscordLaneUserId(event.senderId)) return null;
      return prepareContext(event);
    },
  };
}
