import type { ImBotAdapterChannel } from '@cindy/maker-shared/execution-policy';
import { evaluateImBotTurn } from '../../../policy/executionPolicyBridgeCore.js';
import type { ImChannelAdapter } from '../types.js';

export function guestPolicySkipped(
  adapter: Pick<ImChannelAdapter, 'isCompanionBot'>,
  channel: ImBotAdapterChannel,
  taskPermissionMode: string,
): boolean {
  return !evaluateImBotTurn({
    channel,
    isOwner: false,
    chatKind: 'group',
    companion: adapter.isCompanionBot?.() === true,
    taskPermissionMode,
  }).attachTurnPolicy;
}
