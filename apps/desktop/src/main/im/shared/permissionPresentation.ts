import { imText } from './imText.desktop';
import type { InteractionDecision } from '@cindy/maker-core';
import type { InteractiveCardSpec } from '@cindy/im';
import {
  isExpiredPermissionDecision,
  type SharedPermission,
} from '../../maker-ipc/sharedPermission';
import { hasSessionPermissionUpdates } from '@cindy/maker-core';
import { forgetSharedPending, registerPendingExternal } from './pendingInteractions';
import type { SessionPermissionRequest } from './interactionCardModel';

/** Receipt only: the Host may hold the choice until the task resumes. */
export function interactionChoiceReceivedText(): string {
  return imText('imBot.text.shared.permission.choiceReceived');
}

/** Expired confirmation status line, shared by rich cards and text channels. */
export function permissionExpiredText(): string {
  return imText('imBot.text.shared.permission.expired');
}

/** Text-only channels and Hook share the same final permission wording. */
export function permissionOutcomeText(decision: InteractionDecision, toolName?: string): string {
  const status =
    decision.kind === 'permission' && decision.behavior === 'allow'
      ? hasSessionPermissionUpdates(decision)
        ? imText('imBot.text.shared.permission.allowedSession')
        : imText('imBot.text.shared.permission.allowedOnce')
      : isExpiredPermissionDecision(decision)
        ? permissionExpiredText()
        : imText('imBot.text.shared.permission.denied');
  return toolName ? imText('imBot.text.shared.permission.outcomeWithTool', { status, tool: toolName }) : status;
}

/** Register before network IO; a Desktop decision may arrive while send is in flight. */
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
  // Sending and updating are presentation only: neither delays execution nor
  // rejects a permission that can still be answered in Cindy.
  void (async () => {
    const { messageId } = await args.send();
    const decision = await permission.result;
    await args.update(messageId, args.resolved(decision));
  })().catch(args.onError);
  return permission.result;
}
