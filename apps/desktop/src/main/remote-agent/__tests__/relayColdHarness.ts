import { parseRemoteAgentPollResult, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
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
  try {
    register(async () => { throw new Error('Unexpected provider account usage read in relay test'); });
  } finally { registration.mockRestore(); }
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
  fallback?: { deviceId: string; providerId: string; host: ReturnType<typeof createRemoteAgentHost> };
  beforeExecutorOpen?(deviceId: string): void | Promise<void>;
}) {
  const { published, executor, owner, model } = input;
  const members = [
    { deviceId: executor, providerId: input.executorProvider, host: input.executorHost },
    ...(input.fallback ? [input.fallback] : []),
  ];
  const remoteMembers = members.map(({ deviceId, providerId }) => ({
    key: `device:${deviceId}:${providerId}`, kind: 'device' as const, agentDeviceId: deviceId, providerId,
    limit: 4, weight: 1, paused: false,
  }));
  const memberKey = remoteMembers[0]!.key;
  const local = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: published,
    limit: 4, weight: 1, paused: !input.allowLocal };
  const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [...remoteMembers, local] };
  const readGroup = (id: string) => id === published ? config : null;
  const view = (id: string) => ({
    id, name: id, agents: ['claude-code'], connected: true, remoteInvocationEnabled: true,
    auth: { method: 'oauth', native: 'claude' }, subscriptionPool: 'anthropic',
    models: { 'claude-code': [{ id: model, name: model, efforts: [], defaultEffort: null }] },
    routing: { 'claude-code': {} },
  }) as unknown as ProviderView;
  const opens: unknown[] = [];
  const openWriteChecks: Array<{ deviceId: string; runId: string; rejection?: string }> = [];
  const accountReads: unknown[] = [];
  let guestRun: { runId: string; data: Buffer; done: boolean } | undefined;
  let authorized = true;
  let cooling: ProviderGroupPersistedCooling = {};
  const backgroundInvoke: ProviderGroupRuntimePorts['remoteBackgroundInvoke'] = async (device, channel, args, options) => {
    const member = members.find(({ deviceId }) => deviceId === device);
    if (!member) throw new Error(`Unexpected executor: ${device}`);
    const request = JSON.parse(JSON.stringify(args));
    if (channel === REMOTE_AGENT_CHANNEL && request[0]?.op === 'open') {
      const check: typeof openWriteChecks[number] = { deviceId: device, runId: request[0].runId };
      openWriteChecks.push(check);
      await input.beforeExecutorOpen?.(device);
      try { options?.preSend?.(); }
      catch (error) {
        check.rejection = error instanceof Error ? error.message : String(error);
        throw error;
      }
    } else options?.preSend?.();
    options?.beforeDispatch?.();
    let result: unknown;
    if (channel === REMOTE_AGENT_CHANNEL) {
      if (request[0]?.op === 'open') opens.push(request[0]);
      result = await member.host.handle(owner, request[0]);
    } else if (channel === 'maker:provider:list') {
      result = { providers: [view(member.providerId)] };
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
    getReceivedShares: () => [], providerShareAccessEpoch: () => 0, receivedShareRemoved: () => false, captureCatalogAccess: null,
    listLocalProviders: async () => [view(published)], pluginGroups: null,
    localDeviceName: () => owner, localAppVersion: () => '0.1.171',
    listDevices: async () => members.map(({ deviceId }) => ({
      deviceId, name: deviceId, platform: 'darwin', appVersion: '0.1.171', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
    })),
    deviceLinkEndpoint: () => undefined, prepareGroup: async () => {}, readGroup, listBindings: () => ({}),
    readCooling: () => cooling, writeCooling: value => { cooling = value; },
  });
  const relay: RemoteAgentGroupRelayDeps = {
    ...createProviderGroupGuestRelay({ readLocalReservePercent: () => 0, 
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
  function recordGuestPoll(wanted: Array<{ runId: string; cursor: number }>, reply: unknown): void {
    const watched = guestRun;
    if (!watched || !authorized) return;
    const request = wanted.find(run => run.runId === watched.runId);
    if (!request) return;
    const run = parseRemoteAgentPollResult(reply).runs.find(run => run.runId === request.runId);
    if (!run || run.missing) return;
    const from = run.from ?? request.cursor;
    if (from > watched.data.length) throw new Error('Guest poll omitted part of the watched run');
    if (run.data && run.cursor > watched.data.length) {
      watched.data = Buffer.concat([watched.data, Buffer.from(run.data, 'base64').subarray(watched.data.length - from)]);
    }
    watched.done ||= run.done === true;
  }

  return {
    relay, opens, openWriteChecks, accountReads, memberKey,
    isAuthorized: (controller: string) => authorized && controller === input.guest,
    revoke: () => { authorized = false; },
    removeMember: (deviceId: string) => { config.members = config.members.filter(member => member.agentDeviceId !== deviceId); },
    watchGuestRun: (runId: string) => { guestRun = { runId, data: Buffer.alloc(0), done: false }; },
    recordGuestPoll,
    readGuestRun: async (host: ReturnType<typeof createRemoteAgentHost>, runId: string) => {
      if (!guestRun || guestRun.runId !== runId) throw new Error('Guest run was not observed');
      const wasAuthorized = authorized;
      authorized = true;
      try {
        const runs = [{ runId, cursor: guestRun.data.length }];
        recordGuestPoll(runs, await host.handle(input.guest, { op: 'poll', runs, waitMs: 0 }));
        return guestRun;
      } finally {
        authorized = wasAuthorized;
      }
    },
    coolingUntil: () => runtime.router.coolingUntil(published, memberKey, model),
  };
}
