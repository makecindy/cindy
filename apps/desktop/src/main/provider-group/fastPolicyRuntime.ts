import { guardProviderTask, runDesktopProviderWork } from './writeBarrierCore.js';
import { REMOTE_AGENT_CHANNEL, parseRemoteAgentCaps, providerShareGuestPeer } from '@cindy/device-link';
import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import { supportsSubscriptionFastPolicy } from '@cindy/model-providers';
import { getSelfDeviceId, remoteBackgroundInvoke } from '../device-link/index.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { notifySubscriptionFastPolicyChanged } from '../maker-host/subscription-fast-policy.js';
import { captureProviderManagementScope } from './managementScope.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { readProviderGroup, listProviderGroups } from './store.js';
import { groupFastPolicyStore } from './fastPolicyStore.js';
import { checkProviderShareDelegation } from '../device-link/providerShareApi.js';
import { hostSessionIdFor } from '../remote-agent/host/sessionIdentity.js';
import { createGroupFastPolicySync } from './fastPolicySyncCore.js';

const eligible = (group: string) =>
  supportsSubscriptionFastPolicy(getActiveCatalog().providers.find((p) => p.id === group));

const fastPolicySync = createGroupFastPolicySync({
  store: groupFastPolicyStore,
  readGroup: readProviderGroup,
  listGroups: listProviderGroups,
  eligible,
  ownerKey: activeOwnerScopeKey,
  captureScope: () => captureProviderManagementScope(),
  invoke: (device, request) => remoteBackgroundInvoke(device, REMOTE_AGENT_CHANNEL, [request]),
  receiveLocal: async (command) => {
    const self = getSelfDeviceId();
    if (!self) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Computer identity is not ready');
    return receiveGroupFastPolicy(self, command);
  },
  notify: () => notifySubscriptionFastPolicyChanged(),
  run: runDesktopProviderWork,
});
const send = fastPolicySync.send;

export const groupFastPolicyForGrant = guardProviderTask(groupFastPolicyForGrantWork);

async function groupFastPolicyForGrantWork(group: string): Promise<RemoteAgentFastPolicy | undefined> {
  if (!eligible(group)) return undefined;
  const assertCurrent = captureProviderManagementScope();
  let policy;
  try { policy = await groupFastPolicyStore.prepare(group, readProviderGroup(group)?.allowFast !== false, [], assertCurrent); }
  catch { assertCurrent(); return undefined; }
  assertCurrent();
  return { group, revision: policy.revision, allowFast: policy.allowFast };
}

export const receiveGroupFastPolicy = guardProviderTask(receiveGroupFastPolicyWork);

async function receiveGroupFastPolicyWork(
  origin: string,
  command: RemoteAgentFastPolicy,
): Promise<unknown> {
  const assertCurrent = captureProviderManagementScope();
  const delegated = command.binding?.providerShareGuest;
  let directTask: string | undefined;
  if (delegated && command.binding) {
    const guest = providerShareGuestPeer(delegated.shareId, delegated.memberId, delegated.guestDeviceId);
    const self = getSelfDeviceId();
    if (!self) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Computer identity is not ready');
    const approved = await checkProviderShareDelegation({ ...delegated, executorDeviceId: self });
    assertCurrent();
    if (getSelfDeviceId() !== self || !approved.active || approved.ownerDeviceId !== origin
      || !approved.expiresAt || approved.expiresAt <= Date.now()) {
      throw new Error('[REMOTE_AGENT_INVALID] Provider-share Fast binding requires an active owner delegation');
    }
    directTask = hostSessionIdFor(guest, command.binding.sessionId);
  }
  const result = await groupFastPolicyStore.receive(
    origin,
    command,
    getSelfDeviceId(),
    assertCurrent,
    directTask,
    false,
    origin === getSelfDeviceId(),
  );
  await notifySubscriptionFastPolicyChanged();
  assertCurrent();
  return { revision: result.revision, allowFast: result.allowFast };
}

export const bindLocalHostedGroupFastPolicy = guardProviderTask(bindLocalHostedGroupFastPolicyWork);

async function bindLocalHostedGroupFastPolicyWork(
  group: string,
  hostSessionId: string,
): Promise<void> {
  if (!eligible(group)) return;
  const assertCurrent = captureProviderManagementScope();
  const self = getSelfDeviceId();
  if (!self) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Computer identity is not ready');
  try {
    const state = await groupFastPolicyStore.prepare(
      group,
      readProviderGroup(group)?.allowFast !== false,
      [],
      assertCurrent,
    );
    await groupFastPolicyStore.receive(
      self,
      { group, ...state, binding: { sessionId: hostSessionId } },
      self,
      assertCurrent,
      hostSessionId,
      false,
      true,
    );
    await notifySubscriptionFastPolicyChanged().catch(() => undefined);
  } catch {
    assertCurrent();
    groupFastPolicyStore.suppress(hostSessionId, self, group);
  }
}

export const bindGroupFastPolicy = guardProviderTask(bindGroupFastPolicyWork);

async function bindGroupFastPolicyWork(input: {
  group: string;
  deviceId?: string | null;
  sessionId: string;
  controllerDeviceId?: string;
  relay?: string;
  providerShareGuest?: { shareId: string; memberId: string; guestDeviceId: string };
}): Promise<void> {
  if (!eligible(input.group)) return;
  const assertCurrent = captureProviderManagementScope();
  const config = readProviderGroup(input.group);
  let state;
  try { state = await groupFastPolicyStore.prepare(
    input.group,
    config?.allowFast !== false,
    input.deviceId ? [input.deviceId] : [],
    assertCurrent,
  ); } catch (error) {
    assertCurrent();
    if (input.deviceId) {
      const caps = await remoteBackgroundInvoke(input.deviceId, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]);
      assertCurrent();
      if (caps.ok && parseRemoteAgentCaps(caps.result).subscriptionFastPolicyCache) return;
    }
    throw error;
  }
  const command: RemoteAgentFastPolicy = {
    group: input.group,
    revision: state.revision,
    allowFast: state.allowFast,
    binding: {
      sessionId: input.sessionId,
      ...(input.controllerDeviceId ? { controllerDeviceId: input.controllerDeviceId } : {}),
      ...(input.relay ? { relay: input.relay } : {}),
      ...(input.providerShareGuest ? { providerShareGuest: input.providerShareGuest } : {}),
    },
  };
  if (input.deviceId) {
    try {
      if (await send(input.deviceId, command, assertCurrent, true)) await groupFastPolicyStore.acknowledge(
        input.group,
        input.deviceId,
        state.revision,
        assertCurrent,
      );
    } catch (error) {
      assertCurrent();
      if (!state.allowFast || input.providerShareGuest) throw error;
    }
  } else {
    const self = getSelfDeviceId();
    if (!self) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Computer identity is not ready');
    await receiveGroupFastPolicy(self, command);
  }
}

export const groupFastPolicyPending = fastPolicySync.pending;

export function syncGroupFastPolicy(group: string): Promise<void> {
  return fastPolicySync.sync(group);
}

export const startGroupFastPolicySync = fastPolicySync.start;
