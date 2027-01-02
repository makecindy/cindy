// @vitest-environment jsdom

import { cleanup, fireEvent, act, isInaccessible, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsSearchNavigationContext } from '../components/settings/SettingsSearchNavigation';
import { providersSettings } from '../components/settings/ProvidersSection.settings-search';
import { SettingsEscapeHarness } from '../components/settings/__tests__/SettingsEscapeHarness';
import type { ProviderShareReceived } from '@cindy/device-link';
import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { toast } from '@/lib/toast';
import type { ProviderView } from '@cindy/model-providers';
import { AUXILIARY_MODEL_SETTINGS_DEFAULTS } from '../../shared/auxiliaryModelSettings';
import { SUBAGENT_MODEL_SETTINGS_DEFAULTS } from '../../shared/subagentModelSettings';
import type { SubscriptionPoolView } from '../../shared/subscriptionAccounts';

const {
  wizardSpy,
  wizardPropsSpy,
  providersState,
  codexAuthState,
  codexAuthActions,
  toastError,
  setModelVisibilitiesSpy,
  customDialogSpy,
  providerRefetch,
  routingState,
} = vi.hoisted(() => ({
  routingState: { useReal: false, loaded: false, loadFailed: false, config: { routes: [] } as { routes: unknown[]; sourceRoutes?: unknown[] } },
  wizardSpy: vi.fn(),
  wizardPropsSpy: vi.fn(),
  providersState: { providers: [] as unknown[], order: [] as string[] },
  codexAuthState: {
    state: { kind: 'unauthenticated' } as Record<string, unknown>,
    reconnectCredentialScope: undefined as string | undefined,
    recoveryCheck: 'idle' as 'idle' | 'checking' | 'failed',
  },
  codexAuthActions: {
    refresh: vi.fn(async () => undefined),
    triggerLogin: vi.fn(async () => 'authenticated'),
    cancelLogin: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
  },
  toastError: vi.fn(),
  setModelVisibilitiesSpy: vi.fn(() => true),
  customDialogSpy: vi.fn(),
  providerRefetch: vi.fn(async (): Promise<void> => undefined),
}));

const taskState = vi.hoisted(() => ({
  rows: [] as import('../components/settings/providerTaskRows').ProviderTaskRow[],
  useAttribution: false,
}));
import { attributeProviderTask, providerTaskSummary, type ProviderTaskRouteIndex } from '../components/settings/providerTaskRows';
vi.mock('@/components/settings/useProviderTasksInUse', () => ({
  useProviderTasksInUse: (key: string, _providers: unknown, index: ProviderTaskRouteIndex) => {
    const rows = taskState.useAttribution ? taskState.rows.filter(row => attributeProviderTask(row.session, index)?.key === key) : taskState.rows;
    return { rows, summary: providerTaskSummary(rows) };
  },
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: providersState.providers,
    providerOrder: providersState.order,
    ownerGeneration: 1,
    loading: false,
    refetch: providerRefetch,
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => null,
  useOptionalAuthDeviceId: () => null,
  useAuth: () => ({ mode: 'local', exitLocalMode: vi.fn(async () => undefined) }),
}));

vi.mock('@/hooks/useCodexAuth', () => ({
  isChatGptConnectionConnected: (state: { kind?: string; authSource?: string }) =>
    state.kind === 'authenticated' && state.authSource === 'oauth',
  useCodexAuth: () => ({
    ...codexAuthState,
    ...codexAuthActions,
  }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ key: '', hasSavedKey: false, clearKey: vi.fn() }),
}));

vi.mock('@/hooks/useModelAccessStatus', () => ({
  useModelAccessStatus: () => ({ state: 'failed', source: null, endpoint: null }),
}));

const confirmSpy = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
  useConfirmDialog: () => ({ confirm: confirmSpy }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: toastError, success: vi.fn() },
}));

vi.mock('@/lib/customProviders', async (importOriginal) => ({
  deleteCustomProvider: (await importOriginal<typeof import('@/lib/customProviders')>()).deleteCustomProvider,
  providerViewToCustomProviderConfig: (provider: ProviderView) => ({
    id: provider.id,
    name: provider.name,
    auth: provider.auth,
    runtimes: {},
  }),
  readCustomProviderKey: vi.fn(async () => null),
  updateCustomProvider: vi.fn(),
}));

vi.mock('@/lib/providerSubtitle', () => ({
  customProviderSubtitleForDisplay: () => '',
  providerSubtitleForDisplay: () => 'subtitle',
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  setModelVisibilities: setModelVisibilitiesSpy,
  setModelVisibility: vi.fn(),
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/components/settings/ProviderConnectionDialog', () => ({
  ProviderConnectionDialog: (props: { initial?: { name?: string } }) => {
    customDialogSpy(props);
    return React.createElement('div', { 'data-testid': 'custom-provider-dialog-stub' },
      React.createElement('input', { 'aria-label': props.initial ? 'edit connection draft' : 'custom connection draft', defaultValue: props.initial?.name }));
  },
}));

vi.mock('@/components/settings/AddProviderWizard', () => ({
  AddProviderWizard: (props: { entry?: unknown }) => {
    wizardSpy(props.entry);
    wizardPropsSpy(props);
    return React.createElement('div', { 'data-testid': 'wizard-stub' });
  },
}));

vi.mock('@/features/provider-share/ProviderShareManagePage', () => ({
  ProviderShareManagePage: (props: { providerId: string; providerName: string; deviceId?: string; deviceName?: string; onBack: () => void }) =>
    React.createElement('div', {
      'data-testid': 'share-manage-stub',
      'data-provider': props.providerId,
      ...(props.deviceId ? { 'data-device': props.deviceId } : {}),
      ...(props.deviceName ? { 'data-device-name': props.deviceName } : {}),
    },
      React.createElement('span', null, props.providerName),
      React.createElement('button', { type: 'button', onClick: props.onBack }, 'back to providers')),
}));

import { updateCustomProvider } from '@/lib/customProviders';

import { ProvidersSection } from '@/components/settings/ProvidersSection';
import '@/components/settings/ModelGroupsSection';
import '@/components/settings/OtherModelSettings';
import { useProviderSubscriptionCard } from '@/components/settings/useProviderSubscriptionCard';
import { __testing as localProviderGroupsTesting } from '@/features/provider-group/useLocalProviderGroups';
import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import { resetProviderShareStoreForTests } from '@/features/provider-share/providerShareStore';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';

vi.mock('@/components/settings/useProviderSubscriptionCard', () => ({
  useProviderSubscriptionCard: vi.fn(() => null),
}));

vi.mock('@/components/settings/LlamaCppProviderDetail', () => ({ LlamaCppProviderDetail: () => null }));

vi.mock('@/components/settings/OllamaProviderDetail', () => ({ OllamaProviderDetail: () => null }));

const controllableDevices = vi.hoisted(() => ({ value: [] as Array<{ deviceId: string; name: string; platform: string | null }> }));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/features/model-groups/modelGroupsClient')>();
  return {
    ...real,
    useModelGroups: (enabled = true, options?: Parameters<typeof real.useModelGroups>[1]) => {
      const result = real.useModelGroups(routingState.useReal && enabled, options);
      return routingState.useReal ? result : routingState;
    },
  };
});

vi.mock('@/hooks/useControllableDevices', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useControllableDevices')>(),
  useControllableDevices: () => controllableDevices.value,
}));

function makeProvider(id: string, over?: Partial<ProviderView>): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'oauth', oauth: { authorizeUrl: 'https://auth.example.test/authorize', tokenUrl: 'https://auth.example.test/token', clientId: 'fixture', scopes: 'openid' } },
    routing: {},
    models: { 'claude-code': [] },
    connected: false,
    ...over,
  } as unknown as ProviderView;
}

function SearchProbe({ onSearch }: { onSearch?: (search: string) => void }) {
  const location = useLocation();
  React.useEffect(() => { onSearch?.(location.search); }, [location.search, onSearch]);
  return <div data-testid="search">{location.search}</div>;
}

function settingsPage(search: string, onSearch?: (search: string) => void) {
  return (
    <MemoryRouter initialEntries={[`/settings${search}`]}>
      <Routes>
        <Route
          path="/settings"
          element={
            <>
              <ProvidersSection />
              <SearchProbe onSearch={onSearch} />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

function renderAt(search: string, onSearch?: (search: string) => void) {
  return render(settingsPage(search, onSearch));
}

beforeEach(() => {
  dataOwnerTesting.reset();
  taskState.rows = [];
  taskState.useAttribution = false;
  routingState.useReal = false;
  routingState.loaded = false;
  routingState.loadFailed = false;
  routingState.config = { routes: [] };
  providerRefetch.mockReset().mockResolvedValue(undefined);
  vi.mocked(useProviderSubscriptionCard).mockReset().mockReturnValue(null);
  confirmSpy.mockReset().mockResolvedValue(true);
  codexAuthActions.logout.mockReset().mockResolvedValue(undefined);
  codexAuthState.state = { kind: 'unauthenticated' };
  codexAuthState.reconnectCredentialScope = undefined;
  codexAuthState.recoveryCheck = 'idle';
  providersState.order = [];
  providersState.providers = [
    makeProvider('anthropic', { name: 'Anthropic' }),
    makeProvider('xd', {
      name: 'Cindy AI',
      auth: { method: 'managed' } as ProviderView['auth'],
      agents: ['claude-code', 'codex'],
      models: { 'claude-code': [], codex: [] },
    }),
  ];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    providerGroup: {
      command: vi.fn(async ({ action }: { action: string }) => action === 'account-detail' ? { accounts: [] } : {}),
      onChanged: vi.fn(() => () => undefined),
    },
    subscriptionAccounts: {
      command: vi.fn(async ({ providerId }: { providerId: string }) => ({
        providerId, configured: false, strategy: 'expiring', accounts: [],
      })),
      onChanged: vi.fn(() => () => undefined),
    },
    maker: {
      listProviders: vi.fn(async () => ({ providers: providersState.providers, providerOrder: providersState.order, dataOwnerId: 'owner', ownerGeneration: 1 })),
      setProviderPresentation: vi.fn(async () => ({ ok: true })),
      providerOAuthLogout: vi.fn(async () => ({ ok: true })),
      disconnectCustomProvider: vi.fn(),
      deleteCustomProvider: vi.fn(),
      onProviderOAuthProgress: vi.fn(() => () => undefined),
      auth: { logout: codexAuthActions.logout },
      scanLocalCli: vi.fn(async () => ({ detections: [] })),
      llamaCppStatus: vi.fn(async () => ({ installed: false, supported: true, running: false, models: [] })),
      localModelStatus: vi.fn(async () => ({ kind: 'ready' })),
      onLocalModelStatus: vi.fn(() => () => undefined),
      requestProviderModelsAutoRefresh: vi.fn(async () => ({ ok: true })),
      setProviderOrder: vi.fn(async () => ({ ok: true })),
    },
    openChatGPTApp: vi.fn(async () => ({ success: true })),
    builtinApiKeyRemove: vi.fn(async () => undefined),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ProvidersSection — 深链定位', () => {
  it.each(['openai', 'anthropic'] as const)('keeps loaded %s accounts mounted when the header confirms the catalog pool', async kind => {
    providersState.providers = [makeProvider(kind, {
      name: kind, connected: true, subscriptionAccountPool: kind,
      auth: { method: 'oauth', native: kind === 'openai' ? 'codex' : 'claude' },
      agents: kind === 'openai' ? ['codex'] : ['claude-code'],
    })];
    const pool: SubscriptionPoolView = {
      providerId: kind, configured: true, strategy: 'expiring',
      accounts: [{ id: 'default', identity: 'member@example.test', status: 'ready',
        paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/account' }],
    };
    let completeHeader!: (view: SubscriptionPoolView) => void;
    const headerRead = new Promise<SubscriptionPoolView>(resolve => { completeHeader = resolve; });
    let reads = 0;
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async () =>
      ++reads === 2 ? headerRead : pool);
    renderAt(`?tab=providers&connect=${kind}`);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText('member@example.test')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.providers.button.disconnect' })).toBeTruthy();

    await act(async () => { completeHeader(pool); });

    expect(screen.getByTestId('subscription-account')).toBe(row);
    expect(row.isConnected).toBe(true);
  });

  it('keeps the pre-confirmation owner when disconnecting a pooled subscription', async () => {
    const provider = makeProvider('openai', {
      connected: true, subscriptionAccountPool: 'openai', agents: ['codex'],
      auth: { method: 'oauth', native: 'codex' },
    });
    providersState.providers = [provider];
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      providerId: 'openai', configured: true, strategy: 'expiring', accounts: [{
        id: 'default', status: 'ready', paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/account',
      }],
    });
    confirmSpy.mockImplementationOnce(async () => {
      vi.mocked(window.electronAPI.maker.listProviders).mockResolvedValue({
        providers: [provider], providerOrder: ['openai'], dataOwnerId: 'next-owner', ownerGeneration: 2,
      });
      return true;
    });
    renderAt('?tab=providers&connect=openai');
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
    await waitFor(() => expect(codexAuthActions.logout).toHaveBeenCalledExactlyOnceWith(
      'codex', { dataOwnerId: 'owner', ownerGeneration: 1 },
    ));
  });

  it('starts adding an account when signing in to an empty subscription pool', async () => {
    providersState.providers = [makeProvider('openai', { removed: false, subscriptionAccountPool: 'openai', agents: ['codex'],
      auth: { method: 'oauth', native: 'codex' } })];
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    let pool: SubscriptionPoolView = { providerId: 'openai', configured: true, strategy: 'expiring', accounts: [] };
    command.mockImplementation(async input => {
      if (input.action === 'add') {
        pool = { ...pool, accounts: [{ id: 'cindy-owner-member', identity: 'member@example.test', status: 'ready',
          paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/account' }] };
        for (const [notify] of vi.mocked(window.electronAPI.subscriptionAccounts.onChanged).mock.calls)
          notify({ providerId: 'openai' });
      }
      return pool;
    });
    renderAt('?tab=providers&connect=openai');
    fireEvent.click(await screen.findByRole('button', { name: 'subscriptionAccounts.login' }));
    expect(command).toHaveBeenCalledWith({ action: 'add', providerId: 'openai', loginKey: expect.any(String) });
    expect(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' })).toBeTruthy();
  });

  it('lets the user choose the login row when several saved accounts have no default', async () => {
    providersState.providers = [makeProvider('openai', { removed: false, subscriptionAccountPool: 'openai' })];
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    command.mockResolvedValue({ providerId: 'openai', configured: true, strategy: 'expiring',
      accounts: ['first', 'second'].map(id => ({ id, identity: id, status: 'signed-out',
        paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/' + id })) });
    renderAt('?tab=providers&connect=openai');
    const rows = await screen.findAllByTestId('subscription-account');
    expect(within(screen.getByTestId('provider-detail-actions')).queryByRole('button')).toBeNull();
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'subscriptionAccounts.loginAccountAria' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'login', providerId: 'openai', accountId: 'second', loginKey: expect.any(String),
    }));
  });

  it.each([
    ['[SUBSCRIPTION_CODEX_PROVIDER_AUTH] managed', 'subscriptionAccounts.providerManagedAuth'],
    ['[SUBSCRIPTION_LOGIN_CANCELLED] cancelled', null],
    ['[SUBSCRIPTION_ACCOUNT_FAILED] codex_binary_missing', 'settings.connections.codex.toast.binaryMissing'],
    ['[SUBSCRIPTION_ACCOUNT_FAILED] codex_login_unconfirmed', 'subscriptionAccounts.codexLoginUnconfirmed'],
    ['[SUBSCRIPTION_ACCOUNT_FAILED] codex_login_failed', 'settings.connections.codex.toast.loginFailed'],
    ['[SUBSCRIPTION_ACCOUNT_FAILED] codex_login_failed: fixture-detail', 'subscriptionAccounts.failed'],
    ['[SUBSCRIPTION_ACCOUNT_FAILED] synthetic sign-in result', 'subscriptionAccounts.failed'],
    ['[SUBSCRIPTION_ACCOUNT_UNREACHABLE] unreachable', 'subscriptionAccounts.unreachable'],
    ['[NOT_FOUND] missing', 'subscriptionAccounts.boundUnavailable'],
  ] as const)('preserves pooled header reconnect feedback for %s', async (message, expectedMessage) => {
    providersState.providers = [makeProvider('openai', { name: 'OpenAI', connected: true, agents: ['codex'] })];
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    command.mockImplementation(async (input) => {
      if (input.action === 'login') throw new Error(`Error invoking remote method: Error: ${message}`);
      return { providerId: 'openai', configured: true, strategy: 'expiring',
        accounts: [{ id: 'cindy-owner-member', identity: 'member@example.test', status: 'signed-out',
          paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/account' }] };
    });
    renderAt('?tab=providers&connect=openai');
    const loginButton = await screen.findByRole('button', { name: 'subscriptionAccounts.login' });
    fireEvent.click(loginButton);
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'login', providerId: 'openai', accountId: 'cindy-owner-member', loginKey: expect.any(String),
    }));
    await waitFor(() => expect(loginButton.textContent).toBe('subscriptionAccounts.login'));
    expect((loginButton as HTMLButtonElement).disabled).toBe(false);
    if (expectedMessage) expect(toastError).toHaveBeenCalledExactlyOnceWith(expectedMessage);
    else expect(toastError).not.toHaveBeenCalled();
  });

  it('explains a provider-managed account row on this computer', async () => {
    providersState.providers = [makeProvider('openai', { name: 'OpenAI', connected: true, agents: ['codex'] })];
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      providerId: 'openai', configured: true, strategy: 'expiring',
      accounts: [{ id: 'cindy-owner-member', identity: 'member@example.test', status: 'signed-out',
        authIssue: 'codex-provider-managed-auth', paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/account' }] });
    renderAt('?tab=providers&connect=openai');
    expect(await screen.findByText('subscriptionAccounts.providerManagedAuthRow')).toBeTruthy();
  });

  it('offers a re-read, not sign-in, when the pool accounts cannot be read', async () => {
    providersState.providers = [makeProvider('openai', { name: 'OpenAI', connected: true, agents: ['codex'] })];
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    command.mockResolvedValue({ providerId: 'openai', configured: true, strategy: 'expiring',
      accounts: [{ id: 'default', identity: 'member@example.test', status: 'unavailable',
        paused: false, limit: 4, weight: 1, running: 0, directory: '/fixture/account' }] });
    renderAt('?tab=providers&connect=openai');
    const retry = await screen.findByRole('button', { name: 'subscriptionAccounts.signIn.retry' });
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.login' })).toBeNull();
    const reads = command.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(command.mock.calls.length).toBeGreaterThan(reads));
    expect(command.mock.calls.slice(reads).every(([input]) => input.action === 'read')).toBe(true);
  });

  it('does not rediscover a deleted local Codex provider into the settings list', async () => {
    providersState.providers.push(makeProvider('openai', {
      name: 'Deleted local account', removed: true, imageModels: [{ id: 'image', name: 'Image' }],
    }));
    vi.mocked(window.electronAPI.maker.scanLocalCli).mockResolvedValue({ detections: [{
      cli: 'codex-cli', providerId: 'openai', installed: true, loggedIn: true, sharedWithCindy: false,
    }] });
    renderAt('?tab=providers');
    await screen.findByRole('button', { name: 'settings.providers.addProvider' });
    expect(window.electronAPI.maker.scanLocalCli).not.toHaveBeenCalled();
    expect(screen.queryByText('Deleted local account')).toBeNull();
  });

  it.each([true, false])(
    'keeps a native Codex account without models visible (connected=%s)',
    async (connected) => {
      providersState.providers = [
        makeProvider('openai-account', {
          name: 'OpenAI Work',
          source: 'user',
          agents: ['codex'],
          auth: { method: 'oauth', native: 'codex' },
          models: { codex: [] },
          connected,
        }),
      ];
      renderAt('?tab=providers&connect=openai-account');
      expect(await screen.findByRole('button', { name: /OpenAI Work/ })).toBeTruthy();
      expect(screen.queryByTestId('wizard-stub')).toBeNull();
      expect(
        await screen.findByRole('button', {
          name: connected
            ? 'settings.providers.button.disconnect'
            : 'settings.providers.button.authorize',
        }),
      ).toBeTruthy();
    },
  );

  it('uses the same local header and empty model treatment for llama.cpp', async () => {
    providersState.providers = [makeProvider('cindy-local-llamacpp', { name: 'llama.cpp', source: 'user', auth: { method: 'none' }, connected: true })];
    renderAt('?tab=providers&connect=cindy-local-llamacpp');
    expect(await screen.findByText(/^settings\.providers\.local\.subtitle/)).toBeTruthy();
    expect(screen.queryByText('settings.providers.detail.emptyModelsConnected')).toBeNull();
    expect(screen.queryByText('settings.providers.pill.configured')).toBeNull();
    expect(await screen.findByText('settings.providers.llamacpp.startOnUse')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.editAria' })).toBeNull();
  });
  it.each(['anthropic', 'xai', 'cindy-local-ollama', 'cindy-local-llamacpp'])('shows the saved name in both sidebar and detail header for %s', async (id) => {
    providersState.providers = [makeProvider(id, {
      name: 'My renamed provider', connected: true,
      source: id.startsWith('cindy-local-') ? 'user' : 'builtin',
    })];
    renderAt(`?tab=providers&connect=${id}`);
    await waitFor(() => expect(screen.getAllByText('My renamed provider').length).toBeGreaterThanOrEqual(2));
  });

  it.each(['openai', 'anthropic', 'xai', 'custom-api', 'custom-oauth'])(
    'keeps identity outside the shared model scroll area for %s',
    async (id) => {
      providersState.providers = [
        makeProvider(id, {
          name: 'Scroll provider',
          source: id.startsWith('custom') ? 'user' : 'builtin',
          connected: true,
          auth: id === 'custom-api' ? { method: 'apiKey' } : { method: 'oauth', native: 'codex' },
          agents: ['codex'],
          models: {
            codex: [
              {
                id: 'scroll-model',
                name: 'Scroll Model',
                contextWindow: 0,
                efforts: [],
                defaultEffort: null,
              },
            ],
          },
        }),
      ];
      renderAt(`?tab=providers&connect=${id}`);
      const scroll = await screen.findByTestId('provider-detail-scroll');
      expect(scroll.contains(screen.getByTestId('provider-detail-identity'))).toBe(false);
      expect(within(scroll).getByText('Scroll Model')).toBeTruthy();
      expect(
        within(scroll).getByTestId('provider-model-toolbar').classList.contains('sticky'),
      ).toBe(true);
      expect(scroll.querySelector('.overflow-y-auto')).toBeNull();
    },
  );

  it.each(['subscriptionAccount', 'openAiAccount'] as const)(
    'shows usage windows without a details disclosure across %s changes',
    async (identityField) => {
      vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
        providerId: 'openai', configured: true, strategy: 'expiring', accounts: [{
          id: 'default', directory: 'fixture', status: 'ready', paused: false,
          limit: 1, weight: 1, running: 0, identity: 'first@example.test',
          usage: { codex: { credits: null, buckets: { codex: {
            limitId: 'codex', limitName: null, updatedAt: Date.now(), primary: null,
            secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: null },
          } } } },
        }],
      });
      const provider = makeProvider('openai', {
        connected: true,
        [identityField]: { source: 'oauth', identity: 'first@example.test' },
      });
      providersState.providers = [provider];
      const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      const usage = await screen.findByTestId('subscription-account-usage');
      expect(within(usage).getByRole('progressbar', { name: 'quotaCard.weeklyLabel' })).toBeTruthy();
      expect(within(usage).queryByText('Weekly usage details')).toBeNull();
      expect(screen.queryByRole('button', { name: 'quotaCard.usageTitle' })).toBeNull();
      providersState.providers = [{ ...provider, [identityField]: { source: 'oauth', identity: 'second@example.test' } }];
      view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      expect(within(screen.getByTestId('subscription-account-usage')).getByRole('progressbar', { name: 'quotaCard.weeklyLabel' })).toBeTruthy();
    },
  );

  it('added OpenAI shares status and moves rename/delete into the single menu', async () => {
    providersState.providers = [
      makeProvider('openai-work', {
        name: 'Work account',
        source: 'user',
        agents: ['codex'],
        connected: true,
        auth: { method: 'oauth', native: 'codex' },
        models: { codex: [] },
      }),
    ];
    renderAt('?tab=providers&connect=openai-work');
    const actions = await screen.findByTestId('provider-detail-actions');
    expect(within(actions).getByText('settings.providers.pill.connected')).toBeTruthy();
    expect(within(actions).getAllByRole('button')).toHaveLength(1);
    expect(
      screen.queryByRole('button', { name: 'settings.providers.custom.deleteAria' }),
    ).toBeNull();
    expect(screen.queryByText('settings.providers.custom.tag')).toBeNull();
    fireEvent.pointerDown(
      screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }),
      { button: 0, ctrlKey: false },
    );
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'settings.providers.menu.appearance',
      'settings.providers.menu.hideProvider',
      'settings.providers.menu.disableProvider',
      'settings.providers.custom.deleteAria',
    ]);
    fireEvent.click(within(menu).getByText('settings.providers.menu.appearance'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Personal' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.providers.menu.connectionIcon.personal' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(window.electronAPI.maker.setProviderPresentation).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-work', action: 'appearance', name: 'Personal', icon: 'personal' }),
    ));
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(customDialogSpy).not.toHaveBeenCalled();
  });

  it('sets the selected connection icon from its detail menu', async () => {
    providersState.providers = [makeProvider('glm-team', { source: 'user', name: 'GLM', connected: true })];
    renderAt('?tab=providers&connect=glm-team');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.menu.appearance' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Magpie' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.cancel' }));
    expect(window.electronAPI.maker.setProviderPresentation).not.toHaveBeenCalled();
  });

  it('renames an account when its sidebar row is double-clicked', async () => {
    providersState.providers = [
      makeProvider('openai-work', {
        name: 'Work account',
        source: 'user',
        agents: ['codex'],
        connected: true,
        auth: { method: 'oauth', native: 'codex' },
        models: { codex: [] },
      }),
    ];
    renderAt('?tab=providers');

    fireEvent.doubleClick(await screen.findByRole('button', { name: /Work account/ }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Desk' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(window.electronAPI.maker.setProviderPresentation).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai-work', action: 'appearance', name: 'Desk' }),
    ));
  });

  it('does not offer double-click rename for Cindy AI', async () => {
    providersState.providers = [makeProvider('xd', {
      name: 'Cindy AI',
      auth: { method: 'managed' } as ProviderView['auth'],
      agents: ['claude-code', 'codex'],
      models: { 'claude-code': [], codex: [] },
    })];
    renderAt('?tab=providers');

    fireEvent.doubleClick(
      await screen.findByRole('button', { name: 'settings.providers.xd.title' }),
    );

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.setProviderPresentation).not.toHaveBeenCalled();
  });

  it('API key presence is configured rather than authenticated', async () => {
    providersState.providers = [
      makeProvider('api-work', {
        models: {
          'claude-code': [
            {
              id: 'test-model',
              name: 'Test',
              contextWindow: 100,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
        source: 'user',
        connected: true,
        auth: { method: 'apiKey' },
      }),
    ];
    renderAt('?tab=providers&connect=api-work');
    const actions = await screen.findByTestId('provider-detail-actions');
    expect(within(actions).getByText('settings.providers.pill.configured')).toBeTruthy();
    expect(within(actions).queryByText('settings.providers.pill.connected')).toBeNull();
    expect(within(actions).getByRole('button', { name: 'settings.providers.button.disconnect' })).toBeTruthy();
  });

  it('reveals replacement-key inputs once without resetting scroll while typing', async () => {
    providersState.providers = [makeProvider('gemini', { connected: true, auth: { method: 'apiKey' } })];
    renderAt('?tab=providers&connect=gemini');
    const scroll = await screen.findByTestId('provider-detail-scroll');
    scroll.scrollTop = 500;
    fireEvent.pointerDown(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText('settings.providers.builtinApiKey.replaceKey'));
    const input = await screen.findByPlaceholderText('settings.providers.builtinApiKey.keyPlaceholder');
    expect(scroll.scrollTop).toBe(0);
    scroll.scrollTop = 100;
    fireEvent.change(input, { target: { value: 'fixture-key' } });
    expect(scroll.scrollTop).toBe(100);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.cancel' }));
    expect(scroll.scrollTop).toBe(100);
  });

  it('reveals device-code authorization above a scrolled model list', async () => {
    let complete!: (result: { ok: boolean }) => void;
    Object.assign(window.electronAPI.maker, {
      providerOAuthLogin: vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { complete = resolve; })),
      providerOAuthCancel: vi.fn(async () => ({ ok: true })),
    });
    providersState.providers = [makeProvider('device-provider', {
      source: 'user',
      auth: { method: 'oauth', oauth: {
        flow: 'device-code', deviceAuthorizationUrl: 'https://auth.example.test/device',
        tokenUrl: 'https://auth.example.test/token', clientId: 'fixture', scopes: 'openid',
      } },
    })];
    renderAt('?tab=providers&connect=device-provider');
    const scroll = await screen.findByTestId('provider-detail-scroll');
    scroll.scrollTop = 500;
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.authorizeWithDeviceCode' }));
    expect(scroll.scrollTop).toBe(0);
    await act(async () => complete({ ok: false }));
  });

  it('added OpenAI recovery overrides a stale connected snapshot', async () => {
    providersState.providers = [
      makeProvider('openai-work', {
        source: 'user',
        connected: true,
        agents: ['codex'],
        models: { codex: [] },
        auth: { method: 'oauth', native: 'codex' },
        openAiAccount: { source: 'oauth', reconnectRequired: true },
      }),
    ];
    renderAt('?tab=providers&connect=openai-work');
    const actions = await screen.findByTestId('provider-detail-actions');
    expect(within(actions).getByText('settings.providers.openai.reconnectRequired')).toBeTruthy();
    expect(
      within(actions).getByRole('button', { name: 'settings.providers.openai.reconnect' }),
    ).toBeTruthy();
    expect(within(actions).queryByText('settings.providers.pill.connected')).toBeNull();
  });

  it('a cancelled login cannot clear a newer login on the same account', async () => {
    const completions: ((result: { ok: boolean }) => void)[] = [];
    const login = vi.fn<typeof window.electronAPI.maker.providerOAuthLogin>(
      () => new Promise<{ ok: boolean }>((resolve) => completions.push(resolve)),
    );
    let progress!: Parameters<typeof window.electronAPI.maker.onProviderOAuthProgress>[0];
    const openExternal = vi.fn(async () => ({ success: true }));
    window.electronAPI.openExternal = openExternal;
    Object.assign(window.electronAPI.maker, {
      providerOAuthLogin: login,
      providerOAuthCancel: vi.fn(async () => ({ ok: true })),
      onProviderOAuthProgress: vi.fn((callback) => { progress = callback; return () => undefined; }),
    });
    providersState.providers = [
      makeProvider('openai-work', {
        source: 'user',
        connected: false,
        agents: ['codex'],
        models: { codex: [] },
        auth: { method: 'oauth', native: 'codex' },
      }),
    ];
    renderAt('?tab=providers&connect=openai-work');
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.button.authorize' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.authorize' }));
    const url = 'https://auth.openai.com/authorize?fake=1';
    act(() => progress({ providerId: 'openai-work', ownerId: login.mock.calls[1][1]!.ownerId!, phase: 'browser-url', url }));
    await act(async () => completions[0]({ ok: false }));
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.genericOAuth.reopenLoginPage' }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(screen.getByRole('button', { name: 'settings.providers.button.cancel' })).toBeTruthy();
    expect(toastError).not.toHaveBeenCalled();
    expect(login).toHaveBeenCalledTimes(2);
    expect(login.mock.calls[0]).toEqual([
      'openai-work',
      expect.objectContaining({ ownerId: expect.any(String) }),
    ]);
    await act(async () => completions[1]({ ok: false }));
    expect(screen.queryByRole('button', { name: 'settings.providers.genericOAuth.reopenLoginPage' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'settings.providers.button.authorize' }),
    ).toBeTruthy();
  });

  it('Dev 只读复用 OpenAI 登录态允许只断开 Cindy', async () => {
    codexAuthState.state = {
      kind: 'authenticated',
      authSource: 'oauth',
      credentialScope: 'system-shared',
      oauthWritesBlocked: true,
    };
    providersState.providers = [
      makeProvider('openai', {
        name: 'OpenAI',
        agents: ['codex', 'claude-code'],
        connected: true,
        models: { codex: [], 'claude-code': [] },
      }),
    ];
    renderAt('?tab=providers&connect=openai');

    const disconnect = await screen.findByRole('button', {
      name: 'settings.providers.button.disconnect',
    });
    expect((disconnect as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(disconnect);
    await waitFor(() => expect(codexAuthActions.logout).toHaveBeenCalledExactlyOnceWith('codex', { dataOwnerId: 'owner', ownerGeneration: 1 }));
    expect(window.electronAPI.maker.setProviderPresentation).toHaveBeenCalledExactlyOnceWith({
      action: 'restore', providerId: 'openai', dataOwnerId: 'owner', ownerGeneration: 1,
    });
    expect(window.electronAPI.builtinApiKeyRemove).not.toHaveBeenCalled();
  });

  it.each(['none', 'cancel', 'restore', 'subscription', 'image-key'])('OpenAI deletion disconnects before revoking the legacy image key (failure=%s)', async (failure) => {
    codexAuthState.state = { kind: 'authenticated', authSource: 'oauth' };
    providersState.providers = [makeProvider('openai', {
      name: 'OpenAI', connected: true, agents: ['codex'], models: { codex: [] },
    })];
    confirmSpy.mockResolvedValueOnce(failure !== 'cancel');
    const events: string[] = [];
    vi.mocked(window.electronAPI.builtinApiKeyRemove).mockImplementationOnce(async () => {
      events.push('image-key');
      if (failure === 'image-key') throw new Error('remove failed');
    });
    codexAuthActions.logout.mockImplementationOnce(async () => {
      events.push('subscription');
      if (failure === 'subscription') throw new Error('disconnect failed');
    });
    vi.mocked(window.electronAPI.maker.setProviderPresentation).mockImplementation(async (input) => {
      if (input.action === 'restore' && failure === 'restore') throw new Error('restore failed');
      if (input.action === 'remove') events.push('hide');
    });
    renderAt('?tab=providers&connect=openai');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.custom.deleteAria' }));
    if (failure === 'cancel') {
      await waitFor(() => expect(confirmSpy).toHaveBeenCalledOnce());
      expect(window.electronAPI.maker.setProviderPresentation).not.toHaveBeenCalled();
      expect(codexAuthActions.logout).not.toHaveBeenCalled();
      expect(window.electronAPI.builtinApiKeyRemove).not.toHaveBeenCalled();
      return;
    }
    if (failure !== 'none') {
      await waitFor(() => expect(toastError).toHaveBeenCalledWith('settings.providers.custom.toast.deleteFailed'));
      expect(events).toEqual(failure === 'restore' ? [] : failure === 'subscription' ? ['subscription'] : ['subscription', 'image-key']);
    } else {
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.providers.custom.toast.deleted'));
      expect(events).toEqual(['subscription', 'image-key', 'hide']);
      for (const args of vi.mocked(window.electronAPI.maker.setProviderPresentation).mock.calls) {
        expect(checkHostIpcArgs(findHostIpcEntry('maker:provider:presentation:set')!, args)).toBeNull();
      }
      expect(checkHostIpcArgs(findHostIpcEntry('builtin-api-key-remove')!, vi.mocked(window.electronAPI.builtinApiKeyRemove).mock.calls[0])).toBeNull();
    }
    if (failure === 'restore' || failure === 'subscription') {
      expect(window.electronAPI.builtinApiKeyRemove).not.toHaveBeenCalled();
    } else {
      expect(window.electronAPI.builtinApiKeyRemove).toHaveBeenCalledWith(
        'openai-images', { dataOwnerId: 'owner', ownerGeneration: 1 },
      );
    }
  });

  it.each([false, true])('disconnects the builtin Gemini key only on confirmation (%s)', async confirmed => {
    providersState.providers = [makeProvider('gemini', { connected: true, auth: { method: 'apiKey' } })];
    confirmSpy.mockResolvedValueOnce(confirmed);
    renderAt('?tab=providers&connect=gemini');
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledOnce());
    if (confirmed) {
      await waitFor(() => expect(window.electronAPI.builtinApiKeyRemove).toHaveBeenCalledExactlyOnceWith(
        'gemini', { dataOwnerId: 'owner', ownerGeneration: 1 },
      ));
      expect(window.electronAPI.maker.setProviderPresentation).toHaveBeenCalledExactlyOnceWith({
        action: 'restore', providerId: 'gemini', dataOwnerId: 'owner', ownerGeneration: 1,
      });
    } else {
      expect(window.electronAPI.builtinApiKeyRemove).not.toHaveBeenCalled();
      expect(window.electronAPI.maker.setProviderPresentation).not.toHaveBeenCalled();
    }
  });

  it.each(['disconnect', 'delete'] as const)('sends only the confirmed owner scope to the custom provider %s bridge', async (action) => {
    const id = 'fixture-custom';
    providersState.providers = [makeProvider(id, {
      source: 'user', connected: true, auth: { method: 'apiKey' },
      models: { 'claude-code': [{ id: 'test-model', name: 'Test', contextWindow: 100, efforts: [], defaultEffort: null }] },
    })];
    const maker = window.electronAPI.maker;
    const bridge = vi.mocked(action === 'disconnect' ? maker.disconnectCustomProvider : maker.deleteCustomProvider);
    bridge.mockResolvedValueOnce({ ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1 })
      .mockResolvedValueOnce({ ok: true });
    confirmSpy.mockResolvedValueOnce(false);
    renderAt(`?tab=providers&connect=${id}`);
    async function clickAction() {
      if (action === 'disconnect') {
        fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
      } else {
        fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
        fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.custom.deleteAria' }));
      }
    }
    await clickAction();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(bridge).not.toHaveBeenCalled();
    await clickAction();
    const scope = { dataOwnerId: 'owner', ownerGeneration: 1 };
    await waitFor(() => expect(bridge.mock.calls).toEqual([
      [id, scope, { source: 'manual-settings' }],
      [id, scope, { source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt' }],
    ]));
    expect(confirmSpy).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])('busy disconnect retries only after explicit task interruption confirmation (%s)', async (interrupt) => {
    providersState.providers = [makeProvider('fixture-oauth', { name: 'Fixture OAuth', connected: true })];
    confirmSpy.mockResolvedValueOnce(true).mockResolvedValueOnce(interrupt);
    vi.mocked(window.electronAPI.maker.providerOAuthLogout)
      .mockResolvedValueOnce({ ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1 })
      .mockResolvedValueOnce({ ok: true });
    renderAt('?tab=providers&connect=fixture-oauth');
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(window.electronAPI.maker.providerOAuthLogout).toHaveBeenCalledTimes(interrupt ? 2 : 1));
    expect(confirmSpy).toHaveBeenLastCalledWith(expect.objectContaining({ description: 'settings.providers.custom.imageGenerationReload.description' }));
    if (interrupt) expect(window.electronAPI.maker.providerOAuthLogout).toHaveBeenLastCalledWith('fixture-oauth', { dataOwnerId: 'owner', ownerGeneration: 1 }, { source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt' });
  });

  it.each(['none', 'managed', 'apiKey', 'oauth'] as const)('unsupported builtin %s has no connection or delete action', async (method) => {
    providersState.providers = [makeProvider('unsupported-provider', { name: 'Unsupported', connected: true, auth: { method } as ProviderView['auth'] })];
    renderAt('?tab=providers&connect=unsupported-provider');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    expect(screen.queryByRole('menuitem', { name: 'settings.providers.custom.deleteAria' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.button.disconnect' })).toBeNull();
    expect(await screen.findByRole('menuitem', { name: 'settings.providers.pill.rename' })).toBeTruthy();
    expect(window.electronAPI.builtinApiKeyRemove).not.toHaveBeenCalled();
  });

  it.each(['disconnect', 'delete', 'delete-failed'])('generic builtin OAuth uses the OAuth bridge for %s', async (action) => {
    providersState.providers = [makeProvider('fixture-oauth', { name: 'Fixture OAuth', connected: true })];
    const events: string[] = [];
    vi.mocked(window.electronAPI.maker.setProviderPresentation).mockImplementation(async (input) => {
      events.push(input.action);
    });
    vi.mocked(window.electronAPI.maker.providerOAuthLogout).mockImplementation(async () => {
      events.push('oauth-logout');
      if (action === 'delete-failed') throw new Error('fixture failure');
      return { ok: true };
    });
    renderAt('?tab=providers&connect=fixture-oauth');
    if (action === 'disconnect') {
      fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
    } else {
      fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.custom.deleteAria' }));
    }
    if (action === 'delete-failed') {
      await waitFor(() => expect(toastError).toHaveBeenCalledWith('settings.providers.custom.toast.deleteFailed'));
    }
    await waitFor(() => expect(events).toEqual(action === 'delete' ? ['restore', 'oauth-logout', 'remove'] : ['restore', 'oauth-logout']));
    expect(window.electronAPI.maker.providerOAuthLogout).toHaveBeenCalledWith('fixture-oauth', { dataOwnerId: 'owner', ownerGeneration: 1 }, { source: 'manual-settings' });
    expect(window.electronAPI.builtinApiKeyRemove).not.toHaveBeenCalled();
  });

  it.each([
    { configured: false, usable: false },
    { configured: true, usable: false },
    { configured: true, usable: true },
  ])('invalidated default OpenAI auth only allows models when another pooled account is usable ($configured/$usable)', async ({ configured, usable }) => {
    codexAuthState.state = { kind: 'reconnect-required', reason: 'token_revoked' };
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      providerId: 'openai', configured, strategy: 'expiring',
      accounts: usable ? [{ id: 'second', paused: false, limit: 4, weight: 1,
        directory: '/fixture/.codex-second', status: 'ready', running: 0 }] : [],
    });
    providersState.providers = [
      makeProvider('openai', {
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [
            {
              id: 'gpt-6',
              name: 'GPT-6',
              contextWindow: 272_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      }),
    ];
    renderAt('?tab=providers&connect=openai');
    await waitFor(() => expect((screen.getByRole('switch', { name: 'GPT-6' }) as HTMLButtonElement).disabled).toBe(!usable));
    const toggle = screen.getByRole('switch', { name: 'GPT-6' });
    fireEvent.click(toggle);
    if (usable) {
      expect(setModelVisibilitiesSpy).toHaveBeenCalledOnce();
      expect(screen.queryByText('settings.providers.models.manage.connectionRequired')).toBeNull();
    } else {
      expect(setModelVisibilitiesSpy).not.toHaveBeenCalled();
      expect(screen.getByText('settings.providers.models.manage.connectionRequired')).toBeTruthy();
    }
  });

  it('ChatGPT 系统共享登录失效时显示来源说明并打开 ChatGPT App', async () => {
    codexAuthState.state = {
      kind: 'reconnect-required',
      reason: 'token_revoked',
      credentialScope: 'system-shared',
    };
    codexAuthState.reconnectCredentialScope = 'system-shared';
    providersState.providers = [
      makeProvider('openai', {
        name: 'OpenAI',
        agents: ['codex', 'claude-code'],
        connected: false,
        models: { codex: [], 'claude-code': [] },
      }),
    ];
    renderAt('?tab=providers&connect=openai');

    const openAiListRow = await screen.findByRole('button', { name: /OpenAI/ });
    expect(openAiListRow.textContent).toContain('settings.providers.openai.reconnectRequired');
    expect((openAiListRow.lastElementChild as HTMLElement).style.backgroundColor).toBe(
      'var(--remote-status-failed)',
    );
    expect(await screen.findByText('chatgptAuthRecovery.systemSharedInvalidated')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chatgptAuthRecovery.openApp' }));

    await waitFor(() => expect(window.electronAPI.openChatGPTApp).toHaveBeenCalledOnce());
    expect(codexAuthActions.triggerLogin).not.toHaveBeenCalled();
  });

  it.each(['instance-isolated', 'unknown', undefined])('ChatGPT 非共享失效凭证通过浏览器重新登录 (%s)', async (credentialScope) => {
    codexAuthState.state = { kind: 'reconnect-required', reason: 'token_revoked', credentialScope };
    providersState.providers = [makeProvider('openai', { name: 'OpenAI', connected: false })];
    renderAt('?tab=providers&connect=openai');
    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.relogin' }));
    await waitFor(() => expect(codexAuthActions.triggerLogin).toHaveBeenCalledWith('browser'));
    expect(window.electronAPI.openChatGPTApp).not.toHaveBeenCalled();
  });

  it('ChatGPT 主动断开后仍使用本机账号连接', async () => {
    providersState.providers = [makeProvider('openai', { name: 'OpenAI', connected: false, removed: false })];
    renderAt('?tab=providers&connect=openai');
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.openai.connect' }));
    await waitFor(() => expect(codexAuthActions.triggerLogin).toHaveBeenCalledWith('local'));
  });

  it('ChatGPT 系统共享打开 App 后保留恢复入口', async () => {
    codexAuthState.state = {
      kind: 'reconnect-required',
      reason: 'token_revoked',
      credentialScope: 'system-shared',
    };
    codexAuthState.reconnectCredentialScope = 'system-shared';
    providersState.providers = [
      makeProvider('openai', {
        name: 'OpenAI',
        agents: ['codex', 'claude-code'],
        connected: false,
        models: { codex: [], 'claude-code': [] },
      }),
    ];
    renderAt('?tab=providers&connect=openai');

    fireEvent.click(await screen.findByRole('button', { name: 'chatgptAuthRecovery.openApp' }));

    await waitFor(() => expect(window.electronAPI.openChatGPTApp).toHaveBeenCalledOnce());
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'chatgptAuthRecovery.openApp' })).not.toBeNull();
  });

  it('connect=anthropic(未占行内置渠道)→ 向导 builtin 直达;参数消费后清除', async () => {
    renderAt('?tab=providers&connect=anthropic');

    await waitFor(() => expect(screen.queryByTestId('wizard-stub')).not.toBeNull());
    expect(wizardSpy).toHaveBeenCalledWith({ kind: 'builtin', providerId: 'anthropic' });
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
  });

  it('connect=<左栏占行供应商> → 直接选中,不开向导', async () => {
    providersState.providers = [
      makeProvider('anthropic', { name: 'Anthropic', connected: true }),
      makeProvider('xd', {
        name: 'Cindy AI',
        auth: { method: 'managed' } as ProviderView['auth'],
        agents: ['claude-code', 'codex'],
        models: { 'claude-code': [], codex: [] },
      }),
    ];
    renderAt('?tab=providers&connect=anthropic');

    await waitFor(() =>
      expect(screen.getByTestId('provider-detail-identity').textContent).toContain('Anthropic'),
    );
    expect(screen.queryByTestId('wizard-stub')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
  });

  it.each([true, false])(
    '内置供应商深链会定位目标模型行（默认显示：%s）',
    async (defaultEnabled) => {
      providersState.providers = [
        makeProvider('openai', {
          name: 'OpenAI',
          connected: true,
          agents: ['codex'],
          models: {
            codex: [
              {
                id: 'gpt-unknown',
                defaultEnabled,
                name: 'GPT Unknown',
                contextWindow: 0,
                efforts: [],
                defaultEffort: null,
              },
            ],
          },
        }),
      ];
      const view = renderAt('?tab=providers&connect=openai&model=gpt-unknown&agent=codex');

      await waitFor(() =>
        expect(view.container.querySelector('[data-deep-link-target="true"]')).not.toBeNull(),
      );
      expect(screen.getByText('GPT Unknown')).not.toBeNull();
      await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
    },
  );

  it('自定义供应商深链定位统一模型列表，不打开连接编辑器', async () => {
    providersState.providers = [
      makeProvider('custom-provider', {
        name: 'Custom Provider',
        source: 'user',
        connected: true,
        agents: ['codex'],
        auth: { method: 'apiKey' },
        models: {
          codex: [
            {
              id: 'custom-model',
              name: 'Custom Model',
              contextWindow: 0,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      }),
    ];
    renderAt('?tab=providers&connect=custom-provider&model=custom-model&agent=codex');

    await waitFor(() => expect(document.querySelector('[data-deep-link-target="true"]')).not.toBeNull());
    expect(customDialogSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
  });

  it('keeps enterprise models visible inside the unified detail layout without connection editing', async () => {
    const status = { state: 'ready', providers: [{ providerId: 'byok-team', state: 'ready' }] } as const;
    const retryByok = vi.fn(async () => status);
    Object.assign(window.electronAPI, {
      modelAccess: { getByokStatus: vi.fn(async () => status), retryByok },
    });
    providersState.providers = [makeProvider('byok-team', {
      name: 'Enterprise Provider', source: 'organization',
      connected: true, agents: ['codex'], auth: { method: 'managed' },
      models: { codex: [{
        id: 'byok-team/company-chat', name: 'Company Chat', contextWindow: 128000,
        efforts: [], defaultEffort: null,
      }] },
    })];
    renderAt('?tab=providers&connect=byok-team&model=byok-team%2Fcompany-chat&agent=codex');

    await screen.findByRole('switch', { name: 'Company Chat' });
    await waitFor(() => expect(document.querySelector('[data-deep-link-target="true"]')).not.toBeNull());
    expect(customDialogSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'settings.providers.models.refreshAria' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.editAria' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.byok.refresh' }));
    await waitFor(() => expect(retryByok).toHaveBeenCalledOnce());
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });

  it('connect=<目录外 id> → 视为 preset id,向导 preset entry 打开', async () => {
    renderAt('?tab=providers&connect=deepseek');

    await waitFor(() => expect(screen.queryByTestId('wizard-stub')).not.toBeNull());
    expect(wizardSpy).toHaveBeenCalledWith({ kind: 'preset', presetId: 'deepseek' });
  });

  it('目录无 xd(无账号会话)→ 左栏置顶 Cindy 登录引导行,connect=xd 落到该行,CTA 跳 /login', async () => {
    const { fireEvent } = await import('@testing-library/react');
    providersState.providers = [makeProvider('anthropic', { name: 'Anthropic' })];
    render(
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=xd']}>
        <Routes>
          <Route path="/settings" element={<ProvidersSection />} />
          <Route path="/login" element={<div data-testid="login-page" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('settings.providers.xdSignin.badge')).not.toBeNull();
    await waitFor(() =>
      expect(screen.getByText('settings.providers.xdSignin.desc')).not.toBeNull(),
    );
    expect(screen.queryByTestId('wizard-stub')).toBeNull();

    fireEvent.click(screen.getByText('settings.providers.xdSignin.cta'));
    await waitFor(() => expect(screen.getByTestId('login-page')).not.toBeNull());
  });

  it('wizard=1 → 向导目录第一步(无 entry);参数清除', async () => {
    renderAt('?tab=providers&wizard=1');

    await waitFor(() => expect(screen.queryByTestId('wizard-stub')).not.toBeNull());
    expect(wizardSpy).toHaveBeenCalledWith(undefined);
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
  });

  it('统一模型开关跨 agent 一次提交，失败时提示用户', async () => {
    providersState.providers = [
      makeProvider('dual', {
        name: 'Dual',
        connected: true,
        agents: ['claude-code', 'codex'],
        models: {
          'claude-code': [
            {
              id: 'shared',
              name: 'Shared',
              contextWindow: 200_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
          codex: [
            {
              id: 'shared',
              name: 'Shared',
              contextWindow: 272_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      }),
    ];
    setModelVisibilitiesSpy.mockReturnValueOnce(false);
    renderAt('?tab=providers');

    fireEvent.click(await screen.findByRole('switch', { name: 'Shared' }));

    expect(setModelVisibilitiesSpy).toHaveBeenCalledOnce();
    expect(setModelVisibilitiesSpy).toHaveBeenCalledWith(
      'dual',
      [
        { agent: 'claude-code', modelId: 'shared' },
        { agent: 'codex', modelId: 'shared' },
      ],
      false,
    );
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('settings.providers.models.visibilityWriteFailed'));
  });

  it('authorization-code 自定义供应商登录期间卸载时取消本视图拥有的授权', async () => {
    const providerOAuthLogin = vi.fn<
      (providerId: string, options?: { ownerId?: string }) => Promise<{ ok: boolean }>
    >(() => new Promise(() => undefined));
    const providerOAuthCancel = vi.fn(async () => ({ ok: true }));
    const onProviderOAuthProgress = vi.fn(() => () => undefined);
    providersState.providers = [
      makeProvider('custom-oauth', {
        name: 'Custom OAuth',
        source: 'user',
        auth: {
          method: 'oauth',
          oauth: {
            authorizeUrl: 'https://auth.example.test/authorize',
            tokenUrl: 'https://auth.example.test/token',
            clientId: 'custom-client',
            scopes: 'openid',
          },
        },
      }),
    ];
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      providerGroup: {
        command: vi.fn(async ({ action }: { action: string }) => action === 'account-detail' ? { accounts: [] } : {}),
        onChanged: vi.fn(() => () => undefined),
      },
      maker: {
        listProviders: vi.fn(async () => ({ providers: providersState.providers, providerOrder: providersState.order, dataOwnerId: 'owner', ownerGeneration: 1 })),
      setProviderPresentation: vi.fn(async () => ({ ok: true })),
      auth: { logout: codexAuthActions.logout },
      scanLocalCli: vi.fn(async () => ({ detections: [] })),
        requestProviderModelsAutoRefresh: vi.fn(async () => ({ ok: true })),
        providerOAuthLogin,
        providerOAuthCancel,
        onProviderOAuthProgress,
        setProviderOrder: vi.fn(async () => ({ ok: true })),
      },
    };

    const view = renderAt('?tab=providers');
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.button.authorize' }),
    );
    await waitFor(() =>
      expect(providerOAuthLogin).toHaveBeenCalledWith(
        'custom-oauth',
        expect.objectContaining({ ownerId: expect.any(String) }),
      ),
    );
    const ownerId = providerOAuthLogin.mock.calls[0]?.[1]?.ownerId;
    expect(onProviderOAuthProgress).not.toHaveBeenCalled();

    view.unmount();
    expect(providerOAuthCancel).toHaveBeenCalledOnce();
    expect(providerOAuthCancel).toHaveBeenCalledWith('custom-oauth', {
      releaseOwner: true,
      ownerId,
    });
  });
});

describe('ProvidersSection — 允许被远程调用与供应商组', () => {
  afterEach(() => localProviderGroupsTesting.reset());

  it('separates outgoing shares, preserves selection and reorders within the shared section', async () => {
    resetProviderShareStoreForTests();
    let changed!: () => void;
    let sharedIds = ['shared-a', 'shared-b'];
    Object.assign(window.electronAPI, {
      providerShare: {
        command: vi.fn(async (cmd: { action: string }) => {
          if (cmd.action === 'received') return [];
          if (cmd.action === 'shared-provider-ids') return { ready: true, providerIds: sharedIds };
          throw new Error(`unexpected ${cmd.action}`);
        }),
        onReceivedChanged: () => () => undefined,
        onOwnedChanged: (listener: () => void) => { changed = listener; return () => undefined; },
      },
    });
    providersState.providers = [
      makeProvider('shared-a', { name: 'Shared A', connected: true }),
      makeProvider('ordinary', { name: 'Ordinary', connected: true }),
      makeProvider('shared-b', { name: 'Shared B', connected: true }),
    ];
    providersState.order = ['shared-a', 'ordinary', 'shared-b'];
    renderAt('?tab=providers&connect=shared-a');
    const group = await screen.findByRole('group', { name: 'providerShare.owned.title' });
    const rowIds = () => [...group.querySelectorAll('[data-sortable-id]')].map(row => row.getAttribute('data-sortable-id'));
    expect(rowIds()).toEqual(['shared-a', 'shared-b']);
    expect(within(group).queryByRole('button', { name: /Ordinary/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Shared A/ })).toHaveLength(1);
    expect(within(group).getByRole('button', { name: /Shared A/ }).getAttribute('aria-current')).toBe('true');

    fireEvent.keyDown(within(group).getAllByRole('button', { name: 'settings.providers.order.handle' })[0], { key: 'ArrowDown' });
    await waitFor(() => expect(rowIds()).toEqual(['shared-b', 'shared-a']));
    expect(window.electronAPI.maker.setProviderOrder).toHaveBeenLastCalledWith(undefined, 1, ['shared-b', 'ordinary', 'shared-a']);
    fireEvent.click(within(group).getByRole('button', { name: /Shared B/ }));
    expect(screen.getByTestId('provider-detail-identity').textContent).toContain('Shared B');

    sharedIds = [];
    await act(async () => changed());
    expect(screen.queryByTestId('provider-share-owned')).toBeNull();
    expect(screen.getByRole('button', { name: /Shared B/ }).getAttribute('aria-current')).toBe('true');
    resetProviderShareStoreForTests();
  });

  it('opens sharing from the loaded provider group row and returns to both provider scroll positions', async () => {
    localProviderGroupsTesting.reset();
    let answer!: (groups: Record<string, unknown>) => void;
    const list = new Promise<Record<string, unknown>>((resolve) => {
      answer = resolve;
    });
    const command = vi.fn((cmd: { action: string }) =>
      cmd.action === 'list' ? list : Promise.reject(new Error(`unexpected ${cmd.action}`)),
    );
    Object.assign(window.electronAPI, {
      deviceLink: {
        getState: vi.fn(async () => ({ remoteControlEnabled: true })),
        listDevices: vi.fn(async () => ({ devices: [] })),
        onPresenceChanged: () => () => undefined,
        onControlTargetChanged: () => () => undefined,
        onStatusChanged: () => () => undefined,
      },
      providerShare: {
        command: vi.fn(async () => { throw new Error('offline'); }),
        onReceivedChanged: () => () => undefined,
        onOwnedChanged: () => () => undefined,
      },
      providerGroup: { command, onChanged: () => () => undefined },
    });
    providersState.providers = [
      makeProvider('anthropic', {
        name: 'Anthropic', connected: true, remoteInvocationEnabled: true,
        models: { 'claude-code': [{ id: 'chat', name: 'Chat fixture', contextWindow: 128_000, efforts: [], defaultEffort: null }] },
        imageModels: [{ id: 'image', name: 'Image fixture' }],
      }),
    ];
    const page = (activation: number) => (
      <MemoryRouter initialEntries={['/settings?tab=providers&connect=anthropic']}>
        <SettingsSearchNavigationContext.Provider value={{ entry: activation ? providersSettings.sharing : null, activation }}>
          <SettingsEscapeHarness><ProvidersSection /></SettingsEscapeHarness>
        </SettingsSearchNavigationContext.Provider>
      </MemoryRouter>
    );
    const view = render(page(0));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'list', includeKeyChecks: true }));
    await waitFor(() => expect(window.electronAPI.deviceLink.getState).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByTestId('provider-remote-access')).toBeNull();

    await act(async () => {
      answer({
        anthropic: {
          strategy: 'expiring',
          autoSwitch: true,
          members: [
            { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
            { key: 'device:mini:anthropic', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic', limit: 4, weight: 1, paused: false },
          ],
        },
      });
      await list;
    });
    const row = await screen.findByTestId('provider-remote-access');
    expect(within(row).getByTestId('provider-share-entry').textContent).toBe('settings.providers.remote.groupBadge');
    expect(within(row).getByText('settings.providers.detail.remoteAccess.descriptionGroup')).toBeTruthy();
    expect(within(row).getByRole('switch', { name: 'settings.providers.detail.remoteAccess.ariaLabel' })).toBeTruthy();
    expect(screen.queryByTestId('provider-group-row')).toBeNull();
    expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'get' }));

    const imageFilter = () => screen.getByRole('radio', { name: 'newChat.modelSelector.category.image' });
    fireEvent.click(imageFilter());
    screen.getByTestId('provider-list-scroll').scrollTop = 75;
    screen.getByTestId('provider-detail-scroll').scrollTop = 246;
    fireEvent.click(within(row).getByTestId('provider-share-entry'));
    const sharing = await screen.findByTestId('share-manage-stub');
    expect(sharing.scrollTop).toBe(0);
    fireEvent.click(within(sharing).getByRole('button', { name: 'back to providers' }));
    expect(imageFilter().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('provider-list-scroll').scrollTop).toBe(75);
    expect(screen.getByTestId('provider-detail-scroll').scrollTop).toBe(246);

    fireEvent.click(within(row).getByTestId('provider-share-entry'));
    await screen.findByTestId('share-manage-stub');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('share-manage-stub')).toBeNull();
    expect(screen.getByTestId('provider-list-scroll').scrollTop).toBe(75);
    expect(screen.getByTestId('provider-detail-scroll').scrollTop).toBe(246);

    fireEvent.click(within(row).getByTestId('provider-share-entry'));
    await screen.findByTestId('share-manage-stub');
    view.rerender(page(1));
    await waitFor(() => expect(screen.queryByTestId('share-manage-stub')).toBeNull());
  });
});

describe('ProvidersSection — 分享来的供应商深链', () => {
  const share: ProviderShareReceived = {
    shareId: 'share-1',
    memberId: 'mem-1',
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: 'host-1',
    deviceName: "Magi's Mac Mini",
    owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
    status: 'paused',
    hostOnline: true,
    hostCapable: true,
  };

  function stubReceived(received: ProviderShareReceived[]) {
    resetProviderShareStoreForTests();
    let push: ((list: ProviderShareReceived[]) => void) | null = null;
    const command = vi.fn(async (cmd: { action: string }) => {
      if (cmd.action === 'received') return received;
      throw new Error(`unexpected ${cmd.action}`);
    });
    Object.assign(window.electronAPI, {
      providerShare: {
        command,
        onReceivedChanged: (listener: (list: ProviderShareReceived[]) => void) => {
          push = listener;
          return () => undefined;
        },
      },
    });
    return (list: ProviderShareReceived[]) => act(() => push?.(list));
  }

  afterEach(() => resetProviderShareStoreForTests());

  it.each(['local', 'shared'] as const)('keeps a newer %s provider selection after wizard refresh', async target => {
    stubReceived([{ ...share, providerLabel: 'Shared fixture' }]);
    providersState.providers = [
      makeProvider('anthropic', { name: 'Anthropic', connected: true }),
      makeProvider('added-endpoint', { name: 'Created endpoint', connected: true }),
    ];
    renderAt('?tab=providers&wizard=1');
    await screen.findByTestId('wizard-stub');
    let release!: () => void;
    providerRefetch.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    let completion!: Promise<void>;
    act(() => { completion = wizardPropsSpy.mock.lastCall![0].onDone('added-endpoint'); });
    fireEvent.click(await screen.findByRole('button', { name: target === 'local' ? /^Anthropic/ : /Shared fixture/ }));
    if (target === 'local') expect(screen.getByTestId('provider-detail-identity').textContent).toContain('Anthropic');
    else await screen.findByTestId('provider-share-received-detail');
    await act(async () => { release(); await completion; });
    if (target === 'local') expect(screen.getByTestId('provider-detail-identity').textContent).toContain('Anthropic');
    else expect(screen.getByTestId('provider-share-received-detail')).toBeTruthy();
  });

  it('receivedShare=<shareId> → 选中那条分享来的供应商；参数消费后清除', async () => {
    stubReceived([share]);
    taskState.useAttribution = true;
    taskState.rows = [{ session: { id: 'received-task', title: 'Received task', agentKind: 'codex',
      agentDeviceId: 'share:share-1', providerId: share.providerId, model: 'default', status: 'active',
      workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z' } as import('@/lib/ccAgent.types').Session,
      agentKind: 'codex', status: 'running', activityAt: '2026-12-04T00:00:00Z', currentModel: { modelName: 'Default' }, filterModel: { modelName: 'Default' } }];
    renderAt('?tab=providers&receivedShare=share-1');

    const detail = await screen.findByTestId('provider-share-received-detail');
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
    fireEvent.click(within(detail).getByRole('button', { name: 'settings.providers.tasksInUse.tipRunning' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Received task')).toBeTruthy();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('counts a grouped share’s tasks on its own detail while it is selected', async () => {
    localProviderGroupsTesting.reset();
    stubReceived([share]);
    const groupCommand = vi.fn(async ({ action }: { action: string }) => action === 'list' ? { anthropic: {
      strategy: 'expiring', autoSwitch: true, members: [
        { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
        { key: 'share:share-1:anthropic', kind: 'share', agentDeviceId: 'share:share-1', providerId: 'anthropic', limit: 4, weight: 1, paused: false },
      ],
    } } : action === 'account-detail' ? { accounts: [] } : {});
    window.electronAPI.providerGroup.command = groupCommand as unknown as typeof window.electronAPI.providerGroup.command;
    taskState.useAttribution = true;
    taskState.rows = [{ session: { id: 'grouped-share-task', title: 'Grouped share task', agentKind: 'codex',
      agentDeviceId: 'share:share-1', providerId: share.providerId, model: 'default', status: 'active',
      workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z' } as import('@/lib/ccAgent.types').Session,
      agentKind: 'codex', status: 'running', activityAt: '2026-12-04T00:00:00Z', currentModel: { modelName: 'Default' }, filterModel: { modelName: 'Default' } }];
    try {
      renderAt('?tab=providers&receivedShare=share-1');
      const detail = await screen.findByTestId('provider-share-received-detail');
      await waitFor(() => expect(groupCommand).toHaveBeenCalledWith({ action: 'list', includeKeyChecks: true }));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      fireEvent.click(await within(detail).findByRole('button', { name: 'settings.providers.tasksInUse.tipRunning' }));
      expect(within(await screen.findByRole('dialog')).getByText('Grouped share task')).toBeTruthy();
    } finally {
      localProviderGroupsTesting.reset();
    }
  });

  it('这条分享已不在列表里 → 只停在供应商页，参数同样清除', async () => {
    stubReceived([{ ...share, shareId: 'share-other' }]);
    renderAt('?tab=providers&receivedShare=share-gone');

    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
    expect(screen.queryByTestId('provider-share-received-detail')).toBeNull();
  });

  it('名单暂时为空(断线、换账号) → 保留参数，名单回来后再选中', async () => {
    const push = stubReceived([]);
    renderAt('?tab=providers&receivedShare=share-1');

    await waitFor(() => expect(window.electronAPI.providerShare.command).toHaveBeenCalledWith({ action: 'received' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByTestId('search').textContent).toBe('?tab=providers&receivedShare=share-1');
    expect(screen.queryByTestId('provider-share-received-detail')).toBeNull();

    push([share]);
    await screen.findByTestId('provider-share-received-detail');
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
  });

  it('名单暂时为空期间用户改选了别的供应商 → 放弃跳转，名单回来后不切走右栏', async () => {
    providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
    const push = stubReceived([]);
    renderAt('?tab=providers&receivedShare=share-1');

    await waitFor(() => expect(window.electronAPI.providerShare.command).toHaveBeenCalledWith({ action: 'received' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    fireEvent.click(await screen.findByRole('button', { name: /^Anthropic/ }));
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));

    push([share]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByTestId('provider-share-received-detail')).toBeNull();
    expect(screen.getByTestId('provider-detail-identity').textContent).toContain('Anthropic');
  });
});


it('routes a custom-name search through the existing wizard and resumes its draft on cancel', async () => {
  renderAt('?tab=providers&wizard=1');
  await screen.findByTestId('wizard-stub');
  act(() => wizardPropsSpy.mock.lastCall![0].onOpenCustomForm());
  await screen.findByTestId('custom-provider-dialog-stub');
  expect(customDialogSpy.mock.lastCall![0].suspended).toBe(false);
  act(() => customDialogSpy.mock.lastCall![0].onSelectProvider({ kind: 'preset', presetId: 'deepseek' }));
  expect(wizardSpy).toHaveBeenLastCalledWith({ kind: 'preset', presetId: 'deepseek' });
  expect(customDialogSpy.mock.lastCall![0].suspended).toBe(true);
  act(() => wizardPropsSpy.mock.lastCall![0].onClose());
  expect(screen.queryByTestId('wizard-stub')).toBeNull();
  expect(customDialogSpy.mock.lastCall![0].suspended).toBe(false);
});

it('mounts a fresh wizard from add while the completed wizard refreshes', async () => {
  providersState.providers.push(makeProvider('openai', { name: 'OpenAI' }));
  renderAt('?tab=providers&wizard=1');
  const completedWizard = await screen.findByTestId('wizard-stub');
  let release!: () => void;
  providerRefetch.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  let completion!: Promise<void>;
  act(() => { completion = wizardPropsSpy.mock.lastCall![0].onDone(); });
  expect(screen.queryByTestId('wizard-stub')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.addProvider' }));
  const reopenedWizard = screen.getByTestId('wizard-stub');
  expect(reopenedWizard).not.toBe(completedWizard);
  expect(wizardSpy).toHaveBeenLastCalledWith(undefined);
  await act(async () => { release(); await completion; });
  expect(screen.getByTestId('wizard-stub')).toBe(reopenedWizard);
});

it('keeps a newly opened edit draft when the completed search wizard refresh settles', async () => {
  providersState.providers = [makeProvider('existing-endpoint', {
    name: 'Existing endpoint', source: 'user', connected: false, auth: { method: 'apiKey' },
    models: { 'claude-code': [{ id: 'fixture-model', name: 'Fixture', contextWindow: 100, efforts: [], defaultEffort: null }] },
  })];
  renderAt('?tab=providers&connect=existing-endpoint');
  await screen.findByRole('button', { name: 'settings.providers.custom.editAria' });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.addProvider' }));
  await screen.findByTestId('wizard-stub');
  act(() => wizardPropsSpy.mock.lastCall![0].onOpenCustomForm());
  act(() => customDialogSpy.mock.lastCall![0].onSelectProvider({ kind: 'preset', presetId: 'deepseek' }));
  let release!: () => void;
  providerRefetch.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  let completion!: Promise<void>;
  act(() => { completion = wizardPropsSpy.mock.lastCall![0].onDone('added-endpoint'); });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.editAria' }));
  const input = screen.getByRole('textbox', { name: 'edit connection draft' });
  fireEvent.change(input, { target: { value: 'Unsaved edit' } });
  await act(async () => { release(); await completion; });
  expect(screen.getByRole('textbox', { name: 'edit connection draft' })).toBe(input);
  expect((input as HTMLInputElement).value).toBe('Unsaved edit');
  expect(customDialogSpy.mock.lastCall![0].initial.id).toBe('existing-endpoint');
});

it.each(['connection-failed', 'target-unavailable'] as const)(
  'resumes the search draft with the correct toast policy for %s', async reason => {
    renderAt('?tab=providers&wizard=1');
    await screen.findByTestId('wizard-stub');
    act(() => wizardPropsSpy.mock.lastCall![0].onOpenCustomForm());
    const input = screen.getByRole('textbox', { name: 'custom connection draft' });
    fireEvent.change(input, { target: { value: 'My unsaved endpoint' } });
    act(() => customDialogSpy.mock.lastCall![0].onSelectProvider({ kind: 'ollama' }));
    expect(customDialogSpy.mock.lastCall![0].suspended).toBe(true);
    toastError.mockClear();
    act(() => wizardPropsSpy.mock.lastCall![0].onEntryUnavailable(reason));
    expect(screen.queryByTestId('wizard-stub')).toBeNull();
    expect(customDialogSpy.mock.lastCall![0].suspended).toBe(false);
    expect(screen.getByRole('textbox', { name: 'custom connection draft' })).toBe(input);
    expect((input as HTMLInputElement).value).toBe('My unsaved endpoint');
    if (reason === 'connection-failed') expect(toastError).not.toHaveBeenCalled();
    else expect(toastError).toHaveBeenCalledExactlyOnceWith('settings.providers.custom.nameSearchUnavailable');
  },
);

it('lists providers that plugins offer beside the ordinary ones and falls back when the plugin is turned off', async () => {
  providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
  const engine = (key: string, name: string, extra: Record<string, unknown> = {}) => ({
    key, providerId: `acp-plugin:${key}`, ghostId: key.split(':')[0], harnessId: key.split(':')[1], name,
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'Model One' }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: false, shareSupported: true }, ...extra,
  });
  const dsh = engine('dsh-plugin:dsh', 'DeepSeek Harness');
  const hidden = engine('agy-plugin:agy', 'Antigravity', { hidden: true });
  const suspended = engine('zcode-plugin:zcode', 'ZCode', {
    suspended: true, availability: { state: 'unavailable', reason: 'suspended' },
  });
  let push!: (engines: unknown[]) => void;
  Object.assign((window.electronAPI as unknown as { maker: Record<string, unknown> }).maker, {
    listPluginEngines: vi.fn(async () => [dsh, hidden, suspended]),
    onPluginEnginesChanged: vi.fn((listener: (engines: unknown[]) => void) => { push = listener; return () => undefined; }),
    refreshPluginEngines: vi.fn(async () => undefined),
    setPluginEnginePrefs: vi.fn(async () => null),
  });
  const engineRows = () => screen.queryAllByTestId('plugin-engine-provider-row').map((row) => row.getAttribute('data-plugin-engine'));
  const railGroup = (group: string) => document.querySelector<HTMLElement>(`[data-provider-rail-group="${group}"]`);
  try {
    renderAt('?tab=providers');
    await waitFor(() => expect(engineRows()).toEqual(['dsh-plugin:dsh']));
    expect(railGroup('hidden')?.textContent).toContain('1');
    expect(railGroup('suspended')?.textContent).toContain('1');
    const anthropicCurrent = () => screen.getByRole('button', { name: 'Anthropic' }).getAttribute('aria-current');
    expect(anthropicCurrent()).toBe('true');
    expect(screen.queryByTestId('plugin-engine-provider-detail')).toBeNull();

    taskState.useAttribution = true;
    taskState.rows = [{
      session: { id: 'plugin-task', title: 'Plugin task', agentKind: 'acp', providerId: dsh.providerId,
        model: 'default', status: 'active', workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z' } as unknown as import('@/lib/ccAgent.types').Session,
      agentKind: 'acp', status: 'running', activityAt: '2026-12-04T00:00:00Z', currentModel: { modelName: 'Default' }, filterModel: { modelName: 'Default' },
    }];
    fireEvent.click(screen.getByTestId('plugin-engine-provider-row'));
    expect(within(screen.getByTestId('plugin-engine-provider-detail')).getByText('DeepSeek Harness')).toBeTruthy();
    fireEvent.click(within(screen.getByTestId('plugin-engine-provider-detail')).getByRole('button', { name: 'settings.providers.tasksInUse.tipRunning' }));
    const taskDialog = await screen.findByRole('dialog');
    expect(within(taskDialog).getByText('Plugin task')).toBeTruthy();
    fireEvent.keyDown(taskDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(anthropicCurrent()).toBe('false');
    expect(within(screen.getByTestId('plugin-engine-provider-detail')).getByTestId('provider-detail-identity').textContent).toContain('DeepSeek Harness');

    fireEvent.click(await within(await screen.findByTestId('plugin-engine-remote-access')).findByTestId('provider-share-entry'));
    const sharePage = screen.getByTestId('share-manage-stub');
    expect(sharePage.getAttribute('data-provider')).toBe('acp-plugin:dsh-plugin:dsh');
    expect(within(sharePage).getByText('DeepSeek Harness')).toBeTruthy();
    expect(isInaccessible(screen.getByTestId('plugin-engine-provider-detail'))).toBe(true);
    fireEvent.click(within(sharePage).getByRole('button', { name: 'back to providers' }));
    expect(screen.queryByTestId('share-manage-stub')).toBeNull();
    expect(isInaccessible(within(screen.getByTestId('plugin-engine-provider-detail')).getByText('DeepSeek Harness'))).toBe(false);
    expect(screen.getByTestId('plugin-engine-provider-row').getAttribute('aria-current')).toBe('true');

    act(() => push([{ ...dsh, hidden: true }, hidden, suspended]));
    expect(within(railGroup('hidden')!).getAllByTestId('plugin-engine-provider-row').map((row) => row.getAttribute('data-plugin-engine')))
      .toEqual(['dsh-plugin:dsh', 'agy-plugin:agy']);
    expect(screen.getByTestId('plugin-engine-hidden')).toBeTruthy();

    act(() => push([hidden, suspended]));
    expect(screen.queryByTestId('plugin-engine-provider-detail')).toBeNull();
    expect(screen.getByTestId('provider-detail-identity')).toBeTruthy();
    expect(anthropicCurrent()).toBe('true');

    act(() => push([]));
    expect(engineRows()).toEqual([]);
    expect(railGroup('hidden')).toBeNull();
    expect(railGroup('suspended')).toBeNull();
  } finally {
    cleanup();
    resetPluginEnginesStoreForTests();
  }
});

it('lists a shared plugin provider under my shared providers instead of the ordinary or hidden list', async () => {
  resetProviderShareStoreForTests();
  providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
  const agy = {
    key: 'agy-plugin:agy', providerId: 'acp-plugin:agy-plugin:agy', ghostId: 'agy-plugin', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'Model One' }], hidden: true,
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  let sharedIds = [agy.providerId];
  let changed!: () => void;
  Object.assign(window.electronAPI, {
    providerShare: {
      command: vi.fn(async (cmd: { action: string }) => {
        if (cmd.action === 'received') return [];
        if (cmd.action === 'shared-provider-ids') return { ready: true, providerIds: sharedIds };
        throw new Error(`unexpected ${cmd.action}`);
      }),
      onReceivedChanged: () => () => undefined,
      onOwnedChanged: (listener: () => void) => { changed = listener; return () => undefined; },
    },
  });
  Object.assign((window.electronAPI as unknown as { maker: Record<string, unknown> }).maker, {
    listPluginEngines: vi.fn(async () => [agy]),
    onPluginEnginesChanged: vi.fn(() => () => undefined),
    refreshPluginEngines: vi.fn(async () => undefined),
    setPluginEnginePrefs: vi.fn(async () => null),
  });
  const rowsIn = (scope: HTMLElement | null) => scope
    ? [...scope.querySelectorAll('[data-testid="plugin-engine-provider-row"]')].map((row) => row.getAttribute('data-plugin-engine'))
    : [];
  try {
    renderAt('?tab=providers');
    const owned = await screen.findByTestId('provider-share-owned');
    await waitFor(() => expect(rowsIn(owned)).toEqual(['agy-plugin:agy']));
    expect(screen.getAllByTestId('plugin-engine-provider-row')).toHaveLength(1);
    expect(document.querySelector('[data-provider-rail-group="hidden"]')).toBeNull();

    sharedIds = [];
    await act(async () => changed());
    expect(screen.queryByTestId('provider-share-owned')).toBeNull();
    expect(screen.queryAllByTestId('plugin-engine-provider-row')).toHaveLength(0);
    expect(document.querySelector('[data-provider-rail-group="hidden"]')?.textContent).toContain('1');
  } finally {
    cleanup();
    resetPluginEnginesStoreForTests();
    resetProviderShareStoreForTests();
  }
});

it('lists my other computer’s shared plugin provider under my shared providers and opens its remote share management', async () => {
  resetProviderShareStoreForTests();
  resetPluginEnginesStoreForTests();
  providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
  controllableDevices.value = [{ deviceId: 'mac-b', name: 'XDMacS', platform: 'darwin' }];
  const agy = {
    key: 'agy-plugin:agy', providerId: 'acp-plugin:agy-plugin:agy', ghostId: 'agy-plugin', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'Model One' }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  let remoteSharedIds = [agy.providerId];
  const remoteManageCalls: unknown[] = [];
  Object.assign(window.electronAPI, {
    deviceLink: {
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'maker:list-plugin-engines') return [agy];
        throw new Error(`offline ${channel}`);
      }),
      onPresenceChanged: () => () => undefined,
      onControlTargetChanged: () => () => undefined,
      onStatusChanged: () => () => undefined,
      onRemotePush: () => () => undefined,
    },
    providerShare: {
      command: vi.fn(async (cmd: { action: string }) => {
        if (cmd.action === 'received') return [];
        if (cmd.action === 'shared-provider-ids') return { ready: true, providerIds: [] };
        throw new Error(`unexpected ${cmd.action}`);
      }),
      onReceivedChanged: () => () => undefined,
      onOwnedChanged: () => () => undefined,
    },
    providerGroup: {
      command: vi.fn(async (cmd: { action: string; deviceId?: string; request?: { command?: { action: string } } }) => {
        if (cmd.action === 'remote-manage' && cmd.deviceId === 'mac-b') {
          remoteManageCalls.push(cmd);
          if (cmd.request?.command?.action === 'shared-provider-ids') {
            return { ready: true, providerIds: remoteSharedIds };
          }
        }
        return {};
      }),
      onChanged: vi.fn(() => () => undefined),
    },
  });
  Object.assign((window.electronAPI as unknown as { maker: Record<string, unknown> }).maker, {
    listPluginEngines: vi.fn(async () => []),
    onPluginEnginesChanged: vi.fn(() => () => undefined),
    refreshPluginEngines: vi.fn(async () => undefined),
  });
  const rows = () => screen.queryAllByTestId('own-remote-plugin-engine-row');
  try {
    renderAt('?tab=providers');
    const owned = await screen.findByTestId('provider-share-owned');
    await waitFor(() => expect(within(owned).queryAllByTestId('own-remote-plugin-engine-row')
      .map(row => row.getAttribute('data-listed-source'))).toEqual([`mac-b:${agy.providerId}`]));
    expect(rows()).toHaveLength(1);

    taskState.useAttribution = true;
    taskState.rows = [{ session: { id: 'own-shared-task', title: 'Own shared plugin task', agentKind: 'acp',
      agentDeviceId: 'mac-b', providerId: agy.providerId, model: 'm1', status: 'active',
      workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z' } as unknown as import('@/lib/ccAgent.types').Session,
      agentKind: 'acp', status: 'running', activityAt: '2026-12-04T00:00:00Z', currentModel: { modelName: 'm1' }, filterModel: { modelName: 'm1' } }];
    fireEvent.click(within(owned).getByTestId('own-remote-plugin-engine-row'));
    const detail = await screen.findByTestId('own-remote-plugin-engine-detail');
    expect(within(detail).getByText('XDMacS')).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: 'settings.providers.tasksInUse.tipRunning' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Own shared plugin task')).toBeTruthy();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(within(detail).getByTestId('provider-share-entry'));

    const sharePage = await screen.findByTestId('share-manage-stub');
    expect(sharePage.getAttribute('data-provider')).toBe(agy.providerId);
    expect(sharePage.getAttribute('data-device')).toBe('mac-b');
    expect(sharePage.getAttribute('data-device-name')).toBe('XDMacS');
    expect(within(sharePage).getByText('Google Gemini')).toBeTruthy();
    expect(remoteManageCalls).toContainEqual(expect.objectContaining({
      action: 'remote-manage',
      deviceId: 'mac-b',
      request: expect.objectContaining({ action: 'manage-share', command: { action: 'shared-provider-ids' } }),
    }));
    fireEvent.click(within(sharePage).getByRole('button', { name: 'back to providers' }));
    expect(screen.queryByTestId('share-manage-stub')).toBeNull();
    expect(await screen.findByTestId('own-remote-plugin-engine-detail')).toBeTruthy();

    remoteSharedIds = [];
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(screen.queryByTestId('provider-share-owned')).toBeNull());
    expect(rows().map(row => row.getAttribute('data-listed-source'))).toEqual([`mac-b:${agy.providerId}`]);
  } finally {
    cleanup();
    controllableDevices.value = [];
    resetPluginEnginesStoreForTests();
    resetProviderShareStoreForTests();
  }
});

describe('ProvidersSection — pluginEngine=<key>', () => {
  const engine = (key: string, name: string) => ({
    key, providerId: `acp-plugin:${key}`, ghostId: key.split(':')[0], harnessId: key.split(':')[1], name,
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'Model One' }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: false, shareSupported: true },
  });
  const agy = engine('agy-plugin:agy', 'Antigravity');
  const dsh = engine('dsh-plugin:dsh', 'DeepSeek Harness');
  const serveEngines = (list: () => Promise<unknown[]>) => {
    Object.assign((window.electronAPI as unknown as { maker: Record<string, unknown> }).maker, {
      listPluginEngines: vi.fn(list),
      onPluginEnginesChanged: vi.fn(() => () => undefined),
      refreshPluginEngines: vi.fn(async () => undefined),
      setPluginEnginePrefs: vi.fn(async () => null),
    });
  };
  const anthropicCurrent = () => screen.getByRole('button', { name: 'Anthropic' }).getAttribute('aria-current');
  const openedEngine = () => screen.queryByTestId('plugin-engine-provider-detail');

  it.each([
    ['opens the named plugin provider', 'agy-plugin:agy', [agy], 'Antigravity'],
    ['only stays on the page for a key that is not listed', 'gone-plugin:gone', [agy], null],
    ['only stays on the page when no plugin offers an engine', 'agy-plugin:agy', [], null],
  ])('%s once the engine list has been read', async (_name, key, list, opened) => {
    providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
    let deliver!: (engines: unknown[]) => void;
    serveEngines(() => new Promise((resolve) => { deliver = resolve; }));
    try {
      renderAt(`?tab=providers&pluginEngine=${encodeURIComponent(key)}`);
      await waitFor(() => expect(anthropicCurrent()).toBe('true'));
      expect(screen.getByTestId('search').textContent).toContain('pluginEngine=');
      await act(async () => deliver(list));
      await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
      if (opened) {
        expect(within(openedEngine()!).getByText(opened)).toBeTruthy();
        expect(anthropicCurrent()).toBe('false');
      } else {
        expect(openedEngine()).toBeNull();
        expect(anthropicCurrent()).toBe('true');
      }
    } finally {
      cleanup();
      resetPluginEnginesStoreForTests();
    }
  });

  it('waits for the current list when the one kept from an earlier visit does not have the engine yet', async () => {
    providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
    try {
      serveEngines(async () => [dsh]);
      renderAt('?tab=providers');
      await waitFor(() => expect(screen.getAllByTestId('plugin-engine-provider-row')).toHaveLength(1));
      cleanup();

      let deliver!: (engines: unknown[]) => void;
      serveEngines(() => new Promise((resolve) => { deliver = resolve; }));
      renderAt('?tab=providers&pluginEngine=agy-plugin%3Aagy');
      await waitFor(() => expect(screen.getAllByTestId('plugin-engine-provider-row')).toHaveLength(1));
      expect(screen.getByTestId('search').textContent).toContain('pluginEngine=');
      expect(openedEngine()).toBeNull();
      await act(async () => deliver([dsh, agy]));
      await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
      expect(within(openedEngine()!).getByText('Antigravity')).toBeTruthy();
    } finally {
      cleanup();
      resetPluginEnginesStoreForTests();
    }
  });

  it('excludes pure host-routed harnesses (even when unavailable) while keeping Antigravity accounts and standalone engines', async () => {
    providersState.providers = [makeProvider('anthropic', { name: 'Anthropic', connected: true })];
    const grokUnavailable = {
      key: 'grok-acp:grok',
      providerId: 'acp-plugin:grok-acp:grok',
      ghostId: 'grok-acp',
      harnessId: 'grok',
      name: 'Grok Harness',
      availability: { state: 'unavailable', reason: 'not-installed', message: 'Grok CLI not installed' },
      models: [],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
      defaultPermissionMode: 'ask',
      hostModelRoutingDeclared: true,
    };
    const grokReady = {
      ...grokUnavailable,
      key: 'grok-acp:grok-ready',
      providerId: 'acp-plugin:grok-acp:grok-ready',
      harnessId: 'grok-ready',
      name: 'Grok Ready',
      availability: { state: 'available' },
      hostModelRouting: { protocols: ['openai-responses'] },
    };
    const agyWithAccounts = {
      ...agy,
      accounts: { methods: [{ id: 'google', label: 'Google', kind: 'browser' }] },
    };
    try {
      serveEngines(async () => [agyWithAccounts, grokUnavailable, grokReady]);
      renderAt('?tab=providers&pluginEngine=grok-acp%3Agrok');
      await waitFor(() => expect(screen.getByTestId('search').textContent).toBe('?tab=providers'));
      const rows = screen.getAllByTestId('plugin-engine-provider-row');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.getAttribute('data-plugin-engine')).toBe('agy-plugin:agy');
      expect(screen.queryByText('Grok Harness')).toBeNull();
      expect(screen.queryByText('Grok Ready')).toBeNull();
      expect(openedEngine()).toBeNull();
      expect(anthropicCurrent()).toBe('true');
    } finally {
      cleanup();
      resetPluginEnginesStoreForTests();
    }
  });
});

describe('opening the providers page on Smart routing', () => {
  const ROUTE = { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true, sources: [{ providerId: 'anthropic' }] };
  beforeEach(() => {
    Object.assign(window.electronAPI, { modelGroups: { decisions: vi.fn(async () => []) } });
    Object.assign(window.electronAPI.maker, {
      subagentModelSettingsGet: vi.fn(async () => ({
        ...SUBAGENT_MODEL_SETTINGS_DEFAULTS,
        defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS,
        isCustomized: false,
        customizedKeys: [],
      })),
      auxiliaryModelSettingsGet: vi.fn(async () => ({
        ...AUXILIARY_MODEL_SETTINGS_DEFAULTS,
        defaults: AUXILIARY_MODEL_SETTINGS_DEFAULTS,
        isCustomized: false,
        customizedKeys: [],
        options: [],
      })),
      auxiliaryModelHealthGet: vi.fn(async () => ({ status: 'ok' })),
    });
  });

  function renderPage(search: string, onRoutingChange = vi.fn()) {
    const view = render(<MemoryRouter initialEntries={[`/settings${search}`]}><ProvidersSection onRoutingChange={onRoutingChange} /></MemoryRouter>);
    return { onRoutingChange, view };
  }

  it('opens on Smart routing on the first frame when routes are already loaded, without highlighting or flashing the first provider', async () => {
    routingState.loaded = true;
    routingState.config = { routes: [], sourceRoutes: [ROUTE] };
    const { onRoutingChange } = renderPage('?tab=providers');
    const routingEntry = await screen.findByRole('button', { name: 'modelGroups.title' });
    expect(routingEntry.getAttribute('aria-current')).toBe('true');
    expect(screen.getByTestId('provider-routing-pane')).toBeTruthy();
    const list = screen.getByTestId('provider-list-scroll');
    expect(list.querySelector('[aria-current="true"]')).toBeNull();
    await waitFor(() => expect(onRoutingChange).toHaveBeenCalledTimes(1));
    expect(onRoutingChange).toHaveBeenCalledWith(true);

    expect(await screen.findByRole('region', { name: 'settings.sections.subagentModels' })).toBeTruthy();

    const firstProvider = within(list).getByRole('button', { name: 'settings.providers.xd.title' });
    fireEvent.click(firstProvider);
    expect(onRoutingChange).toHaveBeenCalledWith(false);
    expect(routingEntry.getAttribute('aria-current')).toBeNull();
  });

  it('hides the first provider while waiting for routes, then lands directly on Smart routing or falls back on load failure', async () => {
    const { onRoutingChange, view } = renderPage('?tab=providers');
    const list = await screen.findByTestId('provider-list-scroll');
    expect(list.querySelector('[aria-current="true"]')).toBeNull();
    expect(screen.getByTestId('provider-routing-loading')).toBeTruthy();

    routingState.loaded = true;
    routingState.config = { routes: [], sourceRoutes: [ROUTE] };
    view.rerender(<MemoryRouter initialEntries={['/settings?tab=providers']}><ProvidersSection onRoutingChange={onRoutingChange} /></MemoryRouter>);
    await waitFor(() => expect(onRoutingChange).toHaveBeenCalledWith(true));
    expect(screen.queryByTestId('provider-routing-loading')).toBeNull();
    expect(screen.getByRole('button', { name: 'modelGroups.title' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByTestId('provider-routing-pane')).toBeTruthy();
    expect(list.querySelector('[aria-current="true"]')).toBeNull();

    view.unmount();

    routingState.loaded = false;
    routingState.loadFailed = true;
    routingState.config = { routes: [] };
    const failed = renderPage('?tab=providers');
    const failedList = await screen.findByTestId('provider-list-scroll');
    await waitFor(() => expect(screen.queryByTestId('provider-routing-loading')).toBeNull());
    expect(failedList.querySelector('[aria-current="true"]')).not.toBeNull();
    expect(failed.onRoutingChange).not.toHaveBeenCalledWith(true);
  });

  it('stays on the providers when Smart routing is empty, only holds hidden routes, or the page was opened for a target', async () => {
    routingState.loaded = true;
    const hidden = renderPage('?tab=providers');
    routingState.config = { routes: [], sourceRoutes: [{ ...ROUTE, hidden: true }] };
    const onlyHidden = renderPage('?tab=providers');
    routingState.config = { routes: [], sourceRoutes: [ROUTE] };
    const targeted = renderPage('?tab=providers&connect=anthropic');
    expect(await screen.findAllByTestId('provider-list-scroll')).toHaveLength(3);
    await act(async () => { await Promise.resolve(); });
    expect(hidden.onRoutingChange).not.toHaveBeenCalledWith(true);
    expect(onlyHidden.onRoutingChange).not.toHaveBeenCalledWith(true);
    expect(targeted.onRoutingChange).not.toHaveBeenCalledWith(true);
  });

  it('waits for Smart routing again after a failed read and opens it when the next read succeeds', async () => {
    routingState.useReal = true;
    const config = { routes: [], sourceRoutes: [ROUTE] };
    const retry = Promise.withResolvers<typeof config>();
    const getRoutes = vi.fn().mockRejectedValueOnce(new Error('routes unavailable')).mockReturnValue(retry.promise);
    Object.assign(window.electronAPI.modelGroups, { get: getRoutes });

    const first = renderPage('?tab=providers');
    const firstList = screen.getByTestId('provider-list-scroll');
    await waitFor(() => expect(firstList.querySelector('[aria-current="true"]')).not.toBeNull());
    expect(first.onRoutingChange).not.toHaveBeenCalled();
    first.view.unmount();

    const second = renderPage('?tab=providers');
    expect(screen.getByTestId('provider-routing-loading')).toBeTruthy();
    expect(screen.getByTestId('provider-list-scroll').querySelector('[aria-current="true"]')).toBeNull();
    await waitFor(() => expect(getRoutes).toHaveBeenCalledTimes(2));
    await act(async () => retry.resolve(config));
    expect(screen.getByRole('button', { name: 'modelGroups.title' }).getAttribute('aria-current')).toBe('true');
    expect(second.onRoutingChange).toHaveBeenCalledWith(true);
    await waitFor(() => expect(window.electronAPI.modelGroups.decisions).toHaveBeenCalled());
  });

  it('leaves the user where they are when they acted before the routes were read', async () => {
    const { onRoutingChange, view } = renderPage('?tab=providers');
    fireEvent.pointerDown(await screen.findByTestId('provider-list-scroll'));
    routingState.loaded = true;
    routingState.config = { routes: [], sourceRoutes: [ROUTE] };
    view.rerender(<MemoryRouter initialEntries={['/settings?tab=providers']}><ProvidersSection onRoutingChange={onRoutingChange} /></MemoryRouter>);
    await act(async () => { await Promise.resolve(); });
    expect(onRoutingChange).not.toHaveBeenCalledWith(true);
  });
});

describe('provider tasks in use', () => {
  it('opens the task’s bound local route and leaves other-device labels noninteractive', async () => {
    providersState.providers = [makeProvider('anthropic', { connected: true })];
    const routeId = 'fixture/route:local';
    const makeBoundRow = (id: string, selection: import('../../shared/modelGroups').ModelGroupSelection) => ({
      session: {
        id, title: id, agentKind: 'cc', model: 'claude-sonnet-4-6', status: 'active', workspaceKind: 'dialogue',
        updatedAt: '2026-12-04T00:00:00Z',
        modelGroupBinding: { selection, routeName: id, autoSwitch: false },
      } as import('@/lib/ccAgent.types').Session,
      agentKind: 'cc' as const, status: 'idle' as const, activityAt: '2026-12-04T00:00:00Z',
      currentModel: { modelName: 'Claude Sonnet 4.6', routing: { routeId: selection.deviceId ? undefined : selection.id } },
      filterModel: { modelName: 'Claude Sonnet 4.6', routing: {} },
    });
    taskState.rows = [
      makeBoundRow('local task', { type: 'route', id: routeId }),
      makeBoundRow('remote route task', { type: 'route', id: 'foreign-route', deviceId: 'other-device' }),
    ];
    const searches: string[] = [];
    renderAt('?tab=providers&connect=anthropic&keep=fixture', search => searches.push(search));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.tasksInUse.tip' }));
    const dialog = await screen.findByRole('dialog');
    const labels = within(dialog).getAllByText('settings.providers.tasksInUse.smartRouting');
    expect(labels).toHaveLength(2);
    const local = within(dialog).getByRole('button', { name: 'settings.providers.tasksInUse.smartRouting' });
    const remote = labels.find(label => label !== local)!;
    expect(remote.closest('button')).toBeNull();
    expect(remote.closest('[tabindex]')).toBe(dialog.querySelector('[tabindex="0"]'));
    fireEvent.click(remote);
    expect(screen.getByRole('dialog')).toBe(dialog);
    fireEvent.click(local);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(searches.map(search => new URLSearchParams(search)).some(params =>
      params.get('tab') === 'model-groups' && params.get('route') === routeId && params.get('keep') === 'fixture',
    )).toBe(true);
    expect(new URLSearchParams(screen.getByTestId('search').textContent!).get('tab')).toBe('model-groups');
  });

  it('shows one entry, moves it into the menu at narrow width, and pages the dialog', async () => {
    providersState.providers = [makeProvider('anthropic', { connected: true, hidden: true })];
    const makeRow = (i: number, status: import('../components/settings/providerTaskRows').ProviderTaskStatus) => ({
      session: { id: `task-${i}`, title: `Fixture task ${i}`, agentKind: 'cc', model: 'claude-sonnet-4-6', status: 'active', workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z' } as unknown as import('@/lib/ccAgent.types').Session,
      agentKind: 'cc' as const, status, activityAt: '2026-12-04T00:00:00Z', currentModel: { modelName: 'Claude Sonnet 4.6' }, filterModel: { modelName: 'Claude Sonnet 4.6' },
    });
    taskState.rows = [makeRow(0, 'running'), ...Array.from({ length: 20 }, (_, i) => makeRow(i + 1, 'idle'))];
    let width = 800;
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const intersectionCallbacks = new Set<IntersectionObserverCallback>();
    const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelector('[data-testid="provider-detail-identity"]') ? width : 0;
    });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const hasPill = this.querySelector('[data-provider-tasks-pill]');
      return { width: hasPill ? 260 : 100, height: 28, x: 0, y: 0, top: 0, left: 0, right: 260, bottom: 28, toJSON: () => ({}) };
    });
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) { resizeCallbacks.add(callback); }
      observe() {}
      unobserve() {}
      disconnect() { resizeCallbacks.delete(this.callback); }
    });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: IntersectionObserverCallback) { intersectionCallbacks.add(callback); }
      observe() {}
      unobserve() {}
      disconnect() { intersectionCallbacks.delete(this.callback); }
    });
    try {
      renderAt('?tab=providers&connect=anthropic');
      const pill = await screen.findByRole('button', { name: 'settings.providers.tasksInUse.tipRunning' });
      expect(within(pill).getByText('settings.providers.tasksInUse.count.running')).toBeTruthy();
      const hiddenBanner = screen.getByText('settings.providers.detail.hiddenBanner');
      expect(within(hiddenBanner).queryByRole('button')).toBeNull();
      fireEvent.click(pill);
      const dialog = await screen.findByRole('dialog');
      await waitFor(() => expect(document.activeElement).toBe(dialog.querySelector('[tabindex="0"]')));
      expect(within(dialog).getByText('Fixture task 19')).toBeTruthy();
      expect(within(dialog).queryByText('Fixture task 20')).toBeNull();
      act(() => { for (const callback of [...intersectionCallbacks]) callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); });
      expect(within(dialog).getByText('Fixture task 20')).toBeTruthy();
      expect(within(dialog).getByText('settings.providers.tasksInUse.allShown')).toBeTruthy();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(pill));
      width = 420;
      for (const callback of [...resizeCallbacks]) callback([], {} as ResizeObserver);
      expect(screen.queryByRole('button', { name: 'settings.providers.tasksInUse.tipRunning' })).toBeNull();
      expect(screen.getByTestId('provider-tasks-overflow-running')).toBeTruthy();
      const more = screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' });
      fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      const menu = await screen.findByRole('menu');
      const first = within(menu).getAllByRole('menuitem')[0];
      expect(within(first).getByText('settings.providers.tasksInUse.menu')).toBeTruthy();
      fireEvent.click(first);
      expect(await screen.findByRole('dialog')).toBeTruthy();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      clientWidth.mockRestore();
      rect.mockRestore();
    }
  });

  it('hides remote access and sharing controls for local-only Google AI Ultra', async () => {
    const previousDeviceLink = window.electronAPI.deviceLink;
    Object.assign(window.electronAPI, {
      deviceLink: {
        ...previousDeviceLink,
        getState: vi.fn(async () => ({ remoteControlEnabled: true })),
      },
    });
    providersState.providers = [
      makeProvider('google-ai-ultra', {
        name: 'Google AI Ultra (Pi)',
        connected: true,
        agents: ['pi'],
        remoteInvocationEnabled: false,
      }),
    ];
    try {
      renderAt('?tab=providers&connect=google-ai-ultra');
      await screen.findByTestId('provider-detail-identity');
      await waitFor(() => expect(window.electronAPI.deviceLink.getState).toHaveBeenCalled());
      expect(screen.queryByTestId('provider-remote-access')).toBeNull();
    } finally {
      cleanup();
    }

    providersState.providers = [
      makeProvider('google-ai-ultra', {
        name: 'Google AI Ultra (Pi)',
        connected: true,
        agents: ['pi'],
        remoteInvocationEnabled: true,
      }),
    ];
    try {
      renderAt('?tab=providers&connect=google-ai-ultra');
      const row = await screen.findByTestId('provider-remote-access');
      const toggle = within(row).getByRole('switch') as HTMLButtonElement;
      expect(toggle.disabled).toBe(false);
    } finally {
      Object.assign(window.electronAPI, { deviceLink: previousDeviceLink });
      cleanup();
    }
  });
});

describe('provider sharing beside the provider list', () => {
  function stubSharing(received: ProviderShareReceived[] = []) {
    resetProviderShareStoreForTests();
    Object.assign(window.electronAPI, {
      deviceLink: {
        getState: vi.fn(async () => ({ remoteControlEnabled: true })),
        listDevices: vi.fn(async () => ({ devices: [] })),
        onPresenceChanged: () => () => undefined,
        onControlTargetChanged: () => () => undefined,
        onStatusChanged: () => () => undefined,
      },
      providerShare: {
        command: vi.fn(async (cmd: { action: string }) => {
          if (cmd.action === 'received') return received;
          if (cmd.action === 'shared-provider-ids') return { ready: true, providerIds: [] };
          throw new Error(`unexpected ${cmd.action}`);
        }),
        onReceivedChanged: () => () => undefined,
        onOwnedChanged: () => () => undefined,
      },
      providerGroup: { command: vi.fn(async () => ({})), onChanged: () => () => undefined },
    });
    const models = { 'claude-code': [{ id: 'chat', name: 'Chat', contextWindow: 128_000, efforts: [], defaultEffort: null }] };
    providersState.providers = [
      makeProvider('anthropic', { name: 'Anthropic', connected: true, remoteInvocationEnabled: true, models }),
      makeProvider('xai', { name: 'Grok', connected: true, remoteInvocationEnabled: true, models }),
      makeProvider('gemini', { name: 'Gemini', connected: true, agents: [], models: {} }),
    ];
  }
  const row = (name: RegExp) => within(screen.getByTestId('provider-list-scroll')).getByRole('button', { name });

  afterEach(() => resetProviderShareStoreForTests());

  it('stays on details or on sharing while switching providers', async () => {
    stubSharing();
    renderAt('?tab=providers&connect=anthropic');
    await screen.findByTestId('provider-share-entry');
    fireEvent.click(row(/^Grok/));
    expect(screen.queryByTestId('share-manage-stub')).toBeNull();
    fireEvent.click(row(/^Anthropic/));

    fireEvent.click(await screen.findByTestId('provider-share-entry'));
    expect((await screen.findByTestId('share-manage-stub')).dataset.provider).toBe('anthropic');
    fireEvent.click(row(/^Grok/));
    expect(screen.getByTestId('share-manage-stub').dataset.provider).toBe('xai');
    expect(row(/^Grok/).getAttribute('aria-current')).toBe('true');

    fireEvent.click(row(/^Gemini/));
    expect(screen.queryByTestId('share-manage-stub')).toBeNull();
    const unavailable = screen.getByTestId('provider-share-unavailable');
    expect(within(unavailable).getByRole('heading', { name: /Gemini/ })).toBeTruthy();
    expect(within(unavailable).getByRole('status').textContent).toBe('providerShare.manage.unavailable');

    fireEvent.click(row(/^Grok/));
    fireEvent.click(within(screen.getByTestId('share-manage-stub')).getByRole('button', { name: 'back to providers' }));
    expect(screen.queryByTestId('share-manage-stub')).toBeNull();
    expect(screen.getByTestId('provider-detail-identity').textContent).toContain('Grok');
  });

  it('opens sharing for a signed-in ChatGPT connection before its provider row catches up', async () => {
    stubSharing();
    codexAuthState.state = { kind: 'authenticated', authSource: 'oauth' };
    const models = { codex: [{ id: 'chat', name: 'Chat', contextWindow: 128_000, efforts: [], defaultEffort: null }] };
    providersState.providers.push(makeProvider('openai', { name: 'ChatGPT', removed: false, connected: false, remoteInvocationEnabled: true, agents: ['codex'], models }));
    renderAt('?tab=providers&shareProvider=anthropic');
    await screen.findByTestId('share-manage-stub');
    fireEvent.click(row(/^ChatGPT/));
    expect(screen.queryByTestId('provider-share-unavailable')).toBeNull();
    expect(screen.getByTestId('share-manage-stub').dataset.provider).toBe('openai');
  });

  it('replaces the unavailable notice once the selected provider can be shared', async () => {
    stubSharing();
    const page = renderAt('?tab=providers&shareProvider=anthropic');
    await screen.findByTestId('share-manage-stub');
    fireEvent.click(row(/^Gemini/));
    expect(screen.getByTestId('provider-share-unavailable')).toBeTruthy();
    const models = { 'claude-code': [{ id: 'chat', name: 'Chat', contextWindow: 128_000, efforts: [], defaultEffort: null }] };
    providersState.providers = providersState.providers.map(item => (item as { id: string }).id === 'gemini'
      ? makeProvider('gemini', { name: 'Gemini', connected: true, remoteInvocationEnabled: true, models }) : item);
    page.rerender(settingsPage('?tab=providers'));
    expect(screen.queryByTestId('provider-share-unavailable')).toBeNull();
    expect(screen.getByTestId('share-manage-stub').dataset.provider).toBe('gemini');
  });

  it('explains a share received from someone else without leaving sharing', async () => {
    stubSharing([{
      shareId: 'share-1', memberId: 'member-1', providerId: 'openai', providerLabel: 'Team model', hostDeviceId: 'host-1',
      deviceName: 'Studio', owner: { displayName: 'Alex', avatarUrl: null, region: 'global' },
      status: 'active', hostOnline: true, hostCapable: true,
    }]);
    renderAt('?tab=providers&shareProvider=anthropic');
    expect((await screen.findByTestId('share-manage-stub')).dataset.provider).toBe('anthropic');
    expect(row(/^Anthropic/).getAttribute('aria-current')).toBe('true');
    fireEvent.click(await screen.findByRole('button', { name: /Team model/ }));
    expect(within(screen.getByTestId('provider-share-unavailable')).getByRole('status').textContent)
      .toBe('providerShare.manage.unavailableReceived');
    fireEvent.click(row(/^Anthropic/));
    expect(screen.getByTestId('share-manage-stub').dataset.provider).toBe('anthropic');
  });
});
