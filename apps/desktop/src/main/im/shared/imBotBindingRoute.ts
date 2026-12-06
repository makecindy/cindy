/**
 * main/im/shared/imBotBindingRoute.ts
 * ---------------------------------------------------------------------------
 * 连接交给伙伴后的路由契约(纯函数 + 注入接口, 不 import 数据库 / Electron)。
 *
 * turnRunner 在「找任务」这一步多做一次归属解析: 连接已交给伙伴 → 本人私聊走
 * 伙伴主任务, 群 / 话题 / 获准的陌生人私聊走伙伴的 `channel` 专线; 未交出 → 原逻辑;
 * 伙伴解析失败 → 拒绝并回「伙伴暂时不可用」, 不回落渠道自己的路由。真实实现见 imBotBindingRuntime.ts(由 orchestrator 注入),
 * 单测直接注入替身。
 */

import type { ImCompanionLane } from './types';

export type ImCompanionSessionTarget =
  | { kind: 'canonical' }
  | { kind: 'channel'; routeKey: string; title: string };

export type ImCompanionSessionResult =
  | { ok: true; sessionId: string; created: boolean }
  | { ok: false; errorCode: string; message: string };

export interface ImCompanionRouteDeps {
  /** 连接(本渠道 + botContextId)已交给的伙伴 id; 未交出返回 null。同步、可在热路径调用。 */
  readBinding(botContextId: string, chatId?: string): string | null;
  /**
   * 解析伙伴的落点任务。create=false 只查已有的(不建行、不恢复主任务), 查不到返回 null;
   * create=true 时确保存在(主任务走伙伴主任务恢复入口, 专线幂等创建)。
   */
  resolveSession(input: {
    botId: string;
    target: ImCompanionSessionTarget;
    create: boolean;
  }): Promise<ImCompanionSessionResult | null>;
  /** 归档一条专线(群里 `/new`), 返回被归档的任务 id。 */
  archiveLane(routeKey: string, botId?: string): Promise<string[]>;
  /**
   * 发送前守卫(伙伴暂停 / 归档 → 返回原因, 不发送; 否则对齐模型链、刷新能力纪元)。
   * 必须在拿 send 锁之前调用。
   */
  prepareSend?(sessionId: string, signal?: AbortSignal): Promise<string | null>;
}

/** 一条连接下所有专线共用的 route key 前缀(整条连接收回 / 改绑时按它归档)。 */
export function companionConnectionRouteKeyPrefix(channel: string, botContextId: string): string {
  return `im:${channel}:${botContextId}:`;
}

/**
 * 专线 route key:
 *   群   `im:<channel>:<botContextId>:g:<chatId>`
 *   话题 `im:<channel>:<botContextId>:g:<chatId>:t:<threadId>`
 *   私聊 `im:<channel>:<botContextId>:dm:<userId>`(获准的非本人)
 */
export function companionLaneRouteKey(
  channel: string,
  botContextId: string,
  lane: Exclude<ImCompanionLane, { kind: 'owner-dm' }>,
): string {
  const prefix = companionConnectionRouteKeyPrefix(channel, botContextId);
  if (lane.kind === 'direct-topic') return prefix + 'p:' + lane.userId + ':' + lane.scopeKey;
  if (lane.kind === 'guest-dm') return `${prefix}dm:${lane.userId}`;
  return lane.threadId ? `${prefix}g:${lane.chatId}:t:${lane.threadId}` : `${prefix}g:${lane.chatId}`;
}

/** Only persisted Feishu lanes; private topics additionally require the current owner. Never infer a main DM. */
export function feishuLaneFromRoute(botContextId: string, routeKey: string, ownerUserId?: string): string | undefined {
  const prefix = companionConnectionRouteKeyPrefix('feishu', botContextId);
  if (!routeKey.startsWith(prefix)) return undefined;
  const privateTopic = /^p:(ou_[A-Za-z0-9_-]+):(feishu-topic:om_[A-Za-z0-9_-]+:omt_[A-Za-z0-9_-]+:oc_[A-Za-z0-9_-]+)$/.exec(routeKey.slice(prefix.length));
  if (privateTopic) return privateTopic[1] === ownerUserId ? privateTopic[2] : undefined;
  const match = /^g:([A-Za-z0-9_-]+)(?::t:([A-Za-z0-9_-]+))?$/.exec(routeKey.slice(prefix.length));
  return match ? 'g/' + match[1] + (match[2] ? '/' + match[2] : '') : undefined;
}

type ParsedLane = { kind: 'guest-dm' | 'group' | 'topic'; chatId: string; threadId: string | null };

/** 拆专线 route key 的尾段(`g:<chatId>[:t:<threadId>]` / `dm:<userId>`); 认不出返回 null。 */
export function parseLaneRouteKey(prefix: string, routeKey: string | null): ParsedLane | null {
  if (!routeKey || !routeKey.startsWith(prefix)) return null;
  const rest = routeKey.slice(prefix.length);
  if (rest.startsWith('dm:')) {
    const userId = rest.slice(3);
    return userId ? { kind: 'guest-dm', chatId: userId, threadId: null } : null;
  }
  if (!rest.startsWith('g:')) return null;
  const group = rest.slice(2);
  const marker = group.indexOf(':t:');
  if (marker < 0) return group ? { kind: 'group', chatId: group, threadId: null } : null;
  const chatId = group.slice(0, marker);
  const threadId = group.slice(marker + 3);
  if (!chatId) return null;
  return threadId ? { kind: 'topic', chatId, threadId } : { kind: 'group', chatId, threadId: null };
}
