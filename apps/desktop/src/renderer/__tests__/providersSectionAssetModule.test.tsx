// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import { providerPresetOAuth } from '@cindy/model-providers';
import { ProviderAccountUsageModule } from '../components/settings/ProviderAccountUsageModule';
import { readProviderAccountUsage, resetProviderAccountUsageForTest, setAccountUsageFetch, setAccountUsageKeyReader, setAccountUsageNow, setAccountUsageProviderReader } from '../../main/maker-host/provider-account-usage';
import type { ProviderAccountUsageRequest } from '../../shared/providerAccountUsage';

it('does not show a Copilot quota card while disconnected or suspended', () => {
  const provider = { id: 'copilot-test', source: 'user', connected: false, auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
    routing: { pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' } } } as ProviderView;
  const view = render(<ProviderAccountUsageModule provider={provider} />);
  expect(view.container.textContent).toBe('');
  view.rerender(<ProviderAccountUsageModule provider={{ ...provider, connected: true, suspended: true }} />);
  expect(view.container.textContent).toBe('');
});

const {
  providersState,
  authState,
  creditUsageState,
  quotaState,
  modelAccessState,
  apiKeyState,
  primaryActionState,
} = vi.hoisted(() => ({
  providersState: { providers: [] as unknown[], order: [] as string[] },
  authState: {
    mode: 'cloud' as 'cloud' | 'local' | 'signed-out',
    user: { membershipKind: 'personal' } as { membershipKind: 'personal' | 'org' } | null,
    dataOwnerId: 'account-1' as string | null,
  },
  quotaState: {
    unlimited: false,
    usage: null as import('../hooks/useClaudeAccountUsage').ClaudeAccountUsageSnapshot | null,
  },
  creditUsageState: { available: null as string | null, debtCredits: undefined as string | undefined },
  modelAccessState: {
    state: 'ok' as 'ok' | 'failed' | 'unsupported' | 'idle' | 'syncing' | 'disabled',
    source: 'server' as string | null,
    accountTier: null as 'free' | 'paid' | 'not_applicable' | null,
  },
  apiKeyState: { key: 'sk-live-abcd1234ef2a', hasSavedKey: true },
  primaryActionState: {
    value: 'buy-plan' as 'buy-plan' | 'upgrade-plan' | 'topup' | null,
    lastEnabled: false,
  },
}));

vi.mock('@/components/settings/useProviderTasksInUse', () => ({
  useProviderTasksInUse: () => ({
    rows: [],
    summary: { counts: { running: 0, awaiting: 0, error: 0, idle: 0 }, total: 0, truncated: false, status: 'idle', count: 0 },
  }),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({
    t: (key: string, values?: { total?: string }) =>
      key === 'providerAccountUsage.deepSeek.balanceLine' ? values?.total : key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: providersState.providers,
    providerOrder: providersState.order,
    ownerGeneration: 1,
    loading: false,
    refetch: vi.fn(),
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ ...authState, exitLocalMode: vi.fn(async () => undefined) }),
}));

vi.mock('@/hooks/useModelAccessCreditUsage', () => ({
  useModelAccessCreditUsageResult: (enabled: boolean) => ({
    usage:
      enabled && creditUsageState.available !== null
        ? { ...creditUsageState }
        : null,
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/hooks/useClaudeAccountUsage', () => ({
  useClaudeAccountUsageResult: (enabled: boolean) => ({
    usage: enabled ? quotaState.usage : null,
    unlimited: enabled && quotaState.unlimited,
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/hooks/useXdAssetPrimaryAction', () => ({
  useXdAssetPrimaryAction: (enabled: boolean) => {
    primaryActionState.lastEnabled = enabled;
    return enabled ? primaryActionState.value : null;
  },
}));

vi.mock('@/hooks/useModelAccessStatus', () => ({
  useModelAccessStatus: () => ({ ...modelAccessState, endpoint: null }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ ...apiKeyState, clearKey: vi.fn(async () => true) }),
}));

vi.mock('@/hooks/useCodexAuth', () => ({
  isChatGptConnectionConnected: () => false,
  useCodexAuth: () => ({
    state: { kind: 'unauthenticated' },
    reconnectCredentialScope: undefined,
    recoveryCheck: 'idle',
    refresh: vi.fn(async () => undefined),
    triggerLogin: vi.fn(async () => 'authenticated'),
    cancelLogin: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/lib/customProviders', () => ({
  appendDiscoveredCustomProviderModels: vi.fn(),
  deleteCustomProvider: vi.fn(),
  providerViewToCustomProviderConfig: vi.fn(),
  readCustomProviderKey: vi.fn(async () => null),
  updateCustomProvider: vi.fn(),
}));

vi.mock('@/lib/providerModels', () => ({
  providerMonogram: () => 'X',
}));

vi.mock('@/lib/providerSubtitle', () => ({
  customProviderSubtitleForDisplay: () => '',
  providerSubtitleForDisplay: () => 'subtitle',
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  setModelVisibilities: vi.fn(),
  setModelVisibility: vi.fn(),
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/components/settings/ProviderConnectionDialog', () => ({
  ProviderConnectionDialog: () => null,
}));

vi.mock('@/components/settings/AddProviderWizard', () => ({
  AddProviderWizard: () => React.createElement('div', { 'data-testid': 'wizard-stub' }),
}));

vi.mock('@/features/billing/money', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/billing/money')>()),
  BILLING_CURRENCY: 'cny',
  formatBillingAmount: (amount: string, currency: string) => `${currency}:${amount}`,
}));

import { ProvidersSection } from '@/components/settings/ProvidersSection';

function makeXd(): ProviderView {
  return {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    auth: { method: 'managed' },
    routing: {},
    models: {
      'claude-code': [
        {
          id: 'cindy-test-model',
          name: 'Cindy Test Model',
          contextWindow: 200000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
      codex: [],
    },
    connected: true,
  } as unknown as ProviderView;
}

function SearchProbe() {
  const location = useLocation();
  return <div data-testid="search">{`${location.pathname}${location.search}`}</div>;
}

function renderSection() {
  return render(
    <MemoryRouter initialEntries={['/settings?tab=providers']}>
      <Routes>
        <Route
          path="/settings"
          element={
            <>
              <ProvidersSection />
              <SearchProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  providersState.order = [];
  providersState.providers = [makeXd()];
  authState.mode = 'cloud';
  authState.user = { membershipKind: 'personal' };
  authState.dataOwnerId = 'account-1';
  creditUsageState.available = '18.42';
  creditUsageState.debtCredits = undefined;
  quotaState.usage = null;
  quotaState.unlimited = false;
  modelAccessState.state = 'ok';
  modelAccessState.source = 'server';
  modelAccessState.accountTier = null;
  apiKeyState.hasSavedKey = true;
  primaryActionState.value = 'buy-plan';
  primaryActionState.lastEnabled = false;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: {
      scanLocalCli: vi.fn(async () => ({ detections: [] })),
      requestProviderModelsAutoRefresh: vi.fn(async () => ({ ok: true })),
      setProviderOrder: vi.fn(async () => ({ ok: true })),
    },
    modelAccess: {
      retry: vi.fn(async () => undefined),
      rotate: vi.fn(async () => undefined),
    },
  };
});

afterEach(() => {
  cleanup();
  resetProviderAccountUsageForTest();
  vi.clearAllMocks();
});

it.each(['ready', 'unavailable'])('uses the queried dashboard in the settings card (%s)', async (status) => {
  const dashboardUrl = 'https://z.ai/manage-apikey/coding-plan/personal/my-plan';
  Object.assign(window.electronAPI, { openExternal: vi.fn(async () => undefined) });
  Object.assign(window.electronAPI.maker, { fetchProviderAccountUsage: vi.fn(async () => ({
    status, dashboardUrl,
    ...(status === 'ready'
      ? { agent: 'pi', stale: false, snapshot: { kind: 'zhipu-coding-plan-quota', noPlan: true, level: null, fiveHour: null, weekly: null, fetchedAt: 1 } }
      : { error: 'auth' }),
  })) });
  render(<ProviderAccountUsageModule provider={{
    id: 'mixed-glm', auth: { method: 'apiKey' },
    routing: {
      'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
    },
  } as ProviderView} />);
  await screen.findByText(status === 'ready' ? 'Pi' : 'providerAccountUsage.error.auth');
  fireEvent.click(screen.getByRole('button', { name: 'providerAccountUsage.zhipuCodingPlan.usage' }));
  expect(window.electronAPI.openExternal).toHaveBeenCalledExactlyOnceWith(dashboardUrl);
});

it('keeps the manual refresh action after the first OpenCode Go quota snapshot', async () => {
  Object.assign(window.electronAPI.maker, {
    fetchProviderAccountUsage: vi.fn(async () => ({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'opencode-go-quota',
        fetchedAt: Date.now(),
        windows: [
          { id: 'rolling', usedPercent: 10, limited: false, resetsAt: null },
          { id: 'weekly', usedPercent: 45, limited: false, resetsAt: null },
          { id: 'monthly', usedPercent: 65, limited: false, resetsAt: null },
        ],
      },
    })),
  });
  render(
    <ProviderAccountUsageModule
      provider={{
        id: 'opencode-go',
        connected: true,
        auth: { method: 'apiKey' },
        routing: {
          codex: {
            upstream: 'https://opencode.ai/zen/go/v1',
            authStrategy: 'api-key-header',
          },
        },
      } as ProviderView}
    />,
  );

  await screen.findByText('OpenCode Go');
  expect(screen.getByRole('button', { name: 'providerAccountUsage.kimi.refresh' })).toBeTruthy();
});

it.each(['personal', 'coding'] as const)('marks retained Bailian %s quota as stale in provider settings', async (plan) => {
  const coding = plan === 'coding';
  const preset = coding ? 'aliyun-bailian-coding' : 'aliyun-bailian-token-plan-cn';
  (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI = {
    maker: {
      fetchProviderAccountUsage: vi.fn(async () => ({
        status: 'ready',
        stale: true,
        bailianCodingBinding: coding ? { state: 'confirmed' } : undefined,
        snapshot: coding
          ? { kind: 'bailian-coding-quota', level: 'pro', fetchedAt: Date.now(),
              windows: [{ id: 'perWeek', remaining: 63, total: 100, resetsAt: null }] }
          : { kind: 'bailian-personal-quota', usedPercent: 37, resetsAt: null, fetchedAt: Date.now() },
      })),
      onBailianQuotaChanged: vi.fn(() => () => undefined),
      setBailianQuotaConnection: vi.fn(async () => ({ status: 'ready' })),
    },
  } as unknown as typeof window.electronAPI;

  render(<ProviderAccountUsageModule provider={{
    id: 'stale-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: coding ? 'https://coding.dashscope.aliyuncs.com/v1' : 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: preset, usagePresetId: preset,
      authStrategy: 'api-key-header',
    } },
  } as ProviderView} />);

  const status = await screen.findByTestId('quota-status');
  expect(status.textContent).toContain('providerAccountUsage.kimi.stale');
  expect(screen.getByTestId('quota-window').textContent).toContain('63%');
  expect(screen.getByRole('button', { name: 'providerAccountUsage.bailian.disconnect' })).toBeTruthy();
});

it('updates only the personal connection named by the Bailian change event', async () => {
  const listeners = new Set<(event: { providerId: string }) => void>();
  const ready = new Set(['personal-a', 'personal-b']);
  const fetchProviderAccountUsage = vi.fn(async ({ providerId }: ProviderAccountUsageRequest) => ready.has(providerId)
    ? { status: 'ready', stale: false, snapshot: { kind: 'bailian-personal-quota',
        usedPercent: providerId === 'personal-a' ? 20 : 65, resetsAt: null, fetchedAt: Date.now() } }
    : { status: 'unavailable', error: 'no-credentials' });
  (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI = {
    maker: {
      fetchProviderAccountUsage,
      onBailianQuotaChanged: (listener: (event: { providerId: string }) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  } as unknown as typeof window.electronAPI;
  const provider = (id: string) => ({
    id, source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn', authStrategy: 'api-key-header' } },
  }) as ProviderView;
  render(<><section data-testid="connection-a"><ProviderAccountUsageModule provider={provider('personal-a')} /></section>
    <section data-testid="connection-b"><ProviderAccountUsageModule provider={provider('personal-b')} /></section></>);
  const a = within(screen.getByTestId('connection-a'));
  const b = within(screen.getByTestId('connection-b'));
  expect((await a.findByTestId('quota-window')).textContent).toContain('80%');
  expect((await b.findByTestId('quota-window')).textContent).toContain('35%');
  fetchProviderAccountUsage.mockClear();
  ready.delete('personal-a');
  act(() => { for (const listener of listeners) listener({ providerId: 'personal-a' }); });
  await a.findByText('providerAccountUsage.bailian.error.no-credentials');
  expect(a.queryByTestId('quota-window')).toBeNull();
  expect(b.getByTestId('quota-window').textContent).toContain('35%');
  expect(fetchProviderAccountUsage.mock.calls.map(([request]) => request.providerId)).toEqual(['personal-a']);
});

it('keeps Disconnect available after a locked Bailian profile loses its quota snapshot', async () => {
  type CleanupResult = { status: 'unavailable'; error: 'unknown' | 'no-credentials' };
  const listeners = new Set<(event: { providerId: string }) => void>();
  let finishCleanup!: (result: CleanupResult) => void;
  let pendingCleanup: Promise<CleanupResult> | undefined;
  const setBailianQuotaConnection = vi.fn(() => {
    pendingCleanup = new Promise<CleanupResult>(resolve => { finishCleanup = resolve; });
    for (const listener of listeners) listener({ providerId: 'personal-bailian' });
    return pendingCleanup;
  });
  const fetchProviderAccountUsage = vi.fn(async () => pendingCleanup ?? {
    status: 'ready', stale: false, snapshot: { kind: 'bailian-personal-quota',
      usedPercent: 37, resetsAt: null, fetchedAt: Date.now() },
  });
  (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI = {
    maker: {
      fetchProviderAccountUsage,
      setBailianQuotaConnection,
      onBailianQuotaChanged: (listener: (event: { providerId: string }) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  } as unknown as typeof window.electronAPI;
  render(<ProviderAccountUsageModule provider={{
    id: 'personal-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn', authStrategy: 'api-key-header',
    } },
  } as ProviderView} />);
  const disconnect = () => screen.getByRole('button', { name: 'providerAccountUsage.bailian.disconnect' });
  await screen.findByTestId('quota-window');

  fireEvent.click(disconnect());
  await waitFor(() => expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId('quota-window')).toBeNull();
  await act(async () => { finishCleanup({ status: 'unavailable', error: 'unknown' }); });
  await screen.findByText('providerAccountUsage.bailian.error.unknown');
  fireEvent.click(disconnect());
  await waitFor(() => expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(3));
  await act(async () => { finishCleanup({ status: 'unavailable', error: 'no-credentials' }); });

  await screen.findByText('providerAccountUsage.bailian.error.no-credentials');
  expect(screen.queryByRole('button', { name: 'providerAccountUsage.bailian.disconnect' })).toBeNull();
  expect(setBailianQuotaConnection.mock.calls).toEqual([
    [{ providerId: 'personal-bailian', action: 'disconnect' }],
    [{ providerId: 'personal-bailian', action: 'disconnect' }],
  ]);
});

it('explains that Bailian must be connected without blaming the model API key', async () => {
  (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI = {
    maker: {
      fetchProviderAccountUsage: vi.fn(async () => ({ status: 'unavailable', error: 'no-credentials' })),
      onBailianQuotaChanged: vi.fn(() => () => undefined),
      setBailianQuotaConnection: vi.fn(async () => ({ status: 'ready' })),
    },
  } as unknown as typeof window.electronAPI;

  render(<ProviderAccountUsageModule provider={{
    id: 'personal-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn', usagePresetId: 'aliyun-bailian-token-plan-cn',
      authStrategy: 'api-key-header',
    } },
  } as ProviderView} />);

  expect(await screen.findByText('providerAccountUsage.bailian.error.no-credentials')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'providerAccountUsage.bailian.connect' })).toBeTruthy();
});

it('shows Command Code monthly credits only when the provider reports the grant', async () => {
  const provider = {
    id: 'command-code',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' } },
  } as ProviderView;
  const now = Date.now();
  const weekly = { id: 'weekly', usedPercent: 53, resetsAt: null };
  const monthly = { id: 'monthly', usedPercent: 25, resetsAt: now + 86_400_000 };
  const fetchProviderAccountUsage = vi.fn();
  const ready = {
    status: 'ready', stale: false, snapshot: {
      kind: 'command-code-quota', planId: 'goat', fetchedAt: now,
      monthlyCredits: 75, monthlyCreditsGranted: 100, windows: [weekly, monthly],
    },
  };
  fetchProviderAccountUsage.mockResolvedValue(ready);
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker: { fetchProviderAccountUsage } };
  const known = render(<ProviderAccountUsageModule provider={provider} />);
  expect(await screen.findByText('75%')).toBeTruthy();
  expect(screen.getByText('GOAT')).toBeTruthy();
  expect(screen.getByText('providerAccountUsage.commandCode.creditsLine')).toBeTruthy();
  known.unmount();

  fetchProviderAccountUsage.mockResolvedValue({
    ...ready, snapshot: { ...ready.snapshot, monthlyCreditsGranted: null, windows: [weekly] },
  });
  render(<ProviderAccountUsageModule provider={provider} />);
  expect(await screen.findByText('47%')).toBeTruthy();
  expect(screen.queryByText('providerAccountUsage.commandCode.creditsLine')).toBeNull();
});

function usageDetailProvider(routing: ProviderView['routing'], id = 'custom-usage-detail'): ProviderView {
  const model = { id: 'qa-model', name: 'QA model', contextWindow: 8192, efforts: [], defaultEffort: null };
  return {
    id, name: 'Usage detail', source: 'user', connected: true,
    auth: { method: 'apiKey' }, access: { kind: 'api' }, agents: ['claude-code', 'codex', 'pi'],
    models: { 'claude-code': routing['claude-code'] ? [model] : [], codex: routing.codex ? [model] : [], pi: routing.pi ? [model] : [] }, routing,
  };
}

function renderUsageDetail(routing: ProviderView['routing']) {
  providersState.providers = [usageDetailProvider(routing)];
  renderSection();
}

const deepSeekRoute = { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' } as const;
const mimoRoute = { upstream: 'https://token-plan-sgp.xiaomimimo.com/v1', authStrategy: 'api-key-header' } as const;
const openCodeGoRoute = { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } as const;
const deepSeekBalanceEndpoint = 'https://api.deepseek.com/user/balance';
const openCodeGoQuotaEndpoint = 'https://opencode.ai/zen/go/v1/usage';

function deepSeekResponse(total: string) {
  return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: total, granted_balance: '0.00', topped_up_balance: total }] }));
}

function openCodeGoResponse(used: number) {
  return new Response(JSON.stringify({ usage: { weekly: { percent: used, status: 'ok' } } }));
}

function connectUsageReader(providers: ProviderView[], fetch: typeof globalThis.fetch, firstHasKey = true) {
  resetProviderAccountUsageForTest();
  let now = Date.now();
  setAccountUsageNow(() => now);
  setAccountUsageProviderReader(id => providers.find(provider => provider.id === id));
  setAccountUsageKeyReader((id, agent) => !firstHasKey && agent === 'claude-code' ? null : `fixture-${id}-${agent}`);
  setAccountUsageFetch(fetch);
  const read = vi.fn((request: ProviderAccountUsageRequest) => readProviderAccountUsage(request));
  Object.assign(window.electronAPI.maker, { fetchProviderAccountUsage: read });
  return { read, elapse: () => { now += 16_000; } };
}

it.each([
  { firstHasKey: true, authRejected: false },
  { firstHasKey: true, authRejected: true },
  { firstHasKey: false, authRejected: false },
  { firstHasKey: false, authRejected: true },
])('renders and refreshes the actual mixed provider (first credential: $firstHasKey, initial rejection: $authRejected)', async ({ firstHasKey, authRejected }) => {
  const routing = { 'claude-code': deepSeekRoute, pi: openCodeGoRoute };
  const provider = usageDetailProvider(routing);
  const requests: Array<{ endpoint: string; keyRole: string }> = [];
  const { read, elapse } = connectUsageReader([provider], async (input, init) => {
    const endpoint = String(input);
    const authorization = new Headers(init?.headers).get('Authorization');
    requests.push({ endpoint, keyRole: authorization === `Bearer fixture-${provider.id}-claude-code` ? 'claude-code' : authorization === `Bearer fixture-${provider.id}-pi` ? 'pi' : 'unexpected' });
    if (requests.length === 1 && authRejected) return new Response('{}', { status: 401 });
    if (endpoint === deepSeekBalanceEndpoint) return deepSeekResponse(requests.length === 1 ? '19.41' : '17.32');
    if (endpoint === openCodeGoQuotaEndpoint) return openCodeGoResponse(requests.length === 1 ? 25 : 40);
    throw new Error('unexpected endpoint');
  }, firstHasKey);
  renderUsageDetail(routing);
  const usage = within(await screen.findByTestId('provider-usage-module'));
  const title = firstHasKey ? 'DeepSeek' : 'OpenCode Go';
  const refreshLabel = firstHasKey ? 'providerAccountUsage.deepSeek.refresh' : 'providerAccountUsage.kimi.refresh';
  const otherRefreshLabel = firstHasKey ? 'providerAccountUsage.kimi.refresh' : 'providerAccountUsage.deepSeek.refresh';
  const otherTitle = firstHasKey ? 'OpenCode Go' : 'DeepSeek';
  await usage.findByText(authRejected ? 'providerAccountUsage.error.auth' : firstHasKey ? /19\.41/ : '75%');
  expect(usage.getByText(title)).toBeTruthy();
  expect(usage.queryByText(otherTitle)).toBeNull();
  expect(usage.queryByRole('button', { name: otherRefreshLabel })).toBeNull();
  elapse();
  fireEvent.click(usage.getByRole('button', { name: refreshLabel }));
  await usage.findByText(firstHasKey ? /17\.32/ : '60%');
  expect(usage.getByText(title)).toBeTruthy();
  expect(usage.queryByText(otherTitle)).toBeNull();
  expect(usage.queryByRole('button', { name: otherRefreshLabel })).toBeNull();
  expect(usage.queryByText('providerAccountUsage.deepSeek.lastSuccessfulRead') !== null).toBe(firstHasKey);
  expect(requests).toEqual(Array.from({ length: 2 }, () => ({ endpoint: firstHasKey ? deepSeekBalanceEndpoint : openCodeGoQuotaEndpoint, keyRole: firstHasKey ? 'claude-code' : 'pi' })));
  expect(read.mock.calls).toEqual([false, true].map(forceRefresh => [{ providerId: provider.id, forceRefresh }]));
});

it('keeps a delayed mixed-provider refresh on the original connection after switching providers', async () => {
  const first = usageDetailProvider({ 'claude-code': deepSeekRoute, pi: openCodeGoRoute }, 'mixed-a');
  const other = usageDetailProvider({ pi: openCodeGoRoute }, 'go-b');
  const requests: string[] = [];
  let finishRefresh!: (response: Response) => void;
  const { read, elapse } = connectUsageReader([first, other], async input => {
    const endpoint = String(input);
    requests.push(endpoint);
    if (endpoint === deepSeekBalanceEndpoint) return requests.length === 1 ? deepSeekResponse('19.41') : new Promise(resolve => { finishRefresh = resolve; });
    if (endpoint === openCodeGoQuotaEndpoint) return openCodeGoResponse(40);
    throw new Error('unexpected endpoint');
  });
  const detail = render(<ProviderAccountUsageModule provider={first} />);
  await screen.findByText(/19\.41/);
  elapse();
  fireEvent.click(screen.getByRole('button', { name: 'providerAccountUsage.deepSeek.refresh' }));
  expect(requests).toEqual([deepSeekBalanceEndpoint, deepSeekBalanceEndpoint]);
  detail.rerender(<ProviderAccountUsageModule provider={other} />);
  await screen.findByText('60%');
  expect(screen.getByText('OpenCode Go')).toBeTruthy();
  await act(async () => finishRefresh(deepSeekResponse('17.32')));
  expect(screen.getByText('60%')).toBeTruthy();
  expect(screen.queryByText(/17\.32/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'providerAccountUsage.deepSeek.refresh' })).toBeNull();
  detail.rerender(<ProviderAccountUsageModule provider={first} />);
  await screen.findByText(/17\.32/);
  expect(screen.queryByText('60%')).toBeNull();
  expect(requests).toEqual([deepSeekBalanceEndpoint, deepSeekBalanceEndpoint, openCodeGoQuotaEndpoint]);
  expect(read.mock.calls).toEqual([
    [{ providerId: first.id, forceRefresh: false }],
    [{ providerId: first.id, forceRefresh: true }],
    [{ providerId: other.id, forceRefresh: false }],
    [{ providerId: first.id, forceRefresh: false }],
  ]);
});

it('keeps the resolved fallback OpenCode Go card after a refresh transport failure', async () => {
  const routing = { 'claude-code': deepSeekRoute, pi: openCodeGoRoute };
  const provider = usageDetailProvider(routing);
  const requests: string[] = [];
  const { read, elapse } = connectUsageReader([provider], async input => {
    requests.push(String(input));
    return requests.length === 1 ? new Response('{}', { status: 401 }) : openCodeGoResponse(40);
  }, false);
  renderUsageDetail(routing);
  const usage = within(await screen.findByTestId('provider-usage-module'));
  await usage.findByText('providerAccountUsage.error.auth');
  expect(usage.getByText('OpenCode Go')).toBeTruthy();
  read.mockRejectedValueOnce(new Error('IPC unavailable'));
  elapse();
  fireEvent.click(usage.getByRole('button', { name: 'providerAccountUsage.kimi.refresh' }));
  await usage.findByText('providerAccountUsage.error.unknown');
  expect(usage.queryByText('DeepSeek')).toBeNull();
  expect(usage.getByText('OpenCode Go')).toBeTruthy();
  expect(usage.queryByRole('button', { name: 'providerAccountUsage.deepSeek.refresh' })).toBeNull();
  fireEvent.click(usage.getByRole('button', { name: 'providerAccountUsage.kimi.refresh' }));
  await usage.findByText('60%');
  expect(requests).toEqual([openCodeGoQuotaEndpoint, openCodeGoQuotaEndpoint]);
  expect(read.mock.calls).toEqual([false, true, true].map(forceRefresh => [{ providerId: provider.id, forceRefresh }]));
});

it('uses the fallback card dashboard instead of an unrelated earlier model route before the first reply', async () => {
  const routing = { 'claude-code': { upstream: 'https://api.kimi.com/v1', authStrategy: 'api-key-header' as const }, pi: deepSeekRoute };
  const provider = usageDetailProvider(routing);
  const requests: string[] = [];
  let finishRead!: (response: Response) => void;
  connectUsageReader([provider], async input => {
    requests.push(String(input));
    return new Promise(resolve => { finishRead = resolve; });
  });
  const openExternal = vi.fn(async () => undefined);
  Object.assign(window.electronAPI, { openExternal });
  renderUsageDetail(routing);
  const usage = within(await screen.findByTestId('provider-usage-module'));
  expect(usage.getByText('DeepSeek')).toBeTruthy();
  const dashboard = usage.getByRole('button', { name: 'providerAccountUsage.openDashboard' });
  fireEvent.click(dashboard);
  await act(async () => finishRead(deepSeekResponse('19.41')));
  await usage.findByText(/19\.41/);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://platform.deepseek.com/usage');
  expect(requests).toEqual([deepSeekBalanceEndpoint]);
});

it.each(['mixed', 'mimo'] as const)('only refreshes MiMo quota in provider details (%s)', async (routes) => {
  const now = Date.now();
  const quota = { status: 'ready', stale: false, snapshot: {
    kind: 'mimo-token-plan-quota', planCode: 'pro', periodStartAt: now - 1000, resetsAt: now + 86_400_000,
    totalCredits: 100, usedCredits: 15, remainingCredits: 85, usedPercent: 15, autoRenew: true, fetchedAt: now,
  } };
  const fetchUsage = vi.fn()
    .mockResolvedValueOnce({ status: 'unavailable', error: 'auth' })
    .mockResolvedValueOnce(quota)
    .mockResolvedValueOnce({ ...quota, stale: true, error: 'server' });
  Object.assign(window.electronAPI.maker, { fetchProviderAccountUsage: fetchUsage });
  renderUsageDetail(routes === 'mixed' ? { 'claude-code': deepSeekRoute, codex: mimoRoute } : { codex: mimoRoute });
  const usage = within(await screen.findByTestId('provider-usage-module'));
  function quotaRefresh() {
    expect(usage.queryByRole('button', { name: 'providerAccountUsage.deepSeek.refresh' })).toBeNull();
    expect(usage.queryByText('providerAccountUsage.deepSeek.refreshFailed')).toBeNull();
    expect(usage.queryByText('providerAccountUsage.deepSeek.lastSuccessfulRead')).toBeNull();
    return usage.getByRole('button', { name: 'providerAccountUsage.kimi.refresh' });
  }
  await usage.findByText('providerAccountUsage.mimo.error.auth');
  fireEvent.click(quotaRefresh());
  await usage.findByText('85%');
  fireEvent.click(quotaRefresh());
  await usage.findByText('providerAccountUsage.kimi.stale');
  quotaRefresh();
  expect(fetchUsage.mock.calls).toEqual([false, true, true].map(forceRefresh => [{ providerId: 'custom-usage-detail', forceRefresh }]));
});

it('keeps balance and successful read time together across DeepSeek retries in provider details', async () => {
  const balance = (totalBalance: string, fetchedAt: number) => ({ status: 'ready', stale: false, snapshot: {
    kind: 'deepseek-balance', isAvailable: true, fetchedAt,
    balances: [{ currency: 'CNY', totalBalance, grantedBalance: '0.00', toppedUpBalance: totalBalance }],
  } });
  const now = Date.now();
  const fetchUsage = vi.fn()
    .mockResolvedValueOnce({ status: 'unavailable', error: 'server' })
    .mockResolvedValueOnce(balance('19.41', now))
    .mockResolvedValueOnce(balance('17.32', now + 1000))
    .mockRejectedValueOnce(new Error('offline'));
  Object.assign(window.electronAPI.maker, { fetchProviderAccountUsage: fetchUsage });
  renderUsageDetail({ 'claude-code': deepSeekRoute });
  const usage = within(await screen.findByTestId('provider-usage-module'));
  const readTime = () => usage.queryByText('providerAccountUsage.deepSeek.lastSuccessfulRead')?.getAttribute('datetime');
  await usage.findByText('providerAccountUsage.error.server');
  expect(readTime()).toBeUndefined();
  expect(usage.queryByRole('button', { name: 'providerAccountUsage.kimi.refresh' })).toBeNull();
  const refresh = usage.getByRole('button', { name: 'providerAccountUsage.deepSeek.refresh' });
  fireEvent.click(refresh);
  await usage.findByText(/19\.41/);
  expect(readTime()).toBe(new Date(now).toISOString());
  fireEvent.click(refresh);
  await usage.findByText(/17\.32/);
  expect(readTime()).toBe(new Date(now + 1000).toISOString());
  fireEvent.click(refresh);
  await usage.findByText('providerAccountUsage.deepSeek.refreshFailed');
  expect(usage.getByText(/17\.32/)).toBeTruthy();
  expect(readTime()).toBe(new Date(now + 1000).toISOString());
});

it('renders MiMo Token Plan quota, dashboard action, auth error, and hides on remote reader', async () => {
  const openExternal = vi.fn(async () => undefined);
  const fetchProviderAccountUsage = vi.fn(async () => ({
    status: 'ready' as const,
    stale: false,
    agent: 'codex' as const,
    snapshot: {
      kind: 'mimo-token-plan-quota' as const,
      planCode: 'pro',
      periodStartAt: Date.now() - 86_400_000,
      resetsAt: Date.now() + 15 * 86_400_000,
      totalCredits: 10_000_000,
      usedCredits: 1_500_000,
      remainingCredits: 8_500_000,
      usedPercent: 15,
      autoRenew: true,
      fetchedAt: Date.now(),
    },
  }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    openExternal,
    maker: {
      fetchProviderAccountUsage,
      onProvidersChanged: vi.fn(() => () => undefined),
    },
  };
  const mimoProvider = {
    id: 'xiaomi-mimo-token-plan-cn',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' } },
  } as ProviderView;

  const { unmount } = render(<ProviderAccountUsageModule provider={mimoProvider} />);
  expect(await screen.findByText('85%')).toBeTruthy();
  expect(screen.getByText('PRO')).toBeTruthy();
  expect(screen.getByText('providerAccountUsage.mimo.creditsLine')).toBeTruthy();
  expect(screen.getByText('providerAccountUsage.mimo.resetsAt')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'providerAccountUsage.mimo.usage' }));
  expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://platform.xiaomimimo.com/#/console/plan-manage');
  unmount();

  const remoteView = render(
    <ProviderAccountUsageModule
      provider={mimoProvider}
      reader={vi.fn(async () => ({ status: 'unsupported' as const }))}
    />,
  );
  expect(remoteView.container.firstChild).toBeNull();
  remoteView.unmount();

  fetchProviderAccountUsage.mockResolvedValueOnce({ status: 'unavailable', error: 'auth' } as never);
  render(<ProviderAccountUsageModule provider={mimoProvider} />);
  expect(await screen.findByText('providerAccountUsage.mimo.error.auth')).toBeTruthy();
});

describe('ProvidersSection — Cindy AI 账户资产模块', () => {
  it.each(['Cindy AI · 个人', 'Cindy AI · 心动', 'Cindy AI · Example Studio'])(
    'shows the source name %s in the provider list and detail header', async (name) => {
      providersState.providers = [{ ...makeXd(), name }];
      renderSection();
      expect((await screen.findAllByText(name)).length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText('settings.providers.xd.title')).toBeNull();
    },
  );
  it('仅免费个人账号在 Cindy AI 名称后显示身份标签', async () => {
    modelAccessState.accountTier = 'free';
    renderSection();

    const badge = await screen.findByTestId('cindy-ai-free-tier-badge');
    expect(badge.textContent).toBe('settings.providers.xd.accountTier.free');
    const assetModule = screen.getByTestId('cindy-ai-asset-module');
    expect(assetModule.contains(badge)).toBe(false);
    expect(badge.previousElementSibling?.textContent).toBe('settings.providers.xd.title');
    expect(screen.getByTestId('provider-detail-metadata').textContent).not.toContain('settings.providers.models.modelCount');
    expect(screen.getByTestId('provider-detail-metadata').contains(badge)).toBe(true);

    cleanup();
    modelAccessState.accountTier = 'paid';
    renderSection();
    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByTestId('cindy-ai-free-tier-badge')).toBeNull();

    cleanup();
    modelAccessState.accountTier = 'not_applicable';
    renderSection();
    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByTestId('cindy-ai-free-tier-badge')).toBeNull();
  });

  it('个人账户欠费时可用余额显示为负数', async () => {
    creditUsageState.available = '0';
    creditUsageState.debtCredits = '7.14596';
    renderSection();
    const card = within(await screen.findByTestId('cindy-ai-asset-module'));
    expect(card.getByText('billing.balance.title')).toBeTruthy();
    expect(card.getByText(/^-.+7[.]15$/)).toBeTruthy();
    expect(card.queryByText('cny:0')).toBeNull();
  });

  it('非套餐用户:查看用量始终在,右边购买套餐,不显示充值', async () => {
    renderSection();

    expect(await screen.findByText('billing.balance.title')).toBeTruthy();
    expect(screen.getByText('cny:18.42')).toBeTruthy();
    expect(primaryActionState.lastEnabled).toBe(true);

    fireEvent.click(screen.getByText('settings.providers.xd.asset.viewUsage'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe('/settings?tab=billing&section=billing.usage'),
    );

    fireEvent.click(screen.getByText('settings.providers.xd.asset.buyPlan'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe(
        '/settings?tab=billing&intent=subscribe',
      ),
    );

    const buyPlan = screen.getByText('settings.providers.xd.asset.buyPlan').closest('button');
    expect(buyPlan?.className).toContain('[--button-face-bg:var(--accent-cta-bg-pure)]');
    expect(buyPlan?.className).toContain('text-[var(--accent-pure-cta-fg)]');
    const usageButton = screen.getByText('settings.providers.xd.asset.viewUsage').closest('button');
    expect(usageButton?.className).toContain('[--button-face-bg:var(--surface-elevated)]');
    expect(usageButton?.className).toContain('text-[var(--text-primary)]');
    expect(screen.queryByText('billing.settings.topupCard.action')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.asset.upgradePlan')).toBeNull();

    const assetModule = screen.getByTestId('cindy-ai-asset-module');
    expect(assetModule.children).toHaveLength(2);
  });

  it('有套餐还能升级:查看用量始终在,右边升级套餐,不显示充值', async () => {
    primaryActionState.value = 'upgrade-plan';
    renderSection();

    expect(await screen.findByText('settings.providers.xd.asset.viewUsage')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.asset.upgradePlan')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.buyPlan')).toBeNull();
    expect(screen.queryByText('billing.settings.topupCard.action')).toBeNull();

    const upgrade = screen.getByText('settings.providers.xd.asset.upgradePlan').closest('button');
    expect(upgrade?.className).toContain('[--button-face-bg:var(--accent-cta-bg-pure)]');
    expect(upgrade?.className).toContain('text-[var(--accent-pure-cta-fg)]');

    fireEvent.click(screen.getByText('settings.providers.xd.asset.upgradePlan'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe(
        '/settings?tab=billing&intent=plan-change',
      ),
    );
  });

  it('升满以后:查看用量始终在,右边才是余额充值', async () => {
    primaryActionState.value = 'topup';
    renderSection();

    expect(await screen.findByText('settings.providers.xd.asset.viewUsage')).toBeTruthy();
    expect(screen.getByText('billing.settings.topupCard.action')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.buyPlan')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.asset.upgradePlan')).toBeNull();

    const topup = screen.getByText('billing.settings.topupCard.action').closest('button');
    expect(topup?.className).toContain('[--button-face-bg:var(--accent-cta-bg-pure)]');
    expect(topup?.className).toContain('text-[var(--accent-pure-cta-fg)]');

    fireEvent.click(screen.getByText('billing.settings.topupCard.action'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe('/settings?tab=billing&intent=topup'),
    );
  });

  it('正常态版面上没有重试 / 轮换 / 重新获取凭据按钮(它们退进「···」菜单)', async () => {
    renderSection();

    await screen.findByText('billing.balance.title');
    expect(screen.queryByText('settings.providers.xd.sync.retry')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.sync.rotate')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.sync.refresh')).toBeNull();
    expect(screen.queryByText(/sk-/)).toBeNull();
    expect(screen.getByText('settings.providers.pill.connected')).toBeTruthy();
  });

  it('企业账号:显示周期额度,不读取个人余额或提供充值', async () => {
    authState.user = { membershipKind: 'org' };
    quotaState.usage = { spend: 25, maxBudget: 100, currency: 'USD', todaySpend: 5, fetchedAt: 1 };
    renderSection();

    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByText('billing.balance.title')).toBeNull();
    expect(screen.queryByText('cny:18.42')).toBeNull();
    expect(screen.getByText('USD:75')).toBeTruthy();
    expect(primaryActionState.lastEnabled).toBe(false);
    expect(screen.queryByText('billing.settings.topupCard.action')).toBeNull();
  });

  it('shows no personal limit rather than an unavailable quota for an enterprise', async () => {
    authState.user = { membershipKind: 'org' };
    quotaState.unlimited = true;
    renderSection();
    expect(await screen.findByText('settings.providers.xd.asset.noPersonalLimit')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.unavailable')).toBeNull();
    expect(screen.getByText('settings.providers.xd.asset.refresh')).toBeTruthy();
    expect(screen.queryByText('billing.balance.title')).toBeNull();
    expect(primaryActionState.lastEnabled).toBe(false);
  });

  it('local 会话(未登录云账号):同样不渲染', async () => {
    authState.mode = 'local';
    authState.user = null;
    renderSection();

    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByText('billing.balance.title')).toBeNull();
  });

  it('拿不到余额:显示说明和就地重试,不伪造零余额', async () => {
    creditUsageState.available = null;
    renderSection();

    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.getByText('billing.balance.title')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.asset.unavailable')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.asset.refresh')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.syncFailed')).toBeNull();
  });

  it('凭据同步失败:故障说明 + 重试,且不显示「已连接」', async () => {
    modelAccessState.state = 'failed';
    modelAccessState.source = null;
    renderSection();

    expect(await screen.findByText('settings.providers.xd.asset.syncFailed')).toBeTruthy();
    expect(screen.queryByText('settings.providers.pill.connected')).toBeNull();

    fireEvent.click(screen.getByText('settings.providers.xd.sync.retry'));
    await waitFor(() => expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce());
  });

  it('凭据管理三项与脱敏 key 都在「···」菜单里', async () => {
    renderSection();

    const providerIdentity = await screen.findByTestId('provider-detail-identity');
    const providerHeader = providerIdentity.parentElement;
    expect(providerHeader).not.toBeNull();
    fireEvent.keyDown(
      within(providerHeader!).getByLabelText('settings.providers.detail.moreActionsAria'),
      { key: 'Enter' },
    );

    expect(await screen.findByText('settings.providers.xd.sync.refresh')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.sync.rotate')).toBeTruthy();
    expect(screen.getByText('settings.providers.button.disconnect')).toBeTruthy();
    expect(screen.getByText('sk-••••••ef2a')).toBeTruthy();
    expect(screen.getByText('settings.providers.menu.disableProvider')).toBeTruthy();
  });
});

it('shows MiniMax quota in local provider details with no invented current window', async () => {
  const fetchProviderAccountUsage = vi.fn(async () => ({
    status: 'ready', stale: false,
    snapshot: { kind: 'minimax-plan-quota', fetchedAt: Date.now(), windows: [
      { id: 'weekly', remainingPercent: 46, resetsAt: null, durationMs: null },
    ] },
  }));
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker: {
    fetchProviderAccountUsage, onProvidersChanged: vi.fn(() => () => undefined),
  } };
  const provider = {
    id: 'mini-test', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://api.minimaxi.com/v1', authStrategy: 'api-key-header' } },
  } as ProviderView;
  render(<ProviderAccountUsageModule provider={provider} />);
  expect(await screen.findByText('46%')).toBeTruthy();
  expect(screen.getByText('providerAccountUsage.kimi.limit_7d')).toBeTruthy();
  expect(screen.queryByText('providerAccountUsage.kimi.limit_5h')).toBeNull();
  expect(screen.queryByRole('button', { name: 'providerAccountUsage.kimi.refresh' })).toBeNull();
});

it.each([false, true])('offers MiniMax retry only after a failed read (cached: %s)', async (cached) => {
  const ready = { status: 'ready', stale: false, snapshot: { kind: 'minimax-plan-quota', fetchedAt: 1,
    windows: [{ id: 'weekly', remainingPercent: 46, resetsAt: null, durationMs: null }] } };
  const fetchProviderAccountUsage = vi.fn().mockResolvedValueOnce(cached
    ? { ...ready, stale: true, error: 'unknown' }
    : { status: 'unavailable', error: 'unknown' }).mockResolvedValue(ready);
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker: { fetchProviderAccountUsage } };
  const provider = { id: 'mini-test', auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://api.minimaxi.com/v1' } } } as ProviderView;
  render(<ProviderAccountUsageModule provider={provider} />);
  fireEvent.click(await screen.findByRole('button', { name: 'providerAccountUsage.kimi.refresh' }));
  await waitFor(() => expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2));
  expect(fetchProviderAccountUsage).toHaveBeenLastCalledWith({ providerId: 'mini-test', forceRefresh: true });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'providerAccountUsage.kimi.refresh' })).toBeNull());
  expect(screen.getByText('46%')).toBeTruthy();
});
