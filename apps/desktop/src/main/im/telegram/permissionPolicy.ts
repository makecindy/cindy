import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  resolveImBotTurnPermissionPolicy,
  resolveLegacyOwnerCompatTurnPermissionPolicy,
} from '../../policy/executionPolicyBridgeCore.js';

export function createTelegramGuestTurnPermissionPolicy(taskId: string, isOwner?: boolean): TurnPermissionPolicy {
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'telegram',
    isOwner,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'telegram', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'telegram', taskId },
      source: 'group',
      scope: 'destructive',
    })
  );
}
