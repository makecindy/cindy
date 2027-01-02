import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';

export function createTelegramGuestTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
): TurnPermissionPolicy | undefined {
  return resolveImBotTurnPermissionPolicy({
    channel: 'telegram',
    isOwner,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'telegram', taskId },
  });
}
