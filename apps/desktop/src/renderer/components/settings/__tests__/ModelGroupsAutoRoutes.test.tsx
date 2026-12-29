// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { ReactNode } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { sessionsStore } from '@/lib/sessionsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { ProviderTasksDialog } from '../ProviderTasksInUse';
import { providerTaskKey, type ProviderTaskRouteIndex } from '../providerTaskRows';
import { useProviderTasksInUse } from '../useProviderTasksInUse';

import type { SubscriptionAccountCommand, SubscriptionAccountView } from '../../../../shared/subscriptionAccounts';
import type { ProviderGroupConfig } from '../../../../shared/providerGroup';

const h = vi.hoisted(() => ({
  file: '',
  groups: {} as Record<string, unknown>,
  localPluginEngines: [] as unknown[],
  sharedPluginDevices: [] as Array<{ deviceId: string; name: string }>,
  routeDevices: [] as Array<{ deviceId: string; name: string }>,
  remoteCatalogs: new Map<string, unknown>(),
  receivedShares: [] as Array<Record<string, unknown>>,
  remotePluginCatalogues: new Map<string, readonly unknown[] | null>(),
  providers: [
    { id: 'openai', name: 'OpenAI', connected: true, agents: [], routing: {}, models: {} },
    { id: 'key-1', name: 'Fixture key', connected: true, agents: [], routing: {}, models: {} },
  ] as Array<Record<string, unknown>>,
}));

vi.mock(import('../../../../main/ownerContext.js'), async original => ({ ...await original(), ownerScopedPath: () => h.file }));
vi.mock('../../../../main/maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, args?: { count?: number; time?: string; target?: string }) => {
      if (args?.target) return `${key}:${args.target}`;
      return args?.time ? `${key}:${args.time}` : (args?.count !== undefined ? `${key}:${args.count}` : key);
    },
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: h.providers }),
}));
vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngines: () => h.localPluginEngines,
  usePluginEnginesSettled: (enabled = true) => enabled,
  useDevicesPluginEngines: () => ({ catalogues: h.remotePluginCatalogues, settled: new Map(), read: vi.fn() }),
  useRemotePluginEngines: () => [],
}));
vi.mock('@/hooks/useControllableDevices', () => ({
  useSelectableDevices: () => ({ devices: [] }),
}));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderShareReceived: () => ({ received: h.receivedShares, loaded: true }),
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({
    devices: [],
    pluginEngineDevices: h.sharedPluginDevices,
    loaded: true,
    nameFor: (id: string) => h.sharedPluginDevices.find((device) => device.deviceId === id)?.name ?? null,
    isKnown: (id: string) => h.sharedPluginDevices.some((device) => device.deviceId === id),
    isReceived: (id: string) => h.sharedPluginDevices.some((device) => device.deviceId === id),
  }),
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: h.routeDevices, leadAgentDeviceId: null }),
}));
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: () => h.remoteCatalogs,
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({ useLocalProviderGroups: () => h.groups, useLocalProviderGroupsState: () => ({ groups: h.groups }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('@/components/new-chat/ModelSelector', () => ({ ProviderMark: () => null, ModelSelector: () => null }));
vi.mock('@/components/ui/tooltip', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/tooltip')>()),
  Tip: ({ text, children }: { text?: string | null; children: ReactNode }) => <span data-tip={text ?? ''}>{children}</span>,
}));
vi.mock('../ModelGroupRoutePreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ModelGroupRoutePreview')>();
  return {
    ...actual,
    ModelGroupRoutePreview: (props: Parameters<typeof actual.ModelGroupRoutePreview>[0]) => (
      <>
        <div data-testid="preview-models">{props.routes.map((route) => route.name).join(',')}</div>
        <actual.ModelGroupRoutePreview {...props} />
      </>
    ),
  };
});

import { ProviderAllocationRows, SourceRouteDetail, SourceRouteRow, useSourceOptions, WholeProviderAddRow, type SourceOption } from '../ModelGroupsAutoRoutes';
import { ModelGroupsTargetContext, type ModelGroupsTarget } from '@/features/model-groups/modelGroupsTarget';
import { resetSharedQuotaReadsForTest } from '@/features/model-groups/providerAccountPools';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../../shared/subscriptionAccounts';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { modelGroupSourceKey, normalizeModelGroupsConfig, type ModelGroupsConfig, type ModelGroupSourceRoute } from '../../../../shared/modelGroups';
import { ProviderOpenerContext } from '../ProviderLink';
import { SubscriptionAccountsSection } from '../SubscriptionAccountsSection';
import { ModelGroupsSection } from '../ModelGroupsSection';
import { createModelGroupHandlers } from '../../../../main/model-groups/handlersCore';
import { readModelGroupsConfig, setModelGroupSourceCatalog, writeModelGroupsConfig } from '../../../../main/model-groups/store';
import { refreshModelGroups, useModelGroups } from '@/features/model-groups/modelGroupsClient';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([false, true])('uses the local pool for this computer in a remote group (controlled settings: %s)', async controlled => {
  const providers = h.providers;
  const previous = window.electronAPI;
  const openai = { ...providers[0], id: 'openai', auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true };
  const ownerId = 'fixture-group-host';
  const selfId = 'fixture-this-device';
  const offlineId = 'fixture-offline';
  const pausedId = 'fixture-paused';
  const group = { strategy: 'expiring', autoSwitch: true, members: [
    { kind: 'local' },
    { kind: 'device', agentDeviceId: selfId, providerId: openai.id },
    { kind: 'device', agentDeviceId: offlineId, providerId: openai.id },
    { kind: 'device', agentDeviceId: pausedId, providerId: openai.id, paused: true },
    { kind: 'share', agentDeviceId: 'share:fixture', providerId: openai.id },
  ] };
  const catalogKey = (device: string) => controlled ? modelCatalogKey(device, 'fixture-controlled')! : device;
  const pool = (accountKey: string) => ({ providerId: 'openai', configured: true, accounts: [{ accountKey }] });
  const command = vi.fn(async () => pool('local'));
  const invoke = vi.fn(async () => pool('remote'));
  const sources = [{ providerId: 'openai', agentDeviceId: ownerId }];
  const target = controlled ? {
    deviceId: 'fixture-controlled',
    useProviders: () => ({ providers: h.providers }),
    usePluginEngines: () => [],
    useReceivedShares: () => ({ received: [], loaded: true }),
  } as unknown as ModelGroupsTarget : null;
  try {
    h.providers = [openai];
    h.routeDevices = [{ deviceId: ownerId, name: 'Group host' }, { deviceId: pausedId, name: 'Paused source' }];
    h.remoteCatalogs = new Map([
      [catalogKey(ownerId), { providers: [{ ...openai, group }] }],
      [catalogKey(offlineId), { providers: [openai], retained: true }],
      [catalogKey(pausedId), { providers: [openai] }],
    ]);
    setCurrentAuthDeviceId(selfId);
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command, onChanged: () => () => {} },
      deviceLink: { invoke },
    } });
    const { result } = renderHook(() => useSourceOptions([], sources), {
      wrapper: ({ children }) => <ModelGroupsTargetContext.Provider value={target}>{children}</ModelGroupsTargetContext.Provider>,
    });
    const option = () => result.current.options.find(item => item.agentDeviceId === ownerId);
    if (controlled) {
      expect(option()?.remoteGroup).toBeUndefined();
      expect(option()?.remoteGroupAccounts).toBeUndefined();
      expect(command).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(option()?.remoteGroupAccounts?.map(account => account.accountKey)).toEqual(['remote', 'local']));
      expect(command).toHaveBeenCalledExactlyOnceWith({ action: 'read', providerId: 'openai' });
      expect(invoke).toHaveBeenCalledExactlyOnceWith(ownerId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{ action: 'read', providerId: 'openai' }], { background: true });
    }
  } finally {
    cleanup();
    Object.assign(window, { electronAPI: previous });
    h.providers = providers;
    h.routeDevices = [];
    h.remoteCatalogs = new Map();
    setCurrentAuthDeviceId(null);
    resetSharedQuotaReadsForTest();
  }
});

it.each(['remote invocation off', 'disconnected provider', 'alias provider'])('leaves a remote group member out of the group usage when it is not usable (%s)', async scenario => {
  const providers = h.providers;
  const previous = window.electronAPI;
  const hostId = 'usage-host';
  const peerId = 'usage-peer';
  const openai = { ...providers[0], id: 'openai', auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true };
  const peer = {
    ...openai,
    connected: scenario !== 'disconnected provider',
    remoteInvocationEnabled: scenario !== 'remote invocation off',
    subscriptionPoolAlias: scenario === 'alias provider',
  };
  const group = { strategy: 'expiring', autoSwitch: true, members: [
    { kind: 'local' },
    { kind: 'device', agentDeviceId: peerId, providerId: 'openai' },
  ] };
  const now = Date.now();
  const account = (accountKey: string, usedPercent: number) => ({
    id: 'default', accountKey, directory: '/fixture/subscription', status: 'ready',
    identity: 'demo@example.com', plan: 'Plus', paused: false, limit: 4, weight: 1, running: 0,
    usage: { codex: {
      buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: now,
        primary: { usedPercent, windowMinutes: 300, resetsAt: Math.floor(now / 1000) + 3600 },
        secondary: { usedPercent, windowMinutes: 10_080, resetsAt: Math.floor(now / 1000) + 3 * 86_400 } } },
      credits: null,
    } },
  });
  const pool = (accountKey: string, usedPercent: number) => ({
    providerId: 'openai', kind: 'openai', configured: true, strategy: 'expiring',
    accounts: [account(accountKey, usedPercent)],
  });
  const invoke = vi.fn(async (deviceId: string) => deviceId === hostId ? pool('openai:host', 90) : pool('openai:peer', 0));
  const source = { providerId: 'openai', agentDeviceId: hostId };
  try {
    h.providers = [openai];
    h.routeDevices = [{ deviceId: hostId, name: 'Host' }, { deviceId: peerId, name: 'Peer' }];
    h.remoteCatalogs = new Map([
      [hostId, { providers: [{ ...openai, group }] }],
      [peerId, { providers: [peer] }],
    ]);
    setCurrentAuthDeviceId('usage-self');
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command: vi.fn(), onChanged: () => () => {} },
      deviceLink: { invoke },
    } });
    const { result } = renderHook(() => useSourceOptions([], [source]));
    const option = () => result.current.options.find(item => item.agentDeviceId === hostId);
    await waitFor(() => expect(invoke.mock.calls.length).toBeGreaterThan(0));
    const startedReads = invoke.mock.calls.length;
    await waitFor(() => expect(option()?.remoteGroupAccounts).toHaveLength(startedReads));
    expect(option()?.remoteGroupAccounts?.map(item => item.accountKey)).toEqual(['openai:host']);
    const rendered = render(<SourceRouteDetail route={{ id: 'auto:usage', name: 'Group', strategy: 'order', auto: true, sources: [source] }}
      config={{ routes: [] }} options={result.current.options} save={async () => true} onBack={() => undefined} />);
    const row = rendered.container.querySelector('[data-source-route-member]')!;
    expect(row.querySelector('[data-source-quota-percent]')?.textContent).toBe('10%');
  } finally {
    cleanup();
    Object.assign(window, { electronAPI: previous });
    h.providers = providers;
    h.routeDevices = [];
    h.remoteCatalogs = new Map();
    setCurrentAuthDeviceId(null);
    resetSharedQuotaReadsForTest();
  }
});

it.each([
  { scenario: '3 effective accounts', expected: 3 },
  { scenario: 'duplicate account keys', expected: 2 },
  { scenario: 'same email and ID without keys', expected: 3 },
  { scenario: 'paused member', expected: 2 },
  { scenario: 'offline member', expected: undefined },
  { scenario: 'retained catalog', expected: undefined },
  { scenario: 'loading catalog', expected: undefined },
  { scenario: 'unread pool', expected: undefined },
  { scenario: 'remote invocation off', expected: undefined },
  { scenario: 'disconnected provider', expected: undefined },
  { scenario: 'alias provider', expected: undefined },
  { scenario: 'share member', expected: undefined },
])('uses confirmed group totals with $scenario', async ({ scenario, expected }) => {
  const providers = h.providers;
  const before = window.electronAPI;
  const hostId = 'count-host';
  const selfId = 'count-self';
  const peerId = 'count-peer';
  const usesLocal = ['3 effective accounts', 'duplicate account keys', 'same email and ID without keys'].includes(scenario);
  const openai = { ...providers[0], id: 'openai', auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true };
  const peer = {
    ...openai, connected: scenario !== 'disconnected provider', remoteInvocationEnabled: scenario !== 'remote invocation off',
    subscriptionPoolAlias: scenario === 'alias provider',
  };
  const group = { strategy: 'expiring', autoSwitch: true, members: [
    { kind: 'local' },
    { kind: scenario === 'share member' ? 'share' : 'device',
      agentDeviceId: scenario === 'share member' ? 'share:demo' : usesLocal ? selfId : peerId,
      providerId: 'openai', paused: scenario === 'paused member' },
  ] };
  const account = (id: string, accountKey: string | undefined, patch: Partial<SubscriptionAccountView> = {}) => ({
    id, accountKey, status: 'ready', identity: 'demo@example.com', directory: '/fixture/account',
    weight: 1, limit: 4, paused: false, running: 0, ...patch,
  });
  const hostAccounts = [account('default', scenario === 'same email and ID without keys' ? undefined : 'A'),
    account('plus', 'B', { status: 'limited' })];
  const peerAccounts = [
    account('default', scenario === 'duplicate account keys' ? 'A' : scenario === 'same email and ID without keys' ? undefined : 'C'),
    account('paused', 'D', { paused: true }), account('reauth', 'E', { status: 'signed-out' }),
    account('unavailable', 'F', { status: 'unavailable' }),
    account('standalone-key', 'key', { apiKey: {} as SubscriptionAccountView['apiKey'] }),
  ];
  const pool = (accounts: ReturnType<typeof account>[], providerId = 'openai') => ({ providerId, configured: true, accounts });
  const local = vi.fn(async () => pool(peerAccounts));
  const standalone = { ...openai, id: 'independent-pool' };
  const remote = vi.fn(async (id: string, _channel: string, [command]: [{ providerId: string }]) => {
    if (command.providerId === standalone.id) return pool(hostAccounts, standalone.id);
    return id === hostId ? pool(hostAccounts) : scenario === 'unread pool' ? null : pool(peerAccounts);
  });
  const source = { providerId: 'openai', agentDeviceId: hostId };
  const sources = [source, { providerId: standalone.id, agentDeviceId: hostId }];
  try {
    h.providers = [openai];
    h.routeDevices = [{ deviceId: hostId, name: 'Demo host' }, ...(scenario === 'offline member' ? [] : [{ deviceId: peerId, name: 'Peer' }])];
    h.remoteCatalogs = new Map([
      [hostId, { providers: [{ ...openai, group }, standalone] }],
      [peerId, { providers: [peer], retained: scenario === 'retained catalog', loading: scenario === 'loading catalog' }],
    ]);
    setCurrentAuthDeviceId(selfId);
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command: local, onChanged: () => () => {} },
      deviceLink: { invoke: remote },
    } });
    const { result } = renderHook(() => useSourceOptions([], sources));
    const option = () => result.current.options.find(item => item.agentDeviceId === hostId && item.providerId === source.providerId);
    expect(option()?.confirmedAccountCount).toBeUndefined();
    await waitFor(() => expect(option()?.remoteGroupAccounts?.slice(0, 2).map(item => item.id)).toEqual(['default', 'plus']));
    expect(option()?.confirmedAccountCount).toBe(expected);
    await waitFor(() => expect(result.current.options.find(item => item.providerId === standalone.id)?.remotePool?.accounts).toEqual(hostAccounts));
    expect(local).toHaveBeenCalledTimes(usesLocal ? 1 : 0);
    const rendered = render(<SourceRouteDetail route={{ id: 'auto:count', name: 'Group', strategy: 'order', auto: true, sources }}
      config={{ routes: [] }} options={result.current.options} save={async () => true} onBack={() => undefined} />);
    const [groupRow, standaloneRow] = rendered.container.querySelectorAll('[data-source-route-member]');
    expect(groupRow.textContent).toContain('modelGroups.auto.computers:2');
    if (expected === 3) {
      expect(groupRow.textContent).toContain('modelGroups.auto.accounts:3');
    } else {
      expect(groupRow.textContent).not.toContain('modelGroups.auto.accounts');
    }
    expect(standaloneRow.textContent).toContain('modelGroups.auto.accounts:2');
    expect(standaloneRow.textContent).not.toContain('modelGroups.auto.computers');
  } finally {
    cleanup();
    Object.assign(window, { electronAPI: before });
    h.providers = providers;
    h.routeDevices = [];
    h.remoteCatalogs = new Map();
    setCurrentAuthDeviceId(null);
    resetSharedQuotaReadsForTest();
  }
});

it('reads the routes again when plugin engines or account pools change, coalesces in-flight refreshes, and stops once unmounted', async () => {
  let resolveSlowGet!: (value: ModelGroupsConfig) => void;
  let latestConfig: ModelGroupsConfig = { routes: [{ id: 'before-pause', name: 'Before', strategy: 'order', candidates: [] }] };
  const get = vi.fn(async () => latestConfig)
    .mockImplementationOnce(() => new Promise<ModelGroupsConfig>((resolve) => { resolveSlowGet = resolve; }));
  const engineListeners = new Set<() => void>();
  const accountListeners = new Set<(event: { providerId: string; change?: string }) => void>();
  const previous = window.electronAPI;
  setDataOwnerGeneration('owner-a', 1);
  Object.assign(window, { electronAPI: {
    modelGroups: { get },
    maker: {
      onProvidersChanged: () => () => {},
      onPluginEnginesChanged: (listener: () => void) => { engineListeners.add(listener); return () => { engineListeners.delete(listener); }; },
    },
    subscriptionAccounts: {
      onChanged: (listener: (event: { providerId: string; change?: string }) => void) => {
        accountListeners.add(listener);
        return () => { accountListeners.delete(listener); };
      },
    },
  } });
  try {
    let observedIds: string[] = [];
    let secondaryIds: string[] = [];
    const Probe = () => {
      const { config } = useModelGroups();
      observedIds = config.routes.map((route) => route.id);
      return null;
    };
    const SecondaryProbe = () => {
      const { config } = useModelGroups();
      secondaryIds = config.routes.map((route) => route.id);
      return null;
    };
    const view = render(<><Probe /><SecondaryProbe /></>);
    await act(async () => { await Promise.resolve(); });
    const firstCallCount = get.mock.calls.length;
    expect(firstCallCount).toBe(1);
    expect(engineListeners.size).toBe(1);
    expect(accountListeners.size).toBe(1);

    const thirdView = render(<SecondaryProbe />);
    latestConfig = { routes: [{ id: 'after-pause', name: 'After', strategy: 'order', candidates: [] }] };
    await act(async () => {
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'usage' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'load' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy' });
      resolveSlowGet({ routes: [{ id: 'stale-before-pause', name: 'Stale', strategy: 'order', candidates: [] }] });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(firstCallCount + 1);
    expect(observedIds).toEqual(['after-pause']);
    expect(secondaryIds).toEqual(['after-pause']);

    const before = get.mock.calls.length;
    latestConfig = { routes: [{ id: 'after-single-broadcast', name: 'Broadcast', strategy: 'order', candidates: [] }] };
    await act(async () => { for (const listener of engineListeners) listener(); await Promise.resolve(); });
    expect(get.mock.calls.length).toBe(before + 1);
    expect(observedIds).toEqual(['after-single-broadcast']);
    expect(secondaryIds).toEqual(['after-single-broadcast']);

    thirdView.unmount();
    expect(engineListeners.size).toBe(1);

    await act(async () => {
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'usage' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'load' });
      for (const listener of accountListeners) listener({ providerId: 'anthropic' });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(before + 1);

    latestConfig = { routes: [{ id: 'owner-b-route', name: 'Owner B', strategy: 'order', candidates: [] }] };
    await act(async () => {
      setDataOwnerGeneration('owner-b', 1);
      await Promise.resolve();
    });
    expect(observedIds).toEqual(['owner-b-route']);

    latestConfig = { routes: [{ id: 'owner-b-gen2-route', name: 'Owner B Gen2', strategy: 'order', candidates: [] }] };
    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
      await Promise.resolve();
    });
    expect(observedIds).toEqual(['owner-b-gen2-route']);

    view.unmount();
    expect(engineListeners.size).toBe(0);
    expect(accountListeners.size).toBe(0);

    let resolveGapGet!: (value: ModelGroupsConfig) => void;
    get.mockImplementationOnce(() => new Promise<ModelGroupsConfig>((resolve) => { resolveGapGet = resolve; }));
    const gapFirst = render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    expect(engineListeners.size).toBe(1);
    gapFirst.unmount();
    expect(engineListeners.size).toBe(0);
    latestConfig = { routes: [{ id: 'after-gap-route', name: 'After Gap', strategy: 'order', candidates: [] }] };
    const gapSecond = render(<Probe />);
    await act(async () => {
      resolveGapGet({ routes: [{ id: 'stale-before-gap', name: 'Stale Gap', strategy: 'order', candidates: [] }] });
      await Promise.resolve();
    });
    expect(observedIds).toEqual(['after-gap-route']);
    gapSecond.unmount();
    expect(engineListeners.size).toBe(0);
  } finally {
    setDataOwnerGeneration(null, 0);
    Object.assign(window, { electronAPI: previous });
  }
});

const mixed: ProviderGroupConfig = {
  strategy: 'order', autoSwitch: true,
  members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 4, paused: false }],
  localAccountIds: ['key-1'],
};

it('shows one provider as a row that opens its provider page, stating how its accounts are picked', () => {
  h.groups = { openai: mixed };
  const command = vi.fn();
  Object.assign(window, { electronAPI: { providerGroup: { command } } });
  const opened: string[] = [];
  render(
    <ProviderOpenerContext.Provider value={(source) => () => opened.push(source.providerId)}>
      <ProviderAllocationRows config={{ routes: [] } as never} />
    </ProviderOpenerContext.Provider>,
  );

  const row = document.querySelector('[data-auto-route="computers:openai"]')!;
  expect(row.textContent).toContain('modelGroups.auto.accounts:2 · modelGroups.strategy.order.title');
  expect(row.textContent).not.toContain('modelGroups.auto.computers');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(document.querySelector('[data-auto-route-member]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.providers.order.handle' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
  expect(opened).toEqual(['openai']);
  expect(command).not.toHaveBeenCalled();
});

it('lists local and shared ACP plugin engines in WholeProviderAddRow and emits their source on select', async () => {
  const localAgy = {
    key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
    name: 'Antigravity', availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  const sharedAgy = {
    ...localAgy,
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  h.localPluginEngines = [localAgy];
  h.sharedPluginDevices = [{ deviceId: 'share:dash-agy', name: '来自 dash 的分享' }];
  h.remotePluginCatalogues = new Map([['share:dash-agy', [sharedAgy]]]);
  Element.prototype.scrollIntoView ??= () => undefined;
  const onAdd = vi.fn();
  function Harness() {
    const { options } = useSourceOptions();
    return <WholeProviderAddRow options={options} taken={[]} onAdd={onAdd} />;
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.sources.addWhole' }));
  const optionLabels = (await screen.findAllByRole('option')).map((option) => option.textContent);
  expect(optionLabels).toContain('Antigravity');
  expect(optionLabels).toContain('Antigravity · 来自 dash 的分享');
  fireEvent.click(screen.getByRole('option', { name: 'Antigravity · 来自 dash 的分享' }));
  expect(onAdd).toHaveBeenCalledWith({ providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' });
  h.localPluginEngines = [];
  h.sharedPluginDevices = [];
  h.remotePluginCatalogues = new Map();
});

it('restores local allocation row when source route is hidden or member is turned off', () => {
  h.groups = { openai: {
    strategy: 'expiring', autoSwitch: true,
    members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 4, paused: false }],
    localAccountIds: ['key-1'],
  } };
  const merged = render(<ProviderAllocationRows config={{
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }] }],
  } as never} />);
  expect(document.querySelector('[data-auto-route="computers:openai"]')).toBeNull();
  merged.unmount();

  const turnedOff = render(<ProviderAllocationRows config={{
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai', off: true }] }],
  } as never} />);
  expect(document.querySelector('[data-auto-route="computers:openai"]')).toBeTruthy();
  turnedOff.unmount();

  render(<ProviderAllocationRows config={{
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', hidden: true, sources: [{ providerId: 'openai' }] }],
  } as never} />);
  expect(document.querySelector('[data-auto-route="computers:openai"]')).toBeTruthy();
});

it('renders flattened local accounts as individual toggleable sources with flat preview and no nested auto rows', async () => {
  const prevProviders = h.providers;
  h.groups = {
    openai: {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 4, paused: false }],
    },
  };
  h.providers = [
    {
      id: 'openai', name: 'OpenAI', connected: true, subscriptionAccountPool: 'openai',
      subscriptionAccountKeys: ['a', 'b'], agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'byok-1', name: 'OpenAI-Codex', connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    { id: 'old-openai', name: 'Old OpenAI alias', connected: true, subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai',
      subscriptionAccountPool: 'openai', agents: ['codex'], routing: {}, models: {} },
  ];
  const readPool = vi.fn(async () => ({
    provider: 'openai',
    providerId: 'openai',
    strategy: 'expiring',
    accounts: [
      { id: 'default', identity: 'first@example.com', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
      { id: 'second', identity: 'second@example.com', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
    ],
  }));
  const resolveMock = vi.fn(async () => ({
    outcome: 'routed',
    groupName: 'OpenAI',
    route: { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
    modelName: 'GPT-6.2',
    sourceName: 'OpenAI · first@example.com',
    why: 'expiring',
    quota: { usedPercent: 18, resetAtMs: Date.now() + 7_200_000, windowMs: 18_000_000 },
    trace: [
      {
        agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2',
        modelName: 'GPT-6.2', sourceName: 'OpenAI · first@example.com', state: 'picked', why: 'expiring',
        quota: { usedPercent: 18, resetAtMs: Date.now() + 7_200_000, windowMs: 18_000_000 },
      },
      {
        agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2',
        modelName: 'GPT-6.2', sourceName: 'OpenAI · second@example.com', state: 'standby', why: 'standby',
        quota: { usedPercent: 55, resetAtMs: Date.now() + 14_400_000, windowMs: 18_000_000 },
      },
      {
        agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6.2',
        modelName: 'GPT-6.2', sourceName: 'OpenAI-Codex', state: 'standby', why: 'standby',
        quota: null,
      },
    ],
  }));
  const save = vi.fn(async (change: (latest: Record<string, unknown>) => Record<string, unknown>) => {
    change({
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [
          { providerId: 'openai', accountId: 'default' },
          { providerId: 'openai', accountId: 'second' },
          { providerId: 'byok-1' },
        ],
      }],
    });
    return true;
  });
  Object.assign(window, {
    electronAPI: {
      subscriptionAccounts: { command: readPool, onChanged: () => () => undefined },
      modelGroups: { resolve: resolveMock },
    },
  });
  try {
    const expandedRoute = {
      id: 'src:openai-gpt',
      name: 'GPT-6.2',
      strategy: 'expiring' as const,
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [
        { agentKind: 'codex' as const, providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
        { agentKind: 'codex' as const, providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
        { agentKind: 'codex' as const, providerId: 'byok-1', model: 'gpt-6.2' },
      ],
    };
    const onAdd = vi.fn();
    function Harness() {
      const { options } = useSourceOptions();
      return (
        <>
          <SourceRouteDetail
            route={{
              id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
              sources: [
                { providerId: 'openai', accountId: 'default' },
                { providerId: 'openai', accountId: 'second' },
                { providerId: 'byok-1' },
              ],
            }}
            config={{ routes: [expandedRoute] } as never}
            options={options}
            save={save as never}
            onBack={vi.fn()}
          />
          <WholeProviderAddRow options={options} taken={[]} onAdd={onAdd} />
        </>
      );
    }
    render(<Harness />);
    await screen.findByText('first@example.com');
    await screen.findByText('second@example.com');
    expect(document.querySelector('[data-auto-route^="accounts:"]')).toBeNull();
    expect(document.querySelector('[data-auto-route^="computers:"]')).toBeNull();
    expect(screen.queryByText(/modelGroups\.auto\.accounts/)).toBeNull();
    const rows = [0, 1, 2].map((i) => document.querySelector(`[data-source-route-member="${i}"]`)?.textContent ?? '');
    expect(rows[0]).toContain('first@example.com');
    expect(rows[0]).not.toContain('OpenAI · first@example.com');
    expect(rows[1]).toContain('second@example.com');
    expect(rows[1]).not.toContain('OpenAI · second@example.com');
    expect(rows[2]).toContain('OpenAI-Codex');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'modelGroups.settings.try.run' }));
    });
    const preview = await screen.findByTestId('model-group-preview');
    expect(preview.textContent).toContain('GPT-6.2 · OpenAI · first@example.com');
    expect(preview.textContent).toContain('GPT-6.2 · OpenAI · second@example.com');
    expect(preview.textContent).toContain('GPT-6.2 · OpenAI-Codex');

    fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.sources.addWhole' }));
    expect(screen.queryByRole('option', { name: /Old OpenAI alias/ })).toBeNull();
    expect(readPool).not.toHaveBeenCalledWith(expect.objectContaining({ providerId: 'old-openai' }));
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI · second@example.com' }));
    expect(onAdd).toHaveBeenCalledWith({ providerId: 'openai', accountId: 'second' });
  } finally {
    h.providers = prevProviders;
    h.groups = {};
  }
});

it('lets the user choose which models a provider route shows, following the members by default and keeping disabled models apart', async () => {
  h.groups = {};
  const prevProviders = h.providers;
  h.providers = [
    { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-new', name: 'GPT New' }, { id: 'gpt-old', name: 'GPT Old' }, { id: 'gpt-niche', name: 'GPT Niche', defaultEnabled: false }] } },
    { id: 'key-1', name: 'Fixture key', connected: true, agents: [], routing: {}, models: {} },
  ];
  const child = (id: string, name: string, model: string, extra: { hidden?: boolean } = {}) => ({
    id, name, strategy: 'expiring', candidates: [{ agentKind: 'codex', providerId: 'openai', model }],
    parent: { id: 'auto:openai', name: 'OpenAI', model },
    ...(extra.hidden ? { hidden: true } : {}),
  });
  const route = {
    id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }, { providerId: 'key-1' }], auto: true,
    modelShown: { 'gpt-old': false }, stoppedModels: [{ model: 'gpt-stopped', name: 'GPT Stopped' }],
  };
  const config = {
    routes: [
      child('src:a', 'GPT New', 'gpt-new'),
      child('src:b', 'GPT Old', 'gpt-old', { hidden: true }),
      child('src:c', 'GPT Niche', 'gpt-niche'),
    ],
    sourceRoutes: [route], autoModelShown: { 'auto:openai': { 'gpt-old': false } },
  } as unknown as ModelGroupsConfig;
  const changes: ModelGroupsConfig[] = [];
  const save = vi.fn(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => { changes.push(change(config)); return true; });
  function Harness() {
    const { options } = useSourceOptions();
    return (<>
      <SourceRouteRow route={route as never} config={config} options={options} onOpen={() => undefined} />
      <SourceRouteDetail route={route as never} config={config} options={options} save={save} onBack={() => undefined} />
    </>);
  }
  try {
  render(<Harness />);
  expect(document.querySelector('[data-source-route="auto:openai"]')!.textContent).toContain('modelGroups.sources.models:1');
  expect(screen.getByTestId('preview-models').textContent).toBe('GPT New');
  const switches = screen.getAllByRole('switch', { name: 'modelGroups.sources.showModel' });
  expect(switches.map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
  expect(document.querySelector('[data-source-route-model="gpt-niche"]')!.textContent).toContain('modelGroups.sources.memberHidden');
  expect(document.querySelector('[data-source-route-model="gpt-new"]')!.textContent).not.toContain('modelGroups.sources.memberHidden');
  const stopped = document.querySelector('[data-source-route-stopped-model="gpt-stopped"]')!;
  expect(stopped.textContent).toContain('GPT Stopped');
  expect(stopped.querySelector('[role="switch"]')).toBeNull();
  fireEvent.click(switches[0]!);
  fireEvent.click(switches[1]!);
  fireEvent.click(switches[2]!);
  await vi.waitFor(() => expect(changes).toHaveLength(3));
  expect(changes[0]!.autoModelShown).toEqual({ 'auto:openai': { 'gpt-old': false, 'gpt-new': false } });
  expect(normalizeModelGroupsConfig(changes[1]).autoModelShown).toBeUndefined();
  expect(changes[1]!.sourceRoutes).toBe(config.sourceRoutes);
  expect(changes[2]!.autoModelShown).toEqual({ 'auto:openai': { 'gpt-old': false, 'gpt-niche': true } });
  } finally {
    h.providers = prevProviders;
  }
});

it('refreshes model groups when received provider shares or shared catalogs change', async () => {
  const get = vi.fn(async () => ({ routes: [] }));
  const shareListeners = new Set<() => void>();
  const remotePushListeners = new Set<(event: { deviceId: string; channel: string }) => void>();
  const previous = window.electronAPI;
  Object.assign(window, {
    electronAPI: {
      modelGroups: { get },
      maker: { onProvidersChanged: () => () => {}, onPluginEnginesChanged: () => () => {} },
      providerShare: {
        onReceivedChanged: (listener: () => void) => {
          shareListeners.add(listener);
          return () => { shareListeners.delete(listener); };
        },
      },
      deviceLink: {
        onRemotePush: (listener: (event: { deviceId: string; channel: string }) => void) => {
          remotePushListeners.add(listener);
          return () => { remotePushListeners.delete(listener); };
        },
      },
    },
  });
  try {
    const Probe = () => { useModelGroups(); return null; };
    const view = render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    const base = get.mock.calls.length;
    expect(shareListeners.size).toBe(1);
    expect(remotePushListeners.size).toBe(1);

    await act(async () => { for (const listener of shareListeners) listener(); await Promise.resolve(); });
    expect(get.mock.calls.length).toBe(base + 1);

    await act(async () => {
      for (const listener of remotePushListeners) listener({ deviceId: 'peer-mac', channel: 'maker:provider:changed' });
      for (const listener of remotePushListeners) listener({ deviceId: 'share:agy-1', channel: 'other:channel' });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(base + 1);

    await act(async () => {
      for (const listener of remotePushListeners) listener({ deviceId: 'share:agy-1', channel: 'maker:provider:changed' });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(base + 2);

    view.unmount();
    expect(shareListeners.size).toBe(0);
    expect(remotePushListeners.size).toBe(0);
  } finally {
    Object.assign(window, { electronAPI: previous });
  }
});

it('shows standalone received shared plugin engines in ProviderAllocationRows and preserves paused share names in useSourceOptions', () => {
  const prevGroups = h.groups;
  const shareProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const shareDeviceId = 'share:share-agy-1';
  const sharedAgy = {
    key: '_root__cindy-antigravity-acp:agy',
    providerId: shareProviderId,
    ghostId: '_root__cindy-antigravity-acp',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  h.groups = {};
  h.localPluginEngines = [];
  h.sharedPluginDevices = [{ deviceId: shareDeviceId, name: '来自朋友的分享' }];
  h.remotePluginCatalogues = new Map([[shareDeviceId, [sharedAgy]]]);
  h.receivedShares = [{
    shareId: 'share-agy-1',
    providerId: shareProviderId,
    providerLabel: 'Antigravity',
    ownerDisplayName: '朋友',
    paused: false,
  }];
  try {
    const opened: Array<{ providerId: string; agentDeviceId?: string }> = [];
    const openCtx = (source: { providerId: string; agentDeviceId?: string }) => () => opened.push(source);

    const standalone = render(
      <ProviderOpenerContext.Provider value={openCtx}>
        <ProviderAllocationRows config={{ routes: [], sourceRoutes: [] } as never} />
      </ProviderOpenerContext.Provider>,
    );
    const row = document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)!;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain('Antigravity');
    expect(row.textContent).toContain('来自朋友的分享');
    fireEvent.click(row);
    expect(opened).toEqual([{ providerId: shareProviderId, agentDeviceId: shareDeviceId }]);
    standalone.unmount();

    const sameModels = render(
      <ProviderAllocationRows config={{
        routes: [],
        sourceRoutes: [{
          id: 'auto:anthropic',
          name: 'Anthropic',
          strategy: 'expiring',
          sources: [{ providerId: 'anthropic' }, { providerId: shareProviderId, agentDeviceId: shareDeviceId, sameModelsOnly: true }],
        }],
      } as never} />,
    );
    expect(document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)).toBeTruthy();
    sameModels.unmount();

    const merged = render(
      <ProviderAllocationRows config={{
        routes: [],
        sourceRoutes: [{
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          sources: [{ providerId: shareProviderId, agentDeviceId: shareDeviceId }],
        }],
      } as never} />,
    );
    expect(document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)).toBeNull();
    merged.unmount();

    const hiddenRoute = render(
      <ProviderAllocationRows config={{
        routes: [],
        sourceRoutes: [{
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          hidden: true,
          sources: [{ providerId: shareProviderId, agentDeviceId: shareDeviceId }],
        }],
      } as never} />,
    );
    expect(document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)).toBeTruthy();
    hiddenRoute.unmount();

    h.sharedPluginDevices = [{ deviceId: shareDeviceId, name: '来自朋友的分享' }];
    h.remotePluginCatalogues = new Map();
    h.receivedShares = [{
      shareId: 'share-agy-1',
      providerId: shareProviderId,
      providerLabel: 'Antigravity',
      ownerDisplayName: '朋友',
      paused: true,
    }];
    let capturedOptions: SourceOption[] = [];
    function OptionsProbe() {
      capturedOptions = useSourceOptions([shareDeviceId]).options;
      return null;
    }
    const probe = render(<OptionsProbe />);
    expect(capturedOptions).toContainEqual(expect.objectContaining({
      providerId: shareProviderId,
      agentDeviceId: shareDeviceId,
      label: 'Antigravity · 来自朋友的分享',
      usable: false,
    }));
    probe.unmount();
  } finally {
    h.groups = prevGroups;
    h.localPluginEngines = [];
    h.sharedPluginDevices = [];
    h.remotePluginCatalogues = new Map();
    h.receivedShares = [];
  }
});

it('starts every source at primary and saves only the selected row in automatic routes', async () => {
  const prevProviders = h.providers;
  const prevGroups = h.groups;
  Element.prototype.scrollIntoView ??= () => undefined;
  h.groups = {};
  h.providers = [
    {
      id: 'openai', name: 'OpenAI', source: 'builtin', connected: true,
      access: { kind: 'subscription', product: 'ChatGPT' },
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'byok-1', name: 'OpenAI-Codex', source: 'organization', connected: true,
      auth: { method: 'managed' }, access: { kind: 'managed' },
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'byok-codex/gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'openai-api', name: 'OpenAI API', source: 'user', connected: true,
      auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
  ];
  try {
    let latestConfig: ModelGroupsConfig = {
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'openai' },
          { providerId: 'byok-1' },
          { providerId: 'openai-api' },
        ],
      }],
    };
    const save = vi.fn(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
      latestConfig = normalizeModelGroupsConfig(change(latestConfig));
      return true;
    });
    function Harness({ strategy = 'expiring' as const }: { strategy?: 'expiring' | 'order' }) {
      const { options } = useSourceOptions();
      const base = latestConfig.sourceRoutes![0];
      const route = { ...base, strategy, sources: latestConfig.autoSources?.['auto:openai'] ?? base.sources };
      return <SourceRouteDetail route={route} config={latestConfig} options={options} save={save} onBack={() => undefined} />;
    }
    const view = render(<Harness />);
    const tiers = () => [...document.querySelectorAll<HTMLElement>('[data-model-group-source-tier]')].map((el) => el.dataset.modelGroupSourceTier);
    expect(tiers()).toEqual(['primary', 'primary', 'primary']);

    const byok = within(document.querySelector<HTMLElement>('[data-source-route-provider="byok-1"]')!);
    fireEvent.click(byok.getByRole('combobox', { name: /modelGroups.settings.tierAria/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'modelGroups.settings.tierOptions.secondary' }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(latestConfig.autoSources?.['auto:openai']).toEqual([
      { providerId: 'openai' },
      { providerId: 'byok-1', tier: 'secondary' },
      { providerId: 'openai-api' },
    ]);
    view.rerender(<Harness />);
    expect(tiers()).toEqual(['primary', 'secondary', 'primary']);

    view.rerender(<Harness strategy="order" />);
    expect(document.querySelectorAll('[data-model-group-source-tier]')).toHaveLength(0);
    view.unmount();
  } finally {
    h.providers = prevProviders;
    h.groups = prevGroups;
  }
});

it.each([true, false])('keeps the selected tier when a mixed source changes its billing endpoints (auto: %s)', async (auto) => {
  const previousProviders = h.providers;
  Element.prototype.scrollIntoView ??= () => undefined;
  const coding = { upstream: 'https://api.kimi.com/coding/v1' };
  const mixed = {
    id: 'mixed', name: 'Mixed billing', source: 'user', connected: true,
    auth: { method: 'apiKey' }, access: { kind: 'api' }, agents: ['claude-code', 'pi'],
    routing: { 'claude-code': coding, pi: { upstream: 'https://api.kimi.com/v1' } },
    models: { 'claude-code': [{ id: 'kimi-a', name: 'Kimi A' }], pi: [{ id: 'kimi-b', name: 'Kimi B' }] },
  };
  h.providers = [mixed];
  const routeId = auto ? 'auto:kimi' : 'mine';
  let config: ModelGroupsConfig = {
    routes: [],
    sourceRoutes: [{ id: routeId, name: 'Kimi', strategy: 'expiring', auto: auto ? true : undefined, sources: [{ providerId: mixed.id }] }],
  };
  const save = vi.fn(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
    config = normalizeModelGroupsConfig(change(config));
    return true;
  });
  const source = () => config.autoSources?.[routeId]?.[0] ?? config.sourceRoutes![0].sources[0];
  function Harness() {
    const { options } = useSourceOptions();
    const route = { ...config.sourceRoutes![0], sources: [source()] };
    return <SourceRouteDetail route={route} config={config} options={options} save={save} onBack={() => undefined} />;
  }
  const control = () => screen.getByRole('combobox', { name: /modelGroups.settings.tierAria/ });
  try {
    const rendered = render(<Harness />);
    const choose = async (label: string) => {
      fireEvent.click(control());
      fireEvent.click(await screen.findByRole('option', { name: label }));
      rendered.rerender(<Harness />);
    };
    expect(control().textContent).toContain('modelGroups.settings.tierOptions.primary');
    expect(source().tier).toBeUndefined();
    for (const tier of ['fallback', 'primary', 'secondary'] as const) {
      await choose('modelGroups.settings.tierOptions.' + tier);
      expect(source().tier).toBe(tier);
    }

    h.providers = [{ ...mixed, routing: { 'claude-code': coding, pi: coding } }];
    rendered.rerender(<Harness />);
    expect(control().textContent).toContain('modelGroups.settings.tierOptions.secondary');
  } finally {
    h.providers = previousProviders;
  }
});

it('shows a billing hold and preserves its weight while waiting for an unknown source', () => {
  const source = { providerId: 'openai', accountId: 'key', weight: 2 };
  const unknown = { providerId: 'other', agentDeviceId: 'unread-device' };
  const ready = { providerId: 'ready' };
  const route = { id: 'auto:test', auto: true as const, name: 'Demo', strategy: 'weighted' as const, sources: [source, unknown, ready] };
  const options: SourceOption[] = [
    { key: modelGroupSourceKey({ providerId: 'openai' }), providerId: 'openai', label: 'Pool', usable: true,
      pool: { providerId: 'openai', configured: true, strategy: 'order' as const, accounts: [
        { id: 'key', paused: false, status: 'unavailable' as const, running: 0, limit: 1, weight: 1, directory: '',
          apiKey: { connectionId: 'key-connection', checks: [{ agent: 'codex' as const, blocked: true as const,
            result: { ok: false, code: 'QUOTA_EXCEEDED' as const } }] } },
      ] } },
    { key: modelGroupSourceKey(source), ...source, label: 'Demo key', usable: false },
    { key: modelGroupSourceKey(ready), ...ready, label: 'Demo subscription', usable: true },
  ];
  const props = { config: { routes: [], sourceRoutes: [route] }, options, save: async () => true, onBack: () => {} };
  const view = render(<SourceRouteDetail {...props} route={route} />);
  expect(screen.getByText('modelGroups.settings.billingRecovery')).toBeTruthy();
  expect(view.container.querySelector('[data-source-route-member="0"]')!.className).toContain('opacity-60');
  const unread = view.container.querySelector('[data-source-route-member="1"]')!;
  expect(unread.textContent).not.toContain('modelGroups.settings.temporarilyUnavailable');
  expect(unread.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  const keyRow = view.container.querySelector('[data-source-route-member="0"]')!;
  expect(keyRow.querySelector('input')?.value).toBe('2');
  expect(keyRow.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  view.rerender(<SourceRouteDetail {...props} route={{ ...route, sources: [{ ...source, off: true }, unknown, ready] }} />);
  expect(keyRow.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  expect(keyRow.textContent).not.toContain('modelGroups.why.off');
  expect(keyRow.textContent).not.toContain('modelGroups.settings.billingRecovery');
  const pool = options[0]!.pool!;
  const account = pool.accounts[0]!;
  const rateLimited = { agent: 'codex' as const, result: { ok: false, code: 'RATE_LIMITED' as const } };
  const invalidKey = { agent: 'pi' as const, blocked: true as const, result: { ok: false, code: 'AUTH_INVALID' as const } };
  const changeChecks = (checks: NonNullable<typeof account.apiKey>['checks']) => {
    const updated = { ...pool, accounts: [{ ...account, apiKey: { ...account.apiKey!, checks } }] };
    view.rerender(<SourceRouteDetail {...props} route={route} options={[{ ...options[0]!, pool: updated }, ...options.slice(1)]} />);
  };
  const ordinaryText = keyRow.textContent;
  for (const checks of [[rateLimited], [{ ...rateLimited, blocked: true as const }], [rateLimited, invalidKey]]) {
    changeChecks(checks);
    expect(keyRow.className).not.toContain('opacity-60');
    expect(keyRow.textContent).toBe(ordinaryText);
  }
  changeChecks([invalidKey]);
  expect(keyRow.className).toContain('opacity-60');
  expect(screen.getByText('modelGroups.settings.invalidKey')).toBeTruthy();
});

it('tells on the source switch what happens to sessions, depending on whether another source can take over', () => {
  const a = { providerId: 'a' };
  const b = { providerId: 'b' };
  const route: ModelGroupSourceRoute = { id: 'auto:hint', auto: true, name: 'Demo', strategy: 'order', sources: [a, b] };
  const options: SourceOption[] = [
    { key: modelGroupSourceKey(a), ...a, label: 'A', usable: true },
    { key: modelGroupSourceKey(b), ...b, label: 'B', usable: true },
  ];
  const detail = (next: ModelGroupSourceRoute, nextOptions = options) => <SourceRouteDetail route={next}
    config={{ routes: [], sourceRoutes: [next] }} options={nextOptions} localProvidersLoaded
    save={async () => true} onBack={() => {}} />;
  const view = render(detail(route));
  const hintOf = (index: number) => view.container
    .querySelector(`[data-source-route-member="${index}"] [role="switch"]`)!
    .closest('[data-tip]')!
    .getAttribute('data-tip');

  expect(hintOf(0)).toBe('modelGroups.settings.sourceOffHint');
  expect(hintOf(1)).toBe('modelGroups.settings.sourceOffHint');

  view.rerender(detail({ ...route, sources: [a, { ...b, off: true }] }));
  expect(hintOf(0)).toBe('modelGroups.settings.sourceOffHintNoAlternative');
  expect(hintOf(1)).toBe('modelGroups.settings.sourceOffHint');

  view.rerender(detail(route, [options[0]!]));
  expect(view.container.querySelector('[data-source-route-member="1"]')!.textContent).toContain('modelGroups.settings.notConnected');
  expect(hintOf(0)).toBe('modelGroups.settings.sourceOffHintNoAlternative');
  expect(hintOf(1)).toBe('modelGroups.settings.sourceOffHint');
});

it('marks a removed local provider and named account once their catalogs are known', () => {
  const route = { id: 'auto:demo', name: 'Demo', strategy: 'order' as const, sources: [
    { providerId: 'deleted' }, { providerId: 'pool', accountId: 'gone' }, { providerId: 'remote', agentDeviceId: 'elsewhere' },
  ] };
  const parent = { key: modelGroupSourceKey({ providerId: 'pool' }), providerId: 'pool', label: 'Pool', usable: true };
  const detail = (localProvidersLoaded: boolean, options: SourceOption[]) => <SourceRouteDetail route={route}
    config={{ routes: [], sourceRoutes: [route] }} options={options} localProvidersLoaded={localProvidersLoaded}
    save={async () => true} onBack={() => {}} />;
  const view = render(detail(false, [parent]));
  expect(screen.queryByText('modelGroups.settings.notConnected')).toBeNull();
  view.rerender(detail(true, [parent]));
  const row = (index: number) => view.container.querySelector(`[data-source-route-member="${index}"]`)!;
  expect(row(0).textContent).toContain('modelGroups.settings.notConnected');
  expect(row(1).textContent).not.toContain('modelGroups.settings.notConnected');
  view.rerender(detail(true, [{ ...parent, pool: { providerId: 'pool', configured: true, strategy: 'order', accounts: [] } }]));
  expect(row(1).textContent).toContain('modelGroups.settings.notConnected');
  expect(row(2).textContent).not.toContain('modelGroups.settings.notConnected');
});

it.each([true, false])('shows the pool credits note only while an account has credits (%s)', hasCredits => {
  const source = { providerId: 'pool' };
  const options: SourceOption[] = [{
    key: modelGroupSourceKey(source), ...source, label: 'Pool', usable: true,
    pool: { providerId: 'pool', kind: 'openai', configured: true, strategy: 'order', accounts: [
      { id: 'sub', status: 'limited', weight: 1, limit: 1, paused: false, running: 0, directory: '',
        usage: { codex: { buckets: {}, credits: { hasCredits, unlimited: false, balance: hasCredits ? '10' : '0' } } } },
      { id: 'other', status: 'ready', weight: 1, limit: 1, paused: false, running: 0, directory: '' },
    ] },
  }];
  render(<SourceRouteDetail config={{ routes: [] }}
    route={{ id: 'auto:pool', name: 'Pool', strategy: 'order', sources: [source] }}
    options={options} save={async () => true} onBack={() => {}} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(Boolean(screen.queryByText('modelGroups.settings.poolCreditsNote'))).toBe(hasCredits);
});

it.each([
  { used: 34, balance: '29000', left: 66, tone: '--text-secondary' },
  { used: 69, balance: null, left: 31, tone: '--text-secondary' },
  { used: 70, balance: null, left: 30, tone: '--quota-bar-warn' },
  { used: 90, balance: '0', left: 10, tone: '--quota-bar-crit' },
])('colors the subscription percentage by quota at $left%', ({ used, balance, left, tone }) => {
  const source = { providerId: 'openai' };
  const options: SourceOption[] = [{
    ...source, key: modelGroupSourceKey(source), label: 'OpenAI', usable: true,
    pool: { providerId: 'openai', kind: 'openai', configured: true, strategy: 'order', accounts: [
      { id: 'sub', status: 'ready', weight: 1, limit: 1, paused: false, running: 0, directory: '',
        usage: { codex: {
          buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(),
            primary: { usedPercent: used, resetsAt: null, windowMinutes: 300 },
            secondary: { usedPercent: 20, resetsAt: null, windowMinutes: 10_080 } } },
          credits: balance === null ? null : { hasCredits: true, unlimited: false, balance },
        } } },
    ] },
  }];
  const { container } = render(<SourceRouteDetail config={{ routes: [] }}
    route={{ id: 'auto:openai', name: 'OpenAI', strategy: 'order', sources: [source] }}
    options={options} save={async () => true} onBack={() => {}} />);
  const percent = container.querySelector('[data-source-quota-percent]');
  expect(percent?.textContent).toBe(`${left}%`);
  expect(percent?.className).toContain(tone);
  const credits = container.querySelector('[data-source-credits-balance]');
  if (left === 66) expect(credits?.className).toContain('--text-secondary');
  else expect(credits).toBeNull();
  expect(!!screen.queryByRole('checkbox')).toBe(left === 66);
});

it('shows the quota reset until the subscription recovers', () => {
  const source = { providerId: 'pool', accountId: 'sub' };
  const ready = { providerId: 'other' };
  const route = { id: 'auto:pool', name: 'Pool', strategy: 'rotate' as const, sources: [source, ready] };
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const time = new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const renderDetail = (status: 'limited' | 'ready', credits: 'available' | 'unknown' | null = null, resetsAt: number | null = reset, allowCredits?: true) => {
    const bucket = (id: string, usedPercent: number) => ({
      limitId: id, limitName: id, updatedAt: Date.now(), secondary: null, primary: { windowMinutes: 300, usedPercent, resetsAt },
    });
    const options: SourceOption[] = [
      { key: modelGroupSourceKey({ providerId: 'pool' }), providerId: 'pool', label: 'Pool', usable: true,
        pool: { providerId: 'pool', kind: credits ? 'openai' : 'anthropic', configured: true, strategy: 'order', accounts: [
          { id: 'sub', status, weight: 1, limit: 1, paused: false, running: 0, directory: '',
            usage: credits ? { codex: { buckets: { codex: bucket('codex', status === 'limited' ? 100 : 20), spark: bucket('gpt-spark', 10) }, credits: credits === 'available' ? { hasCredits: true, unlimited: false, balance: '10' } : null } }
              : { claude: { fiveHour: { utilization: 100, resetsAt } } } },
        ] } },
      { key: modelGroupSourceKey(source), ...source, label: 'Subscription', usable: true },
      { key: modelGroupSourceKey(ready), ...ready, label: 'Other', usable: true },
    ];
    return <SourceRouteDetail config={{ routes: [] }} route={{ ...route, sources: [{ ...source, allowCredits }, ready] }}
      options={options} save={async () => true} onBack={() => {}} />;
  };
  const shown = new RegExp(`${time}$`);
  const member = () => view.container.querySelector('[data-source-route-member="0"]')!;
  const view = render(renderDetail('limited'));
  expect(screen.getByText(shown)).toBeTruthy();
  view.rerender(renderDetail('ready'));
  expect(screen.queryByText(shown)).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  view.rerender(renderDetail('ready', 'available'));
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  expect(member().className).not.toContain('opacity-60');
  view.rerender(renderDetail('limited', 'available'));
  expect(screen.queryByText(shown)).toBeNull();
  expect(member().className).toContain('opacity-60');
  view.rerender(renderDetail('limited', 'available', reset, true));
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  expect(member().className).not.toContain('opacity-60');
  view.rerender(renderDetail('limited', 'unknown'));
  expect(screen.getByText(shown)).toBeTruthy();
  expect(member().querySelector('[data-source-quota-percent]')).toBeNull();
  expect(member().textContent?.trimEnd().endsWith('·')).toBe(false);
  expect(screen.queryByText('modelGroups.settings.temporarilyUnavailable')).toBeNull();
  view.rerender(renderDetail('limited', null, null));
  expect(member().className).not.toContain('opacity-60');
});

it('strips stale generated single-account email suffixes, honors account labels, and shows container hints only when non-redundant', async () => {
  const prevProviders = h.providers;
  const prevGroups = h.groups;
  Element.prototype.scrollIntoView ??= () => undefined;
  h.groups = {};
  h.providers = [
    {
      id: 'openai-sub-a1b2c3d4', name: 'OpenAI · sub1@huang.co', source: 'builtin', connected: true,
      subscriptionPool: 'openai', subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['k1', 'k2'],
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'openai-sub-custom', name: '工作池', source: 'builtin', customName: true, connected: true,
      subscriptionPool: 'openai', subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['k3', 'k4'],
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'byok-1', name: 'OpenAI-Codex', source: 'organization', connected: true,
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
  ];
  const readPool = vi.fn(async ({ providerId }: { providerId: string }) => (
    providerId === 'openai-sub-custom'
      ? {
          provider: 'openai', providerId, strategy: 'expiring',
          accounts: [
            { id: 'c1', identity: 'work1@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
            { id: 'c2', identity: 'work2@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
          ],
        }
      : {
          provider: 'openai', providerId, strategy: 'expiring',
          accounts: [
            { id: 'a1', label: '主号', identity: 'sub1@huang.co', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
            { id: 'a2', identity: 'dashhuang@gmail.com', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
          ],
        }
  ));
  Object.assign(window, {
    electronAPI: {
      subscriptionAccounts: { command: readPool, onChanged: () => () => undefined },
    },
  });
  try {
    function Harness({ routeName, auto }: { routeName: string; auto?: true }) {
      const { options } = useSourceOptions();
      const route: ModelGroupSourceRoute = {
        id: auto ? 'auto:openai' : 'custom-route',
        name: routeName,
        strategy: 'expiring',
        ...(auto ? { auto } : {}),
        sources: [
          { providerId: 'openai-sub-a1b2c3d4', accountId: 'a1' },
          { providerId: 'openai-sub-a1b2c3d4', accountId: 'a2' },
          { providerId: 'openai-sub-custom', accountId: 'c1' },
          { providerId: 'byok-1' },
        ],
      };
      return (
        <>
          <SourceRouteDetail route={route} config={{ routes: [] } as never} options={options} save={async () => true} onBack={() => undefined} />
          <WholeProviderAddRow options={options} taken={[]} onAdd={vi.fn()} />
        </>
      );
    }
    const view = render(<Harness routeName="OpenAI" auto />);
    await screen.findByText('主号');
    await screen.findByText('dashhuang@gmail.com');

    const row = (index: number) => view.container.querySelector(`[data-source-route-member="${index}"]`)!.textContent ?? '';
    expect(row(0)).toContain('主号');
    expect(row(0)).toContain('sub1@huang.co');
    expect(row(0)).not.toContain('OpenAI');
    expect(row(1)).toContain('dashhuang@gmail.com');
    expect(row(1)).not.toContain('sub1@huang.co');
    expect(row(1)).not.toContain('OpenAI');
    expect(row(2)).toContain('work1@example.test');
    expect(row(2)).toContain('工作池');
    expect(row(3)).toContain('OpenAI-Codex');

    fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.sources.addWhole' }));
    const optionTexts = (await screen.findAllByRole('option')).map((item) => item.textContent);
    expect(optionTexts).toContain('OpenAI · 主号');
    expect(optionTexts).toContain('OpenAI · dashhuang@gmail.com');
    expect(optionTexts).toContain('工作池 · work1@example.test');
    expect(optionTexts.some((text) => text?.includes('sub1@huang.co · '))).toBe(false);

    view.rerender(<Harness routeName="主力编程" />);
    expect(row(0)).toContain('OpenAI · sub1@huang.co');
    expect(row(1)).toContain('OpenAI');
    expect(row(1)).not.toContain('sub1@huang.co');
    view.unmount();

    h.providers = [
      {
        id: 'anthropic-sub-1', name: 'Claude · alice@example.test', source: 'builtin', connected: true,
        subscriptionPool: 'anthropic', subscriptionAccountPool: 'anthropic', subscriptionAccountKeys: ['c1', 'c2'],
        agents: ['claude-code'], routing: { 'claude-code': {} }, models: { 'claude-code': [] },
      },
      {
        id: 'openai-paused-pool', name: 'OpenAI · default@example.test', source: 'builtin', connected: true,
        subscriptionPool: 'openai', subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['p1', 'p2'],
        openAiAccount: { source: 'oauth', identity: 'default@example.test' },
        agents: ['codex'], routing: { codex: {} }, models: { codex: [] },
      },
    ];
    Object.assign(window, {
      electronAPI: {
        subscriptionAccounts: {
          command: vi.fn(async ({ providerId }: { providerId: string }) => (
            providerId === 'anthropic-sub-1'
              ? {
                  provider: 'anthropic', providerId, strategy: 'expiring',
                  accounts: [
                    { id: 'a1', identity: 'alice@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
                    { id: 'a2', identity: 'bob@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
                  ],
                }
              : {
                  provider: 'openai', providerId, strategy: 'expiring',
                  accounts: [
                    { id: 'p1', identity: 'default@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: true },
                    { id: 'p2', identity: 'second@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: true },
                  ],
                }
          )),
          onChanged: () => () => undefined,
        },
      },
    });
    function AliasHarness() {
      const { options } = useSourceOptions();
      const route: ModelGroupSourceRoute = {
        id: 'auto:anthropic',
        name: 'Anthropic',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'anthropic-sub-1', accountId: 'a1' },
          { providerId: 'openai-paused-pool' },
        ],
      };
      return <SourceRouteDetail route={route} config={{ routes: [] } as never} options={options} save={async () => true} onBack={() => undefined} />;
    }
    const aliasView = render(<AliasHarness />);
    await screen.findByText('alice@example.test');
    const claudeRow = aliasView.container.querySelector('[data-source-route-member="0"]')!.textContent ?? '';
    expect(claudeRow).toContain('alice@example.test');
    expect(claudeRow).not.toContain('Claude');
    const pausedPoolRow = aliasView.container.querySelector('[data-source-route-member="1"]')!.textContent ?? '';
    expect(pausedPoolRow).toContain('OpenAI');
    expect(pausedPoolRow).not.toContain('default@example.test');
    aliasView.unmount();
  } finally {
    h.providers = prevProviders;
    h.groups = prevGroups;
  }
});

it('lets users rename an automatic smart provider inline and restore its default name', async () => {
  const changes: ModelGroupsConfig[] = [];
  let current: ModelGroupsConfig = {
    routes: [],
    sourceRoutes: [{
      id: 'auto:openai',
      name: 'OpenAI',
      strategy: 'expiring',
      auto: true,
      sources: [{ providerId: 'openai' }, { providerId: 'openai-2' }],
    }],
  };
  const save = async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
    current = change(current);
    changes.push(current);
    return true;
  };
  const options: SourceOption[] = [
    { key: modelGroupSourceKey({ providerId: 'openai' }), providerId: 'openai', label: 'OpenAI', usable: true },
    { key: modelGroupSourceKey({ providerId: 'openai-2' }), providerId: 'openai-2', label: 'OpenAI 2', usable: true },
  ];
  const view = render(
    <SourceRouteDetail route={current.sourceRoutes![0]!} config={current} options={options} save={save} onBack={() => undefined} />,
  );
  expect(view.container.querySelector('[data-model-group-reset-name]')).toBeNull();
  fireEvent.click(view.container.querySelector('[data-model-group-title-edit]')!);
  const input = view.container.querySelector('[data-model-group-title-input]') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '主力号池 (2)' } });
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' });
  });
  expect(changes).toHaveLength(1);
  expect(changes[0]!.autoName).toEqual({ 'auto:openai': '主力号池 (2)' });

  const renamedRoute: ModelGroupSourceRoute = {
    ...current.sourceRoutes![0]!,
    name: '主力号池 (2)',
    customName: true,
  };
  view.rerender(
    <SourceRouteDetail route={renamedRoute} config={{ ...current, sourceRoutes: [renamedRoute] }} options={options} save={save} onBack={() => undefined} />,
  );
  const resetButton = view.container.querySelector('[data-model-group-reset-name]')!;
  expect(resetButton).toBeTruthy();
  await act(async () => {
    fireEvent.click(resetButton);
  });
  expect(changes).toHaveLength(2);
  expect(changes[1]!.autoName).toEqual({});
  expect(normalizeModelGroupsConfig(changes[1]!).autoName).toBeUndefined();
});

it('lets users set and clear the default reasoning effort of an automatic provider route', async () => {
  const changes: ModelGroupsConfig[] = [];
  let current: ModelGroupsConfig = {
    routes: [],
    sourceRoutes: [{
      id: 'auto:openai',
      name: 'OpenAI',
      strategy: 'expiring',
      auto: true,
      sources: [{ providerId: 'openai' }, { providerId: 'openai-2' }],
    }],
  };
  const save = async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
    current = change(current);
    changes.push(current);
    return true;
  };
  const options: SourceOption[] = [
    { key: modelGroupSourceKey({ providerId: 'openai' }), providerId: 'openai', label: 'OpenAI', usable: true },
    { key: modelGroupSourceKey({ providerId: 'openai-2' }), providerId: 'openai-2', label: 'OpenAI 2', usable: true },
  ];
  const view = render(
    <SourceRouteDetail route={current.sourceRoutes![0]!} config={current} options={options} save={save} onBack={() => undefined} />,
  );
  const effortSelect = view.getByRole('combobox', { name: 'modelGroups.settings.effort' });
  expect(effortSelect.textContent).toContain('modelGroups.settings.autoEffortFollow');
  fireEvent.click(effortSelect);
  const optionsShown = await screen.findAllByRole('option');
  expect(optionsShown.map((option) => option.textContent)).toEqual([
    'modelGroups.settings.autoEffortFollow',
    'effortLevels.low',
    'effortLevels.medium',
    'effortLevels.high',
    'effortLevels.xhigh',
    'effortLevels.max',
  ]);
  fireEvent.click(optionsShown.find((option) => option.textContent === 'effortLevels.max')!);
  await waitFor(() => expect(changes).toHaveLength(1));
  expect(changes[0]!.autoEffort).toEqual({ 'auto:openai': 'max' });
  expect(changes[0]!.sourceRoutes?.[0]?.effort).toBeUndefined();

  const savedRoute: ModelGroupSourceRoute = { ...current.sourceRoutes![0]!, effort: 'max' };
  view.rerender(
    <SourceRouteDetail route={savedRoute} config={{ ...current, sourceRoutes: [savedRoute] }} options={options} save={save} onBack={() => undefined} />,
  );
  const savedSelect = view.getByRole('combobox', { name: 'modelGroups.settings.effort' });
  expect(savedSelect.textContent).toContain('effortLevels.max');
  fireEvent.click(savedSelect);
  fireEvent.click(await screen.findByRole('option', { name: 'modelGroups.settings.autoEffortFollow' }));
  await waitFor(() => expect(changes).toHaveLength(2));
  expect(changes[1]!.autoEffort).toEqual({});
  expect(normalizeModelGroupsConfig(changes[1]!).autoEffort).toBeUndefined();
});

it.each(['rename', 'autoSwitch', 'sourceSwitch'] as const)('keeps whole-provider members on disk after a settings %s', async (edit) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-settings-'));
  h.file = path.join(dir, 'model-groups.json');
  const previous = window.electronAPI;
  const whole = { providerId: 'openai', weight: 3 };
  const manual = { id: 'fixture-route', name: 'Fixture pool', strategy: 'order' as const, sources: [whole] };
  const pinned = { ...manual, id: 'pinned-route', name: 'Pinned slot', sources: [{ providerId: 'openai', accountId: 'slot-a' }] };
  const slots = ['slot-a', 'slot-b'].map((id, index) => ({
    id, label: id, identity: id, paused: index === 1, status: 'ready' as const,
    limit: 4, weight: 1, directory: path.join(dir, id), running: 0,
  }));
  const publishSlots = () => setModelGroupSourceCatalog({
    views: [], agents: [], available: () => true, localAccounts: new Map([['openai', slots.map(slot => ({ ...slot }))]]),
  });
  const command = vi.fn(async (input: SubscriptionAccountCommand) => {
    if (input.action === 'configure' && input.paused !== undefined) {
      slots.find(slot => slot.id === input.accountId)!.paused = input.paused;
      publishSlots();
    }
    return { providerId: 'openai', configured: true, strategy: 'order', accounts: slots };
  });
  const handlers = createModelGroupHandlers({
    readTaskAccount: () => undefined,
    isDeviceLink: () => false,
    runtime: () => ({ refreshAutoModelGroupRoutes: vi.fn(), autoModelPriorities: vi.fn() }),
  } as unknown as Parameters<typeof createModelGroupHandlers>[0]);
  const get = vi.fn(() => handlers.get());
  const readReply = Promise.withResolvers<ModelGroupsConfig>();
  const saveReply = Promise.withResolvers<void>();
  const set = vi.fn(async (value: unknown) => {
    const saved = await handlers.set(value);
    await saveReply.promise;
    return saved;
  });
  const onDisk = (id = manual.id) => (JSON.parse(fs.readFileSync(h.file, 'utf8')) as ModelGroupsConfig).sourceRoutes!.find(route => route.id === id)!;
  const shown = () => readModelGroupsConfig().sourceRoutes![0]!.sources.map(source => source.accountId);
  try {
    setDataOwnerGeneration('fixture-settings', 1);
    Object.assign(window, { electronAPI: {
      modelGroups: { get, set, decisions: async () => [] },
      subscriptionAccounts: { command, onChanged: () => () => {} },
      maker: { listProviders: async () => ({ providers: [] }) },
    } });
    writeModelGroupsConfig({ routes: [], sourceRoutes: [manual, pinned] });
    publishSlots();
    const before = onDisk();
    expect(before.sources).toEqual([whole]);
    expect(shown()).toEqual(['slot-a']);
    const view = render(<ModelGroupsSection />);
    await waitFor(() => expect(view.container.querySelector('[data-source-route="fixture-route"]')).toBeTruthy());
    fireEvent.click(view.container.querySelector('[data-source-route="fixture-route"]')!);
    const detail = await screen.findByTestId('model-groups-source-route');
    expect(detail.querySelectorAll('[data-source-route-member]')).toHaveLength(1);
    const stale = await handlers.get();
    const readStarted = Promise.withResolvers<void>();
    get.mockImplementationOnce(() => { readStarted.resolve(); return readReply.promise; });
    const pendingRead = refreshModelGroups();
    await readStarted.promise;
    writeModelGroupsConfig({ routes: [], sourceRoutes: [{ ...manual, strategy: 'weighted' }, pinned] });
    const retryAfterConflict = async (save: () => void) => {
      await act(async () => { save(); });
      expect(set).toHaveBeenCalledOnce();
      await act(async () => { await expect(set.mock.results[0]!.value).rejects.toThrow('[REVISION_CONFLICT]'); });
      await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(2));
      expect(onDisk()).toEqual({ ...before, strategy: 'weighted' });
      await act(async () => { save(); });
      await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    };
    if (edit === 'rename') {
      fireEvent.click(detail.querySelector('[data-model-group-title-edit]')!);
      const input = detail.querySelector('[data-model-group-title-input]')!;
      fireEvent.change(input, { target: { value: 'Renamed pool' } });
      await retryAfterConflict(() => { fireEvent.keyDown(input, { key: 'Enter' }); });
      await waitFor(() => expect(onDisk().name).toBe('Renamed pool'));
    } else if (edit === 'sourceSwitch') {
      await retryAfterConflict(() => { fireEvent.click(within(detail).getByRole('switch', { name: 'modelGroups.settings.useSource' })); });
      await waitFor(() => expect(readModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([{ ...whole, accountId: 'slot-a', off: true }]));
      expect(onDisk().sources).toEqual([whole]);
    } else {
      await retryAfterConflict(() => { fireEvent.click(within(detail).getByRole('switch', { name: 'modelGroups.settings.autoSwitch.title' })); });
      await waitFor(() => expect(onDisk().autoSwitch).toBe(false));
    }
    expect(set).toHaveBeenCalledTimes(2);
    expect(onDisk().strategy).toBe('weighted');
    view.rerender(<ModelGroupsSection focusRoute={{ routeId: pinned.id, at: 1 }} />);
    const activeRoute = () => screen.getByTestId('model-groups-source-route').getAttribute('data-source-route');
    expect(activeRoute()).toBe(pinned.id);
    if (edit === 'rename') {
      await act(async () => { saveReply.resolve(); await set.mock.results[1]!.value; });
      readReply.resolve(stale);
    } else {
      await act(async () => { readReply.resolve(stale); await readReply.promise; });
      saveReply.resolve();
    }
    await act(async () => { await pendingRead; });
    expect(activeRoute()).toBe(pinned.id);
    expect(onDisk(pinned.id)).toEqual(pinned);
    view.rerender(<ModelGroupsSection focusRoute={{ routeId: manual.id, at: 2 }} />);
    expect(activeRoute()).toBe(manual.id);
    expect(screen.getByTestId('model-groups-source-route').querySelector('[data-model-group-title-edit]')?.textContent)
      .toContain(edit === 'rename' ? 'Renamed pool' : manual.name);
    if (edit === 'sourceSwitch') {
      const toggle = within(screen.getByTestId('model-groups-source-route')).getByRole('switch', { name: 'modelGroups.settings.useSource' });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      await act(async () => { fireEvent.click(toggle); });
      await waitFor(() => expect(set).toHaveBeenCalledTimes(3));
      await act(async () => { await set.mock.results[2]!.value; });
      expect(readModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([{ ...whole, accountId: 'slot-a' }]);
      expect(onDisk()).toEqual({ ...before, strategy: 'weighted' });
    }
    const saved = onDisk();
    view.unmount();
    const accounts = render(<SubscriptionAccountsSection providerId="openai" />);
    const rows = await screen.findAllByTestId('subscription-account');
    const paused = rows.find(row => row.textContent?.includes('slot-b'))!;
    await act(async () => { fireEvent.click(within(paused).getByRole('switch', { name: 'providerGroup.member.assignAria' })); });
    expect(command).toHaveBeenCalledWith({ action: 'configure', providerId: 'openai', accountId: 'slot-b', paused: false });
    accounts.unmount();
    await act(async () => { render(<ModelGroupsSection focusRoute={{ routeId: manual.id, at: 3 }} />); });
    expect({ members: saved.sources, resumed: shown(), rows: screen.getByTestId('model-groups-source-route').querySelectorAll('[data-source-route-member]').length })
      .toEqual({ members: before.sources, resumed: ['slot-a', 'slot-b'], rows: 2 });
    if (edit === 'sourceSwitch') {
      slots.push({ ...slots[0]!, id: 'slot-c' });
      publishSlots();
      await act(async () => { await refreshModelGroups(); });
      expect(screen.getByTestId('model-groups-source-route').querySelectorAll('[data-source-route-member]')).toHaveLength(3);
      expect(readModelGroupsConfig().sourceRoutes!.find(route => route.id === pinned.id)!.sources).toEqual(pinned.sources);
    }
  } finally {
    readReply.resolve({ routes: [] });
    saveReply.resolve();
    cleanup();
    setDataOwnerGeneration(null, 0);
    Object.assign(window, { electronAPI: previous });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('shows and moves only sessions managed by this automatic route, using the supplier panel attribution', async () => {
  const provider = (id: string) => ({
    id, name: id, agents: ['codex'], connected: true, remoteInvocationEnabled: true,
    models: { codex: [{ id: 'gpt-6.2-sol', name: 'Catalog model for ' + id }] },
  }) as ProviderView;
  const local = provider('local');
  const remote = provider('remote');
  const share = provider('shared');
  const account = provider('account-pool');
  const groupMember = provider('group-member');
  const routeId = 'auto:openai';
  const binding = (id: string, parentId?: string, deviceId?: string): NonNullable<Session['modelGroupBinding']> => ({
    selection: { type: 'route', id, deviceId }, parentId, routeName: 'OpenAI', autoSwitch: true,
  });
  const session = (title: string, providerId: string, modelGroupBinding?: Session['modelGroupBinding'], agentDeviceId?: string) => ({
    id: title, title, status: 'active', workspaceKind: 'dialogue', agentKind: 'codex', model: 'gpt-6.2-sol',
    providerId, agentDeviceId, modelGroupBinding, updatedAt: '2026-12-09T00:00:00Z',
  }) as Session;
  const sessions = [
    session('Managed child', local.id, binding('src:child', routeId)),
    { ...session('Managed pending', local.id, null),
      modelGroupCurrentBinding: { currentSelection: { type: 'route', id: 'src:child' }, parentId: routeId },
      runtimePending: {
        generation: 1, source: 'agent', profile: { providerId: account.id, agentKind: 'codex', model: 'gpt-6.2-sol', effort: null, fastMode: false },
      },
    } satisfies Session,
    session('Managed remote', remote.id, binding(routeId), 'other-computer'),
    session('Managed share', share.id, binding(routeId), 'share:alex'),
    session('Selected directly', local.id),
    session('Other route', local.id, binding('other-route')),
    session('Detached from routing', local.id, null),
    session('Remote route with same ID', local.id, binding('src:child', routeId, 'other-computer')),
    session('Managed subscription account', account.id, { ...binding(routeId), currentAccountId: 'sub' }),
    session('Managed computer group member', groupMember.id, binding(routeId), 'second-computer'),
  ];
  const sources = [
    { providerId: local.id, off: true },
    { providerId: remote.id, agentDeviceId: 'other-computer' },
    { providerId: share.id, agentDeviceId: 'share:alex' },
    { providerId: account.id, accountId: 'sub' },
    { providerId: groupMember.id, agentDeviceId: 'second-computer' },
  ];
  const route: ModelGroupSourceRoute = { id: routeId, name: 'OpenAI', strategy: 'order', auto: true, sources };
  const options: SourceOption[] = sources.map((source, index) => ({
    ...source, key: modelGroupSourceKey(source), label: source.providerId, usable: true,
    provider: [local, remote, share, account, groupMember][index],
    ...(source.agentDeviceId === 'other-computer' && { label: 'OpenAI · Laptop', displayTitle: 'OpenAI' }),
    ...(source.agentDeviceId === 'second-computer' && { label: 'OpenAI · Workstation', displayTitle: 'OpenAI' }),
  }));
  const taskRouteIndex: ProviderTaskRouteIndex = {
    selfDeviceId: null,
    local: [local, account],
    remote: new Map([
      ['other-computer', { providers: [remote] }],
      ['second-computer', { providers: [groupMember] }],
      ['share:alex', { providers: [share] }],
    ]),
    shares: [{ shareId: 'alex', providerId: share.id }],
    engines: [],
    visible: new Set(sources.map((source) => providerTaskKey(source.agentDeviceId ?? null, source.providerId))),
    foldedInto: new Map(),
    groupMembers: new Map([[providerTaskKey('second-computer', groupMember.id), { deviceId: null, providerId: 'group' }]]),
  };
  const previous = window.electronAPI;
  const config = { routes: [{
    id: 'src:child', name: 'Route catalog model', parent: { id: routeId, name: 'OpenAI' }, strategy: 'order' as const,
    candidates: [
      { providerId: local.id, agentKind: 'codex' as const, model: 'gpt-6.2-sol', off: true },
      { providerId: remote.id, agentKind: 'codex' as const, model: 'gpt-6.2-sol', agentDeviceId: 'other-computer' },
    ],
  }] };
  window.electronAPI = {
    localDb: { sessions: { list: async () => sessions } },
    modelGroups: { get: async () => config },
  } as unknown as typeof window.electronAPI;
  sessionsStore.reset();
  const props = { config, options, taskRouteIndex, save: async () => true, onBack: () => undefined };
  const pill = (row: number) => within(document.querySelector(`[data-source-route-member="${row}"]`) as HTMLElement);
  const useCount = (count: number) => `settings.providers.tasksInUse.tip:${count}`;
  const taskRow = (dialog: HTMLElement, title = 'Managed child') =>
    within(dialog).getByText(title).closest<HTMLElement>('.provider-task-row')!;
  const managedTaskDetails = (dialog: HTMLElement, title = 'Managed child') => {
    const row = taskRow(dialog, title);
    return {
      status: within(row).getByText(/^settings\.providers\.tasksInUse\.status\./).textContent,
      modelName: within(row).getByTitle('gpt-6.2-sol').textContent,
      engine: row.querySelector('[data-provider-task-engine]')?.textContent,
      nextTurn: row.querySelector('[data-provider-task-next-turn] > span')?.textContent,
    };
  };
  function LocationSearch() {
    return <output data-testid="route-task-location">{useLocation().search}</output>;
  }
  function SupplierPanelDialog({ deviceId = null, provider = local }: { deviceId?: string | null; provider?: ProviderView }) {
    const { rows, summary } = useProviderTasksInUse(providerTaskKey(deviceId, provider.id), taskRouteIndex.local, taskRouteIndex);
    return <ProviderTasksDialog rows={rows} summary={summary} onClose={() => undefined} returnFocus={{ current: null }} />;
  }
  try {
    const view = render(<MemoryRouter><LocationSearch /><SourceRouteDetail {...props} route={route} /></MemoryRouter>);
    const localPill = await pill(0).findByRole('button', { name: useCount(2) });
    expect(pill(1).getByRole('button', { name: useCount(1) })).toBeTruthy();
    expect(pill(2).getByRole('button', { name: useCount(1) })).toBeTruthy();
    for (const row of [3, 4]) expect(pill(row).getByRole('button', { name: useCount(1) })).toBeTruthy();
    const total = document.querySelector<HTMLElement>('[data-route-tasks-total]')!;
    fireEvent.click(within(total).getByRole('button'));
    const totalDialog = await screen.findByRole('dialog');
    const sourceGroup = (label: string) => within(
      within(totalDialog).getByText(label).closest<HTMLElement>('[data-route-task-source-group]')!,
    );
    expect(sourceGroup('OpenAI · Laptop').getByText('Managed remote')).toBeTruthy();
    expect(sourceGroup('OpenAI · Workstation').getByText('Managed computer group member')).toBeTruthy();
    fireEvent.click(within(totalDialog).getByRole('button', { name: 'settings.providers.tasksInUse.close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(localPill);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'settings.providers.tasksInUse.routeTitle' })).toBeTruthy();
    expect(within(dialog).getByText('Managed child')).toBeTruthy();
    for (const title of ['Selected directly', 'Other route', 'Detached from routing', 'Remote route with same ID']) {
      expect(within(dialog).queryByText(title)).toBeNull();
    }
    expect(managedTaskDetails(dialog).nextTurn).toBeUndefined();
    const routingLabel = { name: 'settings.providers.tasksInUse.smartRouting' };
    const labels = within(taskRow(dialog)).getAllByRole('button', routingLabel);
    expect(labels).toHaveLength(1);
    expect(within(dialog).getByText('settings.providers.tasksInUse.hint')).toBeTruthy();
    const routeRowMarkup = taskRow(dialog).innerHTML;
    const currentTaskDetails = managedTaskDetails(dialog);
    const pendingDetails = managedTaskDetails(dialog, 'Managed pending');
    const pendingRow = taskRow(dialog, 'Managed pending');
    expect(within(pendingRow).getAllByRole('button', routingLabel)).toHaveLength(1);
    expect(pendingRow.querySelector('[data-provider-task-next-turn] button')).toBeNull();
    expect(pendingDetails).toEqual({
      status: 'settings.providers.tasksInUse.status.idle', modelName: 'Catalog model for local', engine: 'Codex',
      nextTurn: 'settings.providers.tasksInUse.nextTurnTarget:Catalog model for account-pool · account-pool',
    });
    fireEvent.click(labels[0]);
    expect(new URLSearchParams(screen.getByTestId('route-task-location').textContent!).get('route')).toBe('src:child');
    view.rerender(<MemoryRouter key="supplier"><LocationSearch /><SupplierPanelDialog /></MemoryRouter>);
    const localProviderDialog = await screen.findByRole('dialog');
    expect(taskRow(localProviderDialog).innerHTML).toEqual(routeRowMarkup);
    expect(within(localProviderDialog).getByText('settings.providers.tasksInUse.hint')).toBeTruthy();
    fireEvent.click(within(taskRow(localProviderDialog)).getAllByRole('button', routingLabel)[0]);
    expect(new URLSearchParams(screen.getByTestId('route-task-location').textContent!).get('route')).toBe('src:child');
    expect(managedTaskDetails(localProviderDialog)).toEqual(currentTaskDetails);
    expect(managedTaskDetails(localProviderDialog, 'Managed pending')).toEqual(pendingDetails);
    expect(managedTaskDetails(localProviderDialog, 'Selected directly').nextTurn).toBeUndefined();
    act(() => makerChatStore.noteAgentSwitchIntent('Selected directly', 'codex', { model: 'gpt-6.2-sol', providerId: account.id }));
    expect(managedTaskDetails(localProviderDialog, 'Selected directly').nextTurn).toBe(pendingDetails.nextTurn);
    act(() => makerChatStore.noteAgentSwitchIntent('Selected directly', 'codex', { model: 'gpt-6.3', providerId: local.id }));
    expect(managedTaskDetails(localProviderDialog, 'Selected directly').nextTurn).toBe('settings.providers.tasksInUse.nextTurnTarget:gpt-6.3');
    act(() => makerChatStore.clearAgentSwitchIntent('Selected directly'));
    expect(managedTaskDetails(localProviderDialog, 'Selected directly').nextTurn).toBeUndefined();
    view.rerender(<MemoryRouter><SourceRouteDetail {...props} route={route} /></MemoryRouter>);
    fireEvent.click(await pill(0).findByRole('button', { name: useCount(2) }));
    const reopened = await screen.findByRole('dialog');

    act(() => sessionsStore.patchLocal('Managed child', {
      runtimeEffective: { agentDeviceId: 'other-computer', providerId: remote.id, agentKind: 'codex', model: 'gpt-6.2-sol', effort: null, fastMode: false },
    }));
    await waitFor(() => expect(within(reopened).queryByText('Managed child')).toBeNull());
    fireEvent.click(within(reopened).getByRole('button', { name: 'settings.providers.tasksInUse.close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(pill(0).getByRole('button', { name: useCount(1) })).toBeTruthy();
    fireEvent.click(await pill(1).findByRole('button', { name: useCount(2) }));
    const routeDetails = managedTaskDetails(await screen.findByRole('dialog'));
    expect(routeDetails).toEqual({ status: 'settings.providers.tasksInUse.status.idle', modelName: 'Catalog model for remote', engine: 'Codex', nextTurn: undefined });
    view.rerender(<MemoryRouter><SourceRouteDetail {...props} route={{ ...route, auto: undefined }} /></MemoryRouter>);
    expect(pill(1).queryByRole('button', { name: useCount(2) })).toBeNull();
    view.rerender(<MemoryRouter><SupplierPanelDialog deviceId="other-computer" provider={remote} /></MemoryRouter>);
    const remoteProviderDialog = await screen.findByRole('dialog');
    expect(within(remoteProviderDialog).getByRole('heading', { name: 'settings.providers.tasksInUse.title' })).toBeTruthy();
    expect(managedTaskDetails(remoteProviderDialog)).toEqual(routeDetails);
    view.rerender(<MemoryRouter><SupplierPanelDialog /></MemoryRouter>);
    const providerDialog = await screen.findByRole('dialog');
    expect(within(providerDialog).getByText('Selected directly')).toBeTruthy();
    expect(within(providerDialog).getAllByRole('button', { name: 'settings.providers.tasksInUse.smartRouting' })).toHaveLength(2);

    const newRoute = { ...route, id: 'auto:other', name: 'Other route' };
    const newChild = {
      ...config.routes[0], id: 'src:next', name: 'New route model', parent: { id: newRoute.id, name: newRoute.name },
    };
    config.routes.push(newChild);
    const effectiveBinding = binding('src:child', routeId)!;
    const targetBinding = binding(newChild.id, newRoute.id)!;
    act(() => sessionsStore.patchLocal('Managed child', {
      runtimeEffective: null,
      modelGroupBinding: { ...targetBinding, pendingSwitch: true, currentSelection: effectiveBinding.selection },
      modelGroupCurrentBinding: { currentSelection: effectiveBinding.selection, parentId: routeId },
    }));
    expect(taskRow(providerDialog)).toBeTruthy();

    view.rerender(<MemoryRouter><SourceRouteDetail {...props} route={newRoute} /></MemoryRouter>);
    expect(pill(0).queryByRole('button', { name: useCount(1) })).toBeNull();
    view.rerender(<MemoryRouter><SourceRouteDetail {...props} route={route} /></MemoryRouter>);
    fireEvent.click(await pill(0).findByRole('button', { name: useCount(2) }));
    const oldRouteDialog = await screen.findByRole('dialog');
    const nextTurn = taskRow(oldRouteDialog).querySelector<HTMLElement>('[data-provider-task-next-turn]')!;
    await within(nextTurn).findByText('settings.providers.tasksInUse.nextTurnTarget:New route model');
    expect(within(nextTurn).getByRole('button', routingLabel)).toBeTruthy();

    act(() => sessionsStore.patchLocal('Managed child', {
      modelGroupBinding: targetBinding, modelGroupCurrentBinding: null,
    }));
    await waitFor(() => expect(within(oldRouteDialog).queryByText('Managed child')).toBeNull());
    view.rerender(<MemoryRouter key="new"><SourceRouteDetail {...props} route={newRoute} /></MemoryRouter>);
    fireEvent.click(await pill(0).findByRole('button', { name: useCount(1) }));
    expect(taskRow(await screen.findByRole('dialog')).querySelector('[data-provider-task-next-turn]')).toBeNull();
  } finally {
    cleanup();
    window.electronAPI = previous;
    sessionsStore.reset();
  }
});
