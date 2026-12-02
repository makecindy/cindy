/**
 * Source boundary for the generic interaction resolver.
 *
 * Device-link intentionally reuses maker:resolve-interaction for permission,
 * ask, plan, pending issue, and pending file-grant decisions. Plugin setup's primary actions
 * and other Host-owned confirmations must remain local even when a remote controller guesses or
 * learned a pending request id. Plugin setup cancel only detaches the caller's
 * waiter and remains remotely available.
 */

import { isValidGhostGrantConfirmDecision } from '../cindy-brain/ghostGrantConfirmBridge.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function isPluginSetupInteractionDecision(
  decision: unknown,
): decision is Record<string, unknown> & { kind: 'plugin_setup' } {
  return (
    !!decision &&
    typeof decision === 'object' &&
    !Array.isArray(decision) &&
    (decision as Record<string, unknown>).kind === 'plugin_setup'
  );
}

export function assertResolveInteractionOrigin(
  decision: unknown,
  desktopOnlyConfirmationPending = false,
  issueConfirmationPending = false,
  ghostGrantConfirmationPending = false,
): void {
  if (!isDeviceLinkInvoke()) return;
  const kind =
    decision && typeof decision === 'object' && !Array.isArray(decision)
      ? (decision as Record<string, unknown>).kind
      : undefined;
  if (
    desktopOnlyConfirmationPending ||
    (kind === 'issue_confirm' && !issueConfirmationPending) ||
    (kind === 'ghost_grant_confirm' && !ghostGrantConfirmationPending) ||
    kind === 'rename_sessions_confirm'
  ) {
    throwIpcError(
      'PERMISSION_DENIED',
      'desktop-only confirmations must be completed on the controlled Desktop',
    );
  }
  if (ghostGrantConfirmationPending && !isValidGhostGrantConfirmDecision(decision)) {
    throwIpcError('INVALID_PARAMS', 'invalid ghost grant confirmation decision');
  }
  if (
    isPluginSetupInteractionDecision(decision) &&
    (decision as Record<string, unknown>).action !== 'cancel'
  ) {
    throwIpcError(
      'PERMISSION_DENIED',
      'plugin setup actions must be completed on the controlled Desktop',
    );
  }
  if (kind === 'ask_user_question') {
    const record = decision as Record<string, unknown>;
    const hasAttachments = Array.isArray(record.attachments) && record.attachments.length > 0;
    const hasCallerImages = record.images !== undefined;
    if (hasAttachments || hasCallerImages) {
      throwIpcError(
        'PERMISSION_DENIED',
        'question image attachments are only supported on the local Desktop',
      );
    }
  }
}
