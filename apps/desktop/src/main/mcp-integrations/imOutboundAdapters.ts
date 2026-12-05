/**
 * Desktop IM outbound adapters for `cindy_im` MCP server.
 *
 * Bridges:
 *  - Personal bots: telegramIm, feishuIm, discordIm, wecomIm, dingtalkIm, wechatIm
 *  - Official bots: telegram, feishu, discord (via hook-control imOutboundBridge)
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  decodeDiscordLaneUserId,
  encodeDingTalkLaneUserId,
  encodeFeishuLaneUserId,
  encodeTelegramLaneUserId,
  encodeWecomGroupLane,
} from '@cindy/im';
import {
  IM_OUTBOUND_TOOL_LIST_TARGETS,
  IM_OUTBOUND_TOOL_SEND_FILE,
  IM_OUTBOUND_TOOL_SEND_MESSAGE,
  type ImOutboundListTargetsResult,
  type ImOutboundSendResult,
} from '@cindy/slack-hook-protocol';

import {
  getImOutboundBridge,
  type OfficialImProvider,
} from '../hook-control/imOutboundBridge.js';
import { getSlackToolBridge } from '../hook-control/slackToolBridge.js';
import {
  dingtalkIm,
  discordIm,
  feishuIm,
  telegramIm,
  wechatIm,
  wecomIm,
} from '../im/index.js';
import { feishuBotGroups } from '../im/feishu/groupList.js';
import {
  DINGTALK_PERSONAL_GROUP_WINDOW,
  WECOM_PERSONAL_GROUP_WINDOW,
} from '../im/shared/channelGroupWindow.js';
import { locallyUsedImChats } from '../im/shared/chatSources.js';
import { listTelegramKnownGroups } from '../im/telegram/groupWindow.js';
import {
  encodeImTargetId,
  type ImOutboundAdapter,
  type ImOutboundChannel,
  type ImOutboundChannelStatus,
  type ImOutboundListResult,
  type ImOutboundSendOutcome,
  type ImOutboundTargetEntry,
  type ImOutboundTransport,
  type ParsedImTargetId,
} from './imOutboundMcpServer.js';

const OFFICIAL_PROVIDERS: readonly OfficialImProvider[] = ['telegram', 'feishu', 'discord'];
const PERSONAL_CHANNELS: readonly ImOutboundChannel[] = [
  'telegram',
  'feishu',
  'discord',
  'wecom',
  'dingtalk',
  'wechat',
];

function matchesQuery(entry: ImOutboundTargetEntry, query: string | undefined): boolean {
  const q = query?.trim().toLowerCase();
  if (!q) return true;
  const kindHints =
    entry.kind === 'dm'
      ? 'dm direct private 私聊'
      : entry.kind === 'channel'
        ? 'channel server 频道 群'
        : 'group 群';
  const transportHints = entry.transport === 'official' ? 'official 官方' : 'personal 个人';
  const hay = [
    entry.name ?? '',
    entry.chat_id,
    entry.thread_id ?? '',
    entry.channel,
    entry.scope_name ?? '',
    kindHints,
    transportHints,
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function shouldInclude(
  channel: ImOutboundChannel,
  transport: ImOutboundTransport,
  filter: { channel?: ImOutboundChannel; transport?: ImOutboundTransport },
): boolean {
  if (filter.channel && filter.channel !== channel) return false;
  if (filter.transport && filter.transport !== transport) return false;
  return true;
}

function chunkDiscordPlain(text: string, limit = 1900): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit / 2)) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  return chunks;
}

async function withTempFile<T>(
  bytes: Buffer,
  fileName: string,
  work: (tempPath: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-im-'));
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const safeBase = path.basename(fileName).replace(/[\r\n\0/\\]/g, '_') || 'attachment';
  const tempPath = path.join(dir, safeBase);
  try {
    await fs.writeFile(tempPath, bytes, { mode: 0o600 });
    return await work(tempPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function makeTargetEntry(
  spec: ParsedImTargetId,
  meta: {
    name: string | null;
    scopeName: string | null;
    canSendText?: boolean;
    canSendFile?: boolean;
  },
): ImOutboundTargetEntry {
  return {
    target_id: encodeImTargetId(spec),
    channel: spec.channel,
    transport: spec.transport,
    kind: spec.kind,
    name: meta.name,
    chat_id: spec.chatId,
    thread_id: spec.threadId,
    scope_id: spec.scopeId,
    scope_name: meta.scopeName,
    can_send_text: meta.canSendText ?? true,
    can_send_file: meta.canSendFile ?? true,
  };
}

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message.slice(0, 300);
  }
  return fallback;
}

function isSendPhotoMime(mimeType: string): boolean {
  return mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp';
}

export function createDesktopImOutboundAdapter(): ImOutboundAdapter {
  async function listPersonalTelegram(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = telegramIm.getStatus();
    const botId = telegramIm.botContextId;
    if (status.kind !== 'connected' || !botId) {
      if (explicitFilter || botId) {
        channels.push({ channel: 'telegram', transport: 'personal', available: false, reason: 'not_connected' });
      }
      return;
    }
    const botUsername = telegramIm.getBotUsername();
    const scopeName = botUsername ? `@${botUsername}` : null;
    const ownerId = telegramIm.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'telegram', scopeId: botId, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'Telegram DM (本人)', scopeName },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    try {
      for (const row of await listTelegramKnownGroups(botId)) {
        groups.set(row.chatId, row.chatName?.trim() || null);
      }
    } catch {
      // ignore local window read failure
    }
    try {
      for (const row of await locallyUsedImChats('telegram', botId)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
      // ignore local session read failure
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'telegram', scopeId: botId, kind: 'group', chatId, threadId: null },
          { name, scopeName },
        ),
      );
    }
    channels.push({ channel: 'telegram', transport: 'personal', available: true });
  }

  async function listPersonalFeishu(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    refresh: boolean,
    explicitFilter: boolean,
  ): Promise<void> {
    const status = feishuIm.getStatus();
    const appId = feishuIm.getBotAppId();
    if (status.kind !== 'connected' || !appId) {
      if (explicitFilter || appId) {
        channels.push({ channel: 'feishu', transport: 'personal', available: false, reason: 'not_connected' });
      }
      return;
    }
    const ownerOpenId = feishuIm.getOwnerOpenId()?.trim() || '';
    if (ownerOpenId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'feishu', scopeId: appId, kind: 'dm', chatId: ownerOpenId, threadId: null },
          { name: 'Feishu DM (本人)', scopeName: appId },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    let incomplete = false;
    try {
      for (const row of await feishuBotGroups(feishuIm, appId, refresh)) {
        groups.set(row.chatId, row.name);
      }
    } catch {
      incomplete = true;
    }
    try {
      for (const row of await locallyUsedImChats('feishu', appId)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
      // ignore
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'feishu', scopeId: appId, kind: 'group', chatId, threadId: null },
          { name, scopeName: appId },
        ),
      );
    }
    channels.push({
      channel: 'feishu',
      transport: 'personal',
      available: true,
      ...(incomplete ? { incomplete: true, note: 'Failed to refresh full Feishu group list; showing locally known groups.' } : {}),
    });
  }

  async function listPersonalDiscord(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    assertCurrent: () => void,
    explicitFilter: boolean,
  ): Promise<void> {
    const status = discordIm.getStatus();
    const botId = discordIm.botContextId;
    if (status.kind !== 'connected' || !botId) {
      if (explicitFilter || botId) {
        channels.push({ channel: 'discord', transport: 'personal', available: false, reason: 'not_connected' });
      }
      return;
    }
    const ownerId = discordIm.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'discord', scopeId: botId, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'Discord DM (本人)', scopeName: null },
        ),
      );
    }
    let incomplete = false;
    try {
      const tools = discordIm.captureTools(undefined, assertCurrent);
      const listed = await tools.listChannels();
      incomplete = listed.incomplete;
      for (const lane of listed.lanes) {
        const decoded = decodeDiscordLaneUserId(lane.laneId);
        if (!decoded) continue;
        targets.push(
          makeTargetEntry(
            {
              transport: 'personal',
              channel: 'discord',
              scopeId: botId,
              kind: 'channel',
              chatId: `${decoded.guildId}/${decoded.channelId}`,
              threadId: decoded.threadId ?? null,
            },
            { name: lane.name, scopeName: null },
          ),
        );
      }
    } catch {
      incomplete = true;
    }
    channels.push({
      channel: 'discord',
      transport: 'personal',
      available: true,
      ...(incomplete ? { incomplete: true, note: 'Discord shows connected whitelisted channels/active threads.' } : {}),
    });
  }

  async function listPersonalWecom(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = wecomIm.getStatus();
    const botId = wecomIm.getConfigState().botId?.trim() || '';
    if (status.kind !== 'connected' || !botId) {
      if (explicitFilter || botId) {
        channels.push({ channel: 'wecom', transport: 'personal', available: false, reason: 'not_connected' });
      }
      return;
    }
    const ownerId = wecomIm.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'wecom', scopeId: botId, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'WeCom DM (本人)', scopeName: botId },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    try {
      for (const row of await WECOM_PERSONAL_GROUP_WINDOW.listKnownGroups(botId)) {
        groups.set(row.chatId, row.chatName?.trim() || null);
      }
    } catch {
      // ignore
    }
    try {
      for (const row of await locallyUsedImChats('wecom', botId)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
      // ignore
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'wecom', scopeId: botId, kind: 'group', chatId, threadId: null },
          { name, scopeName: botId },
        ),
      );
    }
    channels.push({ channel: 'wecom', transport: 'personal', available: true });
  }

  async function listPersonalDingtalk(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = dingtalkIm.getStatus();
    const pub = dingtalkIm.getPublicState();
    const appKey = pub.appKey?.trim() || '';
    if (status.kind !== 'connected' || !appKey) {
      if (explicitFilter || appKey) {
        channels.push({ channel: 'dingtalk', transport: 'personal', available: false, reason: 'not_connected' });
      }
      return;
    }
    const ownerId = dingtalkIm.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'dingtalk', scopeId: appKey, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'DingTalk DM (本人)', scopeName: appKey, canSendFile: false },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    try {
      for (const row of await DINGTALK_PERSONAL_GROUP_WINDOW.listKnownGroups(appKey)) {
        groups.set(row.chatId, row.chatName?.trim() || null);
      }
    } catch {
      // ignore
    }
    try {
      for (const row of await locallyUsedImChats('dingtalk', appKey)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
      // ignore
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'dingtalk', scopeId: appKey, kind: 'group', chatId, threadId: null },
          { name, scopeName: appKey, canSendFile: false },
        ),
      );
    }
    channels.push({
      channel: 'dingtalk',
      transport: 'personal',
      available: true,
      note: 'Personal DingTalk currently supports text messages only.',
    });
  }

  async function listPersonalWechat(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = wechatIm.getStatus();
    const peerId = (await wechatIm.getMostRecentPeerId())?.trim() || '';
    if (status.kind !== 'connected') {
      if (explicitFilter || peerId) {
        channels.push({ channel: 'wechat', transport: 'personal', available: false, reason: 'not_connected' });
      }
      return;
    }
    if (peerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'wechat', scopeId: 'default', kind: 'dm', chatId: peerId, threadId: null },
          { name: 'WeChat DM (最近联系)', scopeName: null },
        ),
      );
    }
    channels.push({
      channel: 'wechat',
      transport: 'personal',
      available: Boolean(peerId),
      ...(!peerId ? { reason: 'no_known_peer', note: 'Send a message to the WeChat bot first to establish a peer.' } : {}),
    });
  }

  async function listOfficialProvider(
    provider: OfficialImProvider,
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    filter: { query?: string; refresh?: boolean },
    explicitFilter: boolean,
  ): Promise<void> {
    const bridge = getImOutboundBridge();
    if (!bridge) {
      if (explicitFilter) {
        channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_initialized' });
      }
      return;
    }
    const avail = bridge.availability()[provider];
    if (!avail.enabled) {
      if (explicitFilter) {
        channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_enabled' });
      }
      return;
    }
    if (!avail.connected) {
      channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_connected' });
      return;
    }
    if (!avail.bound) {
      channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_bound' });
      return;
    }
    if (!avail.serverSupportsOutbound) {
      channels.push({
        channel: provider,
        transport: 'official',
        available: false,
        reason: 'server_too_old',
        note: `Official ${provider} server does not yet advertise im-outbound-v1.`,
      });
      return;
    }

    const res = await bridge.callTool(provider, IM_OUTBOUND_TOOL_LIST_TARGETS, {
      ...(filter.query ? { query: filter.query } : {}),
      ...(filter.refresh ? { refresh: true } : {}),
    });
    if (!res.ok) {
      channels.push({
        channel: provider,
        transport: 'official',
        available: false,
        reason: res.error.code.toLowerCase(),
        note: res.error.message,
      });
      return;
    }

    const data = (res.result ?? {}) as ImOutboundListTargetsResult;
    const rawTargets = Array.isArray(data.targets) ? data.targets : [];

    // Enrich official Telegram group titles from local group window when server returned null names.
    const localTgNames = new Map<string, string>();
    if (provider === 'telegram' && avail.bindings[0]) {
      try {
        const localGroups = await bridge.listOfficialTelegramLocalGroups(avail.bindings[0].principalId);
        for (const row of localGroups) {
          if (row.chatName?.trim()) localTgNames.set(row.chatId, row.chatName.trim());
        }
      } catch {
        // ignore local enrichment errors
      }
    }

    const seen = new Set<string>();
    for (const item of rawTargets) {
      const spec: ParsedImTargetId = {
        transport: 'official',
        channel: provider,
        scopeId: item.bindingId,
        kind: item.kind,
        chatId: item.chatId,
        threadId: item.threadId ?? null,
      };
      const entry = makeTargetEntry(spec, {
        name: item.name ?? localTgNames.get(item.chatId) ?? null,
        scopeName: item.scopeName ?? null,
        canSendText: item.canSendText,
        canSendFile: item.canSendFile,
      });
      if (!seen.has(entry.target_id)) {
        seen.add(entry.target_id);
        targets.push(entry);
      }
    }

    // Also surface any locally observed official Telegram groups missing from server roster
    // (server still enforces live getChatMember on send).
    if (provider === 'telegram' && avail.bindings[0]) {
      const binding = avail.bindings[0];
      for (const [chatId, chatName] of localTgNames) {
        if (!chatId.startsWith('-')) continue;
        const spec: ParsedImTargetId = {
          transport: 'official',
          channel: 'telegram',
          scopeId: binding.bindingId,
          kind: 'group',
          chatId,
          threadId: null,
        };
        const entry = makeTargetEntry(spec, {
          name: chatName,
          scopeName: binding.scopeName,
        });
        if (!seen.has(entry.target_id)) {
          seen.add(entry.target_id);
          targets.push(entry);
        }
      }
    }

    channels.push({
      channel: provider,
      transport: 'official',
      available: true,
      ...(data.incomplete ? { incomplete: true } : {}),
      ...(data.note ? { note: data.note } : {}),
    });
  }

  async function sendOfficial(
    target: ParsedImTargetId,
    tool: typeof IM_OUTBOUND_TOOL_SEND_MESSAGE | typeof IM_OUTBOUND_TOOL_SEND_FILE,
    args: Record<string, unknown>,
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome> {
    if (target.channel !== 'telegram' && target.channel !== 'feishu' && target.channel !== 'discord') {
      return {
        ok: false,
        errorCode: 'UNSUPPORTED',
        error: `Official outbound is not supported for channel: ${target.channel}.`,
      };
    }
    const bridge = getImOutboundBridge();
    if (!bridge) {
      return {
        ok: false,
        errorCode: 'HOOK_NOT_CONNECTED',
        error: 'Official IM bridge is not initialized.',
      };
    }
    const res = await bridge.callTool(target.channel, tool, args);
    assertCurrent();
    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.error.code,
        error: res.error.message,
        retryable: res.error.code === 'RATE_LIMITED',
      };
    }
    const sent = res.result as ImOutboundSendResult;
    return {
      ok: true,
      deliveryState: 'sent',
      messageId: sent.messageId,
      ...(sent.messageIds ? { messageIds: sent.messageIds } : {}),
      target_id: encodeImTargetId(target),
      channel: target.channel,
      transport: 'official',
      attributed: sent.attributed,
    };
  }

  async function sendPersonalMessage(
    target: ParsedImTargetId,
    params: { text: string; threadId: string | null },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome> {
    const targetId = encodeImTargetId(target);
    try {
      switch (target.channel) {
        case 'telegram': {
          if (telegramIm.getStatus().kind !== 'connected' || telegramIm.botContextId !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Telegram bot is not connected or identity changed.' };
          }
          const ownerId = telegramIm.getOwnerUserId().trim();
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Telegram bot can only DM its configured owner.' };
            }
            if (params.threadId) {
              return { ok: false, errorCode: 'INVALID_ARGS', error: 'thread_id is only supported for Telegram group topics.' };
            }
            lane = ownerId;
          } else {
            if (!target.chatId.startsWith('-')) {
              return { ok: false, errorCode: 'INVALID_ARGS', error: 'Telegram group chat_id must start with "-".' };
            }
            lane = encodeTelegramLaneUserId(target.chatId, params.threadId);
          }
          const sent = await telegramIm.sendMarkdownText(lane, params.text);
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'telegram', transport: 'personal' };
        }
        case 'feishu': {
          if (feishuIm.getStatus().kind !== 'connected' || feishuIm.getBotAppId() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Feishu bot is not connected or identity changed.' };
          }
          const ownerOpenId = feishuIm.getOwnerOpenId()?.trim() || '';
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerOpenId || target.chatId !== ownerOpenId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Feishu bot can only DM its configured owner.' };
            }
            lane = ownerOpenId;
          } else {
            if (!target.chatId.startsWith('oc_')) {
              return { ok: false, errorCode: 'INVALID_ARGS', error: 'Feishu group chat_id must start with "oc_".' };
            }
            lane = encodeFeishuLaneUserId(target.chatId, params.threadId);
          }
          const sent = await feishuIm.sendMarkdownText(lane, params.text);
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'feishu', transport: 'personal' };
        }
        case 'discord': {
          if (discordIm.getStatus().kind !== 'connected' || discordIm.botContextId !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Discord bot is not connected or identity changed.' };
          }
          const ownerId = discordIm.getOwnerUserId().trim();
          let laneId: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Discord bot can only DM its configured owner.' };
            }
            laneId = ownerId;
          } else {
            laneId = params.threadId
              ? `g/${target.chatId}/${params.threadId}`
              : `g/${target.chatId}`;
          }
          const tools = discordIm.captureTools(undefined, assertCurrent);
          const chunks = chunkDiscordPlain(params.text);
          const messageIds: string[] = [];
          for (const chunk of chunks) {
            try {
              const sent = await tools.send(laneId, chunk);
              messageIds.push(sent.messageId);
            } catch (error) {
              if (messageIds.length > 0) {
                return {
                  ok: false,
                  errorCode: 'DELIVERY_UNKNOWN',
                  error: 'Discord message delivery was partially interrupted; check the channel before retrying.',
                };
              }
              throw error;
            }
          }
          assertCurrent();
          return {
            ok: true,
            deliveryState: 'sent',
            messageId: messageIds[0]!,
            ...(messageIds.length > 1 ? { messageIds } : {}),
            target_id: targetId,
            channel: 'discord',
            transport: 'personal',
          };
        }
        case 'wecom': {
          if (wecomIm.getStatus().kind !== 'connected' || wecomIm.getConfigState().botId?.trim() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeCom bot is not connected or identity changed.' };
          }
          const ownerId = wecomIm.getOwnerUserId().trim();
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeCom bot can only DM its configured owner.' };
            }
            lane = ownerId;
          } else {
            lane = encodeWecomGroupLane(target.chatId);
          }
          const sent = await wecomIm.sendMarkdownText(lane, params.text);
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'wecom', transport: 'personal' };
        }
        case 'dingtalk': {
          if (dingtalkIm.getStatus().kind !== 'connected' || dingtalkIm.getPublicState().appKey?.trim() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal DingTalk bot is not connected or identity changed.' };
          }
          const ownerId = dingtalkIm.getOwnerUserId().trim();
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal DingTalk bot can only DM its configured owner.' };
            }
            lane = ownerId;
          } else {
            lane = encodeDingTalkLaneUserId(target.chatId);
          }
          const sent = await dingtalkIm.sendText(lane, params.text);
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'dingtalk', transport: 'personal' };
        }
        case 'wechat': {
          if (wechatIm.getStatus().kind !== 'connected') {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeChat bot is not connected.' };
          }
          const recentPeer = (await wechatIm.getMostRecentPeerId())?.trim() || '';
          assertCurrent();
          if (target.kind !== 'dm' || !recentPeer || target.chatId !== recentPeer) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeChat bot can only DM the known active peer.' };
          }
          const sent = await wechatIm.sendText(target.chatId, params.text);
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'wechat', transport: 'personal' };
        }
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'SEND_FAILED',
        error: safeErrorMessage(error, `Failed to send ${target.channel} message.`),
      };
    }
  }

  async function sendPersonalFile(
    target: ParsedImTargetId,
    params: { bytes: Buffer; fileName: string; mimeType: string; caption?: string; threadId: string | null },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome> {
    const targetId = encodeImTargetId(target);
    try {
      switch (target.channel) {
        case 'telegram': {
          if (telegramIm.getStatus().kind !== 'connected' || telegramIm.botContextId !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Telegram bot is not connected or identity changed.' };
          }
          const ownerId = telegramIm.getOwnerUserId().trim();
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Telegram bot can only DM its configured owner.' };
            }
            if (params.threadId) {
              return { ok: false, errorCode: 'INVALID_ARGS', error: 'thread_id is only supported for Telegram group topics.' };
            }
            lane = ownerId;
          } else {
            if (!target.chatId.startsWith('-')) {
              return { ok: false, errorCode: 'INVALID_ARGS', error: 'Telegram group chat_id must start with "-".' };
            }
            lane = encodeTelegramLaneUserId(target.chatId, params.threadId);
          }
          const sent = await withTempFile(params.bytes, params.fileName, async (tempPath) => {
            if (isSendPhotoMime(params.mimeType) || params.caption) {
              return telegramIm.sendMedia(lane, {
                kind: isSendPhotoMime(params.mimeType) ? 'photo' : 'document',
                absPath: tempPath,
                ...(params.caption ? { caption: params.caption } : {}),
              });
            }
            const res = await telegramIm.sendFile(lane, tempPath, params.fileName);
            if (!res.ok) throw new Error(res.reason ?? 'SEND_FAIL');
            return { messageId: res.messageId ?? 'sent' };
          });
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'telegram', transport: 'personal' };
        }
        case 'feishu': {
          if (feishuIm.getStatus().kind !== 'connected' || feishuIm.getBotAppId() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Feishu bot is not connected or identity changed.' };
          }
          const ownerOpenId = feishuIm.getOwnerOpenId()?.trim() || '';
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerOpenId || target.chatId !== ownerOpenId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Feishu bot can only DM its configured owner.' };
            }
            lane = ownerOpenId;
          } else {
            if (!target.chatId.startsWith('oc_')) {
              return { ok: false, errorCode: 'INVALID_ARGS', error: 'Feishu group chat_id must start with "oc_".' };
            }
            lane = encodeFeishuLaneUserId(target.chatId, params.threadId);
          }
          const sent = await withTempFile(params.bytes, params.fileName, async (tempPath) => {
            const res = await feishuIm.sendFile(lane, tempPath, params.fileName);
            if (!res.ok) throw new Error(res.reason ?? 'SEND_FAIL');
            return res;
          });
          if (params.caption) {
            await feishuIm.sendMarkdownText(lane, params.caption).catch(() => undefined);
          }
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId ?? 'sent', target_id: targetId, channel: 'feishu', transport: 'personal' };
        }
        case 'discord': {
          if (discordIm.getStatus().kind !== 'connected' || discordIm.botContextId !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Discord bot is not connected or identity changed.' };
          }
          const ownerId = discordIm.getOwnerUserId().trim();
          let laneId: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Discord bot can only DM its configured owner.' };
            }
            laneId = ownerId;
          } else {
            laneId = params.threadId
              ? `g/${target.chatId}/${params.threadId}`
              : `g/${target.chatId}`;
          }
          const tools = discordIm.captureTools(undefined, assertCurrent);
          const sent = await tools.sendFile(laneId, params.bytes, params.fileName);
          if (params.caption) {
            await tools.send(laneId, params.caption.slice(0, 1900)).catch(() => undefined);
          }
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId, target_id: targetId, channel: 'discord', transport: 'personal' };
        }
        case 'wecom': {
          if (wecomIm.getStatus().kind !== 'connected' || wecomIm.getConfigState().botId?.trim() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeCom bot is not connected or identity changed.' };
          }
          const ownerId = wecomIm.getOwnerUserId().trim();
          let lane: string;
          if (target.kind === 'dm') {
            if (!ownerId || target.chatId !== ownerId) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeCom bot can only DM its configured owner.' };
            }
            lane = ownerId;
          } else {
            lane = encodeWecomGroupLane(target.chatId);
          }
          const sent = await withTempFile(params.bytes, params.fileName, async (tempPath) => {
            const res = await wecomIm.sendFile(lane, tempPath, params.fileName, { usePendingFrame: false });
            if (!res.ok) throw new Error(res.reason ?? 'SEND_FAIL');
            return res;
          });
          if (params.caption) {
            await wecomIm.sendMarkdownText(lane, params.caption).catch(() => undefined);
          }
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId ?? 'sent', target_id: targetId, channel: 'wecom', transport: 'personal' };
        }
        case 'dingtalk':
          return {
            ok: false,
            errorCode: 'UNSUPPORTED',
            error: 'Personal DingTalk bot currently supports text messages only.',
          };
        case 'wechat': {
          if (wechatIm.getStatus().kind !== 'connected') {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeChat bot is not connected.' };
          }
          const recentPeer = (await wechatIm.getMostRecentPeerId())?.trim() || '';
          assertCurrent();
          if (target.kind !== 'dm' || !recentPeer || target.chatId !== recentPeer) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeChat bot can only DM the known active peer.' };
          }
          const sent = await withTempFile(params.bytes, params.fileName, async (tempPath) => {
            const res = await wechatIm.sendFile(target.chatId, tempPath, params.fileName);
            if (!res.ok) throw new Error(res.reason ?? 'SEND_FAIL');
            return res;
          });
          if (params.caption) {
            await wechatIm.sendText(target.chatId, params.caption).catch(() => undefined);
          }
          assertCurrent();
          return { ok: true, deliveryState: 'sent', messageId: sent.messageId ?? 'sent', target_id: targetId, channel: 'wechat', transport: 'personal' };
        }
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'SEND_FAILED',
        error: safeErrorMessage(error, `Failed to send ${target.channel} file.`),
      };
    }
  }

  return {
    async listTargets(filter, assertCurrent): Promise<ImOutboundListResult> {
      const targets: ImOutboundTargetEntry[] = [];
      const channels: ImOutboundChannelStatus[] = [];
      const explicitFilter = Boolean(filter.channel || filter.transport);
      const refresh = filter.refresh === true;

      const jobs: Array<Promise<void>> = [];
      for (const ch of PERSONAL_CHANNELS) {
        if (!shouldInclude(ch, 'personal', filter)) continue;
        switch (ch) {
          case 'telegram':
            jobs.push(listPersonalTelegram(targets, channels, explicitFilter));
            break;
          case 'feishu':
            jobs.push(listPersonalFeishu(targets, channels, refresh, explicitFilter));
            break;
          case 'discord':
            jobs.push(listPersonalDiscord(targets, channels, assertCurrent, explicitFilter));
            break;
          case 'wecom':
            jobs.push(listPersonalWecom(targets, channels, explicitFilter));
            break;
          case 'dingtalk':
            jobs.push(listPersonalDingtalk(targets, channels, explicitFilter));
            break;
          case 'wechat':
            jobs.push(listPersonalWechat(targets, channels, explicitFilter));
            break;
        }
      }
      for (const provider of OFFICIAL_PROVIDERS) {
        if (!shouldInclude(provider, 'official', filter)) continue;
        jobs.push(listOfficialProvider(provider, targets, channels, filter, explicitFilter));
      }

      await Promise.all(jobs);
      assertCurrent();

      const filtered = targets.filter((entry) => matchesQuery(entry, filter.query));
      const slackBound = !filter.channel && getSlackToolBridge()?.availability().bound === true;
      return {
        targets: filtered,
        channels,
        ...(slackBound
          ? { note: 'Slack is also bound via cindy_slack; use cindy_slack tools for Slack channels and DMs.' }
          : {}),
      };
    },

    async sendMessage(target, params, assertCurrent): Promise<ImOutboundSendOutcome> {
      if (target.transport === 'official') {
        return sendOfficial(
          target,
          IM_OUTBOUND_TOOL_SEND_MESSAGE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            ...(params.threadId ? { threadId: params.threadId } : {}),
            text: params.text,
            idempotencyKey: params.idempotencyKey,
          },
          assertCurrent,
        );
      }
      return sendPersonalMessage(target, params, assertCurrent);
    },

    async sendFile(target, params, assertCurrent): Promise<ImOutboundSendOutcome> {
      if (target.transport === 'official') {
        return sendOfficial(
          target,
          IM_OUTBOUND_TOOL_SEND_FILE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            ...(params.threadId ? { threadId: params.threadId } : {}),
            fileName: params.fileName,
            mimeType: params.mimeType,
            dataBase64: params.bytes.toString('base64'),
            ...(params.caption ? { caption: params.caption } : {}),
            idempotencyKey: params.idempotencyKey,
          },
          assertCurrent,
        );
      }
      return sendPersonalFile(target, params, assertCurrent);
    },
  };
}
