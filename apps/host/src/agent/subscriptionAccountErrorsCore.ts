import { createLogger } from '../../../desktop/src/main/logger.js';
import { isAccountServiceUnreachable } from '../../../desktop/src/main/subscription-accounts/accountServiceError.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { codexAccountErrorKeys, pluginLoginErrorKeys } from '../../../desktop/src/shared/subscriptionAccounts.js';

const log = createLogger('host-subscription-account-errors');
const KNOWN_SUBSCRIPTION_FAILURE_REASONS = new Set([
  ...pluginLoginErrorKeys.keys(), ...codexAccountErrorKeys.keys(),
  'login_cancelled', 'login_failed', 'login_in_progress', 'not_a_subscription',
  'codex_provider_managed_auth', 'account_mismatch', 'account_identity_unknown', 'account_signed_in_elsewhere',
  'timeout', 'local_unavailable', 'not_signed_in', 'token_not_permitted', 'token_unsupported',
  'Account is in use', 'Account not found', 'Too many subscription accounts',
  'Subscription accounts changed', 'Codex CLI unavailable',
  'target_remote_access_confirmation_required', 'remote_access_revoke_failed',
]);

export function throwSubscriptionAccountError(error: unknown, action: string, providerId: string, window = false): never {
  if (isIpcError(error)) throw error;
  const reason = error instanceof Error ? error.message : '';
  const unreachable = isAccountServiceUnreachable(error);
  if (reason !== 'login_cancelled') {
    log.warn('subscription account command failed', {
      action,
      providerId,
      reason: unreachable
        ? 'account_service_unreachable'
        : KNOWN_SUBSCRIPTION_FAILURE_REASONS.has(reason)
          ? reason
          : error instanceof Error ? error.name : typeof error,
    });
  }
  if (reason === 'Account not found' || reason === 'Unknown subscription provider') {
    throwIpcError('NOT_FOUND', 'Subscription account not found');
  }
  if (reason === 'target_remote_access_confirmation_required') {
    throwIpcError('PRECONDITION_FAILED', 'target_remote_access_confirmation_required');
  }
  if (unreachable) {
    throwIpcError(
      'SUBSCRIPTION_ACCOUNT_UNREACHABLE',
      'The account service could not be reached; the sign-in could not be confirmed',
    );
  }
  if (window && resolveSubscriptionPoolProvider(providerId)?.kind === 'openai') {
    if (codexAccountErrorKeys.has(reason)) throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', reason);
    if (reason === 'not_a_subscription') throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'codex_login_unconfirmed');
    if (reason === 'login_failed') throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'codex_login_failed');
  }
  if (reason === 'codex_provider_managed_auth') {
    throwIpcError('SUBSCRIPTION_CODEX_PROVIDER_AUTH', 'The active Codex provider does not expose a ChatGPT account');
  }
  if (reason === 'account_mismatch') {
    throwIpcError('SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH', 'Sign in again with the selected account');
  }
  if (reason === 'account_signed_in_elsewhere') {
    throwIpcError(
      'SUBSCRIPTION_ACCOUNT_SIGNED_IN_ELSEWHERE',
      'The CLI is still signed in as another account; sign it out before signing in again',
    );
  }
  if (reason === 'account_identity_unknown') {
    throwIpcError('SUBSCRIPTION_CLAUDE_IDENTITY_UNKNOWN', 'The selected Claude account identity could not be confirmed');
  }
  if (reason === 'not_signed_in') {
    throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_NEEDS_LOGIN', 'Sign in to the Claude account before creating its long-lived token');
  }
  if (reason === 'token_not_permitted') {
    throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_NOT_PERMITTED', 'The organization does not permit long-lived Claude tokens');
  }
  if (reason === 'token_unsupported') {
    throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_UNSUPPORTED', 'This account cannot use a long-lived Claude token here');
  }
  throwIpcError(
    reason === 'login_cancelled' ? 'SUBSCRIPTION_LOGIN_CANCELLED' : 'SUBSCRIPTION_ACCOUNT_FAILED',
    'Could not update the subscription account',
  );
}
