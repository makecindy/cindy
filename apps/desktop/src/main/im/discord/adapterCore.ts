/**
 * main/im/discord/adapterCore.ts
 * ---------------------------------------------------------------------------
 * Discord 渠道的 ImChannelAdapter — 私聊 + 服务器频道 lane 双形态, 不启用 threadScoped:
 *   - 私聊: userId = Discord 数字 user id, 每 (bot, owner) 一个长期会话(既有路由不变);
 *   - 服务器频道 / thread: userId = lane id `g/{guild}/{channel}[/{thread}]`(见 @cindy/im
 *     discord/lane.ts), 每个 lane 一个独立会话与独立托管目录, 频道共享上下文、thread 独立。
 *     个人 bot 只认绑定用户，伙伴连接可显式允许成员；公共频道不接入本机桌面任务。
 */

import { decodeDiscordLaneUserId, type DiscordIM } from '@cindy/im';

import type { ImChannelAdapter, ImOrchestratorConfig, ImUiTextPack } from '../shared/types';
import type { GroupHistoryAccessScope } from '../shared/groupHistoryAccess';
import { receivedHistoryScope } from '../shared/receivedImageHistory';
import { createDiscordChannelTurnPermissionPolicy } from './permissionPolicy';
import { createDiscordContext } from './context';
import { imChannelNoteSourceFromEvent } from '../shared/channelNote';

/** 目录名 / 会话 id 里不放 lane 的 `/`。 */
function pathSafe(value: string): string {
  return value.replace(/\//g, '-');
}

/** 私聊和各频道 lane 的托管目录并列。 */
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
  /** 伙伴自有连接：本人私聊进伙伴主任务，频道 / thread 进各自群专线。 */
  /** 交给哪位伙伴: 固定 id(伙伴自有连接), 或每次现读(设置页那份个人机器人的「谁来回复」)。 */
  companionBotId?: string | (() => string | null);
  connectionKey?: string;
}

export function buildDiscordAdapterCore(
  discordIm: DiscordIM,
  config: ImOrchestratorConfig,
  ports: DiscordAdapterPorts,
  options: DiscordAdapterOptions = {},
): ImChannelAdapter {
  // 交给伙伴与否按每条消息现读: 设置页那份个人机器人可以随时在「谁来回复」里切换。
  const isCompanion = (): boolean => Boolean(
    typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId,
  );
  // 完全访问是用户对这条任务的明确授权: 只有用户触发的轮次取缔逐轮确认策略,
  // 对象身份记录这批 policy(WeakSet 不延长排队 policy 的生命周期)。
  const ownerTurnPolicies = new WeakSet<object>();
  const prepareContext = createDiscordContext(discordIm, options.connectionKey, ports.supportsChannelTools);
  return {
    channel: 'discord',
    im: discordIm,
    getBotContextId: () => discordIm.botContextId,
    output: { kind: 'rich-card', im: discordIm, commitFinal: async result => {
      const receipt = await discordIm.commitFinalText(result.inputMessageId, result.userId, result.text, result.progressMessageId);
      if (receipt.state !== 'delivered') return;
      // Text is durable; media keeps the existing best-effort lifecycle (no persistent pin).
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
      // 频道 lane 的正式标题: 服务器 #频道 [› thread]; 连接缓存里没有就保持默认标题。
      resolveSessionTitle: async (userId) => {
        const name = discordIm.describeLane(userId);
        return name ? `Discord · ${name}` : null;
      },
      skipOneshotTitleFor: (userId) => decodeDiscordLaneUserId(userId) !== null,
      generatedTitlePrefix: 'Discord · ',
      // Discord personal DMs use Cindy-managed working directories just like
      // Feishu/Telegram DMs. Keep them in the global "dialogue" bucket instead
      // of making `discord-{appId}` look like a user project.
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
      if (!ports.supportsChannelTools) return undefined;
      const requesterIsOwner = event.speaker ? event.speaker.isOwner : event.senderId === discordIm.getOwnerUserId();
      const origin = discordIm.captureTools(event.senderId, event.assertCurrent, requesterIsOwner);
      return {
        channel: 'discord', im: discordIm, botId: event.contextId,
        laneUserId: event.senderId, chatId: event.chatId ?? event.senderId,
        chatKind: decodeDiscordLaneUserId(event.senderId) ? 'group' : 'direct', requesterIsOwner,
        triggerMessageId: event.messageId.split('|').at(-1) ?? '', companion: isCompanion(),
        assertCurrent: origin.assertCurrent,
      };
    },
    // 伙伴自有连接: 只有填进去的用户能私聊(传输层丢弃其他人), 本人私聊进伙伴主任务;
    // 仍按 id 判一次, 不靠「传输层一定挡住」。
    // 频道 / thread 进入 group 专线，不能落到本人私聊主任务。
    companionLane: (userId) => {
      const lane = decodeDiscordLaneUserId(userId);
      if (lane) return { kind: 'group', chatId: lane.channelId, threadId: lane.threadId };
      const owner = discordIm.getOwnerUserId();
      return owner && userId === owner ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },
    // 公共频道不接入本机桌面任务 / 项目(/ctr /session /project 及其卡片)。
    blocksLocalTaskAccess: (userId) => decodeDiscordLaneUserId(userId) !== null,
    // 频道轮次: 破坏性 / 不透明写走确认, 卡片点击只认绑定用户(传输层已校验点击人)。
    // 伙伴自有连接(2026-10-16 裁决, 与 Telegram / 钉钉伙伴同口径): 伙伴设置里的权限档是唯一开关,
    // 用户触发的轮次不另挂策略, 成员 / 外部用户触发的轮次只在破坏性动作上要用户确认。
    turnPermissionPolicyFor: (event) => {
      if (!event.speaker || !decodeDiscordLaneUserId(event.senderId)) return undefined;
      if (isCompanion()) {
        return event.speaker.isOwner ? undefined : createDiscordChannelTurnPermissionPolicy(event.messageId, false);
      }
      const policy = createDiscordChannelTurnPermissionPolicy(event.messageId, event.speaker.isOwner);
      if (event.speaker.isOwner) ownerTurnPolicies.add(policy);
      return policy;
    },
    // 个人 bot: 只有本人轮次的策略在完全访问下可取缔; 伙伴: 完全访问是用户对伙伴的明确授权,
    // 三种 Agent 都无法兑现逐轮策略, 成员轮次同样取缔而不是拒跑(要成员动手前先确认, 把伙伴设成 Auto 或 Ask)。
    turnPolicyOptionalForMode: (mode, policy) =>
      mode === 'bypassPermissions' && (isCompanion() || ownerTurnPolicies.has(policy)),
    // 频道只给本 lane 的收图历史(access: 'lane'), 绝不给跨 lane / 私聊检索; 私聊走共享兜底。
    groupHistoryAccessFor: (event): GroupHistoryAccessScope | undefined => {
      const lane = decodeDiscordLaneUserId(event.senderId);
      return lane ? receivedHistoryScope('discord', event.contextId, lane.channelId, lane.threadId) : undefined;
    },
    // 频道里多人场景由发言人行写明谁在说话(含用户标记); 私聊保持原样。
    prepareAgentTurnText: async (event) => {
      if (!event.speaker || !decodeDiscordLaneUserId(event.senderId)) return null;
      return prepareContext(event);
    },
  };
}
