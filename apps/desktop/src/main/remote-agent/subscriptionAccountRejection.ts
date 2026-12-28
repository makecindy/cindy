import type { RemoteAgentErrorInfo } from '@cindy/device-link';

const pausedAccountMessage = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts';
const disconnectedAccountMessage = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected';
const blockedMemberMessage = 'the assigned provider group member is paused or no longer available';

const unavailableMessages = new Set([
  '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account cannot be used for this request',
  '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable',
  pausedAccountMessage,
  disconnectedAccountMessage,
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

export function isRemovedSubscriptionStartupRejection(info: RemoteAgentErrorInfo): boolean {
  return info.name === 'AgentStartupStoppedError' && info.code === 'AGENT_ERROR'
    && info.message === 'Subscription account was removed';
}

export const isRemovedClaudeSubscriptionStartupRejection = isRemovedSubscriptionStartupRejection;

export function isClaudeSubscriptionStartupRejection(info: RemoteAgentErrorInfo): boolean {
  return info.name === 'AgentNotAuthenticatedError'
    || (info.name === 'AgentStartupStoppedError' && isKnownSubscriptionAccountError(info))
    || isRemovedSubscriptionStartupRejection(info);
}

export function isSubscriptionStartupRejection(kind: string, info: RemoteAgentErrorInfo): boolean {
  if (kind === 'claude-code') return isClaudeSubscriptionStartupRejection(info);
  return info.name === 'AgentStartupStoppedError' && (
    info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED'
    || info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'
    || isRemovedSubscriptionStartupRejection(info)
  );
}

export function claudeSubscriptionUnavailableReason(info: RemoteAgentErrorInfo) {
  if (info.name === 'ProviderGroupMemberBlockedError' || info.message === blockedMemberMessage
    || info.message === `[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] ${blockedMemberMessage}`) return 'member-unavailable';
  if (isRemovedClaudeSubscriptionStartupRejection(info)
    || (info.name === 'AgentNotAuthenticatedError' && info.message === 'Subscription account was removed')
    || info.message === disconnectedAccountMessage) return 'removed';
  if (info.message === pausedAccountMessage) return 'paused';
  if (info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE') return 'account-unavailable';
  return undefined;
}
