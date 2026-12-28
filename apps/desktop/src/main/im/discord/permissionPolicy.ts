import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';

export function createDiscordChannelTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
): TurnPermissionPolicy | undefined {
  return resolveImBotTurnPermissionPolicy({
    channel: 'discord',
    isOwner,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'discord', taskId },
  });
}
