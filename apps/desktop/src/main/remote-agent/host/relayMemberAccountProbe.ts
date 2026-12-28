import { hasSamePoolReplacement } from '../../subscription-accounts/sessionAccountReplacement.js';
import {
  parseSubscriptionSessionAccountView,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionProvider,
} from '../../../shared/subscriptionAccounts.js';
import type { remoteBackgroundInvoke } from '../../device-link/index.js';
import type { RemoteAgentGroupRelayDeps } from './runHost.js';
import { hostSessionIdFor } from './sessionIdentity.js';

const CREATED_ANTHROPIC_POOL = /^anthropic-sub-[a-f0-9]{8}$/;
const CREATED_OPENAI_POOL = /^openai-sub-[a-f0-9]{8}$/;

export function subscriptionProviderForMember(
  providerId: string,
  kind?: Parameters<NonNullable<RemoteAgentGroupRelayDeps['canSwitchMemberAccount']>>[0]['kind'],
): SubscriptionProvider | null {
  if (providerId === 'anthropic' || CREATED_ANTHROPIC_POOL.test(providerId)) return 'anthropic';
  if (providerId === 'openai' || CREATED_OPENAI_POOL.test(providerId)) return 'openai';
  if (kind === 'claude-code') return 'anthropic';
  if (kind === 'codex') return 'openai';
  return null;
}

export async function canSwitchRelayMemberAccount(
  self: string | null | undefined,
  invoke: typeof remoteBackgroundInvoke,
  { member, relay, sessionId, model, kind }: Parameters<NonNullable<RemoteAgentGroupRelayDeps['canSwitchMemberAccount']>>[0],
): Promise<boolean> {
  if (!self || !member.sameAccount) return false;
  const providerId = subscriptionProviderForMember(member.providerId, kind);
  if (!providerId) return false;
  const reply = await invoke(member.agentDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
    action: 'session', providerId, routeProviderId: member.providerId,
    sessionId: hostSessionIdFor(`${self}\0relay:${relay}`, sessionId), model,
  }]);
  const view = reply.ok ? parseSubscriptionSessionAccountView(reply.result, providerId) : null;
  return hasSamePoolReplacement(view, member.providerId);
}
