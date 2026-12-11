import { parseSubscriptionSessionAccountView, SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../shared/subscriptionAccounts.js';
import type { remoteBackgroundInvoke } from '../../device-link/index.js';
import type { RemoteAgentGroupRelayDeps } from './runHost.js';
import { hostSessionIdFor } from './sessionIdentity.js';

export async function canSwitchRelayMemberAccount(
  self: string | null | undefined,
  invoke: typeof remoteBackgroundInvoke,
  { member, relay, sessionId, model }: Parameters<NonNullable<RemoteAgentGroupRelayDeps['canSwitchMemberAccount']>>[0],
): Promise<boolean> {
  if (!self || !member.sameAccount) return false;
  const reply = await invoke(member.agentDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
    action: 'session', providerId: 'anthropic', routeProviderId: member.providerId,
    sessionId: hostSessionIdFor(`${self}\0relay:${relay}`, sessionId), model,
  }]);
  const view = reply.ok ? parseSubscriptionSessionAccountView(reply.result, 'anthropic') : null;
  return view?.state === 'bound' && view.routeProviderId === member.providerId
    && view.account.blocked === true && view.account.switchAvailable === true
    && (!view.replacementProviderId || view.replacementProviderId === member.providerId);
}
