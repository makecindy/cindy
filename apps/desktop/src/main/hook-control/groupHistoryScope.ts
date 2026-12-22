import { groupLaneOf } from './groupWindow.js';
import type { GroupHistoryAccessScope } from '../im/shared/groupHistoryAccess.js';

export function groupHistoryAccessForExternalKey(
  externalKey: string,
): GroupHistoryAccessScope | undefined {
  const lane = groupLaneOf(externalKey);
  if (!lane) return undefined;
  const provider = `telegram:${lane.principalId}`;
  return {
    access: 'lane',
    provider,
    lane: { provider, chatId: lane.chatId, threadId: lane.threadId },
  };
}
