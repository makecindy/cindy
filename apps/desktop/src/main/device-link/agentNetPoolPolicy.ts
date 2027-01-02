import { parseProviderSharePeer, type ProviderShareOwned } from '@cindy/device-link';
import { remoteInvocationModels } from '@cindy/model-providers';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { effectiveConcurrencyLimit } from '../../shared/providerGroup.js';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { getDeviceId } from '../authManager.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { isProviderShareInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { listProviderGroupReshareCleanups, readProviderGroup } from '../provider-group/store.js';
import { agentNetSharingRoute, ownedProviderShareSource, signAgentNetPoolRoute } from './agentNetSharing.js';
import { disableAgentNetPoolPolicy, ownedAgentNetPoolRoute, publishAgentNetPoolPolicy, type AgentNetPoolPolicyEntry } from './agentNetPoolPublish.js';
import { providerShareOwnerKey } from './providerShareApi.js';
import { hasAgentNetPoolRegistration, rememberAvailabilityShare, withAvailabilityPolicyLock } from './providerShareAvailabilityPolicy.js';
import { findReceivedShare } from './providerShareGuest.js';
import { getProviderShareUsageStore } from './providerShareUsageStore.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';

export { disableAgentNetPoolPolicy };

export async function buildAgentNetPoolPolicy(share: ProviderShareOwned): Promise<AgentNetPoolPolicyEntry[]> {
  const { providerId, shareId, hostDeviceId } = share;
  if (hostDeviceId !== getDeviceId() || pluginEngineKeyFromProviderId(providerId)
    || !readProviderGroup(providerId)?.members.some(member => member.kind === 'share' && !member.paused)) return [];
  const check = captureProviderManagementScope();
  const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
  check();
  const route = ownedAgentNetPoolRoute(shareId), group = readProviderGroup(providerId);
  const settings = readDeviceLinkSettings();
  const view = providers.find(row => row.id === providerId);
  if (!route || !group || !settings.agentNetEnabled || !settings.remoteControlEnabled || !view || view.suspended
    || !isProviderShareInvocationAllowed(providerId, () => ownedProviderShareSource(shareId))) return [];
  const rule = remoteModelAccess.read(providerId);
  if (rule.ownerTokenLimitUnreadable || rule.ownerTokenLimit?.enabled) return [];
  const offered = remoteInvocationModels(view).models;
  const ids = [...new Set((['claude-code', 'codex', 'pi'] as const).flatMap(kind => (offered[kind] ?? [])
    .filter(model => !model.disabled && model.status !== 'retired' && model.availability !== 'requires_payment'
      && model.id.length > 0 && model.id.length <= 512).map(model => model.id)))].sort();
  const revoked = new Set(settings.revokedControllers.flatMap(id => {
    const peer = parseProviderSharePeer(id);
    return peer?.role === 'guest' && peer.shareId === shareId ? [peer.memberId] : [];
  }));
  const ownerScope = providerShareOwnerKey(), store = getProviderShareUsageStore();
  const recipients = share.members.flatMap(({ memberId, status, joinedAt }) => {
    if (status !== 'active' || revoked.has(memberId) || !Number.isSafeInteger(Date.parse(joinedAt))
      || !store?.memberGenerationReady({ ownerScope, ownerDeviceId: hostDeviceId, shareId, memberId }, joinedAt)) return [];
    const models = ids.filter(id => remoteModelAccess.allowsDelegatedExecution(providerId, id, memberId));
    return models.length && models.length <= 512 ? [{ memberId, models }] : [];
  });
  const pending = listProviderGroupReshareCleanups();
  const entries: AgentNetPoolPolicyEntry[] = [];
  for (const member of group.members) {
    const device = member.agentDeviceId;
    if (member.kind !== 'share' || member.paused || !device || pending[device] || settings.disabledControlDeviceIds.includes(device)) continue;
    const sourceShareId = providerShareIdOfAgentDeviceId(device);
    if (!sourceShareId || sourceShareId === shareId) continue;
    const upstream = findReceivedShare(sourceShareId), origin = agentNetSharingRoute('provider-share', sourceShareId);
    if (!upstream || upstream.status !== 'active' || upstream.providerId !== member.providerId || !upstream.memberId
      || upstream.shareId !== sourceShareId || upstream.hostDeviceId === hostDeviceId
      || (member.hostDeviceId && upstream.hostDeviceId !== member.hostDeviceId)
      || settings.disabledControlDeviceIds.includes(upstream.hostDeviceId)
      || origin?.v !== 2 || origin.retired || !origin.networkId.startsWith('account:')
      || origin.server !== route.server || origin.region !== route.region
      || origin.hostDeviceId !== upstream.hostDeviceId || origin.memberId !== upstream.memberId) continue;
    const limit = effectiveConcurrencyLimit(member);
    for (const recipient of recipients) {
      const pin = signAgentNetPoolRoute(route, recipient.memberId, origin, upstream.providerId);
      entries.push({ ...recipient, sourceShareId, sourceMemberId: upstream.memberId, limit: Number.isFinite(limit) ? limit : null, pin });
      if (entries.length > 512) return [];
    }
  }
  return Buffer.byteLength(JSON.stringify({ shareId, entries })) <= 16_384 ? entries : [];
}

export async function syncAgentNetPoolPolicy(share: ProviderShareOwned, guard: () => void): Promise<void> {
  guard();
  const { shareId, providerId } = share;
  if (share.hostDeviceId !== getDeviceId() || !ownedAgentNetPoolRoute(shareId)) return;
  await withAvailabilityPolicyLock(async () => {
    guard();
    const route = ownedAgentNetPoolRoute(shareId);
    if (!route) return;
    const registered = hasAgentNetPoolRegistration(shareId);
    const entries = await buildAgentNetPoolPolicy(share).catch(() => []);
    guard();
    if (!registered && !entries.length) return;
    if (!registered) await rememberAvailabilityShare(shareId, providerId, 'agent-net');
    await publishAgentNetPoolPolicy(route, entries, guard);
  });
}
