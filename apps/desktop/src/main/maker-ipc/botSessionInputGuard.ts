export interface BotSessionInputSnapshot {
  source: string;
  role: string | null;
  profileStatus: string | null;
}

export const BOT_INACTIVE_INPUT_MESSAGE = 'Bot 当前未启用，请先恢复 Bot 后再发送消息';

export function botSessionInputBlockReason(
  snapshot: BotSessionInputSnapshot | null,
): string | null {
  if (!snapshot || (snapshot.source !== 'bot' && snapshot.role !== 'collab')) return null;
  if (!snapshot.role || !snapshot.profileStatus) {
    return 'Bot 任务的归属信息不完整，无法继续发送消息';
  }
  if (snapshot.role === 'history') {
    return 'Bot 历史任务为只读，不能继续发送消息';
  }
  if (snapshot.profileStatus !== 'active') {
    return BOT_INACTIVE_INPUT_MESSAGE;
  }
  return null;
}

export { SHADOWED_COMPANION_INPUT_MESSAGE } from '../../shared/companionCloud.js';

export function isShadowedCompanionSession(
  link: { role?: string | null; botId?: string | null } | null | undefined,
  isShadowed: (botId: string) => boolean,
): boolean {
  return (link?.role === 'canonical' || link?.role === 'routine') && !!link.botId && isShadowed(link.botId);
}
