import { createContext } from 'react';
import type { BotGroupSummary } from '../../../shared/botGroupChat';

export interface BotGroupRouteDetail {
  group: BotGroupSummary;
  confirmed: boolean;
}

export const BotGroupRouteDetailContext = createContext<((detail: BotGroupRouteDetail | null) => void) | null>(null);

export function withBotGroupMembership<T extends BotGroupSummary>(group: T, source: BotGroupSummary): T {
  return { ...group, members: source.members, archived: source.archived, dissolvedAt: source.dissolvedAt,
    selfActorId: source.selfActorId, canInvite: source.canInvite, allowMemberInvites: source.allowMemberInvites };
}

export function newerGroupSummary(summary: BotGroupSummary, detail: BotGroupSummary): boolean {
  if (summary.id !== detail.id) return false;
  if (summary.revision !== undefined && detail.revision !== undefined && summary.revision !== detail.revision) {
    return summary.revision > detail.revision;
  }
  return summary.updatedAt > detail.updatedAt;
}
