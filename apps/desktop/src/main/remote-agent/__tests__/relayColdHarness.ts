import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { ipcMain } from 'electron';
import { vi } from 'vitest';
import { activeOwnerScopeKey } from '../../appSessionState';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { readTurnUsageResetAt } from '../../goal-host/usageLimit';
import type { ProviderGroupPersistedCooling } from '../../provider-group/cooling';
import { createProviderGroupGuestRelay } from '../../provider-group/guestRelay';
import { createProviderGroupRuntime, type ProviderGroupRuntimePorts } from '../../provider-group/runtimeCore';
import { registerSubscriptionAccountsIpc } from '../../subscription-accounts/ipc';
import {
  readSubscriptionPoolModelAvailability, readSubscriptionPoolScheduling, readSubscriptionPoolUsage,
} from '../../subscription-accounts/runtime';
import type { ProviderGroupConfig } from '../../../shared/providerGroup';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../shared/subscriptionAccounts';
import { remoteAgentPollerFor } from '../controller/service';
import { canSwitchRelayMemberAccount } from '../host/relayMemberAccountProbe';
import type { createRemoteAgentHost, RemoteAgentGroupRelayDeps } from '../host/runHost';

export function captureRelaySubscriptionIpc(register = registerSubscriptionAccountsIpc) {
  const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
  const registration = vi.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => { handlers.set(channel, handler); });
  try { register(); } finally { registration.mockRestore(); }
  return (controllerDeviceId: string, channel: string, args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Unexpected subscription invocation: ${channel}`);
    return runDeviceLinkInvokeContext({ controllerDeviceId, channel },
      () => handler({} as Parameters<typeof handler>[0], ...args));
  };
}

export function createRelayColdHarness(input: {
  published: string;
  executorProvider: string;
  model: string;
  owner: string;
  guest: string;
  executor: string;
  scope: string;
  allowLocal: boolean;
  accountIpc: ReturnType<typeof captureRelaySubscriptionIpc>;
  executorHost: ReturnType<typeof createRemoteAgentHost>;
  beforeExecutorOpen?(): void | Promise<void>;
}) {
  const { published, executor, owner, model } = input;
  const memberKey = `device:${executor}:${input.executorProvider}`;
  const remoteMember = { key: memberKey, kind: 'device' as const, agentDeviceId: executor,
    providerId: input.executorProvider, limit: 4, weight: 1, paused: false };
  const local = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: published,
    limit: 4, weight: 1, paused: !input.allowLocal };
  const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [remoteMember, local] };
  const readGroup = (id: string) => id === published ? config : null;
  const view = (id: string) => ({
    id, name: id, agents: ['claude-code'], connected: true, remoteInvocationEnabled: true,
    auth: { method: 'oauth', native: 'claude' }, subscriptionPool: 'anthropic',
    models: { 'claude-code': [{ id: model, name: model, efforts: [], defaultEffort: null }] },
    routing: { 'claude-code': {} },
  }) as unknown as ProviderView;
  const opens: unknown[] = [];
  const accountReads: unknown[] = [];
  let authorized = true;
  let cooling: ProviderGroupPersistedCooling = {};
  const backgroundInvoke: ProviderGroupRuntimePorts['remoteBackgroundInvoke'] = async (device, channel, args, options) => {
    if (device !== executor) throw new Error(`Unexpected executor: ${device}`);
    const request = JSON.parse(JSON.stringify(args));
    if (channel === REMOTE_AGENT_CHANNEL && request[0]?.op === 'open') await input.beforeExecutorOpen?.();
    options?.preSend?.();
    options?.beforeDispatch?.();
    let result: unknown;
    if (channel === REMOTE_AGENT_CHANNEL) {
      if (request[0]?.op === 'open') opens.push(request[0]);
      result = await input.executorHost.handle(owner, request[0]);
    } else if (channel === 'maker:provider:list') {
      result = { providers: [view(input.executorProvider)] };
    } else if (channel === SUBSCRIPTION_ACCOUNTS_CHANNEL || channel === 'maker:subscription-pool:quota') {
      result = await input.accountIpc(owner, channel, request);
      if (channel === SUBSCRIPTION_ACCOUNTS_CHANNEL) accountReads.push(result);
    } else {
      throw new Error(`Unexpected relay channel: ${channel}`);
    }
    return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
  };
  const runtime = createProviderGroupRuntime({
    ownerKey: () => input.scope, isBoundaryPending: () => activeOwnerScopeKey() !== input.scope,
    onSubscriptionAccountsChanged: () => () => {}, onRemotePushChannel: () => () => {},
    remoteBackgroundInvoke: backgroundInvoke, getRemoteLinkCloseEpoch: () => 0,
    readSubscriptionPoolUsage, readSubscriptionPoolScheduling, readSubscriptionPoolModelAvailability,
    getReceivedShares: () => [], providerShareAccessEpoch: () => 0, captureCatalogAccess: null,
    listLocalProviders: async () => [view(published)], pluginGroups: null,
    localDeviceName: () => owner, localAppVersion: () => '0.1.171',
    listDevices: async () => [{ deviceId: executor, name: executor, platform: 'darwin', appVersion: '0.1.171',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }],
    deviceLinkEndpoint: () => undefined, prepareGroup: async () => {}, readGroup, listBindings: () => ({}),
    readCooling: () => cooling, writeCooling: value => { cooling = value; },
  });
  const relay: RemoteAgentGroupRelayDeps = {
    ...createProviderGroupGuestRelay({
      scope: runtime.ownerScope, readGroup,
      connect: device => {
        const poller = remoteAgentPollerFor(device, backgroundInvoke);
        return { invoke: poller.invoke, poller };
      },
      readResetAt: failure => readTurnUsageResetAt(failure, Date.now(), { localTimeZoneTrusted: false }),
      now: Date.now, log: { warn() {} },
    }),
    canSwitchMemberAccount: probe => canSwitchRelayMemberAccount(owner, backgroundInvoke, probe),
  };
  return {
    relay, opens, accountReads, memberKey,
    isAuthorized: (controller: string) => authorized && controller === input.guest,
    revoke: () => { authorized = false; },
    removeExecutor: () => { config.members = config.members.filter(member => member !== remoteMember); },
    coolingUntil: () => runtime.router.coolingUntil(published, memberKey, model),
  };
}
