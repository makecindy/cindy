import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  resolveImBotTurnPermissionPolicy,
  resolveLegacyOwnerCompatTurnPermissionPolicy,
} from '../../policy/executionPolicyBridgeCore.js';

export function createDiscordChannelTurnPermissionPolicy(taskId: string, isOwner?: boolean): TurnPermissionPolicy {
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'discord',
    isOwner,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'discord', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'discord', taskId },
      source: 'group',
      scope: 'destructive',
    })
  );
}
