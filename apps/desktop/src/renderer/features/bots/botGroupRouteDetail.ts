import { createContext } from 'react';
import type { BotGroupDetail, BotGroupSummary } from '../../../shared/botGroupChat';

export const BotGroupRouteDetailContext = createContext<((group: BotGroupDetail | null) => void) | null>(null);

export function newerGroupSummary(summary: BotGroupSummary, detail: BotGroupSummary): boolean {
  if (summary.id !== detail.id) return false;
  if (summary.revision !== undefined && detail.revision !== undefined && summary.revision !== detail.revision) {
    return summary.revision > detail.revision;
  }
  return summary.updatedAt > detail.updatedAt;
}
