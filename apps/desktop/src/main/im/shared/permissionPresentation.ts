import { imText } from './imText';
import type { InteractionDecision } from '@cindy/maker-core';
import type { InteractiveCardSpec } from '@cindy/im';
import {
  isExpiredPermissionDecision,
  type SharedPermission,
} from '../../maker-ipc/sharedPermission';
import { isPluginInstallAlwaysAllowForge } from '@cindy/maker-shared/interaction';
import { forgetSharedPending, registerPendingExternal } from './pendingInteractions';
import {
  isAlwaysAllowPermissionDecision,
  type SessionPermissionRequest,
} from './interactionCardModel';

export function interactionChoiceReceivedText(): string {
  return imText('imBot.text.shared.permission.choiceReceived');
}

export function permissionExpiredText(): string {
  return imText('imBot.text.shared.permission.expired');
}

export function permissionOutcomeText(decision: InteractionDecision, toolName?: string): string {
  const status =
    decision.kind === 'permission' && decision.behavior === 'allow'
      ? isPluginInstallAlwaysAllowForge(decision.permissionUpdates)
        ? imText('imBot.text.shared.permission.allowedAlways')
        : isAlwaysAllowPermissionDecision(decision)
          ? imText('imBot.text.shared.permission.allowedSession')
          : imText('imBot.text.shared.permission.allowedOnce')
      : isExpiredPermissionDecision(decision)
        ? permissionExpiredText()
        : imText('imBot.text.shared.permission.denied');
  return toolName ? imText('imBot.text.shared.permission.outcomeWithTool', { status, tool: toolName }) : status;
}

export function presentSharedPermissionCard(args: {
  requestId: string;
  permissionRequest: SessionPermissionRequest;
  owner: symbol;
  permission: SharedPermission;
  send(): Promise<{ messageId: string }>;
  resolved(decision: InteractionDecision): InteractiveCardSpec;
  update(messageId: string, spec: InteractiveCardSpec): Promise<void>;
  onError(error: unknown): void;
}): Promise<InteractionDecision> {
  const { permission, requestId } = args;
  if (permission.decision) return permission.result;
  registerPendingExternal(
    requestId,
    'permission',
    '',
    permission.decide,
    () => {
      permission.settle({ kind: 'permission', behavior: 'deny', reason: 'session_disposed' });
    },
    { owner: args.owner, permissionRequest: args.permissionRequest, sharedPermission: permission },
  );
  void permission.result.then(() => forgetSharedPending(requestId, permission));
  void (async () => {
    const { messageId } = await args.send();
    const decision = await permission.result;
    await args.update(messageId, args.resolved(decision));
  })().catch(args.onError);
  return permission.result;
}
