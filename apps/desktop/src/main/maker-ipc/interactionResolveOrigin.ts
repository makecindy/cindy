import { isScopedPeer } from '@cindy/device-link';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import {
  hasProviderShareCredentialTrustShare,
  isProviderShareCredentialTrustShare,
} from '../../shared/providerShareCredentialConsent.js';
import { isValidGhostGrantConfirmDecision } from '../cindy-brain/ghostGrantConfirmBridge.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import {
  hasPluginInstallAlwaysAllowForge,
  isPluginInstallAlwaysAllowForge,
  normalizeAndStampAskUserDecision,
} from '@cindy/maker-shared/interaction';
import type { PlanDecisionSource } from './sessionExecutionActions.js';
import { runRegisteredSharedProviderTrustAction } from '../remote-agent/controller/sharedProviderTrustActions.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function attributeSubmittedCard(decision: InteractionDecision, trustedRenderer: () => boolean): {
  decision: InteractionDecision; planSource?: PlanDecisionSource;
} {
  if (decision?.kind !== 'ask_user_question' && decision?.kind !== 'plan_review') return { decision };
  const context = getDeviceLinkInvokeContext();
  const sharedTaskAuthor = context?.sharedTask?.author;
  const isVerifiedOwner = !context && trustedRenderer();
  if (decision.kind === 'plan_review') return { decision, planSource: sharedTaskAuthor ? 'shared_member' : isVerifiedOwner ? 'user' : 'unverified' };
  return { decision: normalizeAndStampAskUserDecision(decision, { sharedTaskAuthor, isVerifiedOwner }) };
}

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

export function isSharedProviderTrustDecision(decision: unknown): boolean {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return false;
  const record = decision as Record<string, unknown>;
  return record.kind === 'permission'
    && record.behavior === 'allow'
    && isProviderShareCredentialTrustShare(record.permissionUpdates);
}

export async function completeSharedProviderTrustDecision(input: {
  requestId: string;
  decision: unknown;
  sharedTask: boolean;
  assertTrustedLocalRenderer: () => void;
  getPending: () => { sessionId: string; request: InteractionRequest } | undefined;
  isExecutionPaused: (sessionId: string) => boolean;
}): Promise<boolean> {
  if (!isSharedProviderTrustDecision(input.decision)) return true;
  if (input.sharedTask) {
    throwIpcError('PERMISSION_DENIED', 'shared task guests cannot trust shared providers');
  }
  const deviceLinkContext = getDeviceLinkInvokeContext();
  if (deviceLinkContext && isScopedPeer(deviceLinkContext.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', 'scoped peers cannot trust shared providers');
  }
  if (!isDeviceLinkInvoke()) {
    input.assertTrustedLocalRenderer();
  }
  const pending = input.getPending();
  if (
    pending?.request.kind !== 'permission' ||
    pending.request.metadata?.hostOwnedConfirmation !== 'shared_provider_credential' ||
    !hasProviderShareCredentialTrustShare(pending.request.suggestions)
  ) {
    throwIpcError('INVALID_PARAMS', 'trust share action is not available for this request');
  }
  if (input.isExecutionPaused(pending.sessionId)) return false;
  const trustAttempt = runRegisteredSharedProviderTrustAction(input.requestId);
  if (!trustAttempt) {
    throwIpcError('INVALID_PARAMS', 'trust share action is not available for this request');
  }
  await trustAttempt;
  if (input.getPending() !== pending || input.isExecutionPaused(pending.sessionId)) {
    return false;
  }
  return true;
}

export function isPluginInstallAlwaysAllowDecision(decision: unknown): boolean {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return false;
  const record = decision as Record<string, unknown>;
  return record.kind === 'permission'
    && record.behavior === 'allow'
    && isPluginInstallAlwaysAllowForge(record.permissionUpdates);
}

export function assertPluginInstallAlwaysAllowDecisionOrigin(input: {
  decision: unknown;
  sharedTask: boolean;
  assertTrustedLocalRenderer: () => void;
  getPending: () => { sessionId: string; request: InteractionRequest } | undefined;
}): void {
  if (!isPluginInstallAlwaysAllowDecision(input.decision)) return;
  if (input.sharedTask) {
    throwIpcError('PERMISSION_DENIED', 'shared task guests cannot enable always-allow plugin install');
  }
  const deviceLinkContext = getDeviceLinkInvokeContext();
  if (deviceLinkContext && isScopedPeer(deviceLinkContext.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', 'scoped peers cannot enable always-allow plugin install');
  }
  if (!isDeviceLinkInvoke()) {
    input.assertTrustedLocalRenderer();
  }
  const pending = input.getPending();
  if (
    pending?.request.kind !== 'permission' ||
    pending.request.metadata?.hostOwnedConfirmation !== 'plugin_install' ||
    !hasPluginInstallAlwaysAllowForge(pending.request.suggestions)
  ) {
    throwIpcError('INVALID_PARAMS', 'always-allow plugin install is not available for this request');
  }
}
