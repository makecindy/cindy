import type { RemoteAgentErrorInfo } from '@cindy/device-link';

const unavailableMessages = new Set([
  '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account cannot be used for this request',
  '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable',
  '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts',
  '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected',
]);

const loginMessages = new Set([
  '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login',
  '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The selected account changed',
]);

export function isKnownSubscriptionAccountError(info: Pick<RemoteAgentErrorInfo, 'code' | 'message'>): boolean {
  return info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED'
    || (info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' && unavailableMessages.has(info.message))
    || (info.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' && loginMessages.has(info.message));
}

export function isClaudeLiveAccountRejection(info: Pick<RemoteAgentErrorInfo, 'code' | 'message'>): boolean {
  return isKnownSubscriptionAccountError(info) || (info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'
    && info.message === '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] the assigned provider group member is paused or no longer available');
}

export function isRemovedClaudeSubscriptionStartupRejection(info: RemoteAgentErrorInfo): boolean {
  return info.name === 'AgentStartupStoppedError' && info.code === 'AGENT_ERROR'
    && info.message === 'Subscription account was removed';
}

export function isClaudeSubscriptionStartupRejection(info: RemoteAgentErrorInfo): boolean {
  return info.name === 'AgentNotAuthenticatedError'
    || (info.name === 'AgentStartupStoppedError' && isKnownSubscriptionAccountError(info))
    || isRemovedClaudeSubscriptionStartupRejection(info);
}
