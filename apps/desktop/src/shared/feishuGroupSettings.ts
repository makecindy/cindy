import type { FeishuGroupContext, FeishuGroupDecision } from '@cindy/slack-hook-protocol';

export type FeishuGroupReplyMode = 'origin' | 'thread';

export interface FeishuGroupSettings {
  requireMention: boolean;
  alwaysUseThread: boolean;
  overrides: Record<string, FeishuGroupReplyMode>;
}

export interface FeishuMentionedGroup {
  chatId: string;
  name: string;
}

export function feishuGroupListKey(appId: string, openId: string): string {
  return appId + ':' + openId;
}

export function isFeishuGroupChatId(chatId: unknown): chatId is string {
  return typeof chatId === 'string' && /^oc_[a-zA-Z0-9_-]{1,124}$/.test(chatId);
}

export const DEFAULT_FEISHU_GROUP_SETTINGS: FeishuGroupSettings = {
  requireMention: false, alwaysUseThread: false, overrides: {},
};

export function feishuGroupDecisionScope(settings: FeishuGroupSettings) {
  return {
    requireMention: settings.requireMention,
    allGroups: settings.alwaysUseThread,
    groupIds: Object.keys(settings.overrides),
  };
}

export function decideFeishuGroupMessage(
  settings: FeishuGroupSettings | undefined,
  context: FeishuGroupContext | undefined,
): FeishuGroupDecision {
  if (!settings || !context) return 'legacy';
  if (settings.requireMention && !context.mentioned) return 'ignore';
  if (context.chatMode === 'topic') return settings.alwaysUseThread ? 'thread' : 'legacy';
  return settings.overrides[context.chatId] ?? (settings.alwaysUseThread ? 'thread' : 'legacy');
}

export function parseFeishuGroupSettings(raw: unknown): FeishuGroupSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const { requireMention, alwaysUseThread, overrides } = raw as Partial<FeishuGroupSettings>;
  if (typeof requireMention !== 'boolean' || typeof alwaysUseThread !== 'boolean'
    || !overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return null;
  const entries = Object.entries(overrides);
  if (entries.length > 500 || entries.some(([chatId, mode]) => !isFeishuGroupChatId(chatId)
    || (mode !== 'origin' && mode !== 'thread'))) return null;
  return { requireMention, alwaysUseThread, overrides: Object.fromEntries(entries) };
}
