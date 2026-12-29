import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';

export function createWecomGuestTurnPermissionPolicy(taskId: string): TurnPermissionPolicy {
  return resolveImBotTurnPermissionPolicy({
    channel: 'wecom',
    isOwner: false,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'wecom', taskId },
  })!;
}
