// @vitest-environment jsdom

import '@/lib/recentWorkdirsStore';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';

function spyModule(names: readonly string[]) {
  return async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const spies = Object.fromEntries(names.map((name) => [name, vi.fn(actual[name] as (...args: unknown[]) => unknown)]));
    return { ...actual, ...spies };
  };
}

const confirmMock = vi.hoisted(() => vi.fn(async () => false));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', user: { membershipKind: 'personal' }, dataOwnerId: 'account-1', exitLocalMode: vi.fn() }),
  useOptionalAuthUser: () => ({ membershipKind: 'personal' }),
}));
vi.mock('../ModelGroupsSection', () => ({
  ModelGroupsSection: ({ providerOpener }: { providerOpener: (source: { providerId: string; agentDeviceId: string }) => (() => void) | null }) => {
    const open = providerOpener({ providerId: 'member', agentDeviceId: 'fixture-member' });
    return <button disabled={!open} onClick={open ?? undefined}>Open member</button>;
  },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null, useConfirmDialog: () => ({ confirm: confirmMock }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

vi.mock('@/hooks/useProviders', spyModule(['useProviders']));
vi.mock('@/hooks/useCodexAuth', spyModule(['useCodexAuth']));
vi.mock('@/hooks/useApiKey', spyModule(['useApiKey']));
vi.mock('@/hooks/useModelAccessStatus', spyModule(['useModelAccessStatus']));
vi.mock('@/features/model-groups/modelGroupsClient', spyModule(['useModelGroups']));
vi.mock('@/hooks/useProviderBorrow', spyModule(['useProviderBorrow']));
vi.mock('@/features/provider-group/useLocalProviderGroups', spyModule(['useLocalProviderGroupsState']));
vi.mock('@/hooks/usePluginEngines', spyModule(['usePluginEngines', 'usePluginEnginesSettled', 'useDevicesPluginEngines']));
vi.mock('@/components/settings/useProviderTasksInUse', spyModule(['useProviderTasksInUse']));
vi.mock('@/hooks/useRemoteControlEnabled', spyModule(['useRemoteControlEnabled']));
vi.mock('@/hooks/useCodexRateLimits', spyModule(['useCodexRateLimits']));
vi.mock('@/hooks/useCodexRateLimitReset', spyModule(['useCodexRateLimitReset']));
vi.mock('@/components/settings/useProviderSubscriptionCard', spyModule(['useProviderSubscriptionCard']));
vi.mock('@/components/settings/OpenAiAccountGroupSection', spyModule(['useOpenAiAccountGroup']));
vi.mock('@/features/provider-share/providerShareStore', spyModule([
  'useProviderSharePendingRequests', 'useProviderSharePendingReshares', 'useProviderShareReceived', 'useProviderShareInvitations',
]));
vi.mock('@/lib/remoteProviderDisable', spyModule(['useRemoteProviderDisable']));
vi.mock('@/hooks/useProviderOAuthDeviceCode', spyModule(['useProviderOAuthDeviceCode']));
vi.mock('@/components/settings/OwnRemoteProviders', spyModule(['useOwnRemoteProviderList']));
vi.mock('@/components/settings/OwnRemotePluginEngines', spyModule(['useOwnRemotePluginEngines']));
vi.mock('@/hooks/useModelAccessCreditUsage', spyModule(['useModelAccessCreditUsageResult']));
vi.mock('@/hooks/useClaudeAccountUsage', spyModule(['useClaudeAccountUsageResult']));
vi.mock('@/hooks/useXdAssetPrimaryAction', spyModule(['useXdAssetPrimaryAction']));
vi.mock('@/hooks/useProviderAccountUsage', spyModule(['useProviderAccountUsage']));
vi.mock('@/hooks/useControllableDevices', spyModule(['useControllableDevices']));
vi.mock('@/hooks/useDevicesProviders', spyModule(['useDevicesProviders']));
vi.mock('@/components/settings/SubscriptionPlacement', spyModule(['useSubscriptionPlacementTargets']));

import { ProvidersSection } from '@/components/settings/ProvidersSection';
import { providersSettings } from '@/components/settings/ProvidersSection.settings-search';
import { toast } from '@/lib/toast';
import { modelGroupSourceKey } from '../../../../shared/modelGroups';
import { PLUGIN_ENGINE_SETTINGS_PARAM, type PluginEngineView } from '../../../../shared/pluginEngines';
import {
  LOCAL_ONLY_PROVIDERS_PAGE_FEATURES,
  localProvidersPageSource,
  ProvidersPageSourceProvider,
  SOURCE_PROVIDERS_PAGE_FEATURES,
  type ProvidersPageFeature,
  type ProvidersPageHooks,
  type ProvidersPageSource,
  type ProvidersPageSourceApi,
} from '@/components/settings/providersPageSource';
import * as useProvidersModule from '@/hooks/useProviders';
import * as useCodexAuthModule from '@/hooks/useCodexAuth';
import * as useApiKeyModule from '@/hooks/useApiKey';
import * as useModelAccessStatusModule from '@/hooks/useModelAccessStatus';
import * as modelGroupsClient from '@/features/model-groups/modelGroupsClient';
import * as useProviderBorrowModule from '@/hooks/useProviderBorrow';
import * as useLocalProviderGroupsModule from '@/features/provider-group/useLocalProviderGroups';
import * as usePluginEnginesModule from '@/hooks/usePluginEngines';
import * as useProviderTasksInUseModule from '@/components/settings/useProviderTasksInUse';
import * as useRemoteControlEnabledModule from '@/hooks/useRemoteControlEnabled';
import * as useCodexRateLimitsModule from '@/hooks/useCodexRateLimits';
import * as useCodexRateLimitResetModule from '@/hooks/useCodexRateLimitReset';
import * as useProviderSubscriptionCardModule from '@/components/settings/useProviderSubscriptionCard';
import * as openAiAccountGroupModule from '@/components/settings/OpenAiAccountGroupSection';
import * as providerShareStore from '@/features/provider-share/providerShareStore';
import * as remoteProviderDisableModule from '@/lib/remoteProviderDisable';
import * as useProviderOAuthDeviceCodeModule from '@/hooks/useProviderOAuthDeviceCode';
import * as ownRemoteProvidersModule from '@/components/settings/OwnRemoteProviders';
import * as ownRemotePluginEnginesModule from '@/components/settings/OwnRemotePluginEngines';
import * as creditUsageModule from '@/hooks/useModelAccessCreditUsage';
import * as claudeUsageModule from '@/hooks/useClaudeAccountUsage';
import * as xdAssetPrimaryActionModule from '@/hooks/useXdAssetPrimaryAction';
import * as providerAccountUsageModule from '@/hooks/useProviderAccountUsage';
import * as controllableDevicesModule from '@/hooks/useControllableDevices';
import * as devicesProvidersModule from '@/hooks/useDevicesProviders';
import * as subscriptionPlacementModule from '@/components/settings/SubscriptionPlacement';
import { ModelSettingsSourceContext, type ModelSettingsSource } from '@/components/settings/modelSettingsSource';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../../shared/localModelRuntime';

const SHARED_READS = new Set([
  'maker.usage.onModelPricingChanged',
  'maker.usage.getModelPricing',
  'maker.usage.onReferenceModelPricingChanged',
  'maker.usage.getReferenceModelPricing',
]);

const localReads = {
  useProviders: useProvidersModule.useProviders,
  useCodexAuth: useCodexAuthModule.useCodexAuth,
  useApiKey: useApiKeyModule.useApiKey,
  useModelAccessStatus: useModelAccessStatusModule.useModelAccessStatus,
  useModelGroups: modelGroupsClient.useModelGroups,
  useProviderBorrow: useProviderBorrowModule.useProviderBorrow,
  useLocalProviderGroupsState: useLocalProviderGroupsModule.useLocalProviderGroupsState,
  usePluginEngines: usePluginEnginesModule.usePluginEngines,
  usePluginEnginesSettled: usePluginEnginesModule.usePluginEnginesSettled,
  useDevicesPluginEngines: usePluginEnginesModule.useDevicesPluginEngines,
  useProviderTasksInUse: useProviderTasksInUseModule.useProviderTasksInUse,
  useRemoteControlEnabled: useRemoteControlEnabledModule.useRemoteControlEnabled,
  useCodexRateLimits: useCodexRateLimitsModule.useCodexRateLimits,
  useCodexRateLimitReset: useCodexRateLimitResetModule.useCodexRateLimitReset,
  useProviderSubscriptionCard: useProviderSubscriptionCardModule.useProviderSubscriptionCard,
  useOpenAiAccountGroup: openAiAccountGroupModule.useOpenAiAccountGroup,
  useProviderSharePendingRequests: providerShareStore.useProviderSharePendingRequests,
  useProviderSharePendingReshares: providerShareStore.useProviderSharePendingReshares,
  useProviderShareReceived: providerShareStore.useProviderShareReceived,
  useRemoteProviderDisable: remoteProviderDisableModule.useRemoteProviderDisable,
  useProviderOAuthDeviceCode: useProviderOAuthDeviceCodeModule.useProviderOAuthDeviceCode,
  useOwnRemoteProviderList: ownRemoteProvidersModule.useOwnRemoteProviderList,
  useOwnRemotePluginEngines: ownRemotePluginEnginesModule.useOwnRemotePluginEngines,
  useModelAccessCreditUsageResult: creditUsageModule.useModelAccessCreditUsageResult,
  useClaudeAccountUsageResult: claudeUsageModule.useClaudeAccountUsageResult,
  useXdAssetPrimaryAction: xdAssetPrimaryActionModule.useXdAssetPrimaryAction,
  useProviderAccountUsage: providerAccountUsageModule.useProviderAccountUsage,
  useControllableDevices: controllableDevicesModule.useControllableDevices,
  useDevicesProviders: devicesProvidersModule.useDevicesProviders,
  useSubscriptionPlacementTargets: subscriptionPlacementModule.useSubscriptionPlacementTargets,
};

function calledLocalReads(): string[] {
  return Object.entries(localReads)
    .filter(([, hook]) => vi.mocked(hook).mock.calls.length > 0)
    .map(([name]) => name);
}

function recordingApi(calls: string[]): unknown {
  const inert: unknown = new Proxy(function inert() {}, {
    get: (_target, prop) => (prop === Symbol.toPrimitive ? () => '' : inert),
    apply: () => inert,
  });
  const at = (path: string): unknown =>
    new Proxy(function api() {}, {
      get: (_target, prop) => (typeof prop === 'symbol' || prop === 'then' ? undefined : at(path ? `${path}.${prop}` : prop)),
      apply: () => {
        calls.push(path.replace(/\.(call|apply)$/, ''));
        return inert;
      },
    });
  return at('');
}

const providerRows = (
  providers: ProviderView[],
  persistedProviderOrder = providers.map((provider) => provider.id),
) => ({
  providers,
  providerOrder: persistedProviderOrder,
  ownerGeneration: 1,
  loading: false,
  error: null,
  refetch: vi.fn(async () => undefined),
  disabledProviders: {},
  hiddenProviders: {},
});

function sourceHooks(providers: ProviderView[], persistedProviderOrder?: string[]): ProvidersPageHooks {
  const rows = providerRows(providers, persistedProviderOrder);
  const hooks = {
    useProviders: () => rows,
    useCodexAuth: () => ({
      state: { kind: 'unauthenticated' },
      reconnectCredentialScope: undefined,
      recoveryCheck: 'idle',
      refresh: vi.fn(async () => undefined),
      triggerLogin: vi.fn(async () => 'authenticated'),
      cancelLogin: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
    }),
    useApiKey: () => ({ key: '', hasSavedKey: false, clearKey: vi.fn(async () => true) }),
    useModelAccessStatus: () => ({ state: 'ok', source: 'server', accountTier: null, endpoint: null }),
    useModelGroups: () => ({ config: {}, loaded: false, loadFailed: false }),
    useProviderBorrow: () => ({ candidates: [], location: null, borrowed: null, borrowedCatalog: null }),
    useLocalProviderGroupsState: () => ({ groups: {}, ready: true, failed: false, loading: false }),
    usePluginEngines: vi.fn(() => []),
    usePluginEnginesSettled: vi.fn(() => true),
    useSharedTaskCatalogues: () => ({ taskShareProviderCatalogues: new Map(), taskEngineShareCatalogues: new Map() }),
    useProviderTasksInUse: () => ({
      rows: [],
      summary: { counts: { running: 0, awaiting: 0, error: 0, idle: 0 }, total: 0, truncated: false, status: 'idle', count: 0 },
    }),
    useRemoteControlEnabled: () => true,
    useCodexRateLimits: () => ({ snapshot: null, refresh: vi.fn() }),
    useCodexRateLimitReset: () => ({ busy: false, canReset: false, canRetry: false, reset: vi.fn() }),
    useProviderSubscriptionCard: () => null,
    useOpenAiAccountGroup: () => ({ accounts: undefined, allocation: undefined, targets: undefined, readFailed: false, loading: false, refresh: vi.fn() }),
    useProviderSharePendingRequests: () => [],
    useProviderSharePendingReshares: () => [],
    useProviderShareReceived: () => ({ received: [], loaded: true }),
    useRemoteProviderDisable: () => ({
      available: true, isDisabled: () => false, isHidden: () => false, setDisabled: vi.fn(), setHidden: vi.fn(),
    }),
    useProviderOAuthDeviceCode: () => ({
      deviceCode: null, browserUrl: null, clearDeviceCode: vi.fn(), beginOwnedLogin: vi.fn(), cancelOwnedLogin: vi.fn(),
    }),
    useOwnRemoteProviderList: () => ({
      entries: [], catalogs: new Map(), groups: { hidden: new Set(), groups: new Map(), memberOf: new Map() },
      ownedShares: new Map(), hiddenShareIds: new Set(), devices: [],
    }),
    useOwnRemotePluginEngines: () => [],
    useModelAccessCreditUsageResult: vi.fn(() => ({ usage: null, loading: false, refresh: vi.fn() })),
    useClaudeAccountUsageResult: vi.fn(() => ({ usage: null, unlimited: false, loading: false, refresh: vi.fn() })),
    useXdAssetPrimaryAction: vi.fn(() => null),
    useProviderLoginPrompt: () => null,
  };
  return hooks as unknown as ProvidersPageHooks;
}

function testSource(
  providers: ProviderView[],
  allowed: boolean,
  apiCalls: string[],
  persistedProviderOrder?: string[],
): ProvidersPageSource {
  return {
    target: { kind: 'local' },
    api: recordingApi(apiCalls) as ProvidersPageSourceApi,
    hooks: sourceHooks(providers, persistedProviderOrder),
    can: () => allowed,
  };
}

const xd = {
  id: 'xd', name: 'Cindy AI', source: 'builtin', agents: ['claude-code'], auth: { method: 'managed' },
  routing: {}, models: { 'claude-code': [] }, connected: true,
} as unknown as ProviderView;
const openai = {
  id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'codex' },
  routing: {}, models: { codex: [] }, connected: true,
} as unknown as ProviderView;
const ollama = {
  id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', agents: ['pi'], auth: { method: 'none' },
  routing: {}, models: { pi: [] }, connected: true,
} as unknown as ProviderView;
const usageReader = {
  id: 'opencode-go', name: 'OpenCode Go', source: 'builtin', agents: ['codex'], auth: { method: 'apiKey' },
  routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } },
  models: { codex: [] }, connected: true,
} as unknown as ProviderView;
const organizationByok = {
  id: 'organization-byok',
  name: 'Enterprise Provider',
  source: 'organization',
  access: { kind: 'managed' },
  agents: [],
  auth: { method: 'managed' },
  routing: {},
  models: {},
  connected: false,
} as unknown as ProviderView;

const scenarios = [
  ['Cindy AI', xd],
  ['an OpenAI subscription', openai],
  ['the local Ollama runtime', ollama],
  ['a provider with account usage', usageReader],
] as const;

let electronCalls: string[];

function modelSettings(apiCalls: string[]): ModelSettingsSource {
  return {
    visibilityVersion: 0,
    isModelEnabled: () => true,
    isModelVisibilityCustomized: () => false,
    setModelVisibilities: vi.fn(),
    resetModelVisibilities: vi.fn(),
    setModelDisable: vi.fn(async () => undefined),
    getEffort: () => undefined,
    setEffort: vi.fn(),
    editModel: vi.fn(async () => false),
    maker: recordingApi(apiCalls) as ModelSettingsSource['maker'],
  };
}

function renderPage(
  provider: ProviderView,
  allowed: boolean,
  apiCalls: string[],
  persistedProviderOrder?: string[],
  configure?: (source: ProvidersPageSource) => void,
) {
  const source = testSource([provider], allowed, apiCalls, persistedProviderOrder);
  configure?.(source);
  render(
    <MemoryRouter initialEntries={[`/settings?tab=providers&connect=${provider.id}`]}>
      <ModelSettingsSourceContext.Provider value={modelSettings(apiCalls)}>
        <ProvidersPageSourceProvider source={source}>
          <ProvidersSection onRoutingChange={vi.fn()} />
        </ProvidersPageSourceProvider>
      </ModelSettingsSourceContext.Provider>
    </MemoryRouter>,
  );
  return source;
}

beforeEach(() => {
  electronCalls = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(electronCalls);
});

afterEach(() => {
  delete (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__;
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

describe('providers page capabilities', () => {
  it.each(['remote', 'local', 'unmapped'])('opens a folded member only when its %s owner is available', async kind => {
    const source = testSource([openai], true, []);
    source.hooks.useOwnRemoteProviderList = () => ({
      entries: kind === 'remote' ? [{
        key: 'fixture-host\nopenai', deviceId: 'fixture-host', deviceName: 'Example computer', provider: openai,
      }] : [],
      catalogs: new Map(), ownedShares: new Map(), hiddenShareIds: new Set(), devices: [],
      groups: {
        hidden: new Set(), groups: new Map(),
        memberOf: new Map(kind === 'unmapped' ? [] : [['fixture-member\nmember', {
          deviceId: kind === 'remote' ? 'fixture-host' : null, providerId: 'openai',
        }]]),
      },
    });
    function Page() {
      const [routing, setRouting] = React.useState(true);
      return <ProvidersSection routing={routing} onRoutingChange={setRouting} />;
    }
    render(<MemoryRouter><ModelSettingsSourceContext.Provider value={modelSettings([])}>
      <ProvidersPageSourceProvider source={source}><Page /></ProvidersPageSourceProvider>
    </ModelSettingsSourceContext.Provider></MemoryRouter>);
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Open member' });
    expect(button.disabled).toBe(kind === 'unmapped');
    if (kind === 'unmapped') return;
    fireEvent.click(button);
    const back = await screen.findByTestId('provider-back-to-routing');
    if (kind === 'remote') expect(await screen.findByText('Example computer', { exact: false })).toBeTruthy();
    fireEvent.click(back);
    expect(await screen.findByRole('button', { name: 'Open member' })).toBeTruthy();
  });

  it('names each feature once', () => {
    const features: readonly ProvidersPageFeature[] = [...LOCAL_ONLY_PROVIDERS_PAGE_FEATURES, ...SOURCE_PROVIDERS_PAGE_FEATURES];
    expect(new Set(features).size).toBe(features.length);
  });

  it('supplies account labels to the provider-wide task list', async () => {
    const read = vi.fn(async () => ({
      providerId: 'openai', kind: 'openai', configured: true, strategy: 'order',
      accounts: [
        { id: 'first', identity: 'First account', status: 'ready' },
        { id: 'second', label: 'Second account', status: 'ready' },
      ],
    } as const));
    const providerTasks = vi.fn<ProvidersPageHooks['useProviderTasksInUse']>();
    renderPage({ ...openai, subscriptionAccountKeys: ['first', 'second'] }, true, [], undefined, source => {
      providerTasks.mockImplementation(source.hooks.useProviderTasksInUse);
      source.hooks.useProviderTasksInUse = providerTasks;
      const subscriptionAccounts: ProvidersPageSourceApi['subscriptionAccounts'] = {
        command: read as unknown as ProvidersPageSourceApi['subscriptionAccounts']['command'],
        onChanged: () => () => {},
        useReserve: async () => ({ granted: true, untilMs: 0 }),
      };
      source.api = new Proxy(source.api, {
        get: (api, key) => key === 'subscriptionAccounts' ? subscriptionAccounts : Reflect.get(api, key),
      });
    });

    const accountKey = modelGroupSourceKey({ providerId: 'openai', accountId: 'second' });
    await waitFor(() => expect(providerTasks.mock.lastCall?.[2]?.sourceLabels?.get(accountKey)).toBe('OpenAI · Second account'));
    expect(read).toHaveBeenCalledWith({ action: 'read', providerId: 'openai' });
  });

  it('does not auto-persist the order of an organization-managed provider', async () => {
    const apiCalls: string[] = [];
    renderPage(organizationByok, true, apiCalls, []);
    await screen.findByTestId('provider-detail-scroll');

    expect(apiCalls).not.toContain('maker.setProviderOrder');
  });

  it('continues auto-persisting the order of an ordinary new provider', async () => {
    const apiCalls: string[] = [];
    renderPage(openai, true, apiCalls, []);
    await screen.findByTestId('provider-detail-scroll');

    await waitFor(() => expect(apiCalls).toContain('maker.setProviderOrder'));
  });

  it.each(scenarios)('reads nothing on this computer for %s when the source offers no feature', async (_name, provider) => {
    const apiCalls: string[] = [];
    const source = renderPage(provider, false, apiCalls);
    await screen.findByTestId('provider-detail-scroll');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calledLocalReads()).toEqual([]);
    expect(electronCalls.filter((call) => !SHARED_READS.has(call))).toEqual([]);
    for (const gated of ['maker.scanLocalCli', 'maker.requestProviderModelsAutoRefresh', 'maker.llamaCppStatus',
      'maker.localModelStatus', 'maker.onLocalModelStatus', 'modelAccess.getByokStatus']) {
      expect(apiCalls).not.toContain(gated);
    }
    expect(source.hooks.useModelAccessCreditUsageResult).not.toHaveBeenCalledWith(true);
    expect(source.hooks.useClaudeAccountUsageResult).not.toHaveBeenCalledWith(true);
    expect(source.hooks.useXdAssetPrimaryAction).not.toHaveBeenCalledWith(true);
    for (const hook of [source.hooks.usePluginEngines, source.hooks.usePluginEnginesSettled]) {
      const calls = vi.mocked(hook).mock.calls as unknown[][];
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter(([enabled]) => enabled !== false)).toEqual([]);
    }
    expect(screen.queryByTestId('provider-routing-bar')).toBeNull();
    expect(screen.queryByTestId('provider-usage-module')).toBeNull();
  });

  it.each([false, true])('offers turning a suspended provider back on only when the source can disable: %s', async (allowed) => {
    renderPage({ ...openai, suspended: true } as ProviderView, allowed, []);
    await screen.findByTestId('provider-detail-scroll');
    expect(!!screen.queryByRole('button', { name: 'settings.providers.button.enableProvider' })).toBe(allowed);
  });

  it('makes the same reads once the source offers every feature', async () => {
    const reads: Record<string, string[]> = {};
    for (const [name, provider] of scenarios) {
      const apiCalls: string[] = [];
      const source = renderPage(provider, true, apiCalls);
      await screen.findByTestId('provider-detail-scroll');
      await waitFor(() => expect(apiCalls).toContain('maker.requestProviderModelsAutoRefresh'));
      expect(apiCalls).not.toContain('maker.scanLocalCli');
      if (provider === xd) expect(source.hooks.useModelAccessCreditUsageResult).toHaveBeenCalledWith(true);
      reads[name] = [...calledLocalReads(), ...apiCalls.filter((call) => call === 'maker.localModelStatus')];
      expect(screen.getByTestId('provider-routing-bar')).toBeTruthy();
      cleanup();
      vi.clearAllMocks();
    }
    expect(reads['an OpenAI subscription']).toEqual(expect.arrayContaining([
      'useSubscriptionPlacementTargets', 'useProviderBorrow', 'useProviderShareReceived',
    ]));
    expect(reads['the local Ollama runtime']).toContain('maker.localModelStatus');
    expect(reads['a provider with account usage']).toContain('useProviderAccountUsage');
  });

  it('hides unsupported ordering, subscription reads, rail footer, share entry, and empty menus on standalone host web', async () => {
    (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ = true;
    const setProviderOrder = vi.fn(async () => {
      throw new Error('HOST_CHANNEL_UNSUPPORTED: maker.setProviderOrder');
    });
    const subscriptionCommand = vi.fn(async () => {
      throw new Error('HOST_CHANNEL_UNSUPPORTED: subscriptionAccounts.command');
    });
    const providerGroupCommand = vi.fn(async () => {
      throw new Error('HOST_CHANNEL_UNSUPPORTED: providerGroup.command');
    });
    const source = testSource([openai, usageReader, ollama], true, [], ['opencode-go', 'openai']);
    source.can = localProvidersPageSource.can;
    source.api = new Proxy(source.api, {
      get: (api, key) => {
        if (key === 'maker') {
          return new Proxy(api.maker, {
            get: (maker, makerKey) =>
              makerKey === 'setProviderOrder' ? setProviderOrder : Reflect.get(maker, makerKey),
          });
        }
        if (key === 'subscriptionAccounts') {
          return { command: subscriptionCommand, onChanged: () => () => {} };
        }
        if (key === 'providerGroup') {
          return { command: providerGroupCommand, onChanged: () => () => {} };
        }
        return Reflect.get(api, key);
      },
    });

    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=opencode-go']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={source}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    await Promise.resolve();

    expect(localProvidersPageSource.can('order')).toBe(false);
    expect(localProvidersPageSource.can('subscriptionAccounts')).toBe(false);
    expect(localProvidersPageSource.can('accountGroups')).toBe(false);
    expect(localProvidersPageSource.can('modelSettings')).toBe(true);
    expect(localProvidersPageSource.can('modelPanel')).toBe(true);
    expect(localProvidersPageSource.can('smartRouting')).toBe(true);
    expect(localProvidersPageSource.can('cindyAccess')).toBe(true);
    expect(localProvidersPageSource.can('pluginEngines')).toBe(true);

    expect(setProviderOrder).not.toHaveBeenCalled();
    expect(subscriptionCommand).not.toHaveBeenCalled();
    expect(providerGroupCommand).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.provider-order-handle')).toHaveLength(0);
    expect(screen.queryByText('settings.providers.order.hint')).toBeNull();
    expect(document.getElementById(providersSettings.addProvider.targetId)).toBeNull();
    expect(screen.queryByTestId('provider-share-paste-button')).toBeNull();
    expect(screen.queryByTestId('subscription-accounts')).toBeNull();
    expect(document.querySelector('[data-provider-tasks-overflow-trigger]')).toBeNull();

    const listedIds = Array.from(document.querySelectorAll('[data-listed-source]')).map((el) =>
      el.getAttribute('data-listed-source'),
    );
    expect(listedIds).toEqual(['local:opencode-go', 'local:openai', `local:${MANAGED_OLLAMA_PROVIDER_ID}`]);

    const opencodeRow = document.querySelector('[data-listed-source="local:opencode-go"] button');
    expect(opencodeRow).toBeTruthy();
    fireEvent.doubleClick(opencodeRow!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stops plugin-engine subscription polling and hides dead menu actions on standalone host web', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ = true;
    const subscriptionCommand = vi.fn(async () => {
      throw new Error('HOST_CHANNEL_UNSUPPORTED: subscriptionAccounts.command');
    });
    const demoEngine: PluginEngineView = {
      key: 'demo-engine',
      providerId: 'acp-plugin:demo-engine',
      ghostId: 'demo-ghost',
      harnessId: 'demo',
      name: 'Demo Engine',
      availability: { state: 'available' },
      models: [],
      permissionModes: [],
      defaultPermissionMode: 'default',
      accounts: { methods: [{ id: 'oauth', label: 'Sign in', kind: 'browser' }] },
    };
    const demoEngines = [demoEngine];
    const source = testSource([openai], true, []);
    source.can = localProvidersPageSource.can;
    source.hooks.usePluginEngines = vi.fn(() => demoEngines);
    source.api = new Proxy(source.api, {
      get: (api, key) =>
        key === 'subscriptionAccounts'
          ? { command: subscriptionCommand, onChanged: () => () => {} }
          : Reflect.get(api, key),
    });

    render(
      <MemoryRouter initialEntries={[`/settings?tab=providers&${PLUGIN_ENGINE_SETTINGS_PARAM}=demo-engine`]}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={source}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('plugin-engine-provider-detail');
    vi.advanceTimersByTime(65_000);
    await Promise.resolve();

    expect(screen.getByRole('button', { name: 'settings.providers.plugin.openPlugin' })).toBeTruthy();
    expect(screen.queryByTestId('subscription-accounts')).toBeNull();
    expect(document.querySelector('[data-provider-tasks-overflow-trigger]')).toBeNull();
    expect(subscriptionCommand).not.toHaveBeenCalled();
  });

  it('keeps Codex login working on standalone host web while hiding broken disconnect, system-shared app recovery, and Cindy AI key rotation', async () => {
    (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ = true;
    const triggerLogin = vi.fn(async () => 'authenticated' as const);
    const disconnectedOpenAi = { ...openai, connected: false, removed: false } as ProviderView;
    const source = testSource([disconnectedOpenAi], true, []);
    source.can = localProvidersPageSource.can;
    source.hooks.useCodexAuth = () => ({
      state: { kind: 'unauthenticated' },
      reconnectCredentialScope: undefined,
      recoveryCheck: 'idle',
      refresh: vi.fn(async () => undefined),
      triggerLogin,
      cancelLogin: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
    });

    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=openai']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={source}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    const connectBtn = screen.getByRole('button', { name: 'settings.providers.openai.connect' });
    fireEvent.click(connectBtn);
    await waitFor(() => expect(triggerLogin).toHaveBeenCalledWith('local'));

    cleanup();
    const sharedSource = testSource([disconnectedOpenAi], true, []);
    sharedSource.can = localProvidersPageSource.can;
    sharedSource.hooks.useCodexAuth = () => ({
      state: { kind: 'reconnect-required', reason: 'expired', credentialScope: 'system-shared' },
      reconnectCredentialScope: 'system-shared',
      recoveryCheck: 'idle',
      refresh: vi.fn(async () => undefined),
      triggerLogin,
      cancelLogin: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
    });
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=openai']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={sharedSource}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    expect(screen.queryByRole('button', { name: 'chatgptAuthRecovery.openApp' })).toBeNull();

    cleanup();
    const connectedSource = testSource([openai], true, []);
    connectedSource.can = localProvidersPageSource.can;
    connectedSource.hooks.useCodexAuth = () => ({
      state: { kind: 'authenticated' },
      reconnectCredentialScope: undefined,
      recoveryCheck: 'idle',
      refresh: vi.fn(async () => undefined),
      triggerLogin,
      cancelLogin: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
    });
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=openai']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={connectedSource}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    expect(screen.queryByRole('button', { name: 'settings.providers.button.disconnect' })).toBeNull();

    cleanup();
    const xdSource = testSource([xd], true, []);
    xdSource.can = localProvidersPageSource.can;
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=xd']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={xdSource}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    const trigger = document.querySelector<HTMLButtonElement>('[data-provider-tasks-overflow-trigger]');
    expect(trigger).toBeTruthy();
    fireEvent.pointerDown(trigger!, { button: 0, ctrlKey: false });
    expect(await screen.findByText('settings.providers.xd.sync.refresh')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.sync.rotate')).toBeNull();
  });

  it.each([
    ['custom', false, 'settings.providers.custom.deleteConfirm.description'],
    ['custom', true, 'settings.providers.custom.deleteConfirm.sharedDescription'],
    ['ollama', false, 'settings.providers.local.deleteConfirmBody'],
    ['ollama', true, 'settings.providers.local.deleteConfirmSharedBody'],
  ])('says that sharing stops when deleting a %s connection only if it is shared: %s', async (kind, shared, description) => {
    const provider = kind === 'ollama' ? ollama : {
      id: 'team-api', name: 'Team API', source: 'user', agents: ['pi'], auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://team.example.test/v1' } }, models: { pi: [{ id: 'team-model', name: 'Team Model' }] }, connected: true,
    } as unknown as ProviderView;
    renderPage(provider, true, [], undefined, source => {
      const list = {
        ...source.hooks.useOwnRemoteProviderList(),
        ownedShares: new Map([[null, new Set(shared ? [provider.id] : ['another-connection'])]]),
      };
      source.hooks.useOwnRemoteProviderList = () => list;
      const { api } = source;
      const maker = new Proxy(api.maker, {
        get: (target, key) => key === 'listProviders'
          ? async () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }) : Reflect.get(target, key),
      });
      source.api = new Proxy(api, { get: (target, key) => key === 'maker' ? maker : Reflect.get(target, key) });
    });
    await screen.findByTestId('provider-detail-scroll');
    fireEvent.pointerDown(document.querySelector('[data-provider-tasks-overflow-trigger]')!, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText(kind === 'ollama'
      ? 'settings.providers.local.deleteFromCindy' : 'settings.providers.custom.deleteAria'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ description })));
  });

  it('keeps desktop behavior and remote device gating unchanged and guards reorder writes when order becomes unavailable', async () => {
    const allFeatures: readonly ProvidersPageFeature[] = [
      ...LOCAL_ONLY_PROVIDERS_PAGE_FEATURES,
      ...SOURCE_PROVIDERS_PAGE_FEATURES,
    ];
    expect(allFeatures.every((feature) => localProvidersPageSource.can(feature))).toBe(true);

    const setProviderOrder = vi.fn(async () => undefined);
    const source = testSource([openai, usageReader, ollama], true, [], ['opencode-go', 'openai']);
    source.can = localProvidersPageSource.can;
    source.api = new Proxy(source.api, {
      get: (api, key) =>
        key === 'maker'
          ? new Proxy(api.maker, {
              get: (maker, makerKey) =>
                makerKey === 'setProviderOrder' ? setProviderOrder : Reflect.get(maker, makerKey),
            })
          : Reflect.get(api, key),
    });

    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=opencode-go']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={source}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');

    await waitFor(() =>
      expect(setProviderOrder).toHaveBeenCalledWith('account-1', 1, [MANAGED_OLLAMA_PROVIDER_ID]),
    );
    const handles = document.querySelectorAll('.provider-order-handle');
    expect(handles).toHaveLength(3);
    expect(screen.getByText('settings.providers.order.hint')).toBeTruthy();
    expect(document.getElementById(providersSettings.addProvider.targetId)).toBeTruthy();
    expect(screen.getByTestId('provider-share-paste-button')).toBeTruthy();
    expect(document.querySelector('[data-provider-tasks-overflow-trigger]')).toBeTruthy();

    setProviderOrder.mockClear();
    (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ = true;
    fireEvent.keyDown(handles[0]!, { key: 'ArrowDown' });
    await Promise.resolve();
    expect(setProviderOrder).not.toHaveBeenCalled();

    cleanup();
    const remoteSource: ProvidersPageSource = {
      ...testSource([{ ...openai, connected: false, removed: false } as ProviderView], false, []),
      target: { kind: 'remote', deviceId: 'dev-1', deviceName: 'Remote Mac' },
    };
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=openai']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={remoteSource}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    expect(screen.queryByRole('button', { name: 'settings.providers.openai.connect' })).toBeNull();
  });

  it('retains invitation detail during push-before-resolve accept/decline, fires toast, and only auto-selects when user stayed put', async () => {
    const invitation = {
      shareId: 'share-race-1',
      memberId: 'mem-race-1',
      providerId: 'anthropic',
      providerLabel: 'Claude Shared',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' as const },
      invitedAt: '2026-12-28T00:00:00.000Z',
      ownerPaused: false,
    };
    const acceptedShare = {
      shareId: invitation.shareId,
      memberId: invitation.memberId,
      providerId: invitation.providerId,
      providerLabel: invitation.providerLabel,
      hostDeviceId: invitation.hostDeviceId,
      deviceName: invitation.deviceName,
      owner: invitation.owner,
      status: 'active' as const,
      hostOnline: true,
      hostCapable: true,
    };

    const runScenario = async (mode: 'accept' | 'accept-switch-away' | 'decline') => {
      cleanup();
      vi.mocked(toast.success).mockClear();
      vi.mocked(toast.info).mockClear();
      let acceptDeferred = Promise.withResolvers<{ shareId: string; memberId: string; status: 'active'; ownerPaused: boolean }>();
      let leaveDeferred = Promise.withResolvers<{ ok: true }>();
      let setLiveState!: (next: { received: typeof acceptedShare[]; invitations: typeof invitation[] }) => void;

      const commandMock = vi.fn((cmd: { action: string }) => {
        if (cmd.action === 'accept-invitation') return acceptDeferred.promise;
        if (cmd.action === 'leave') return leaveDeferred.promise;
        if (cmd.action === 'get-credential-consent') return Promise.resolve({ skip: false });
        if (cmd.action === 'insights') return Promise.resolve({ quota: null, usage: null });
        return Promise.resolve([]);
      });
      const providerShareApi = {
        command: commandMock,
        onReceivedChanged: () => () => undefined,
        onOwnedChanged: () => () => undefined,
        readNotes: async () => ({}),
        setNote: async () => undefined,
        onNotesChanged: () => () => undefined,
      };
      const fallbackApi = recordingApi(electronCalls);
      (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(fallbackApi as object, {
        get(target, prop, receiver) {
          if (prop === 'providerShare') return providerShareApi;
          return Reflect.get(target, prop, receiver);
        },
      });

      const base = testSource([xd, openai], true, []);
      function Harness() {
        const [live, setLive] = React.useState<{ received: typeof acceptedShare[]; invitations: typeof invitation[] }>({
          received: [],
          invitations: [invitation],
        });
        setLiveState = setLive;
        const source = React.useMemo<ProvidersPageSource>(() => ({
          ...base,
          hooks: {
            ...base.hooks,
            useProviderShareReceived: () => ({ received: live.received, loaded: true }),
            useProviderShareInvitations: () => live.invitations,
          },
        }), [live]);
        return (
          <MemoryRouter initialEntries={['/settings?tab=providers']}>
            <ModelSettingsSourceContext.Provider value={modelSettings([])}>
              <ProvidersPageSourceProvider source={source}>
                <ProvidersSection onRoutingChange={vi.fn()} />
              </ProvidersPageSourceProvider>
            </ModelSettingsSourceContext.Provider>
          </MemoryRouter>
        );
      }

      render(<Harness />);
      fireEvent.click(await screen.findByTestId('provider-share-invitation-row'));
      expect(await screen.findByTestId('provider-share-invitation-detail')).toBeTruthy();

      if (mode === 'decline') {
        fireEvent.click(screen.getByTestId('provider-share-invitation-detail-decline'));
        act(() => { setLiveState({ received: [], invitations: [] }); });
        expect(screen.getByTestId('provider-share-invitation-detail')).toBeTruthy();
        await act(async () => { leaveDeferred.resolve({ ok: true }); });
        await waitFor(() => expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('providerShare.invitation.declinedToast')));
        await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-detail')).toBeNull());
        return;
      }

      fireEvent.click(screen.getByTestId('provider-share-invitation-detail-enable'));
      act(() => { setLiveState({ received: [acceptedShare], invitations: [] }); });
      expect(screen.getByTestId('provider-share-invitation-detail')).toBeTruthy();

      if (mode === 'accept-switch-away') {
        const openaiBtn = document.querySelector('[data-listed-source="local:openai"] button:not(.provider-order-handle)') as HTMLButtonElement;
        fireEvent.click(openaiBtn);
        await waitFor(() => expect(screen.queryByTestId('provider-share-invitation-detail')).toBeNull());
        await act(async () => {
          acceptDeferred.resolve({ shareId: invitation.shareId, memberId: invitation.memberId, status: 'active', ownerPaused: false });
        });
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('providerShare.invitation.enabledToast')));
        expect(screen.queryByTestId('provider-share-received-detail')).toBeNull();
        expect(screen.getByTestId('provider-detail-scroll')).toBeTruthy();
        return;
      }

      await act(async () => {
        acceptDeferred.resolve({ shareId: invitation.shareId, memberId: invitation.memberId, status: 'active', ownerPaused: false });
      });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('providerShare.invitation.enabledToast')));
      expect(await screen.findByTestId('provider-share-received-detail')).toBeTruthy();
    };

    await runScenario('accept');
    await runScenario('accept-switch-away');
    await runScenario('decline');
  });

  it('hides plugin-engine rename and model controls on standalone host web', async () => {
    (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ = true;
    const demoEngine: PluginEngineView = {
      key: 'demo-engine',
      providerId: 'acp-plugin:demo-engine',
      ghostId: 'demo-ghost',
      harnessId: 'demo',
      name: 'Demo Engine',
      availability: { state: 'available' },
      models: [{ id: 'demo-pro', displayName: 'Demo Pro' }],
      permissionModes: [],
      defaultPermissionMode: 'default',
    };
    const source = testSource([openai], true, []);
    source.can = localProvidersPageSource.can;
    source.hooks.usePluginEngines = vi.fn(() => [demoEngine]);

    render(
      <MemoryRouter initialEntries={[`/settings?tab=providers&${PLUGIN_ENGINE_SETTINGS_PARAM}=demo-engine`]}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={source}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('plugin-engine-provider-detail');

    fireEvent.doubleClick(screen.getByTestId('plugin-engine-provider-row'));
    expect(confirmMock).not.toHaveBeenCalled();

    const modelRow = document.querySelector('[data-plugin-engine-model="demo-pro"]');
    expect(modelRow).toBeTruthy();
    expect(modelRow!.querySelector('[role="switch"]')).toBeNull();
    expect(modelRow!.querySelector('button')).toBeNull();
  });

  it('hides xAI device-code sign-in on standalone host web', async () => {
    (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ = true;
    const xai = {
      id: 'xai', name: 'xAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'xai' },
      routing: {}, models: { codex: [] }, connected: false, removed: false,
    } as unknown as ProviderView;
    const source = testSource([xai], true, []);
    source.can = localProvidersPageSource.can;
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=xai']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={source}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    expect(screen.queryByRole('button', { name: 'settings.connections.xai.deviceLogin' })).toBeNull();

    cleanup();
    const customXai = {
      id: 'cprov-xai', name: 'Custom xAI', source: 'user', agents: ['codex'], auth: { method: 'oauth', native: 'xai' },
      routing: {}, models: { codex: [] }, connected: false,
    } as unknown as ProviderView;
    const customSource = testSource([customXai], true, []);
    customSource.can = localProvidersPageSource.can;
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=cprov-xai']}>
        <ModelSettingsSourceContext.Provider value={modelSettings([])}>
          <ProvidersPageSourceProvider source={customSource}>
            <ProvidersSection onRoutingChange={vi.fn()} />
          </ProvidersPageSourceProvider>
        </ModelSettingsSourceContext.Provider>
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    expect(screen.queryByRole('button', { name: 'settings.connections.xai.deviceLogin' })).toBeNull();
  });
});
