import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { channelForceConfirmToolCall } from '../shared/channelToolPolicy';

export function createTelegramGuestTurnPermissionPolicy(taskId: string, isOwner?: boolean): TurnPermissionPolicy {
  return {
    origin: { kind: 'im', channel: 'telegram', taskId },
    autoReviewContext: { requesterAuthority: isOwner === true ? 'owner' : isOwner === false ? 'guest' : 'unknown', source: 'group' },
    confirmationSurface: 'channel',
    confirmationTimeoutMs: 30 * 60 * 1_000,
    forceConfirmToolCall: channelForceConfirmToolCall,
  };
}
