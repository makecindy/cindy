import { extractIpcError } from '@/utils/ipcError';
import { pluginLoginErrorKeys } from '../../../shared/subscriptionAccounts';

export function subscriptionAccountErrorKey(error: unknown): string | null {
  const ipc = extractIpcError(error);
  switch (ipc?.code) {
    case 'SUBSCRIPTION_ACCOUNT_FAILED': {
      const detail = ipc.message.replace(/^\[SUBSCRIPTION_ACCOUNT_FAILED\] /, '');
      if (detail === 'codex_binary_missing') return 'settings.connections.codex.toast.binaryMissing';
      if (detail === 'codex_login_unconfirmed') return 'subscriptionAccounts.codexLoginUnconfirmed';
      if (detail === 'codex_login_failed') return 'settings.connections.codex.toast.loginFailed';
      if (detail === 'plugin_login_failed') return 'subscriptionAccounts.pluginLoginFailed';
      if (detail === 'plugin_login_unconfirmed') return 'subscriptionAccounts.pluginLoginUnconfirmed';
      return pluginLoginErrorKeys.get(detail) ?? 'subscriptionAccounts.failed';
    }
    case 'PRECONDITION_FAILED':
      return ipc.message === 'target_remote_access_confirmation_required'
        ? 'subscriptionAccounts.placement.remoteExposureRequired'
        : 'subscriptionAccounts.failed';
    case 'SUBSCRIPTION_LOGIN_CANCELLED': return null;
    case 'UNSUPPORTED_CAPABILITY': return 'subscriptionAccounts.managementUnavailable';
    case 'NOT_FOUND': return 'subscriptionAccounts.boundUnavailable';
    case 'SUBSCRIPTION_ACCOUNT_UNREACHABLE': return 'subscriptionAccounts.unreachable';
    case 'SUBSCRIPTION_CODEX_PROVIDER_AUTH': return 'subscriptionAccounts.providerManagedAuth';
    case 'SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH': return 'subscriptionAccounts.loginIdentityMismatch';
    case 'SUBSCRIPTION_ACCOUNT_SIGNED_IN_ELSEWHERE': return 'subscriptionAccounts.loginSignedInElsewhere';
    case 'SUBSCRIPTION_CLAUDE_IDENTITY_UNKNOWN': return 'subscriptionAccounts.loginIdentityUnknown';
    case 'SUBSCRIPTION_CLAUDE_TOKEN_NEEDS_LOGIN': return 'subscriptionAccounts.longLivedToken.needsLogin';
    case 'SUBSCRIPTION_CLAUDE_TOKEN_NOT_PERMITTED': return 'subscriptionAccounts.longLivedToken.notPermitted';
    case 'SUBSCRIPTION_CLAUDE_TOKEN_UNSUPPORTED': return 'subscriptionAccounts.longLivedToken.unsupported';
    default: return 'subscriptionAccounts.failed';
  }
}
