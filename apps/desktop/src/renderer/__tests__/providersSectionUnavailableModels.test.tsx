// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { remoteProviderDisableKey } from '@cindy/model-providers';
import type { CustomProviderConfig, ModelRegistry, ProviderView } from '@cindy/model-providers';
import { createIpcError } from '../../shared/ipc-errors';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resetProviderShareStoreForTests } from '@/features/provider-share/providerShareStore';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareCommand, ProviderShareReceivedSnapshot } from '../../shared/providerShare';
import { evictDeviceProviders, prefetchDeviceProviders } from '@/hooks/useDeviceProviders';

const {
  refreshBuiltinModelsSpy,
  requestAutoRefreshSpy,
  setProviderOrderSpy,
  refetchProvidersSpy,
  confirmSpy,
  authState,
  providerSnapshotState,
  wizardSpy,
} = vi.hoisted(() => ({
  refreshBuiltinModelsSpy: vi.fn(async () => ({ ok: true, providerId: 'xd' as const })),
  requestAutoRefreshSpy: vi.fn(async () => ({ ok: true as const })),
  setProviderOrderSpy: vi.fn(async () => ({ ok: true as const })),
  refetchProvidersSpy: vi.fn(),
  confirmSpy: vi.fn(async () => false),
  authState: { dataOwnerId: 'owner-1' as string | null },
  providerSnapshotState: {
    dataOwnerId: 'owner-1' as string | null,
    ownerGeneration: 1,
    order: ['anthropic', 'xd', 'custom'],
    customConnected: true,
    disabledProviders: {} as Record<string, true>,
    mediaReady: false,
    customOverride: null as ProviderView | null,
    legacyGemini: null as ProviderView | null,
    anthropicRunLocation: undefined as string | undefined,
    loading: false,
    error: null as { reason: 'storage-quota' } | null,
  },
  wizardSpy: vi.fn(),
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
    t: (key: string, options?: { count?: number }) =>
      key === 'settings.providers.models.manage.selected' || key === 'settings.providers.models.modelCount'
        ? `${key}:${options?.count}`
        : key,
    i18n: { language: 'zh-CN' },
  }),
}));

const ownDevicesState = vi.hoisted(() => ({
  devices: [] as Array<{ deviceId: string; name: string; platform: string | null }>,
  catalogs: new Map<string, unknown>(),
}));
vi.mock('@/hooks/useControllableDevices', () => ({
  useControllableDevices: () => ownDevicesState.devices,
}));
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: (ids: readonly string[]) =>
    new Map(ids.flatMap((id) => {
      const catalog = ownDevicesState.catalogs.get(id);
      return catalog ? [[id, catalog]] : [];
    })),
}));
const refreshRemoteCatalogSpy = vi.hoisted(() => vi.fn<(deviceId: string) => Promise<void>>(async () => undefined));
vi.mock('@/lib/remoteCatalogSnapshot', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/remoteCatalogSnapshot')>(),
  refreshRemoteCatalogSnapshot: refreshRemoteCatalogSpy,
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => {
    const providers = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'oauth' },
        routing: {},
        models: {
          'claude-code': [
            {
              id: 'claude-sonnet-5',
              name: 'Sonnet 5',
              contextWindow: 200_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
        connected: false,
        ...(providerSnapshotState.anthropicRunLocation ? { runLocation: providerSnapshotState.anthropicRunLocation } : {}),
      } satisfies ProviderView,
      {
        id: 'xd',
        name: 'XD Gateway',
        source: 'builtin',
        agents: ['claude-code', 'codex'],
        auth: { method: 'managed' },
        routing: {},
        models: { 'claude-code': [], codex: [] },
        connected: false,
      } satisfies ProviderView,
      {
        id: 'custom',
        name: 'Custom',
        source: 'user',
        agents: ['codex'],
        auth: { method: 'apiKey' },
        routing: {},
        models: {
          codex: [
            {
              id: 'custom-model',
              name: 'Custom model',
              contextWindow: 128_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
        connected: providerSnapshotState.customConnected,
        imageModels: [{ id: 'gpt-image-2', name: 'GPT Image 2' }],
        availableMediaModelIds: providerSnapshotState.mediaReady ? ['gpt-image-2'] : [],
      } satisfies ProviderView,
    ];
    const byId = new Map<string, ProviderView>(providers.map((provider) => [provider.id, provider]));
    if (providerSnapshotState.legacyGemini) byId.set('gemini', providerSnapshotState.legacyGemini);
    if (providerSnapshotState.customOverride) {
      byId.delete('custom');
      byId.set(providerSnapshotState.customOverride.id, providerSnapshotState.customOverride);
    }
    return {
      providers:
        providerSnapshotState.dataOwnerId === authState.dataOwnerId && !providerSnapshotState.loading ? [...byId.values()] : [],
      disabledProviders: providerSnapshotState.disabledProviders,
      providerOrder:
        providerSnapshotState.dataOwnerId === authState.dataOwnerId
          ? providerSnapshotState.order
          : [],
      ownerGeneration:
        providerSnapshotState.dataOwnerId === authState.dataOwnerId
          ? providerSnapshotState.ownerGeneration
          : null,
      loading: providerSnapshotState.dataOwnerId !== authState.dataOwnerId || providerSnapshotState.loading,
      error: providerSnapshotState.error,
      refetch: refetchProvidersSpy,
    };
  },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => null,
  useOptionalDataOwnerGeneration: () => 0,
  useOptionalAuthDeviceId: () => null,
  useAuth: () => ({
    mode: 'cloud',
    dataOwnerId: authState.dataOwnerId,
    exitLocalMode: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/hooks/useCodexAuth', () => ({
  isChatGptConnectionConnected: () => false,
  useCodexAuth: () => ({
    state: { kind: 'unauthenticated' },
    triggerLogin: vi.fn(),
    cancelLogin: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ key: '', hasSavedKey: false, clearKey: vi.fn() }),
}));

vi.mock('@/hooks/useModelAccessStatus', () => ({
  useModelAccessStatus: () => ({ state: 'failed', source: null, endpoint: null }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmSpy }),
  useOptionalConfirmDialog: () => ({ confirm: confirmSpy }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));

vi.mock('@/lib/customProviders', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/customProviders')>(),
  deleteCustomProvider: vi.fn(),
  readCustomProviderKey: vi.fn(async () => null),
  updateCustomProvider: vi.fn(),
}));

vi.mock('@/lib/providerModels', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/providerModels')>(),
  providerMonogram: () => 'X',
  isDeviceModelVisible: () => true,
}));

vi.mock('@/lib/providerSubtitle', () => ({
  customProviderSubtitleForDisplay: () => '',
  providerSubtitleForDisplay: () => 'XD Gateway',
}));

vi.mock('@/state/modelVisibilityPrefs', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/state/modelVisibilityPrefs')>(),
  isModelEnabled: () => true,
  resetModelVisibilities: vi.fn(async () => true),
  setModelVisibilities: vi.fn(),
  setModelVisibility: vi.fn(),
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/components/settings/ProviderConnectionDialog', () => ({
  ProviderConnectionDialog: () => null,
}));

vi.mock('@/components/settings/AddProviderWizard', () => ({
  AddProviderWizard: (props: { entry?: { kind: string; providerId: string } }) => {
    wizardSpy(props.entry);
    return React.createElement('div', { 'data-testid': 'wizard-stub' });
  },
}));

import { resetModelVisibilities, setModelVisibilities } from '@/state/modelVisibilityPrefs';
import { readCustomProviderKey, updateCustomProvider } from '@/lib/customProviders';
import { fetchProviderModels as fetchModelsThroughMain } from '../../main/maker-host/provider-model-fetch';
import { BUNDLED_CATALOG, bindProviderPresetRuntime, buildUserProvider, providerPresetOAuth } from '@cindy/model-providers';

import { ModelSelectorContent } from '@/components/new-chat/ModelSelector';
import { ProvidersSection } from '@/components/settings/ProvidersSection';
import { OpenAIMark } from '@/components/icons/OpenAIMark';

type ScanResult = { detections: unknown[] };
let scanResult: ScanResult;

beforeEach(() => {
  localStorage.clear();
  setDataOwnerGeneration('owner-1');
  authState.dataOwnerId = 'owner-1';
  providerSnapshotState.dataOwnerId = 'owner-1';
  providerSnapshotState.ownerGeneration = 1;
  providerSnapshotState.customConnected = true;
  providerSnapshotState.disabledProviders = {};
  providerSnapshotState.mediaReady = false;
  providerSnapshotState.customOverride = null;
  providerSnapshotState.legacyGemini = null;
  providerSnapshotState.anthropicRunLocation = undefined;
  providerSnapshotState.loading = false;
  providerSnapshotState.error = null;
  providerSnapshotState.order = ['anthropic', 'xd', 'custom'];
  ownDevicesState.devices = [];
  ownDevicesState.catalogs = new Map();
  scanResult = { detections: [] };
  confirmSpy.mockReset().mockResolvedValue(false);
  vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    providerGroup: {
      command: vi.fn(async ({ action }: { action: string }) => action === 'account-detail' ? { accounts: [] } : {}),
      onChanged: vi.fn(() => () => undefined),
    },
    modelAccess: { getByokStatus: vi.fn(async () => ({ providers: [] })) },
    subscriptionAccounts: {
      command: vi.fn(async ({ providerId }: { providerId: string }) => ({
        providerId, configured: false, strategy: 'expiring', accounts: [],
      })),
      onChanged: vi.fn(() => () => undefined),
    },
    maker: {
      listProviders: vi.fn(async () => ({ providers: [] })),
      scanLocalCli: vi.fn(async () => scanResult),
      refreshBuiltinProviderModels: refreshBuiltinModelsSpy,
      requestProviderModelsAutoRefresh: requestAutoRefreshSpy,
      setProviderOrder: setProviderOrderSpy,
      onProviderOAuthProgress: vi.fn(() => () => {}),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ProvidersSection — 双栏管理', () => {
  it.each(['cn', 'global'] as const)('keeps the selected share retry when another %s share expires after a list failure', async (region) => {
    const owner = getDataOwnerGeneration();
    const ownerStamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
    const share: ProviderShareReceived = {
      shareId: 'settings-retry', memberId: 'member', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'host', deviceName: 'Host', status: 'active', hostOnline: true, hostCapable: true,
      owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    };
    const expiringShare: ProviderShareReceived = {
      ...share, shareId: 'expiring', memberId: 'expiring-member', providerLabel: 'Expiring',
      owner: { ...share.owner, region },
    };
    let snapshot: ProviderShareReceivedSnapshot = {
      ownerStamp, confirmedRegions: ['cn', 'global'], received: [share, expiringShare], unavailableShareIds: [],
    };
    const listeners = new Set<(received: ProviderShareReceived[]) => void>();
    const push = (received: ProviderShareReceived[]) => listeners.forEach(listener => listener(received));
    const deviceId = 'share:settings-retry';
    const command = vi.fn(async (request: ProviderShareCommand) => {
      if (request.action === 'received-snapshot') return snapshot;
      if (request.action === 'get-credential-consent') return { skip: false };
      if (request.action === 'retry-model-catalog') return { ok: true };
      throw new Error('Unexpected provider-share command');
    });
    window.electronAPI.providerShare = {
      command,
      onReceivedChanged: (listener: typeof push) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    } as unknown as Window['electronAPI']['providerShare'];
    resetProviderShareStoreForTests();
    try {
      render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: /^Anthropic ·/ }));
      expect(await screen.findByTestId('provider-share-received-detail')).toBeTruthy();

      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
      await act(async () => {
        snapshot = {
          ...snapshot, received: [expiringShare], unavailableShareIds: [share.shareId],
          regionBudget: { [region]: { id: 'expiring-list', order: 1, remainingMs: 1_000, generatedAt: Date.now() } },
        };
        push([]);
      });
      expect(screen.getByTestId('provider-share-received-row').textContent).toContain('Expiring');
      expect(screen.getByRole('button', { name: 'providerShare.received.retryModels' })).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
      expect(screen.queryByTestId('provider-share-received-row')).toBeNull();
      expect(screen.queryByTestId('provider-share-received-detail')).toBeNull();
      const retry = screen.getByRole('button', { name: 'providerShare.received.retryModels' });
      expect(command.mock.calls.filter(([request]) => request.action === 'retry-model-catalog')).toHaveLength(0);
      await act(async () => fireEvent.click(retry));
      expect(command).toHaveBeenCalledWith({ action: 'retry-model-catalog', agentDeviceId: deviceId });

      await act(async () => {
        snapshot = { ...snapshot, received: [], unavailableShareIds: [], regionBudget: undefined };
        push([]);
      });
      expect(screen.queryByRole('button', { name: 'providerShare.received.retryModels' })).toBeNull();
    } finally {
      cleanup();
      resetProviderShareStoreForTests();
      vi.useRealTimers();
    }
  });

  it('disables an extra remote provider and re-enables it from the same action menu after reopening', async () => {
    ownDevicesState.devices = [{ deviceId: 'peer', name: 'Other computer', platform: 'darwin' }];
    ownDevicesState.catalogs = new Map([['peer', { providers: [{
      id: 'extra-gpt3', name: 'GPT3', source: 'user', agents: ['codex'],
      auth: { method: 'apiKey' }, routing: {}, connected: true, remoteInvocationEnabled: true,
      models: { codex: [{ id: 'gpt-test', name: 'GPT test', contextWindow: 1000, efforts: [], defaultEffort: null }] },
    } satisfies ProviderView], loading: false, error: null }]]);
    const disable = vi.fn<typeof window.electronAPI.maker.setModelDisable>(async input => {
      if (input.kind === 'provider' && input.remoteDeviceId) {
        const key = remoteProviderDisableKey(input.remoteDeviceId, input.providerId);
        providerSnapshotState.disabledProviders = input.disabled ? { [key]: true } : {};
      }
      return { ok: true as const };
    });
    window.electronAPI.maker.setModelDisable = disable;
    const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.remote.rowLabel' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.menu.disableProvider' })); });
    expect(disable).toHaveBeenLastCalledWith({ kind: 'provider', remoteDeviceId: 'peer', providerId: 'extra-gpt3', disabled: true });
    view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(await screen.findByText('settings.providers.detail.suspendedBanner')).toBeTruthy();
    expect(screen.queryByText('GPT test')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.providers.remote.rowLabel' })).toBeTruthy();
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect((ownDevicesState.catalogs.get('peer') as { providers: ProviderView[] }).providers[0]?.remoteInvocationEnabled).toBe(true);
    view.unmount();
    const reopened = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'settings.providers.remote.rowLabel' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.pill\.suspended/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.remote.rowLabel' }));
    expect(await screen.findByText('settings.providers.detail.suspendedBanner')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.menu.enableProvider' })); });
    expect(disable).toHaveBeenLastCalledWith({ kind: 'provider', remoteDeviceId: 'peer', providerId: 'extra-gpt3', disabled: false });
    reopened.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByText('settings.providers.detail.suspendedBanner')).toBeNull());
    expect(await screen.findByText('GPT test')).toBeTruthy();
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });

  it.each([undefined, '<svg/>'])('renders organization artwork in the provider list (custom icon %s)', async (customIcon) => {
    providerSnapshotState.customOverride = {
      id: 'byok-test', name: 'Enterprise Codex', source: 'organization',
      auth: { method: 'managed' }, agents: ['codex'], routing: {}, models: { codex: [] },
      connected: true, logoKind: 'openai-spectrum', customIcon,
    };
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    const row = await screen.findByRole('button', { name: /Enterprise Codex/ });
    if (customIcon) {
      const image = row.querySelector('img')!;
      expect(image.getAttribute('src')).toBe('data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E');
      fireEvent.error(image);
    }
    const gradient = row.querySelector('linearGradient');
    expect(gradient).not.toBeNull();
    expect(row.querySelector('path[fill^="url"]')?.getAttribute('fill')).toBe(`url(#${gradient!.id})`);
  });

  it('replaces only the positions where organization provider artwork would appear', async () => {
    const makeModel = (id: string, name: string, icon?: string) => ({
      id, name, icon, mode: 'chat' as const, contextWindow: 128000,
      efforts: [], defaultEffort: null, defaultEnabled: true,
    });
    const provider: ProviderView = {
      id: 'byok-test', name: 'Enterprise Codex', source: 'organization', logoKind: 'openai-spectrum',
      auth: { method: 'managed' }, agents: ['codex'],
      routing: { codex: { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } },
      connected: true,
      models: { codex: [
        makeModel('gpt-test', 'Named Model Brand', 'codex'),
        makeModel('gpt-inferred', 'Inferred Model Brand'),
        makeModel('voyage/test', 'Model Brand Initial'),
        makeModel('test-model', 'Supplier Fallback'),
      ] },
    };
    providerSnapshotState.order = [provider.id];
    const picture = 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E';
    const content = (value: ProviderView) => {
      providerSnapshotState.customOverride = value;
      return <MemoryRouter>
        <section aria-label="Settings"><ProvidersSection /></section>
        <section aria-label="Picker">
          <ModelSelectorContent purpose="chat" modelId="test-model" currentProviderId={value.id} vendorKey="codex"
            effort="high" remoteAgent={undefined} providersOverride={[value]} onModelChange={() => {}} onEffortChange={() => {}} />
        </section>
      </MemoryRouter>;
    };
    const view = render(content(provider));
    const positions = async () => {
      const settings = within(screen.getByRole('region', { name: 'Settings' }));
      const picker = within(screen.getByRole('region', { name: 'Picker' }));
      const source = await settings.findByRole('button', { name: /Enterprise Codex/ });
      const namedSetting = await settings.findByText('Named Model Brand');
      const fallbackSetting = await settings.findByText('Supplier Fallback');
      const inferredSetting = await settings.findByText('Inferred Model Brand');
      const initialSetting = await settings.findByText('Model Brand Initial');
      const rail = screen.getByRole('region', { name: 'Picker' }).querySelector('[data-rail-item="provider:byok-test"]');
      const namedPicker = await picker.findByRole('option', { name: /Named Model Brand/ });
      const fallbackPicker = await picker.findByRole('option', { name: /Supplier Fallback/ });
      const inferredPicker = await picker.findByRole('option', { name: /Inferred Model Brand/ });
      return {
        source,
        header: settings.getByTestId('provider-detail-identity'),
        namedSetting: namedSetting.parentElement,
        initialSetting: initialSetting.parentElement,
        inferredSetting: inferredSetting.parentElement,
        fallbackSetting: fallbackSetting.parentElement,
        rail,
        namedPicker,
        fallbackPicker,
        inferredPicker,
      };
    };
    const marks = (locations: Awaited<ReturnType<typeof positions>>, selector: string) =>
      Object.entries(locations).filter(([, node]) => node?.querySelector(selector)).map(([site]) => site);

    const original = await positions();
    const spectrum = marks(original, 'path[fill^="url("]');
    expect(spectrum).toEqual(['source', 'header', 'fallbackSetting', 'rail', 'fallbackPicker', 'inferredPicker']);
    const modelMarks = (locations: Awaited<ReturnType<typeof positions>>) =>
      (['namedSetting', 'inferredSetting', 'namedPicker'] as const)
        .map((location) => locations[location]?.querySelector('svg path')?.getAttribute('d'));
    const originalModelMarks = modelMarks(original);
    expect(originalModelMarks.every(Boolean)).toBe(true);

    view.rerender(content({ ...provider, customIcon: '<svg/>' }));
    const uploaded = await positions();
    expect(marks(uploaded, `img[src="${picture}"]`)).toEqual(spectrum);
    expect(marks(uploaded, 'path[fill^="url("]')).toEqual([]);
    expect(modelMarks(uploaded)).toEqual(originalModelMarks);
    expect(uploaded.initialSetting?.firstElementChild?.textContent).toBe('V');
  });

  it('keeps model brand marks in settings and the picker while a user provider uses an uploaded PNG', async () => {
    const makeModel = (id: string, name: string, icon?: string) => ({
      id, name, icon, mode: 'chat' as const, contextWindow: 128000,
      efforts: [], defaultEffort: null, defaultEnabled: true,
    });
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAH0lEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAALwYkMAAB5ewAXAAAAABJRU5ErkJggg==';
    const provider: ProviderView = {
      id: 'relay-test', name: 'Relay Studio', source: 'user', customIcon: png,
      auth: { method: 'apiKey' }, agents: ['codex'],
      routing: { codex: { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } },
      connected: true,
      models: { codex: [
        makeModel('relay-gpt', 'Explicit GPT', 'gpt'),
        makeModel('gpt-inferred', 'Inferred GPT'),
        makeModel('relay-unknown', 'Unknown Icon', 'custom-brand'),
        makeModel('relay-mystery', 'Supplier Fallback'),
      ] },
    };
    providerSnapshotState.order = [provider.id];
    providerSnapshotState.customOverride = provider;
    const openaiView = render(<OpenAIMark />);
    const openaiPath = openaiView.container.querySelector('path')?.getAttribute('d');
    openaiView.unmount();
    const view = render(
      <MemoryRouter>
        <section aria-label="Settings"><ProvidersSection /></section>
        <section aria-label="Picker">
          <ModelSelectorContent purpose="chat" modelId="relay-mystery" currentProviderId={provider.id} vendorKey="codex"
            effort="high" remoteAgent={undefined} providersOverride={[provider]} onModelChange={() => {}} onEffortChange={() => {}} />
        </section>
      </MemoryRouter>,
    );
    const settings = within(screen.getByRole('region', { name: 'Settings' }));
    const picker = within(screen.getByRole('region', { name: 'Picker' }));
    const source = await settings.findByRole('button', { name: /Relay Studio/ });
    expect(source.querySelector(`img[src="${png}"]`)).not.toBeNull();
    const header = await settings.findByTestId('provider-detail-identity');
    expect(header.querySelector(`img[src="${png}"]`)).not.toBeNull();
    const rail = screen.getByRole('region', { name: 'Picker' }).querySelector('[data-rail-item="provider:relay-test"]');
    expect(rail?.querySelector(`img[src="${png}"]`)).not.toBeNull();

    const settingRows = {
      explicit: (await settings.findByText('Explicit GPT')).parentElement!,
      inferred: (await settings.findByText('Inferred GPT')).parentElement!,
      unknown: (await settings.findByText('Unknown Icon')).parentElement!,
      fallback: (await settings.findByText('Supplier Fallback')).parentElement!,
    };
    const pickerOptions = {
      explicit: await picker.findByRole('option', { name: /Explicit GPT/ }),
      fallback: await picker.findByRole('option', { name: /Supplier Fallback/ }),
    };
    for (const row of [settingRows.explicit, settingRows.inferred]) {
      expect(row.querySelector('svg path')?.getAttribute('d')).toBe(openaiPath);
      expect(row.querySelector('img')).toBeNull();
    }
    for (const row of [settingRows.unknown, settingRows.fallback]) {
      const image = row.querySelector(`img[src="${png}"]`);
      expect(image).not.toBeNull();
      expect(image?.parentElement?.querySelector('svg path')).toBeNull();
    }
    expect(pickerOptions.explicit.querySelector('svg path')?.getAttribute('d')).toBe(openaiPath);
    expect(pickerOptions.explicit.querySelector('img')).toBeNull();
    const fallbackImage = pickerOptions.fallback.querySelector(`img[src="${png}"]`);
    expect(fallbackImage).not.toBeNull();
    expect(fallbackImage?.parentElement?.querySelector('svg path')).toBeNull();
    view.unmount();
  });

  it('refreshes all saved Vertex runtimes and explains denied catalog access without replacing models', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-vertex')!;
    const baseUrl = 'https://aiplatform.eu.rep.googleapis.com';
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const runtimes = Object.fromEntries(agents.map(agent => [agent, {
      ...bindProviderPresetRuntime(preset.runtimes[agent]!, baseUrl), catalogPresetId: preset.id,
    }]));
    const provider = buildUserProvider({ id: 'saved-vertex', name: 'Vertex', runtimes }, { presets: [preset] });
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    for (let i = 0; i < agents.length * 2; i++) vi.mocked(readCustomProviderKey).mockResolvedValueOnce('test-key');
    let denied = true;
    const transport = vi.fn<typeof fetch>(async url => {
      if (url !== baseUrl + '/v1beta1/publishers/google/models') return new Response('Missing /models', { status: 404 });
      return denied ? new Response('Forbidden', { status: 403 })
        : Response.json({ publisherModels: [{ name: 'publishers/google/models/gemini-new' }] });
    });
    window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    const refresh = await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' });
    await act(async () => { fireEvent.click(refresh); });
    expect(toast.error).toHaveBeenCalledWith('settings.providers.models.vertexCatalogUnavailable');
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(3);
    for (const [url, init] of transport.mock.calls) {
      expect(url).toBe(baseUrl + '/v1beta1/publishers/google/models');
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('test-key');
    }
    denied = false;
    await act(async () => { fireEvent.click(refresh); });
    expect(updateCustomProvider).toHaveBeenCalledOnce();
    for (const agent of agents) {
      expect(vi.mocked(updateCustomProvider).mock.calls[0][0].runtimes[agent]!.models)
        .toContainEqual(expect.objectContaining({ id: 'gemini-new' }));
    }
  });

  it('batches a saved Hinoki refresh before waiting and preserves manual models', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'hinoki')!;
    const config: CustomProviderConfig = {
      id: 'saved-hinoki', name: 'Saved Hinoki', runtimes: structuredClone(preset.runtimes),
    };
    config.runtimes.codex!.models.push({
      id: 'manual-model', name: 'My model', contextWindow: 64000, defaultEnabled: false,
    });
    const provider = buildUserProvider(config, { presets: [preset] });
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    window.electronAPI.safeStorageRead = vi.fn(async () => 'fake-hinoki-key');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetchModels = vi.fn(async () => {
      await gate;
      return { ok: true, models: [{ id: 'new-model', name: 'New model' }] };
    });
    window.electronAPI.maker.fetchProviderModels = fetchModels;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' }));
    });
    try {
      await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(3));
      expect(window.electronAPI.safeStorageRead).toHaveBeenCalledTimes(3);
      expect(updateCustomProvider).not.toHaveBeenCalled();
    } finally {
      await act(async () => { release(); });
    }
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
    expect(saved.runtimes.codex!.models).toContainEqual(config.runtimes.codex!.models.find(m => m.id === 'manual-model'));
    for (const agent of provider.agents) {
      expect(saved.runtimes[agent]!.models.find(m => m.id === 'new-model')).toEqual({
        id: 'new-model', name: 'New model', discoveredMetadata: { name: 'New model' }, discoveredSource: undefined,
        listedUpstream: true,
      });
      expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({
        agent, apiKey: 'fake-hinoki-key', savedProviderId: provider.id,
      }));
    }
    expect(refetchProvidersSpy).toHaveBeenCalledOnce();
  });
  const withdrawnConfig = (): CustomProviderConfig => ({
    id: 'gateway', name: 'Gateway', runtimes: {
      codex: { baseUrl: 'https://gateway.example/v1', models: [
        { id: 'old-a', name: 'Old A', discoveredMetadata: { name: 'Old A' }, listedUpstream: true },
        { id: 'keep-1', name: 'Keep 1', discoveredMetadata: { name: 'Keep 1' }, listedUpstream: true },
        { id: 'keep-2', name: 'Keep 2', discoveredMetadata: { name: 'Keep 2' }, listedUpstream: true },
        { id: 'keep-3', name: 'Keep 3', discoveredMetadata: { name: 'Keep 3' }, listedUpstream: true },
        { id: 'manual', name: 'Manual' },
        { id: 'wizard-typed', name: 'Wizard typed', discoveredMetadata: {} },
      ] },
    },
  });
  function selectWithdrawnProvider(auth?: CustomProviderConfig['auth']) {
    const config = withdrawnConfig();
    if (auth) config.auth = auth;
    const provider = buildUserProvider(config, {});
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    return provider;
  }
  const current = ['keep-1', 'keep-2', 'keep-3'].map(id => ({ id, name: id }));
  const answerRemoval = (removed: { agent: 'codex' | 'pi'; modelId: string }[], gone: string[]) =>
    vi.mocked(updateCustomProvider).mockImplementation(async (_config, _keys, options) =>
      options?.removeWithdrawnModels ? { ok: true, withdrawnRemoved: removed, withdrawnGoneIds: gone } : { ok: true });
  it.each([
    ['incomplete catalog', { ok: true, models: current, complete: false }],
    ['catalog without completeness', { ok: true, models: current }],
  ])('does not offer removal after an %s', async (_name, result) => {
    selectWithdrawnProvider();
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => result);
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    expect(vi.mocked(updateCustomProvider).mock.lastCall![0].runtimes.codex!.models.map(m => m.id))
      .toEqual(['old-a', 'keep-1', 'keep-2', 'keep-3', 'manual', 'wizard-typed']);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it.each([
    ['single runtime incomplete', false],
    ['one of two runtimes incomplete', true],
  ] as const)('clears absence receipts when the refresh is partial: %s', async (_name, twoRuntimes) => {
    const config = withdrawnConfig();
    config.runtimes.codex!.models = config.runtimes.codex!.models.map(model =>
      model.id === 'old-a' ? { ...model, missingUpstream: true as const } : model);
    if (twoRuntimes) config.runtimes.pi = structuredClone(config.runtimes.codex!);
    const provider = buildUserProvider(config, {});
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    window.electronAPI.maker.fetchProviderModels = vi.fn(async (input: { agent: string }) => ({
      ok: true, models: current, complete: twoRuntimes && input.agent === 'codex',
    }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
    expect(Object.values(saved.runtimes).flatMap(runtime => runtime!.models)
      .filter(model => model.missingUpstream)).toEqual([]);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('skips preference cleanup when the account changes before it starts', async () => {
    selectWithdrawnProvider();
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: current, complete: true }));
    const disable = vi.fn<typeof window.electronAPI.maker.setModelDisable>(async () => ({ ok: true as const }));
    window.electronAPI.maker.setModelDisable = disable;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(toast.info).toHaveBeenCalledOnce());
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    vi.mocked(updateCustomProvider).mockImplementation(async (_config, _keys, options) => {
      if (!options?.removeWithdrawnModels) return { ok: true };
      setDataOwnerGeneration('owner-2');
      return { ok: true, withdrawnRemoved: [{ agent: 'codex', modelId: 'old-a' }], withdrawnGoneIds: ['old-a'] };
    });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(2));
    expect(resetModelVisibilities).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();
  });

  it.each(['oauth', 'none'] as const)('does not offer removal for a %s connection', async (method) => {
    selectWithdrawnProvider(method === 'oauth' ? { method, oauth: providerPresetOAuth('openrouter')! } : { method });
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: current, complete: true }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('offers removal for a loopback no-auth connection and clears choices after confirmation', async () => {
    const config = withdrawnConfig();
    config.auth = { method: 'none' };
    config.runtimes.codex!.baseUrl = 'http://127.0.0.1:11434/v1';
    config.runtimes.codex!.modelsUrl = 'http://localhost:11434/v1/models';
    const provider = buildUserProvider(config, {});
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    const fetchModels = vi.fn(async () => ({ ok: true, models: current, complete: true }));
    window.electronAPI.maker.fetchProviderModels = fetchModels;
    const disable = vi.fn(async () => ({ ok: true as const }));
    window.electronAPI.maker.setModelDisable = disable;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(toast.info).toHaveBeenCalledOnce());
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'codex', authMethod: 'none', baseUrl: 'http://127.0.0.1:11434/v1',
      modelsUrl: 'http://localhost:11434/v1/models',
    }));
    expect(vi.mocked(toast.info).mock.lastCall![0]).toBe('settings.providers.models.withdrawn.refreshFound');
    expect(vi.mocked(updateCustomProvider).mock.calls[0]![0].runtimes.codex!.models
      .filter(model => model.missingUpstream).map(model => model.id)).toEqual(['old-a']);
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Old A')).toBeTruthy();
    answerRemoval([{ agent: 'codex', modelId: 'old-a' }], ['old-a']);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(2));
    expect(vi.mocked(updateCustomProvider).mock.lastCall![2]).toMatchObject({
      source: 'manual-settings', removeWithdrawnModels: [{ agent: 'codex', modelId: 'old-a' }],
    });
    expect(resetModelVisibilities).toHaveBeenCalledWith(provider.id, [{ agent: 'codex', modelId: 'old-a' }]);
    expect(disable).toHaveBeenCalledWith({ kind: 'model', providerId: provider.id, modelIds: ['old-a'], disabled: false });
    expect(toast.success).toHaveBeenLastCalledWith('settings.providers.models.withdrawn.removed');
  });

  it.each([
    ['a non-loopback models URL', { baseUrl: 'http://127.0.0.1:11434/v1', modelsUrl: 'https://gateway.example/v1/models' }],
    ['a second runtime with a non-loopback upstream', { baseUrl: 'http://127.0.0.1:11434/v1', piBaseUrl: 'https://gateway.example/v1' }],
  ] as const)('does not offer removal for a no-auth connection with %s', async (_name, runtime) => {
    const config = withdrawnConfig();
    config.auth = { method: 'none' };
    config.runtimes.codex!.baseUrl = runtime.baseUrl;
    if ('modelsUrl' in runtime) config.runtimes.codex!.modelsUrl = runtime.modelsUrl;
    if ('piBaseUrl' in runtime) {
      config.runtimes.pi = { baseUrl: runtime.piBaseUrl, models: structuredClone(config.runtimes.codex!.models) };
    }
    const provider = buildUserProvider(config, {});
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: current, complete: true }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('removes only the confirmed withdrawn models and clears their saved choices', async () => {
    const provider = selectWithdrawnProvider();
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: current, complete: true }));
    const disable = vi.fn(async () => ({ ok: true as const }));
    window.electronAPI.maker.setModelDisable = disable;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(toast.info).toHaveBeenCalledOnce());
    expect(vi.mocked(toast.info).mock.lastCall![0]).toBe('settings.providers.models.withdrawn.refreshFound');
    expect(vi.mocked(updateCustomProvider).mock.calls[0]![0].runtimes.codex!.models
      .filter(model => model.missingUpstream).map(model => model.id)).toEqual(['old-a']);
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    const boxes = within(dialog).getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    expect(within(dialog).getByText('Old A')).toBeTruthy();
    expect(within(dialog).queryByText('Manual')).toBeNull();
    expect((boxes[1] as HTMLInputElement).checked).toBe(true);
    answerRemoval([{ agent: 'codex', modelId: 'old-a' }], ['old-a']);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(2));
    expect(vi.mocked(updateCustomProvider).mock.lastCall![2]).toMatchObject({
      source: 'manual-settings', removeWithdrawnModels: [{ agent: 'codex', modelId: 'old-a' }],
    });
    expect(resetModelVisibilities).toHaveBeenCalledWith(provider.id, [{ agent: 'codex', modelId: 'old-a' }]);
    expect(disable).toHaveBeenCalledWith({ kind: 'model', providerId: provider.id, modelIds: ['old-a'], disabled: false });
    expect(toast.success).toHaveBeenLastCalledWith('settings.providers.models.withdrawn.removed');
  });

  it('removes a model only from the runtime whose catalog stopped listing it', async () => {
    const config = withdrawnConfig();
    config.runtimes.pi = structuredClone(config.runtimes.codex!);
    const provider = buildUserProvider(config, {});
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    window.electronAPI.maker.fetchProviderModels = vi.fn(async (input: { agent: string }) => ({
      ok: true, complete: true,
      models: input.agent === 'pi' ? [...current, { id: 'old-a', name: 'Old A' }] : current,
    }));
    const disable = vi.fn(async () => ({ ok: true as const }));
    window.electronAPI.maker.setModelDisable = disable;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(toast.info).toHaveBeenCalledOnce());
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    answerRemoval([{ agent: 'codex', modelId: 'old-a' }], []);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(2));
    expect(vi.mocked(updateCustomProvider).mock.lastCall![2]?.removeWithdrawnModels)
      .toEqual([{ agent: 'codex', modelId: 'old-a' }]);
    expect(resetModelVisibilities).toHaveBeenCalledWith(provider.id, [{ agent: 'codex', modelId: 'old-a' }]);
    expect(disable).not.toHaveBeenCalled();
  });

  it.each([
    ['batches provider-wide cleanup', 600, 2],
    ['reports a stale review', 0, 0],
  ] as const)('%s after Main applies the removal', async (_name, gone, batches) => {
    selectWithdrawnProvider();
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: current, complete: true }));
    const disable = vi.fn<typeof window.electronAPI.maker.setModelDisable>(async () => ({ ok: true as const }));
    window.electronAPI.maker.setModelDisable = disable;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(toast.info).toHaveBeenCalledOnce());
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    const ids = Array.from({ length: gone }, (_, index) => `m-${index}`);
    answerRemoval(ids.map(modelId => ({ agent: 'codex' as const, modelId })), ids);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(disable).toHaveBeenCalledTimes(batches));
    expect(disable.mock.calls.every(([input]) => input.kind === 'model' && input.modelIds.length <= 512)).toBe(true);
    if (gone === 0) expect(toast.info).toHaveBeenLastCalledWith('settings.providers.models.withdrawn.stale');
  });

  it('leaves a suspicious withdrawal unselected so nothing is removed by default', async () => {
    selectWithdrawnProvider();
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: [], complete: true }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(toast.info).toHaveBeenCalledOnce());
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('settings.providers.models.withdrawn.suspicious')).toBeTruthy();
    const boxes = within(dialog).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(5);
    expect(boxes.every(box => !box.checked)).toBe(true);
    expect((within(dialog).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' }) as HTMLButtonElement).disabled).toBe(true);
    expect(updateCustomProvider).toHaveBeenCalledOnce();
  });

  const miniMaxConfig = () => ({
    id: 'minimax-api', name: 'My MiniMax', runtimes: {
      codex: { baseUrl: 'https://api.minimax.io/v1', wireProtocol: 'openai-chat' as const,
        models: [{ id: 'MiniMax-M3', name: 'My chat', defaultEnabled: false }] },
    },
  });
  function selectSpeechProvider(
    config: CustomProviderConfig = miniMaxConfig(),
    modelRegistry = BUNDLED_CATALOG.modelRegistry,
  ) {
    const provider = buildUserProvider(config, { modelRegistry });
    providerSnapshotState.customOverride = { ...provider, connected: true,
      availableMediaModelIds: provider.audioModels?.map(model => model.id) ?? [] };
    providerSnapshotState.order = [provider.id, 'xd'];
  }
  it.each(['missing', 'discovered', 'hidden', 'explicit-other'] as const)(
    'manual refresh handles %s speech without changing saved switches', async kind => {
      const config = miniMaxConfig();
      if (kind === 'hidden') config.runtimes.codex.models.push({
        id: 'speech-2.8-hd', name: 'My hidden voice', defaultEnabled: false,
      });
      selectSpeechProvider(config);
      const discovered = kind === 'discovered'
        ? [{ id: 'new-voice', name: 'New voice', discoveredMetadata: { mode: 'audio_speech' as const } }]
        : kind === 'explicit-other'
          ? [{ id: 'speech-2.8-turbo', name: 'Not TTS', discoveredMetadata: { mode: 'other' as const } }]
          : [];
      window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: [
        { id: 'MiniMax-M3', name: 'Upstream name' }, ...discovered,
      ] }));
      if (kind === 'missing') vi.mocked(updateCustomProvider).mockResolvedValueOnce({
        ok: true, speechReferenceAdded: true,
      });
      const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      expect(updateCustomProvider).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
      const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
      expect(saved.name).toBe(config.name);
      expect(saved.runtimes.codex!.models.find(model => model.id === 'MiniMax-M3')).toMatchObject(config.runtimes.codex.models[0]);
      const speech = buildUserProvider(saved, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).audioModels?.filter(model => model.mode === 'audio_speech') ?? [];
      expect(speech.map(model => model.id)).toEqual(kind === 'missing' ? []
        : kind === 'discovered' ? ['new-voice'] : kind === 'hidden' ? ['speech-2.8-hd'] : []);
      if (kind === 'hidden') expect(speech[0].defaultEnabled).toBe(false);
      expect(setModelVisibilities).not.toHaveBeenCalled();
      expect(vi.mocked(updateCustomProvider).mock.lastCall![2])
        .toEqual({ source: 'manual-settings', speechReferenceRefreshAgents: ['codex'] });
      if (kind === 'missing') {
        expect(toast.success).toHaveBeenLastCalledWith('settings.providers.models.refreshSpeechAdded');
        const persisted = structuredClone(saved);
        persisted.runtimes.codex!.models.push({ id: 'speech-2.8-turbo', name: 'Speech 2.8 Turbo', defaultEnabled: true });
        selectSpeechProvider(persisted);
        view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.refreshAria' })); });
        expect(vi.mocked(updateCustomProvider).mock.lastCall![0].runtimes.codex!.models.map(model => model.id))
          .toEqual(persisted.runtimes.codex!.models.map(model => model.id));
      }
    },
  );
  it('does not append a reference beside newly discovered Server-only speech', async () => {
    const config = miniMaxConfig();
    const discovered = { id: 'server-only-new-speech', name: 'New speech' };
    const modelRegistry: ModelRegistry = {
      ...BUNDLED_CATALOG.modelRegistry!,
      baseModels: [...BUNDLED_CATALOG.modelRegistry!.baseModels!,
        { id: discovered.id, aliases: [], defaults: { mode: 'audio_speech' } }],
    };
    selectSpeechProvider(config, modelRegistry);
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: [discovered] }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
    expect(vi.mocked(updateCustomProvider).mock.lastCall![2])
      .toEqual({ source: 'manual-settings', speechReferenceRefreshAgents: ['codex'] });
    expect(buildUserProvider(saved, { modelRegistry }).audioModels?.map(model => model.id))
      .toEqual([discovered.id]);
    expect(saved.runtimes.codex!.models.find(model => model.id === discovered.id)?.mode).toBeUndefined();
    expect(saved.runtimes.codex!.models.find(model => model.id === 'MiniMax-M3'))
      .toMatchObject(config.runtimes.codex.models[0]);
  });
  it.each([
    ['codex', true, 'audio_speech'],
    ['codex', false, 'audio_speech'],
    ['pi', false, 'audio_speech'],
    ['codex', false, 'audio_transcription'],
  ] as const)('respects current Registry audio on %s (enabled=%s, mode=%s)', async (agent, defaultEnabled, mode) => {
    const config: CustomProviderConfig = miniMaxConfig();
    const savedAudio = { id: 'server-only-audio', name: 'My saved audio', defaultEnabled };
    const runtime = config.runtimes[agent] ??= { baseUrl: 'https://proxy.example/v1', models: [] };
    runtime.models.push(savedAudio);
    const modelRegistry: ModelRegistry = {
      schemaVersion: 5, updatedAt: '2026-10-23T00:00:00Z', models: [],
      baseModels: [{ id: savedAudio.id, aliases: [], defaults: { mode } }],
    };
    selectSpeechProvider(config, modelRegistry);
    expect(providerSnapshotState.customOverride!.audioModels).toEqual([
      expect.objectContaining({ id: savedAudio.id, mode, defaultEnabled, sourceAgent: agent }),
    ]);
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: [] }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
    expect(saved.runtimes[agent]!.models.find(model => model.id === savedAudio.id)).toEqual(savedAudio);
    expect(saved.runtimes.codex!.models.some(model => model.id === 'speech-2.8-turbo'))
      .toBe(false);
    expect(buildUserProvider(saved, { modelRegistry }).audioModels)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: savedAudio.id, mode, defaultEnabled })]));
    expect(setModelVisibilities).not.toHaveBeenCalled();
  });
  it.each(['proxy', 'oauth', 'disabled-route'] as const)(
    'does not offer or auto-add speech for an unconfirmed %s connection', async kind => {
      const config = miniMaxConfig();
      if (kind === 'proxy') config.runtimes.codex.baseUrl = 'https://proxy.example/v1';
      selectSpeechProvider(config);
      if (kind === 'oauth') providerSnapshotState.customOverride!.auth = { method: 'oauth' };
      if (kind === 'disabled-route') providerSnapshotState.customOverride!.routing.codex!.disabled = true;
      window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true,
        models: [{ id: 'MiniMax-M3', name: 'Chat' }] }));
      render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      expect(screen.queryByRole('button', { name: 'settings.providers.speechSetup.add' })).toBeNull();
      fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.models.manage.menu' }), { key: 'ArrowDown' });
      expect(screen.queryByRole('menuitem', { name: 'settings.providers.speechSetup.add' })).toBeNull();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.refreshAria' })); });
      const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
      expect(buildUserProvider(saved).audioModels ?? []).toEqual([]);
    },
  );
  it.each([0, 1])('moves manual speech additions into management with %s saved models', async count => {
    const config = miniMaxConfig();
    if (!count) config.runtimes.codex.models = [];
    selectSpeechProvider(config);
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: false }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'settings.providers.speechSetup.add' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.models.manage.menu' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.speechSetup.add' }));
    expect(await screen.findByRole('dialog', { name: 'settings.providers.speechSetup.add' })).toBeTruthy();
    expect(await screen.findByRole('checkbox', { name: /speech-2.8-turbo/ })).toBeTruthy();
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });
  it('keeps an empty speech connection visible through suspend and resume', async () => {
    const config = miniMaxConfig();
    config.runtimes.codex.models = [];
    selectSpeechProvider(config);
    const setModelDisable = vi.fn<typeof window.electronAPI.maker.setModelDisable>(async input => {
      if (input.kind === 'provider')
        providerSnapshotState.customOverride = { ...providerSnapshotState.customOverride!, suspended: input.disabled };
      return { ok: true as const };
    });
    window.electronAPI.maker.setModelDisable = setModelDisable;
    const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.menu.disableProvider' })); });
    expect(setModelDisable).toHaveBeenLastCalledWith({ kind: 'provider', providerId: config.id, disabled: true });
    view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(await screen.findByText('settings.providers.detail.suspendedBanner')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.providers.models.refreshAria' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.models.manage.menu' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.enableProvider' })); });
    expect(setModelDisable).toHaveBeenLastCalledWith({ kind: 'provider', providerId: config.id, disabled: false });
    view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(screen.queryByText('settings.providers.detail.suspendedBanner')).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.models.manage.menu' }), { key: 'ArrowDown' });
    expect(await screen.findByRole('menuitem', { name: 'settings.providers.speechSetup.add' })).toBeTruthy();
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(setModelVisibilities).not.toHaveBeenCalled();
  });
  it.each(['hidden-other-runtime', 'failed-target'] as const)(
    'does not supplement a reference across runtimes: %s', async kind => {
      const config: CustomProviderConfig = miniMaxConfig();
      config.runtimes.pi = { baseUrl: 'https://proxy.example/v1', models: [
        { id: 'my-speech', name: 'Saved name', mode: 'audio_speech',
          nativeApi: 'openai-audio-speech', defaultEnabled: false },
      ] };
      if (kind === 'failed-target') config.runtimes.pi.models = [{ id: 'my-chat', name: 'My chat' }];
      selectSpeechProvider(config);
      window.electronAPI.maker.fetchProviderModels = vi.fn(async request => (
        kind === 'failed-target' && request.agent === 'codex' ? { ok: false, status: 401 }
          : { ok: true, models: [{ id: 'another-chat', name: 'Another chat' }] }
      ));
      render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
      const saved = vi.mocked(updateCustomProvider).mock.lastCall![0];
      expect(saved.runtimes.codex!.models.some(model => model.id === 'speech-2.8-turbo')).toBe(false);
      expect(saved.runtimes.pi!.models).toEqual(expect.arrayContaining(config.runtimes.pi.models));
      expect(vi.mocked(updateCustomProvider).mock.lastCall![2])
        .toEqual({ source: 'manual-settings', speechReferenceRefreshAgents: kind === 'failed-target' ? ['pi'] : ['codex', 'pi'] });
      expect(setModelVisibilities).not.toHaveBeenCalled();
    },
  );
  it('keeps speech additions out of native subscription management', async () => {
    selectSpeechProvider();
    providerSnapshotState.customOverride = { ...providerSnapshotState.customOverride!,
      id: 'openai', source: 'builtin', auth: { method: 'oauth', native: 'codex' }, routing: {} };
    providerSnapshotState.order = ['openai', 'xd'];
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'settings.providers.speechSetup.add' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.models.manage.menu' }), { key: 'ArrowDown' });
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'settings.providers.speechSetup.add' })).toBeNull();
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });
  it.each([401, 500])('does not add references when discovery fails with HTTP %s', async status => {
    selectSpeechProvider();
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: false, status }));
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('settings.providers.models.refreshFailed');
    expect(toast.success).not.toHaveBeenCalled();
  });
  it.each(['cancel', 'interrupt', 'idle', 'no-add-on-retry'] as const)(
    'confirms speech refresh Host changes: %s', async action => {
      const config: CustomProviderConfig = { id: 'openai-api', name: 'My OpenAI', runtimes: {
        codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [{ id: 'chat-model', name: 'My chat', defaultEnabled: false }] },
      } };
      selectSpeechProvider(config);
      window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true,
        models: [{ id: 'chat-model', name: 'Upstream chat' }] }));
      if (action !== 'idle') vi.mocked(updateCustomProvider).mockResolvedValueOnce({ ok: false,
        confirmationRequired: 'codex-image-generation-reload', busyCount: 1 });
      vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true,
        ...(action !== 'no-add-on-retry' ? { speechReferenceAdded: true } : {}) });
      confirmSpy.mockResolvedValue(action !== 'cancel');
      render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
      const saved = vi.mocked(updateCustomProvider).mock.calls[0][0];
      expect(saved.runtimes.codex!.models[0]).toMatchObject(config.runtimes.codex!.models[0]);
      expect(updateCustomProvider).toHaveBeenNthCalledWith(1, saved, {}, {
        source: 'manual-settings', speechReferenceRefreshAgents: ['codex'],
      });
      expect(confirmSpy).toHaveBeenCalledTimes(action === 'idle' ? 0 : 1);
      if (action !== 'idle') expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
        title: 'settings.providers.custom.imageGenerationReload.title',
        confirmText: 'settings.providers.custom.imageGenerationReload.interrupt',
        cancelText: 'settings.providers.custom.imageGenerationReload.cancel',
      }));
      expect(updateCustomProvider).toHaveBeenCalledTimes(action === 'cancel' || action === 'idle' ? 1 : 2);
      if (action === 'interrupt' || action === 'no-add-on-retry') {
        expect(updateCustomProvider).toHaveBeenNthCalledWith(2, saved, {}, {
          source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt',
          speechReferenceRefreshAgents: ['codex'],
        });
      }
      expect(toast.error).not.toHaveBeenCalled();
      if (action === 'cancel') {
        expect(toast.success).not.toHaveBeenCalled();
        expect(refetchProvidersSpy).not.toHaveBeenCalled();
      } else {
        expect(toast.success).toHaveBeenCalledWith(action === 'no-add-on-retry'
          ? 'settings.providers.models.refreshNoNew' : 'settings.providers.models.refreshSpeechAdded');
        expect(refetchProvidersSpy).toHaveBeenCalledOnce();
      }
      expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'settings.providers.models.refreshAria' }).hasAttribute('disabled')).toBe(false);
    },
  );
  it('keeps a recovery action accessible when the first complete catalog could not be published', async () => {
    providerSnapshotState.loading = true;
    providerSnapshotState.error = { reason: 'storage-quota' };
    refetchProvidersSpy.mockResolvedValue(true);
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    expect(screen.getByRole('status').textContent).toContain('catalogRecovery.quota');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.catalogRecovery.retry' }));
    });
    expect(refetchProvidersSpy).toHaveBeenCalledOnce();
    expect(screen.queryByRole('switch', { name: 'Custom model' })).toBeNull();
  });

  it('does not offer cleanup for a complete chat list when the Flash probe times out', async () => {
    const config = withdrawnConfig();
    const runtime = config.runtimes.codex!;
    runtime.baseUrl = 'https://open.bigmodel.cn/api/paas/v4';
    runtime.catalogPresetId = 'zhipu-glm-cn';
    runtime.models.push({ id: 'glm-realtime-flash', name: 'Flash', listedUpstream: true, missingUpstream: true });
    selectSpeechProvider(config);
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({
      ok: true, complete: true, models: current, glmFlashProbe: 'unknown' as const, listingReceipt: 'partial',
    }));
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    expect(toast.info).not.toHaveBeenCalled();
    expect(vi.mocked(updateCustomProvider).mock.calls[0][2]?.listingReceipts).toEqual({ codex: 'partial' });
  });

  it.each(['unavailable', 'unknown'] as const)('handles %s Flash access independently of a failed chat refresh', async access => {
    const chat = { id: 'glm-5', name: 'My chat', defaultEnabled: false };
    selectSpeechProvider({
      id: 'glm', name: 'GLM', runtimes: { codex: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        catalogPresetId: 'zhipu-glm-cn', models: [chat,
          { id: 'gone', name: 'Gone', listedUpstream: true, missingUpstream: true },
          { id: 'gone2', name: 'Gone 2', listedUpstream: true, missingUpstream: true },
          { id: 'glm-realtime-flash', name: 'My Flash', nameExplicit: true,
          discoveredMetadata: { mode: 'realtime', modalities: { input: ['audio'], output: ['audio'] } } }] } },
    });
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({
      ok: false, code: 'AUTH_INVALID' as const, glmFlashProbe: access,
    }));
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    expect(toast.error).toHaveBeenCalledWith('providerError.AUTH_INVALID');
    expect(toast.success).not.toHaveBeenCalled();
    if (access === 'unknown') {
      expect(updateCustomProvider).not.toHaveBeenCalled();
    } else {
      expect(updateCustomProvider).toHaveBeenCalledOnce();
      const models = vi.mocked(updateCustomProvider).mock.calls[0][0].runtimes.codex!.models;
      expect(models).toContainEqual(expect.objectContaining(chat));
      const flash = models.find(m => m.id === 'glm-realtime-flash');
      expect(flash).toMatchObject({ name: 'My Flash', discoveredMetadata: { mode: 'realtime' } });
      expect(flash!.discoveredMetadata).not.toHaveProperty('modalities');
      expect(models.filter(model => model.missingUpstream).map(model => model.id)).toEqual(['gone', 'gone2']);
      expect(toast.info).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['oauth', 'AUTH_INVALID', 'settings.providers.models.refreshReconnect'],
    ['apiKey', 'AUTH_INVALID', 'providerError.AUTH_INVALID'],
    ['oauth', 'UPSTREAM_ERROR', 'providerError.UPSTREAM_ERROR'],
    ['oauth', 'UPSTREAM_UNREACHABLE', 'providerError.UPSTREAM_UNREACHABLE'],
  ] as const)('explains %s refresh failure %s and allows recovery', async (method, code, message) => {
    const oauth = providerPresetOAuth('github-copilot')!;
    providerSnapshotState.customOverride = {
      id: 'copilot-saved', name: 'Copilot', source: 'user', agents: ['codex'], connected: true,
      auth: method === 'oauth' ? { method, oauth } : { method },
      routing: { codex: { upstream: 'https://api.enterprise.githubcopilot.com', authStrategy: 'oauth-token' } },
      models: { codex: [{ id: 'old-model', name: 'Old', contextWindow: 64000, efforts: [], defaultEffort: null, defaultEnabled: false }] },
    };
    providerSnapshotState.order = ['copilot-saved', 'xd'];
    const fetchModels = vi.fn().mockResolvedValueOnce({ ok: false, code, status: 401, detail: 'synthetic-secret' })
      .mockResolvedValue({ ok: true, models: [{ id: 'new-model', name: 'New' }] });
    Object.assign(window.electronAPI.maker, { fetchProviderModels: fetchModels });
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('synthetic-secret');
    const refresh = screen.getByRole('button', { name: 'settings.providers.models.refreshAria' });
    expect(refresh.hasAttribute('disabled')).toBe(false);
    await act(async () => { fireEvent.click(refresh); });
    expect(updateCustomProvider).toHaveBeenCalledOnce();
    expect(vi.mocked(updateCustomProvider).mock.calls[0][0].runtimes.codex!.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'old-model', defaultEnabled: false }), expect.objectContaining({ id: 'new-model' }),
    ]));
    expect(toast.success).toHaveBeenCalledWith('settings.providers.models.refreshAdded');
  });

  it.each([false, true])('preserves multi-runtime refresh semantics (partial success: %s)', async partialSuccess => {
    const oauth = providerPresetOAuth('github-copilot')!;
    const model = { id: 'old-model', name: 'Old', contextWindow: 64000, efforts: [], defaultEffort: null, defaultEnabled: false };
    const route = { upstream: 'https://api.enterprise.githubcopilot.com', authStrategy: 'oauth-token' as const };
    providerSnapshotState.customOverride = {
      id: 'copilot-mixed', name: 'Copilot', source: 'user', agents: ['codex', 'pi'], connected: true,
      auth: { method: 'oauth', oauth }, routing: { codex: route, pi: route },
      models: { codex: [model], pi: [model] },
    };
    providerSnapshotState.order = ['copilot-mixed', 'xd'];
    Object.assign(window.electronAPI.maker, { fetchProviderModels: vi.fn()
      .mockResolvedValueOnce({ ok: false, code: 'UPSTREAM_ERROR', status: 503 })
      .mockResolvedValueOnce(partialSuccess ? { ok: true, models: [{ id: 'new-model', name: 'New' }] }
        : { ok: false, code: 'AUTH_INVALID', status: 401 }) });
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
    if (partialSuccess) {
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledWith('settings.providers.models.refreshAdded');
      expect(updateCustomProvider).toHaveBeenCalledOnce();
      const saved = vi.mocked(updateCustomProvider).mock.calls[0][0];
      expect(saved.runtimes.codex!.models).toEqual([expect.objectContaining({ id: 'old-model', defaultEnabled: false })]);
      expect(saved.runtimes.pi!.models).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'new-model' })]));
    } else {
      expect(toast.error).toHaveBeenCalledWith('settings.providers.models.refreshReconnect');
      expect(updateCustomProvider).not.toHaveBeenCalled();
    }
  });

  it.each(['first', 'last'] as const)('keeps saved model settings when the connection changes during the %s runtime catalog', async position => {
    const config = withdrawnConfig();
    config.runtimes.pi = structuredClone(config.runtimes.codex!);
    const provider = buildUserProvider(config, {});
    providerSnapshotState.customOverride = { ...provider, connected: true };
    providerSnapshotState.order = [provider.id, 'xd'];
    const changed = { ok: false, code: 'UNKNOWN', detail: 'model discovery context changed' };
    const listed = { ok: true, models: current, complete: true, listingReceipt: 'receipt' };
    const fetchModels = vi.fn().mockResolvedValue(listed);
    if (position === 'last') fetchModels.mockResolvedValueOnce(listed);
    fetchModels.mockResolvedValueOnce(changed);
    window.electronAPI.maker.fetchProviderModels = fetchModels;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    const refresh = await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' });
    await act(async () => { fireEvent.click(refresh); });
    await waitFor(() => expect((refresh as HTMLButtonElement).disabled).toBe(false));
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('settings.providers.models.refreshFailed');
    expect(refetchProvidersSpy).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(refresh); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
  });

  it('leaves a revoked Flash model for the next refresh when the connection changes before saving', async () => {
    const runtime = { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', catalogPresetId: 'zhipu-glm-cn', models: [
      { id: 'glm-5', name: 'Chat' }, { id: 'glm-realtime-flash', name: 'Flash',
        discoveredMetadata: { mode: 'realtime' as const, modalities: { input: ['audio'], output: ['audio'] } } },
    ] };
    selectSpeechProvider({ id: 'glm', name: 'GLM', runtimes: {
      codex: { ...runtime, wireProtocol: 'openai-responses' }, pi: { ...structuredClone(runtime), wireProtocol: 'openai-chat' },
    } });
    const revoked = { ok: true, models: [{ id: 'glm-5', name: 'Chat' }], complete: true, glmFlashProbe: 'unavailable' as const };
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue(revoked)
      .mockResolvedValueOnce(revoked)
      .mockResolvedValueOnce({ ok: false, code: 'UNKNOWN', detail: 'model discovery context changed' });
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    const refresh = await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' });
    await act(async () => { fireEvent.click(refresh); });
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(refetchProvidersSpy).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(refresh); });
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
    for (const saved of Object.values(vi.mocked(updateCustomProvider).mock.calls[0]![0].runtimes)) {
      expect(saved!.models.find(model => model.id === 'glm-realtime-flash')?.discoveredMetadata).not.toHaveProperty('modalities');
    }
  });

  it.each([
    ['openrouter-existing', 'oauth', true],
    ['openrouter-new', 'oauth', false],
    ['openrouter-reconnected', 'oauth', true],
    ['openrouter-retry', 'oauth', true],
    ['openrouter-key', 'apiKey', true],
    ['nous-existing', 'oauth', true],
  ] as const)('%s can refresh models using its saved %s connection (existing models: %s)', async (id, method, hasModels) => {
    const isNous = id.startsWith('nous');
    const oauth = providerPresetOAuth(isNous ? 'nous' : 'openrouter')!;
    const baseUrl = isNous ? 'https://inference-api.nousresearch.com/v1' : 'https://openrouter.ai/api/v1';
    providerSnapshotState.customOverride = {
      id, name: id, source: 'user', agents: ['codex'], connected: true,
      auth: method === 'oauth' ? { method, oauth } : { method },
      routing: { codex: { upstream: baseUrl, modelsUrl: `${baseUrl}/models`, authStrategy: method === 'oauth' ? 'oauth-token' : 'api-key-header' } },
      models: { codex: hasModels ? [{ id: 'old-model', name: 'Old', contextWindow: 64000, efforts: [], defaultEffort: null, defaultEnabled: false }] : [] },
    };
    providerSnapshotState.order = [id, 'xd'];
    const fetchModels = vi.fn(async () => ({ ok: true, models: [
      { id: 'old-model', name: 'Old' },
      { id: 'new-model', name: 'New', discoveredMetadata: { nativeApi: 'openai-responses' } },
      { id: 'chat-model', name: 'Chat', discoveredMetadata: { nativeApi: 'openai-completions' } },
    ] }));
    if (id === 'openrouter-retry') fetchModels.mockResolvedValueOnce({ ok: false, models: [] });
    Object.assign(window.electronAPI.maker, { fetchProviderModels: fetchModels });
    if (id === 'openrouter-reconnected') providerSnapshotState.customOverride.connected = false;
    const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    if (id === 'openrouter-reconnected') {
      providerSnapshotState.customOverride.connected = true;
      view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    }
    const refresh = await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' });
    await act(async () => { fireEvent.click(refresh); });
    if (id === 'openrouter-retry') {
      expect(updateCustomProvider).not.toHaveBeenCalled();
      expect((refresh as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { fireEvent.click(refresh); });
      expect(fetchModels).toHaveBeenCalledTimes(2);
    }
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({
      savedProviderId: id, authMethod: method, baseUrl, modelsUrl: `${baseUrl}/models`,
    }));
    if (method === 'oauth') expect(readCustomProviderKey).not.toHaveBeenCalled();
    expect(updateCustomProvider).toHaveBeenCalledWith(expect.objectContaining({ id,
      ...(method === 'oauth' ? { auth: { method, oauth } } : {}),
      runtimes: expect.objectContaining({ codex: expect.objectContaining({ models: expect.arrayContaining([
        expect.objectContaining({ id: 'new-model', discoveredMetadata: { nativeApi: 'openai-responses' } }),
        ...(hasModels ? [expect.objectContaining({ id: 'old-model', contextWindow: 64000, defaultEnabled: false })] : []),
      ]) }) }),
    }), {}, { source: 'manual-settings' });
    const saved = vi.mocked(updateCustomProvider).mock.calls[0]![0];
    for (const modelId of ['new-model', 'chat-model']) {
      const model = saved.runtimes.codex?.models.find(model => model.id === modelId);
      expect(model).toBeDefined();
      expect(model).not.toHaveProperty('defaultEnabled');
    }
    const projected = buildUserProvider(saved).models.codex!;
    expect(projected.find(model => model.id === 'new-model')?.defaultEnabled).toBe(true);
    expect(projected.find(model => model.id === 'chat-model')?.defaultEnabled).toBe(true);
    if (hasModels) expect(projected.find(model => model.id === 'old-model')?.defaultEnabled).toBe(false);
    expect(refetchProvidersSpy).toHaveBeenCalled();
  });
  it.each(['first setup', 'old key retained', 'old row removed while suspended'])(
    'manages bound Gemini images after %s', async state => {
      const legacyConnected = state === 'old key retained';
      const legacySuspended = state === 'old row removed while suspended';
      providerSnapshotState.customOverride = {
        id: 'new-google', name: 'Google Gemini API', source: 'user', connected: true,
        auth: { method: 'apiKey' }, agents: ['codex'], routing: {}, models: { codex: [] },
      };
      providerSnapshotState.legacyGemini = {
        id: 'gemini', name: 'My old Gemini', source: 'builtin', connected: legacyConnected,
        auth: { method: 'apiKey' }, agents: [], routing: {}, models: {},
        imageModels: [{ id: 'gemini-image-test', name: 'Gemini image test' }],
        availableMediaModelIds: legacySuspended ? [] : ['gemini-image-test'],
        suspended: legacySuspended,
        removed: legacySuspended || undefined,
        geminiImageSettingsConnectionId: 'new-google',
      };
      providerSnapshotState.order = ['new-google', 'gemini', 'xd'];
      const setModelDisable = vi.fn<typeof window.electronAPI.maker.setModelDisable>().mockResolvedValue({ ok: true });
      window.electronAPI.maker.setModelDisable = setModelDisable;
      const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);

      if (legacySuspended) {
        fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.enableProvider' }));
        expect(setModelDisable).toHaveBeenCalledWith({ kind: 'provider', providerId: 'gemini', disabled: false });
        providerSnapshotState.legacyGemini = {
          ...providerSnapshotState.legacyGemini,
          suspended: false,
          availableMediaModelIds: ['gemini-image-test'],
        };
        view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      }

      const imageSwitch = await screen.findByRole('switch', { name: 'Gemini image test' });
      fireEvent.click(imageSwitch);
      expect(setModelDisable).toHaveBeenCalledWith({
        kind: 'model',
        providerId: 'gemini',
        modelIds: ['gemini-image-test'],
        disabled: true,
      });
      if (legacyConnected) {
        fireEvent.click(screen.getByRole('button', { name: /^My old Gemini/ }));
        expect(screen.queryByText('Gemini image test')).toBeNull();
        fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
        expect(await screen.findByRole('menuitem', { name: 'settings.providers.builtinApiKey.replaceKey' })).toBeTruthy();
        expect(screen.queryByRole('menuitem', { name: 'settings.providers.menu.disableProvider' })).toBeNull();
      } else {
        expect(screen.queryByRole('button', { name: /My old Gemini/ })).toBeNull();
      }
    });

  it('dims GPT Image 2 without a ready image channel, independently of chat connection', async () => {
    providerSnapshotState.order = ['custom', 'xd'];
    providerSnapshotState.customConnected = true;
    const view = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    await screen.findByRole('switch', { name: 'Custom model' });
    fireEvent.click(screen.getByRole('button', { name: 'newChat.modelSelector.category.image1' }));
    providerSnapshotState.customConnected = false;
    view.rerender(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    const imageRow = () => screen.getByText('GPT Image 2').closest('div.group')!;
    expect(imageRow().classList.contains('opacity-55')).toBe(true);
    expect(screen.getByText('GPT Image 2').getAttribute('style')).toBe(
      screen.getByText('Custom model').getAttribute('style'),
    );
    providerSnapshotState.mediaReady = true;
    view.rerender(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    expect(imageRow().classList.contains('opacity-55')).toBe(false);
    expect(screen.getByRole('switch', { name: 'Custom model' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    providerSnapshotState.mediaReady = false;
    providerSnapshotState.customConnected = true;
    view.rerender(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    expect(imageRow().classList.contains('opacity-55')).toBe(true);
    expect(screen.getByRole('switch', { name: 'Custom model' }).getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  it('keeps selections but blocks toggles when a connected source becomes unavailable', async () => {
    providerSnapshotState.order = ['custom', 'xd'];
    const view = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    let toggle = (await screen.findByRole('switch', { name: 'Custom model' })) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('settings.providers.models.manage.selected:1')).toBeTruthy();
    providerSnapshotState.customConnected = false;
    view.rerender(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    toggle = screen.getByRole('switch', { name: 'Custom model' }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('settings.providers.models.manage.selected:0')).toBeTruthy();
    fireEvent.click(toggle);
    expect(setModelVisibilities).not.toHaveBeenCalled();
    expect(screen.getByText('settings.providers.models.manage.connectionRequired')).toBeTruthy();
    providerSnapshotState.customConnected = true;
    view.rerender(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    expect(
      (screen.getByRole('switch', { name: 'Custom model' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(screen.queryByText('settings.providers.models.manage.connectionRequired')).toBeNull();
    expect(screen.getByRole('switch', { name: 'Custom model' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.getByText('settings.providers.models.manage.selected:1')).toBeTruthy();
    expect(setModelVisibilities).not.toHaveBeenCalled();
  });

  it('says the key may be missing when the Host stopped a disconnect part way', async () => {
    providerSnapshotState.order = ['custom', 'xd'];
    confirmSpy.mockResolvedValue(true);
    const disconnect = vi.fn(async () => {
      throw new Error("Error invoking remote method 'maker:provider:custom:disconnect': Error: [PRECONDITION_FAILED] credentials-not-written");
    });
    window.electronAPI.maker.disconnectCustomProvider = disconnect;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' }));
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.providers.custom.toast.credentialsNotWritten'));
    expect(disconnect).toHaveBeenCalledWith('custom', expect.anything(), expect.anything());
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('首个可见供应商默认选中;未连接内置渠道不占行;零模型仍可手动刷新', async () => {
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
    expect(requestAutoRefreshSpy).toHaveBeenCalledWith('providers-open');

    expect(
      (await screen.findAllByText('settings.providers.xd.title')).length,
    ).toBeGreaterThanOrEqual(1);
    const identity = screen.getByTestId('provider-detail-identity');
    const metadata = screen.getByTestId('provider-detail-metadata');
    expect(identity.contains(metadata)).toBe(true);
    expect(identity.classList.contains('flex-auto')).toBe(true);
    expect(metadata.classList.contains('flex-wrap')).toBe(true);
    expect(screen.queryByText('Anthropic')).toBeNull();
    expect(screen.getByText('settings.providers.detail.emptyModels')).not.toBeNull();
    expect(screen.getByText('settings.providers.models.manage.title')).not.toBeNull();
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.providers.models.refreshBuiltinAria' }),
      );
    });
    expect(refreshBuiltinModelsSpy).toHaveBeenCalledWith('xd');
  });

  it.each(['success', 'prefetch-error'])(
    '本机没登录、借用另一台电脑时，模型清单与刷新都按那台电脑（%s）', async (outcome) => {
    providerSnapshotState.anthropicRunLocation = 'starforce';
    ownDevicesState.devices = [{ deviceId: 'starforce', name: 'Starforce', platform: 'darwin' }];
    ownDevicesState.catalogs = new Map([['starforce', {
      providers: [{
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'oauth' },
        routing: {},
        connected: true,
        remoteInvocationEnabled: true,
        models: {
          'claude-code': [
            { id: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 200_000, efforts: [], defaultEffort: null },
            { id: 'claude-haiku-5-5', name: 'Haiku 5.5', contextWindow: 200_000, efforts: [], defaultEffort: null },
          ],
        },
      } satisfies ProviderView],
      loading: false,
      error: null,
    }]]);
    const view = render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));

    const row = (await screen.findAllByText('Anthropic'))
      .map((label) => label.closest('button[aria-current]'))
      .find((button): button is HTMLButtonElement => button !== null)!;
    expect(row.textContent).toContain('settings.providers.models.modelCount:2');
    await act(async () => { fireEvent.click(row); });

    const models = await screen.findByTestId('borrowed-provider-models');
    expect(models.textContent).toContain('Opus 5.5');
    expect(models.textContent).toContain('Haiku 5.5');
    expect(screen.queryByText('settings.providers.detail.emptyModels')).toBeNull();

    if (outcome === 'prefetch-error') {
      evictDeviceProviders('starforce');
      (window.electronAPI as unknown as { deviceLink: unknown }).deviceLink = {
        invoke: vi.fn(async () => { throw new Error('remote catalog unavailable'); }),
      };
      refreshRemoteCatalogSpy.mockImplementationOnce(async (deviceId) => {
        await prefetchDeviceProviders(deviceId);
      });
    }
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.providers.models.refreshBuiltinAria' }),
      );
    });
    expect(refreshRemoteCatalogSpy).toHaveBeenCalledWith('starforce');
    expect(refreshBuiltinModelsSpy).not.toHaveBeenCalled();
    if (outcome === 'prefetch-error') {
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
        'settings.providers.models.refreshFailed',
        expect.objectContaining({ action: expect.objectContaining({ label: 'settings.providers.button.retry' }) }),
      ));
      const retry = vi.mocked(toast.error).mock.lastCall?.[1]?.action;
      ownDevicesState.catalogs.clear();
      view.rerender(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      expect(screen.queryByTestId('borrowed-provider-models')).toBeNull();
      await act(async () => { retry!.onClick(); });
      expect(refreshRemoteCatalogSpy).toHaveBeenCalledTimes(2);
      expect(refreshRemoteCatalogSpy).toHaveBeenLastCalledWith('starforce');
      expect(refreshBuiltinModelsSpy).not.toHaveBeenCalled();
    }
  });

  it('同一事件循环内连续点击刷新只启动一个请求', async () => {
    let resolveRefresh!: (value: { ok: true; providerId: 'xd' }) => void;
    const pendingRefresh = new Promise<{ ok: true; providerId: 'xd' }>((resolve) => {
      resolveRefresh = resolve;
    });
    refreshBuiltinModelsSpy.mockReturnValueOnce(pendingRefresh);
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));

    const button = await screen.findByRole('button', {
      name: 'settings.providers.models.refreshBuiltinAria',
    });
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(refreshBuiltinModelsSpy).toHaveBeenCalledTimes(1);
    const refreshingButton = screen.getByRole('button', {
      name: 'settings.providers.models.refreshingAria',
    });
    expect(refreshingButton.getAttribute('title')).toBe('settings.providers.models.refreshingAria');

    await act(async () => {
      resolveRefresh({ ok: true, providerId: 'xd' });
      await pendingRefresh;
    });
  });

  it('内置刷新失败按错误码区分文案:dev 禁网提示跳过,其余保持通用失败', async () => {
    refreshBuiltinModelsSpy.mockRejectedValueOnce(
      createIpcError('MODEL_CATALOG_FETCH_DISABLED', '模型目录远程拉取未启用'),
    );
    refreshBuiltinModelsSpy.mockRejectedValueOnce(new Error('network down'));
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.providers.models.refreshBuiltinAria' }),
      );
    });
    expect(toast.info).toHaveBeenLastCalledWith('settings.providers.models.refreshFetchDisabled');

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.providers.models.refreshBuiltinAria' }),
      );
    });
    expect(toast.error).toHaveBeenLastCalledWith('settings.providers.models.refreshFailed');
  });

  it('检测到本机 CLI 时左栏不显示建议，仍可打开添加供应商', async () => {
    scanResult = {
      detections: [{ cli: 'claude-cli', providerId: 'anthropic', installed: true, loggedIn: true }],
    };
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));

    const add = await screen.findByRole('button', { name: 'settings.providers.addProvider' });
    expect(window.electronAPI.maker.scanLocalCli).not.toHaveBeenCalled();
    expect(screen.queryByText('settings.providers.detect.groupLabel')).toBeNull();
    expect(screen.queryByText('settings.providers.detect.action')).toBeNull();
    fireEvent.click(add);
    expect(await screen.findByTestId('wizard-stub')).not.toBeNull();
  });

  it('首次记录可见项，并用方向键提交新的可见顺序', async () => {
    providerSnapshotState.order = ['anthropic', 'xd'];
    const view = render(
      React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)),
    );

    const handles = await screen.findAllByRole('button', {
      name: 'settings.providers.order.handle',
    });
    expect(setProviderOrderSpy).toHaveBeenCalledWith('owner-1', 1, ['custom']);
    await act(async () => {
      fireEvent.keyDown(handles[0]!, { key: 'ArrowDown' });
      await Promise.resolve();
    });
    expect(setProviderOrderSpy).toHaveBeenLastCalledWith('owner-1', 1, ['custom', 'xd']);
    const selectedRows = screen
      .getAllByRole('button')
      .filter((button) => button.getAttribute('aria-current') === 'true');
    expect(selectedRows).toHaveLength(1);
    expect(selectedRows[0]?.textContent).toContain('settings.providers.xd.title');
    expect(screen.queryByRole('button', { name: 'settings.providers.order.reset' })).toBeNull();

    await act(async () => {
      providerSnapshotState.order = ['custom', 'xd', 'anthropic'];
      view.rerender(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
      await Promise.resolve();
    });
    await act(async () => {
      providerSnapshotState.order = ['xd', 'custom', 'anthropic'];
      view.rerender(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
      await Promise.resolve();
    });
    const providerRows = screen
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('aria-current'));
    expect(providerRows[0]?.textContent).toContain('settings.providers.xd.title');
    expect(providerRows[1]?.textContent).toContain('Custom');
  });

  it('已有顺序快照挂载时不自动回写，避免旧窗口覆盖显式排序', async () => {
    providerSnapshotState.order = ['anthropic', 'custom', 'xd'];
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));

    await screen.findAllByRole('button', {
      name: 'settings.providers.order.handle',
    });
    expect(setProviderOrderSpy).not.toHaveBeenCalled();
  });

  it('写入结束后的同目录权威快照会结束乐观排序，以另一窗口的后写结果为准', async () => {
    let resolveOrderWrite!: (value: { ok: true }) => void;
    const orderWrite = new Promise<{ ok: true }>((resolve) => {
      resolveOrderWrite = resolve;
    });
    setProviderOrderSpy.mockReturnValueOnce(orderWrite);
    const view = render(
      React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)),
    );

    const handles = await screen.findAllByRole('button', {
      name: 'settings.providers.order.handle',
    });
    fireEvent.keyDown(handles[0]!, { key: 'ArrowDown' });
    let providerRows = screen
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('aria-current'));
    expect(providerRows[0]?.textContent).toContain('Custom');
    expect(providerRows[1]?.textContent).toContain('settings.providers.xd.title');

    await act(async () => {
      resolveOrderWrite({ ok: true });
      await orderWrite;
      await Promise.resolve();
    });
    expect(refetchProvidersSpy).toHaveBeenCalledOnce();

    await act(async () => {
      providerSnapshotState.order = ['anthropic', 'xd', 'custom'];
      view.rerender(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
      await Promise.resolve();
    });
    providerRows = screen
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('aria-current'));
    expect(providerRows[0]?.textContent).toContain('settings.providers.xd.title');
    expect(providerRows[1]?.textContent).toContain('Custom');
  });

  it.each(['首次记录可见项', '拖动排序'])('%s保存失败后重新读取已保存的顺序', async (step) => {
    const first = step === '首次记录可见项';
    providerSnapshotState.order = first ? ['anthropic', 'xd'] : ['anthropic', 'xd', 'custom'];
    setProviderOrderSpy.mockRejectedValueOnce(new Error('failed to persist provider order'));
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
    const handles = await screen.findAllByRole('button', { name: 'settings.providers.order.handle' });
    if (!first) fireEvent.keyDown(handles[0]!, { key: 'ArrowDown' });
    await waitFor(() => expect(refetchProvidersSpy).toHaveBeenCalledOnce());
    expect(setProviderOrderSpy).toHaveBeenCalledOnce();
  });

  it('切换数据 owner 后会按新 owner 重新记录可见项', async () => {
    providerSnapshotState.order = ['anthropic', 'xd'];
    const view = render(
      React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)),
    );
    await waitFor(() => {
      expect(setProviderOrderSpy).toHaveBeenCalledWith('owner-1', 1, ['custom']);
    });
    setProviderOrderSpy.mockClear();

    await act(async () => {
      authState.dataOwnerId = 'owner-2';
      view.rerender(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
      await Promise.resolve();
    });
    expect(setProviderOrderSpy).not.toHaveBeenCalled();

    await act(async () => {
      providerSnapshotState.dataOwnerId = 'owner-2';
      providerSnapshotState.ownerGeneration = 2;
      providerSnapshotState.order = ['xd'];
      view.rerender(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(setProviderOrderSpy).toHaveBeenCalledWith('owner-2', 2, ['custom']);
    });
  });
});
