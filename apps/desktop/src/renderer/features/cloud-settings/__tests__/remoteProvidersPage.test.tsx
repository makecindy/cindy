// @vitest-environment jsdom

// 测试价值
// - 生产入口与可观察结果：另一台设备的供应商页用本机的 ProvidersSection 显示，只读那台设备的列表与状态；
//   这台电脑的 hook 与 window.electronAPI(远程通道除外)一次都不被调用，页面上没有任何改动入口，发出的
//   请求也全是读操作。
// - Bug 依据：远程页复用本机页面(PR2b)，漏接的读取会把这台电脑的数据显示成那台的，漏藏的入口会改那台的设置。
// - 现有覆盖缺口：2a 只证明能力全关时不读本机，没有真实的远程来源与挂载切换。
// - 最小失败输入与 tier：Cindy AI、OpenAI 订阅、组织连接、自定义 API key 供应商、带用量的供应商各选中一次；
//   设备号变化与非开发构建各一次；unit。

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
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

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', user: { membershipKind: 'personal' }, dataOwnerId: 'account-1', exitLocalMode: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

// This computer's subscriptions and reads, which another device's page must not reach.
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
vi.mock('@/components/settings/OpenAiAccountGroupSection', spyModule(['useOpenAiAccountGroup']));
vi.mock('@/features/provider-share/providerShareStore', spyModule([
  'useProviderSharePendingRequests', 'useProviderSharePendingReshares', 'useProviderShareReceived',
]));
vi.mock('@/lib/remoteProviderDisable', spyModule(['useRemoteProviderDisable']));
vi.mock('@/hooks/useProviderOAuthDeviceCode', spyModule(['useProviderOAuthDeviceCode']));
vi.mock('@/components/settings/OwnRemoteProviders', spyModule(['useOwnRemoteProviderList']));
vi.mock('@/components/settings/OwnRemotePluginEngines', spyModule(['useOwnRemotePluginEngines']));
vi.mock('@/hooks/useModelAccessCreditUsage', spyModule(['useModelAccessCreditUsageResult']));
vi.mock('@/hooks/useClaudeAccountUsage', spyModule(['useClaudeAccountUsageResult']));
vi.mock('@/hooks/useXdAssetPrimaryAction', spyModule(['useXdAssetPrimaryAction']));
vi.mock('@/hooks/useControllableDevices', spyModule(['useControllableDevices']));
vi.mock('@/hooks/useDevicesProviders', spyModule(['useDevicesProviders']));
vi.mock('@/components/settings/SubscriptionPlacement', spyModule(['useSubscriptionPlacementTargets']));
vi.mock('@/components/settings/useProviderSubscriptionCard', spyModule(['useDeviceProviderSubscriptionCard']));

import { RemoteProvidersPage } from '../RemoteProvidersPage';
import {
  REMOTE_PROVIDERS_PAGE_READS,
  remoteProviderRows,
  remoteProvidersPageCan,
  remoteProvidersPageReadable,
} from '../remoteProvidersPageSource';
import type { CloudSettingsClient } from '../client';
import {
  LOCAL_ONLY_PROVIDERS_PAGE_FEATURES,
  SOURCE_PROVIDERS_PAGE_FEATURES,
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
import * as openAiAccountGroupModule from '@/components/settings/OpenAiAccountGroupSection';
import * as providerShareStore from '@/features/provider-share/providerShareStore';
import * as remoteProviderDisableModule from '@/lib/remoteProviderDisable';
import * as useProviderOAuthDeviceCodeModule from '@/hooks/useProviderOAuthDeviceCode';
import * as ownRemoteProvidersModule from '@/components/settings/OwnRemoteProviders';
import * as ownRemotePluginEnginesModule from '@/components/settings/OwnRemotePluginEngines';
import * as creditUsageModule from '@/hooks/useModelAccessCreditUsage';
import * as claudeUsageModule from '@/hooks/useClaudeAccountUsage';
import * as xdAssetPrimaryActionModule from '@/hooks/useXdAssetPrimaryAction';
import * as controllableDevicesModule from '@/hooks/useControllableDevices';
import * as devicesProvidersModule from '@/hooks/useDevicesProviders';
import * as subscriptionPlacementModule from '@/components/settings/SubscriptionPlacement';
import * as subscriptionCardModule from '@/components/settings/useProviderSubscriptionCard';
import { CLOUD_PROVIDER_SETTINGS_CHANNEL, CLOUD_PROVIDER_SETTINGS_OPS } from '../../../../shared/cloudProviderSettings';

const DEVICE = 'cloud-device-1';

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
  useControllableDevices: controllableDevicesModule.useControllableDevices,
  useDevicesProviders: devicesProvidersModule.useDevicesProviders,
  useSubscriptionPlacementTargets: subscriptionPlacementModule.useSubscriptionPlacementTargets,
};

// Hooks the page's parts call in a fixed order and then do not use: the device subscription card keeps
// this computer's Codex limits turned off, and the share parts show the source's list instead of this
// computer's store (which is not asked over IPC: the preload assertions below cover that).
const unused: Partial<Record<keyof typeof localReads, (args: unknown[]) => boolean>> = {
  useCodexRateLimits: (args) => args[0] === false,
  useProviderShareReceived: () => true,
};

function calledLocalReads(): string[] {
  return Object.entries(localReads)
    .filter(([name, hook]) => vi.mocked(hook).mock.calls
      .some((args) => !unused[name as keyof typeof localReads]?.(args)))
    .map(([name]) => name);
}

// Model prices come from the price catalog, the same whichever device's page shows them.
const SHARED_READS = new Set([
  'maker.usage.onModelPricingChanged',
  'maker.usage.getModelPricing',
  'maker.usage.onReferenceModelPricingChanged',
  'maker.usage.getReferenceModelPricing',
]);

// Shared parts the page keeps, as the previous remote page did. The subscription card and the share
// list only listen to this computer's events, and the share list's store loads this computer's
// received shares once for the whole app; the page shows the instance's list instead.
const KEPT_SHARED_PARTS = new Set([
  'maker.usage.onCodexAccountChanged',
  'maker.auth.onStateChanged',
  'maker.usage.onClaudeSubscriptionChanged',
  'maker.usage.onXaiSubscriptionChanged',
  'providerShare.onReceivedChanged',
  'providerShare.onReceivedNotesChanged',
  'providerShare.command:received-snapshot',
]);

/** Calls on this computer's preload other than the instance's channel and the parts above. */
function localCalls(): string[] {
  return electronCalls.filter((call) => !call.startsWith('deviceLink.') && !SHARED_READS.has(call)
    && !KEPT_SHARED_PARTS.has(call));
}

// What the page may ask the instance over its provider settings channel: reads only.
const READ_REQUESTS = new Set([
  'list', 'presets', 'provider-view', 'xd:status', 'byok:status', 'codex-limits', 'account-usage',
  'share:received', 'share:get-credential-consent', 'share:insights',
  'model-call:context-get', 'model-call:price-get', 'model-call:image-input-get',
]);

// Labels of every change the providers page offers (the test translates to the key).
const WRITE_LABELS = [
  'settings.providers.pill.rename', 'settings.providers.menu.appearance', 'settings.providers.menu.resetName',
  'settings.providers.menu.disableProvider', 'settings.providers.menu.enableProvider',
  'settings.providers.button.enableProvider', 'settings.providers.button.hideInstead',
  'settings.providers.menu.hideProvider', 'settings.providers.menu.showProvider', 'settings.providers.button.showProvider',
  'settings.providers.button.disconnect', 'settings.providers.custom.deleteAria', 'settings.providers.custom.editAria',
  'settings.providers.byok.refresh', 'subscriptionAccounts.login', 'settings.providers.xd.sync.rotate',
  'settings.providers.xd.sync.refresh', 'providerShare.received.leave', 'settings.providers.models.enableAllModels',
  'settings.providers.models.enableModel', 'settings.providers.detail.remoteAccess.label',
];

const allOps = [...CLOUD_PROVIDER_SETTINGS_OPS];

const xd = {
  id: 'xd', name: 'Cindy AI', source: 'builtin', agents: ['claude-code'], auth: { method: 'managed' },
  routing: {}, models: { 'claude-code': [{ id: 'xd-model', name: 'XD model' }] }, connected: true,
} as unknown as ProviderView;
const openai = {
  id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'codex' },
  routing: {}, models: { codex: [{ id: 'gpt-5', name: 'GPT-5' }] }, connected: true,
  access: { kind: 'subscription', product: 'ChatGPT' },
} as unknown as ProviderView;
const custom = {
  id: 'custom-1', name: 'My endpoint', source: 'user', agents: ['pi'], auth: { method: 'apiKey' },
  routing: { pi: { upstream: 'https://example.test/v1' } }, models: { pi: [{ id: 'm1', name: 'Model one' }] }, connected: true,
} as unknown as ProviderView;
const usageReader = {
  id: 'opencode-go', name: 'OpenCode Go', source: 'builtin', agents: ['codex'], auth: { method: 'apiKey' },
  routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } },
  models: { codex: [] }, connected: true,
} as unknown as ProviderView;
const anthropic = {
  id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
  routing: {}, models: { 'claude-code': [] }, connected: false,
} as unknown as ProviderView;

let electronCalls: string[];
let requests: string[];
// Values the instance answers for reads beyond the defaults below.
let instanceValues: Record<string, unknown>;
let deviceLinkTargets: string[];

function recordingApi(calls: string[], answers: Record<string, (...args: unknown[]) => unknown>): unknown {
  const inert: unknown = new Proxy(function inert() {}, {
    get: (_target, prop) => (prop === Symbol.toPrimitive ? () => '' : inert),
    apply: () => inert,
  });
  const at = (path: string): unknown =>
    new Proxy(function api() {}, {
      get: (_target, prop) => (typeof prop === 'symbol' || prop === 'then' ? undefined : at(path ? `${path}.${prop}` : prop)),
      apply: (_target, _this, args) => {
        const name = path.replace(/\.(call|apply)$/, '');
        const action = (args[0] as { action?: unknown } | undefined)?.action;
        calls.push(name === 'providerShare.command' ? `${name}:${String(action)}` : name);
        return answers[name] ? answers[name](...args) : inert;
      },
    });
  return at('');
}

function instance(providers: ProviderView[], supportedOps: string[] = allOps) {
  const answer = (request: { op: string; action?: string; command?: { action: string }; call?: string }) => {
    const name = [request.op, request.action ?? request.command?.action ?? request.call].filter(Boolean).join(':');
    requests.push(name);
    switch (name) {
      case 'list':
        return {
          // A fresh copy per read, as the device link delivers it.
          version: 1, ownerGeneration: 1, providers: [...providers], providerOrder: providers.map((p) => p.id),
          visibility: { status: 'ready', revision: 'r1', overrides: {} }, supportedOps,
          shareActions: ['received', 'get-credential-consent', 'set-credential-consent', 'leave', 'insights'],
        };
      case 'xd:status':
        return { ok: true, ownerGeneration: 1, catalogChanged: false,
          value: { state: 'ok', source: 'server', endpoint: null, accountTier: null } };
      case 'byok:status':
        return { ok: true, ownerGeneration: 1, catalogChanged: false, value: { state: 'ok', providers: [] } };
      case 'share:received':
        return { ok: true, ownerGeneration: 1, catalogChanged: false, value: [] };
      default:
        return { ok: true, ownerGeneration: 1, catalogChanged: false, value: instanceValues[name] ?? null };
    }
  };
  return {
    'deviceLink.invoke': (deviceId: unknown, channel: unknown, args: unknown) => {
      deviceLinkTargets.push(String(deviceId));
      if (channel !== CLOUD_PROVIDER_SETTINGS_CHANNEL) return new Promise(() => undefined);
      return Promise.resolve(answer((args as [never])[0]));
    },
  };
}

const organization = {
  id: 'org-1', name: 'Team gateway', source: 'organization', agents: ['pi'], auth: { method: 'apiKey' },
  routing: {}, models: { pi: [{ id: 'o1', name: 'Org model' }] }, connected: true,
} as unknown as ProviderView;

function shownPage(selected: string, online: boolean, active: boolean) {
  return (
    <MemoryRouter initialEntries={[`/cloud-settings?connect=${selected}`]}>
      <RemoteProvidersPage client={{} as CloudSettingsClient} name="Cloud" online={online} active={active} deviceId={DEVICE} />
    </MemoryRouter>
  );
}

function renderPage(providers: ProviderView[], selected: string, supportedOps?: string[]) {
  (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(electronCalls, instance(providers, supportedOps));
  return render(
    <MemoryRouter initialEntries={[`/cloud-settings?connect=${selected}`]}>
      <RemoteProvidersPage
        client={{} as CloudSettingsClient}
        name="Cloud"
        online
        active
        deviceId={DEVICE}
      />
    </MemoryRouter>,
  );
}

const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  electronCalls = [];
  requests = [];
  deviceLinkTargets = [];
  instanceValues = {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('remote providers page source', () => {
  it('shows the instance list as the page snapshot', () => {
    const load = vi.fn(async () => undefined);
    const rows = remoteProviderRows({ status: 'ready', providers: [xd, openai], providerOrder: ['openai', 'xd'], load });
    expect(rows).toMatchObject({
      providers: [xd, openai], providerOrder: ['openai', 'xd'], loading: false, loadFailed: false, error: null, ownerGeneration: null,
    });
    expect(remoteProviderRows({ status: 'loading', providers: [], providerOrder: [], load }).loading).toBe(true);
    expect(remoteProviderRows({ status: 'unavailable', providers: [], providerOrder: [], load }).loadFailed).toBe(true);
  });

  it('offers only the reads the instance answers, and no change or part of this computer', () => {
    const features = [...LOCAL_ONLY_PROVIDERS_PAGE_FEATURES, ...SOURCE_PROVIDERS_PAGE_FEATURES];
    const can = remoteProvidersPageCan(allOps);
    expect(features.filter((feature) => can(feature)).sort()).toEqual(['accountUsage', 'byok', 'codexLimits', 'shareReceived']);
    const older = remoteProvidersPageCan(['list', 'byok', 'share']);
    expect(features.filter((feature) => older(feature)).sort()).toEqual(['byok', 'shareReceived']);
    expect(features.some((feature) => remoteProvidersPageCan([])(feature))).toBe(false);
  });

  it('keeps the previous page for an instance missing a read the page needs', () => {
    const shareActions = ['received', 'get-credential-consent', 'insights'];
    expect(remoteProvidersPageReadable(allOps, shareActions)).toBe(true);
    for (const op of REMOTE_PROVIDERS_PAGE_READS)
      expect(remoteProvidersPageReadable(allOps.filter((item) => item !== op), shareActions), op).toBe(false);
    // The share's usage: the previous page reads it on this computer for an instance without it.
    expect(remoteProvidersPageReadable(allOps, ['received', 'get-credential-consent'])).toBe(false);
  });
});

const scenarios = [
  ['Cindy AI', xd],
  ['an OpenAI subscription', openai],
  ['a custom API key provider', custom],
  ['a provider with account usage', usageReader],
  ['a provider that is not connected', anthropic],
] as const;

describe('remote providers page', () => {
  it.each(scenarios)('reads only the instance and offers no change for %s', async (_name, provider) => {
    renderPage([xd, openai, custom, usageReader, anthropic], provider.id);
    await screen.findByTestId('provider-detail-scroll');
    await settle();

    // Nothing of this computer: its hooks, and its preload apart from the shared price catalog.
    expect(calledLocalReads()).toEqual([]);
    expect(localCalls()).toEqual([]);
    expect(new Set(deviceLinkTargets)).toEqual(new Set([DEVICE]));
    expect(requests).toContain('list');

    // No change: no labels, switches, sorting or adding.
    for (const label of WRITE_LABELS) expect(screen.queryByText(label), label).toBeNull();
    expect(screen.queryAllByRole('switch')).toEqual([]);
    // Every menu action is a change here, so there is no menu left to open (not an empty popup).
    expect(screen.queryByRole('button', { name: 'settings.providers.detail.moreActionsAria' })).toBeNull();

    // Pressing every button the page shows still only reads.
    for (const button of screen.queryAllByRole('button')) {
      if ((button as HTMLButtonElement).disabled) continue;
      await act(async () => {
        button.click();
      });
    }
    await settle();
    expect(requests.filter((request) => !READ_REQUESTS.has(request))).toEqual([]);
    expect(calledLocalReads()).toEqual([]);
    // Links open on this computer.
    expect(localCalls().filter((call) => call !== 'openExternal')).toEqual([]);
  });

  describe('BYOK status reads', () => {
    const advance = (ms: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    const byokReads = () => requests.filter((request) => request === 'byok:status').length;
    const open = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(electronCalls, instance([xd, organization]));
      const view = render(shownPage(organization.id, true, true));
      await advance(1_000);
      return view;
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    // The local page asks every 5 s; another device is asked as the previous page did (§8.7). Offline,
    // the instance's channel already sends nothing; that case guards it.
    it('reads a settled status at most every 15 s', async () => {
      await open();
      expect(byokReads()).toBe(1);
      await advance(59_000);
      expect(byokReads()).toBeGreaterThan(1);
      expect(byokReads()).toBeLessThanOrEqual(5);
    });

    it.each([
      ['offline', false, true],
      ['in another section', true, false],
    ] as const)('stops reading once the page is %s', async (_name, online, active) => {
      const view = await open();
      expect(byokReads()).toBe(1);
      view.rerender(shownPage(organization.id, online, active));
      await advance(60_000);
      expect(byokReads()).toBe(1);
    });

    it('stops reading while its window is behind others', async () => {
      await open();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      try {
        await advance(60_000);
        expect(byokReads()).toBe(1);
      } finally {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      }
    });
  });

  it("keeps a subscription's usage card without its account list", async () => {
    const card = vi.mocked(subscriptionCardModule.useDeviceProviderSubscriptionCard);
    card.mockImplementation((provider) => (provider?.id === 'openai' ? { windows: [], emptyText: 'Usage on Cloud' } : null));
    try {
      // Signed out of every account and kept in the list.
      const pooled = { ...openai, connected: false, removed: false, subscriptionAccountPool: 'openai' } as ProviderView;
      renderPage([xd, pooled], 'openai');
      await screen.findByTestId('provider-detail-scroll');
      await settle();
      expect(within(screen.getByTestId('provider-usage-module')).getByText('Usage on Cloud')).toBeTruthy();
      // The account list is not read here: the header shows the list's connection, with no retry.
      expect(screen.getByText('settings.providers.pill.disconnected')).toBeTruthy();
      expect(screen.queryByText('subscriptionAccounts.unavailable')).toBeNull();
      expect(screen.queryByText('subscriptionAccounts.signIn.retry')).toBeNull();
    } finally {
      card.mockReset();
    }
  });

  it("shows a subscription's reset credits without this computer's auto-use rule", async () => {
    const card = vi.mocked(subscriptionCardModule.useDeviceProviderSubscriptionCard);
    card.mockImplementation((provider) => (provider?.id === 'openai' ? { windows: [], emptyText: 'Usage on Cloud' } : null));
    instanceValues['codex-limits'] = {
      providerId: 'openai', rateLimitResetCredits: null, resetOffer: null,
      autoUse: { accountKey: 'account-1', customized: false, lastUsedAt: null,
        settings: { enabled: true, lowQuota: true, minimumDays: 2, expiring: false, expiryMinutes: 60 } },
    };
    try {
      renderPage([xd, { ...openai, subscriptionAccountPool: 'openai' } as ProviderView], 'openai');
      await screen.findByTestId('provider-detail-scroll');
      await waitFor(() => expect(requests).toContain('codex-limits'));
      await settle();
      const usage = screen.getByTestId('provider-usage-module');
      expect(within(usage).getByText('codexResets.title')).toBeTruthy();
      // The rule's switch saves on this computer, not on the device shown.
      expect(within(usage).queryByText('codexResets.autoUse.label')).toBeNull();
      expect(screen.queryAllByRole('switch')).toEqual([]);
    } finally {
      card.mockReset();
    }
  });

  it("follows the instance list's connection in a subscription header", async () => {
    const providers = [xd, { ...openai, connected: false, removed: false, subscriptionAccountPool: 'openai' } as ProviderView];
    (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(electronCalls, instance(providers));
    const view = render(shownPage('openai', true, true));
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    expect(screen.getByText('settings.providers.pill.disconnected')).toBeTruthy();

    // Signed in on that device; the list is read again when the section is shown again.
    providers[1] = { ...providers[1], connected: true } as ProviderView;
    view.rerender(shownPage('openai', true, false));
    view.rerender(shownPage('openai', true, true));
    await settle();
    expect(screen.getByText('settings.providers.pill.connected')).toBeTruthy();
    expect(screen.queryByText('settings.providers.pill.disconnected')).toBeNull();
  });

  it('shows the instance list and Cindy AI state', async () => {
    renderPage([xd, openai], 'xd');
    await screen.findByTestId('provider-detail-scroll');
    await waitFor(() => expect(requests).toContain('xd:status'));
    const rail = screen.getByTestId('provider-detail-scroll').ownerDocument.body;
    expect(within(rail).getAllByText('OpenAI').length).toBeGreaterThan(0);
  });
});

