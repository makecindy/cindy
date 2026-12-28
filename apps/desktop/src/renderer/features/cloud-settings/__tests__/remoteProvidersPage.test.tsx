// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
const confirmAnswer = vi.hoisted(() => ({ value: false }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null, useConfirmDialog: () => ({ confirm: vi.fn(async () => confirmAnswer.value) }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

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
import { toast } from '@/lib/toast';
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

const unused: Partial<Record<keyof typeof localReads, (args: unknown[]) => boolean>> = {
  useCodexRateLimits: (args) => args[0] === false,
  useProviderShareReceived: () => true,
  useCodexRateLimitReset: (args) => typeof args[3] === 'function',
  useProviderOAuthDeviceCode: (args) => args[0] === null,
  useProviderSharePendingRequests: () => true,
};

function calledLocalReads(): string[] {
  return Object.entries(localReads)
    .filter(([name, hook]) => vi.mocked(hook).mock.calls
      .some((args) => !unused[name as keyof typeof localReads]?.(args)))
    .map(([name]) => name);
}

const SHARED_READS = new Set([
  'maker.usage.onModelPricingChanged',
  'maker.usage.getModelPricing',
  'maker.usage.onReferenceModelPricingChanged',
  'maker.usage.getReferenceModelPricing',
]);

const KEPT_SHARED_PARTS = new Set([
  'maker.usage.onCodexAccountChanged',
  'maker.auth.onStateChanged',
  'maker.usage.onClaudeSubscriptionChanged',
  'maker.usage.onXaiSubscriptionChanged',
  'providerShare.onReceivedChanged',
  'providerShare.onReceivedNotesChanged',
  'providerShare.command:received-snapshot',
]);

function localCalls(): string[] {
  return electronCalls.filter((call) => !call.startsWith('deviceLink.') && !SHARED_READS.has(call)
    && !KEPT_SHARED_PARTS.has(call));
}

const READ_REQUESTS = new Set([
  'list', 'presets', 'provider-view', 'xd:status', 'byok:status', 'codex-limits', 'account-usage',
  'share:received', 'share:get-credential-consent', 'share:insights',
  'model-call:context-get', 'model-call:price-get', 'model-call:image-input-get',
  'xd:retry', 'byok:retry',
]);
const READ_ONLY_OPS = ['list', 'presets', 'provider-view', ...REMOTE_PROVIDERS_PAGE_READS];
const READ_SHARE_ACTIONS = ['received', 'get-credential-consent', 'insights'];
const ALL_SHARE_ACTIONS = [...READ_SHARE_ACTIONS, 'set-credential-consent', 'leave'];

const WRITE_LABELS = [
  'settings.providers.pill.rename', 'settings.providers.menu.appearance', 'settings.providers.menu.resetName',
  'settings.providers.menu.disableProvider', 'settings.providers.menu.enableProvider',
  'settings.providers.button.enableProvider', 'settings.providers.button.hideInstead',
  'settings.providers.menu.hideProvider', 'settings.providers.menu.showProvider', 'settings.providers.button.showProvider',
  'settings.providers.button.disconnect', 'settings.providers.custom.deleteAria', 'settings.providers.custom.editAria',
  'subscriptionAccounts.login', 'providerShare.received.leave', 'settings.providers.models.enableAllModels',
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
let instanceValues: Record<string, unknown>;
let deviceLinkTargets: string[];
let listAnswer: (() => Promise<unknown>) | null;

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

function instance(providers: ProviderView[], supportedOps: string[], shareActions: string[], providerOrder?: string[]) {
  const answer = (request: { op: string; action?: string; command?: { action: string }; call?: string }) => {
    const name = [request.op, request.action ?? request.command?.action ?? request.call].filter(Boolean).join(':');
    requests.push(name);
    switch (name) {
      case 'list':
        return {
          version: 1, ownerGeneration: 1, providers: [...providers], providerOrder: providerOrder ?? providers.map((p) => p.id),
          visibility: { status: 'ready', revision: 'r1', overrides: {} }, supportedOps,
          shareActions,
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
      if (listAnswer && (args as [{ op: string }])[0].op === 'list') return listAnswer();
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

function page(online: boolean) {
  return (
    <MemoryRouter initialEntries={[`/cloud-settings?connect=${selectedId}`]}>
      <RemoteProvidersPage client={{} as CloudSettingsClient} name="Cloud" online={online} active deviceId={DEVICE} />
    </MemoryRouter>
  );
}
let selectedId = '';

function renderPage(
  providers: ProviderView[],
  selected: string,
  { supportedOps = allOps, shareActions = ALL_SHARE_ACTIONS, online = true, providerOrder }:
    { supportedOps?: string[]; shareActions?: string[]; online?: boolean; providerOrder?: string[] } = {},
) {
  (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(
    electronCalls, instance(providers, supportedOps, shareActions, providerOrder));
  selectedId = selected;
  return render(page(online));
}

const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  electronCalls = [];
  requests = [];
  deviceLinkTargets = [];
  instanceValues = {};
  listAnswer = null;
  confirmAnswer.value = false;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('remote providers page source', () => {
  it('shows the instance list as the page snapshot', () => {
    const reload = vi.fn(async () => undefined);
    const rows = remoteProviderRows({ status: 'ready', ownerGeneration: 7, providers: [xd, openai], providerOrder: ['openai', 'xd'], reload });
    expect(rows).toMatchObject({
      providers: [xd, openai], providerOrder: ['openai', 'xd'], loading: false, loadFailed: false, error: null, ownerGeneration: 7,
    });
    const empty = { ownerGeneration: null, providers: [], providerOrder: [], reload };
    expect(remoteProviderRows({ status: 'loading', ...empty }).loading).toBe(true);
    expect(remoteProviderRows({ status: 'unavailable', ...empty }).loadFailed).toBe(true);
  });

  it('offers what the instance runs, and no part of this computer', () => {
    const features = [...LOCAL_ONLY_PROVIDERS_PAGE_FEATURES, ...SOURCE_PROVIDERS_PAGE_FEATURES];
    const offered = (ops: string[], shareActions?: string[]) => {
      const can = remoteProvidersPageCan(ops, shareActions);
      return features.filter((feature) => can(feature)).sort();
    };
    expect(offered(allOps, ALL_SHARE_ACTIONS)).toEqual([
      'accountUsage', 'byok', 'byokRefresh', 'cindyAccess', 'cliScan', 'codexLimits', 'deviceCredit', 'disable',
      'disconnect', 'modelPanel', 'modelSettings', 'order', 'refreshModels', 'remoteAccess', 'remove', 'rename',
      'setup', 'shareReceived',
    ]);
    expect(offered(READ_ONLY_OPS, READ_SHARE_ACTIONS)).toEqual([
      'accountUsage', 'byok', 'byokRefresh', 'cindyAccess', 'codexLimits', 'deviceCredit', 'shareReceived',
    ]);
    expect(offered([])).toEqual(['deviceCredit']);
    expect(remoteProvidersPageCan(allOps, ALL_SHARE_ACTIONS)('shareJoin')).toBe(false);
    expect(remoteProvidersPageCan(allOps, [...ALL_SHARE_ACTIONS, 'join'])('shareJoin')).toBe(true);
  });

  it('leaves the page for an instance missing a read the page needs', () => {
    const shareActions = ['received', 'get-credential-consent', 'insights'];
    expect(remoteProvidersPageReadable(allOps, shareActions)).toBe(true);
    for (const op of REMOTE_PROVIDERS_PAGE_READS)
      expect(remoteProvidersPageReadable(allOps.filter((item) => item !== op), shareActions), op).toBe(false);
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
  it.each(scenarios)('reads only the instance and offers no change it does not run for %s', async (_name, provider) => {
    renderPage([xd, openai, custom, usageReader, anthropic], provider.id, {
      supportedOps: READ_ONLY_OPS, shareActions: READ_SHARE_ACTIONS,
    });
    const user = userEvent.setup();
    await screen.findByTestId('provider-detail-scroll');
    await settle();

    expect(calledLocalReads()).toEqual([]);
    expect(localCalls()).toEqual([]);
    expect(new Set(deviceLinkTargets)).toEqual(new Set([DEVICE]));
    expect(requests).toContain('list');

    for (const label of WRITE_LABELS) expect(screen.queryByText(label), label).toBeNull();
    expect(screen.queryAllByRole('switch')).toEqual([]);
    const menu = screen.queryByRole('button', { name: 'settings.providers.detail.moreActionsAria' });
    if (provider === openai || provider === custom || provider === usageReader) expect(menu).toBeNull();
    if (menu) {
      await user.click(menu);
      const items = screen.queryAllByRole('menuitem').map((item) => item.textContent ?? '');
      expect(items).toEqual(['settings.providers.xd.sync.refresh', 'settings.providers.xd.sync.rotate']);
      await user.keyboard('{Escape}');
    }

    for (const button of screen.queryAllByRole('button')) {
      if ((button as HTMLButtonElement).disabled) continue;
      await act(async () => {
        button.click();
      });
    }
    await settle();
    expect(requests.filter((request) => !READ_REQUESTS.has(request))).toEqual([]);
    expect(calledLocalReads()).toEqual([]);
    expect(localCalls().filter((call) => call !== 'openExternal')).toEqual([]);
  });

  it.each([
    ['all its ops', allOps, [
      'settings.providers.menu.appearance', 'settings.providers.custom.editAria', 'settings.providers.menu.disableProvider',
      'settings.providers.custom.deleteAria',
    ]],
    ['no presentation op', allOps.filter((op) => op !== 'presentation'), [
      'settings.providers.custom.editAria', 'settings.providers.menu.disableProvider',
    ]],
  ])('offers the changes the instance runs: %s', async (_name, supportedOps, expected) => {
    const user = userEvent.setup();
    renderPage([xd, custom], custom.id, { supportedOps });
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    await user.click(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }));
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent ?? '');
    expect(items).toEqual(expected);
    expect(items).not.toContain('settings.providers.menu.hideProvider');
    await user.keyboard('{Escape}');
    expect(screen.getAllByRole('switch').length).toBeGreaterThan(0);
    expect(calledLocalReads()).toEqual([]);
    expect(localCalls().filter((call) => call !== 'openExternal')).toEqual([]);
  });

  it.each([
    ['while it reads the list', () => new Promise<never>(() => undefined), false],
    ['when the list cannot be read', () => Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timeout')), true],
  ] as const)('shows the page header %s, as the read page does', async (_name, list, failed) => {
    listAnswer = list;
    renderPage([xd], xd.id);
    await settle();
    const section = screen.getByRole('region', { name: 'settings.providers.title' });
    expect(within(section).getByText('settings.providers.title')).toBeTruthy();
    expect(within(section).getByText('settings.providers.subtitle')).toBeTruthy();
    expect(screen.queryByTestId('provider-share-paste-button')).toBeNull();
    const retry = within(section).queryByRole('button', { name: 'settings.providers.catalogRecovery.retry' });
    expect(retry !== null).toBe(failed);
  });

  it.each(REMOTE_PROVIDERS_PAGE_READS)('shows only the sign-in list for an instance that cannot read %s', async (missing) => {
    const manage = vi.fn(async () => ({ kind: 'page', section: 'providers', items: [] }));
    (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(
      electronCalls, instance([xd, custom], allOps.filter((op) => op !== missing), ALL_SHARE_ACTIONS));
    render(
      <MemoryRouter>
        <RemoteProvidersPage client={{ manage } as unknown as CloudSettingsClient} name="Cloud" online active deviceId={DEVICE} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('cloudSettings.authScope')).toBeTruthy();
    await waitFor(() => expect(manage).toHaveBeenCalled());
    await settle();
    expect(screen.queryByText('settings.providers.subtitle')).toBeNull();
    expect(screen.queryByTestId('provider-detail-scroll')).toBeNull();
    expect(requests).toEqual(['list']);
  });

  it('changes nothing on the instance by opening its page, even with providers missing from its order', async () => {
    renderPage([xd, openai, custom], custom.id, { providerOrder: ['xd'] });
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    expect(requests).toContain('list');
    expect(requests.filter((request) => request.startsWith('order'))).toEqual([]);
  });

  it('fades the page and takes no input while the instance is offline', async () => {
    const view = renderPage([xd, custom], custom.id);
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    const section = screen.getByRole('region', { name: 'settings.providers.title' });
    expect(section.hasAttribute('inert')).toBe(false);
    view.rerender(page(false));
    expect(section.hasAttribute('inert')).toBe(true);
    expect(section.getAttribute('aria-disabled')).toBe('true');
    expect(section.style.opacity).toBe('0.5');
    expect(within(section).getAllByText('My endpoint').length).toBeGreaterThan(0);
  });

  describe('BYOK status reads', () => {
    const advance = (ms: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    const byokReads = () => requests.filter((request) => request === 'byok:status').length;
    const open = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(electronCalls, instance([xd, organization], allOps, ALL_SHARE_ACTIONS));
      const view = render(shownPage(organization.id, true, true));
      await advance(1_000);
      return view;
    };
    afterEach(() => {
      vi.useRealTimers();
    });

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
      const pooled = { ...openai, connected: false, removed: false, subscriptionAccountPool: 'openai' } as ProviderView;
      renderPage([xd, pooled], 'openai');
      await screen.findByTestId('provider-detail-scroll');
      await settle();
      expect(within(screen.getByTestId('provider-usage-module')).getByText('Usage on Cloud')).toBeTruthy();
      expect(screen.getByText('settings.providers.pill.disconnected')).toBeTruthy();
      expect(screen.queryByText('subscriptionAccounts.unavailable')).toBeNull();
      expect(screen.queryByText('subscriptionAccounts.signIn.retry')).toBeNull();
    } finally {
      card.mockReset();
    }
  });

  it.each([
    ['runs reads only', READ_ONLY_OPS, READ_SHARE_ACTIONS, []],
    ['runs changes', allOps, ALL_SHARE_ACTIONS, ['GPT-5']],
  ])("shows a subscription's reset credits without this computer's auto-use rule when the instance %s", async (
    _name, supportedOps, shareActions, switches,
  ) => {
    const card = vi.mocked(subscriptionCardModule.useDeviceProviderSubscriptionCard);
    card.mockImplementation((provider) => (provider?.id === 'openai' ? { windows: [], emptyText: 'Usage on Cloud' } : null));
    instanceValues['codex-limits'] = {
      providerId: 'openai', rateLimitResetCredits: null, resetOffer: null,
      account: { email: null, accountId: null, planType: null }, rateLimits: {}, rateLimitsByLimitId: null,
      autoUse: { accountKey: 'account-1', customized: false, lastUsedAt: null,
        settings: { enabled: true, lowQuota: true, minimumDays: 2, expiring: false, expiryMinutes: 60 } },
    };
    try {
      renderPage([xd, { ...openai, subscriptionAccountPool: 'openai' } as ProviderView], 'openai', { supportedOps, shareActions });
      await screen.findByTestId('provider-detail-scroll');
      await waitFor(() => expect(requests).toContain('codex-limits'));
      await settle();
      const usage = screen.getByTestId('provider-usage-module');
      expect(within(usage).getByText('codexResets.title')).toBeTruthy();
      expect(within(usage).queryByText('codexResets.autoUse.label')).toBeNull();
      expect(screen.queryAllByRole('switch').map((item) => item.getAttribute('aria-label'))).toEqual(switches);
    } finally {
      card.mockReset();
    }
  });

  it.each([
    ['without reporting a refresh it cannot confirm', { ok: true }, false],
    ['reporting a failed discovery', { ok: false, failure: { kind: 'unreachable' } }, true],
  ])("refreshes a custom provider's models on the instance %s", async (_name, answer, failed) => {
    instanceValues.rediscover = answer;
    renderPage([xd, custom], custom.id);
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    const lists = requests.filter((request) => request === 'list').length;
    await act(async () => {
      screen.getByRole('button', { name: 'settings.providers.models.refreshAria' }).click();
    });
    await settle();
    expect(requests).toContain('rediscover');
    expect(vi.mocked(toast.success)).not.toHaveBeenCalledWith('settings.providers.models.refreshDone');
    expect(vi.mocked(toast.error).mock.calls.some(([text]) => text === 'settings.providers.models.refreshFailed')).toBe(failed);
    expect(requests.filter((request) => request === 'list').length).toBeGreaterThan(lists);
  });

  it("follows the instance list's connection in a subscription header", async () => {
    const providers = [xd, { ...openai, connected: false, removed: false, subscriptionAccountPool: 'openai' } as ProviderView];
    (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(electronCalls, instance(providers, allOps, ALL_SHARE_ACTIONS));
    const view = render(shownPage('openai', true, true));
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    expect(screen.getByText('settings.providers.pill.disconnected')).toBeTruthy();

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

describe('remote providers page disconnect results', () => {
  const connectedClaude = { ...anthropic, connected: true } as ProviderView;
  const xai = {
    id: 'xai', name: 'xAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'xai' },
    routing: {}, models: { codex: [] }, connected: true,
  } as unknown as ProviderView;
  const oauthProvider = {
    id: 'github-copilot', name: 'GitHub Copilot', source: 'builtin', agents: ['codex'],
    auth: { method: 'oauth', oauth: {} }, routing: {}, models: { codex: [] }, connected: true,
  } as unknown as ProviderView;
  const gemini = {
    id: 'gemini', name: 'Gemini', source: 'builtin', agents: ['pi'], auth: { method: 'apiKey' },
    routing: {}, models: { pi: [] }, connected: true,
  } as unknown as ProviderView;
  const entries: Array<[string, ProviderView, string, 'header' | 'menu']> = [
    ['Claude header', connectedClaude, 'settings.connections.claude.toast.logoutFailed', 'header'],
    ['xAI header', xai, 'settings.connections.xai.toast.logoutFailed', 'header'],
    ['OAuth provider header', oauthProvider, 'settings.providers.genericOAuth.toast.logoutFailed', 'header'],
    ['built-in key header', gemini, 'settings.providers.builtinApiKey.toast.disconnectFailed', 'header'],
    ['custom provider header', custom, 'settings.providers.genericOAuth.toast.logoutFailed', 'header'],
    ['remove menu item', connectedClaude, 'settings.providers.custom.toast.deleteFailed', 'menu'],
  ];

  async function disconnectEnding(phase: string, provider: ProviderView, control: 'header' | 'menu') {
    confirmAnswer.value = true;
    const ticket = {
      id: '00000000-0000-4000-8000-000000000009', label: 'disconnect', intent: 'disconnect', expiresAt: 9e15, fields: [],
    };
    const items = ['provider', 'builtin-key'].map((kind) => ({
      id: `${kind}:${provider.id}`, label: provider.name, status: 'connected', group: 'management.providers', actions: [ticket],
    }));
    const manage = vi.fn(async (request: { operation: string; operationId?: string }) =>
      request.operation === 'list'
        ? { kind: 'page', section: 'providers', items }
        : { kind: 'operation', operationId: request.operationId, phase });
    (window as unknown as { electronAPI: unknown }).electronAPI = recordingApi(
      electronCalls, instance([provider], allOps, ALL_SHARE_ACTIONS));
    render(
      <MemoryRouter initialEntries={[`/cloud-settings?connect=${provider.id}`]}>
        <RemoteProvidersPage client={{ manage } as unknown as CloudSettingsClient} name="Cloud" online active deviceId={DEVICE} />
      </MemoryRouter>,
    );
    await screen.findByTestId('provider-detail-scroll');
    await settle();
    if (control === 'menu') {
      fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.custom.deleteAria' }));
    } else {
      fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
    }
    await waitFor(() => expect(manage.mock.calls.some(([request]) => request.operation === 'run')).toBe(true));
    await settle();
    await settle();
  }

  it.each(entries)('%s shows only the unconfirmed notice when the disconnect result is unknown', async (_name, provider, _key, control) => {
    await disconnectEnding('unknown', provider, control);
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('settings.ghosts.remote.unknown'));
    await settle();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each(entries)('%s still reports a disconnect that failed', async (_name, provider, key, control) => {
    await disconnectEnding('failed', provider, control);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(key));
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
