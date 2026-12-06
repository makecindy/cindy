// @vitest-environment jsdom

/**
 * ProvidersSection(双栏重构)关键不变量:
 *   1. 首个可见供应商默认选中;Cindy AI 实时模型清单为空时仍保留手动刷新入口。
 *   2. 未连接的内置渠道不再常驻占行(入口在向导目录 + 检测建议)。
 *   3. 本机 CLI 检测命中且渠道未连接时,左栏出现建议行,点击直达向导授权步。
 */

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
import type { ProviderShareCommand } from '../../shared/providerShare';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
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
  confirmSpy: vi.fn<(options: ConfirmOptions) => Promise<boolean>>(async () => false),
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
    /** The run location the user chose for Anthropic on this computer's provider page. */
    anthropicRunLocation: undefined as string | undefined,
    loading: false,
    error: null as { reason: 'storage-quota' | 'catalog-unavailable' } | null,
  },
  wizardSpy: vi.fn(),
}));

// These settings regressions don't exercise task-list loading; use the existing empty-cache boundary.
vi.mock('@/components/settings/useProviderTasksInUse', () => ({
  useProviderTasksInUse: () => ({
    rows: [],
    summary: { counts: { running: 0, awaiting: 0, error: 0, idle: 0 }, total: 0, truncated: false, status: 'idle', count: 0 },
  }),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: { count?: number }) =>
    key === 'settings.providers.models.manage.selected' || key === 'settings.providers.models.modelCount' ? `${key}:${options?.count}` : key;
  return { Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey, useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});

// 同账号的其他电脑及其供应商目录。缺省没有其他电脑，与测试环境里真实 hook 的结果相同。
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
  isModelVisibilityCustomized: () => false,
  resetModelVisibilities: vi.fn(async () => true),
  setModelVisibilities: vi.fn(),
  setModelVisibility: vi.fn(),
  useModelVisibilityVersion: () => 0,
}));

const connectionDialogFixture = vi.hoisted(() => ({ real: false }));
vi.mock('@/components/settings/ProviderConnectionDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/settings/ProviderConnectionDialog')>();
  return { ProviderConnectionDialog: (props: React.ComponentProps<typeof actual.ProviderConnectionDialog>) =>
    connectionDialogFixture.real ? React.createElement(actual.ProviderConnectionDialog, props) : null };
});

vi.mock('@/components/settings/AddProviderWizard', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/settings/AddProviderWizard')>(),
  AddProviderWizard: (props: { entry?: { kind: string; providerId: string } }) => {
    wizardSpy(props.entry);
    return React.createElement('div', { 'data-testid': 'wizard-stub' });
  },
}));

import { resetModelVisibilities, setModelVisibilities } from '@/state/modelVisibilityPrefs';
import { readCustomProviderKey, updateCustomProvider } from '@/lib/customProviders';
import { BUNDLED_CATALOG, buildUserProvider, providerPresetOAuth } from '@cindy/model-providers';

import { ModelSelectorContent } from '@/components/new-chat/ModelSelector';
import { ProvidersSection } from '@/components/settings/ProvidersSection';

type ScanResult = { detections: unknown[] };
let scanResult: ScanResult;

beforeEach(() => {
  connectionDialogFixture.real = false;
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
  // A successful catalog read returns true; undefined is not a publication.
  refetchProvidersSpy.mockReset().mockResolvedValue(true);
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
      // Providers a subscription account may move to (2026-11-13); none here.
      listProviders: vi.fn(async () => ({ providers: [] })),
      scanLocalCli: vi.fn(async () => scanResult),
      refreshBuiltinProviderModels: refreshBuiltinModelsSpy,
      requestProviderModelsAutoRefresh: requestAutoRefreshSpy,
      setProviderOrder: setProviderOrderSpy,
      onProviderOAuthProgress: vi.fn(() => () => {}),
      getModelPriceOverride: vi.fn(async (target: Parameters<typeof window.electronAPI.maker.getModelPriceOverride>[0]) => ({
        target, editable: true, effective: null, reference: null, override: null,
        conflict: false, allowedCurrencies: ['USD', 'CNY'], registryUpdatedAt: null,
      })),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ProvidersSection — 双栏管理', () => {
  // #6601 PRRT_kwDOTgdRUs66eURW, unit/component: real rename input and import
  // review. Main's in-place import preserves config (providerHandlers), so that
  // case checks admission, not hypothetical route/model replacement. Prior
  // dialog cases missed mutation admission and a late old-owner completion.
  // PRRT_kwDOTgdRUs6-xNLc, component/unit: existing import cases only covered
  // onDone. Minimal gap: commit an in-place import, cancel its pending authorization,
  // then save an alias before a superseded readback publishes. Real page/dialog,
  // simulated IPC only; no credentials or OAuth implementation changes.
  // PRRT_kwDOTgdRUs7AWzHe, component/unit: real generic login/Cancel and alias
  // controls. Existing cancelled-result case did not invalidate the UI attempt.
  // Minimum gap: Cancel before a pending IPC returns committed success or no
  // commit, then a false catalog readback. Explicit gates, synthetic data only.
  it.each(['rename', 'import', 'owner-changed', 'disconnect', 'oauth-disconnect', 'oauth-login', 'oauth-cancel', 'import-oauth-cancel', 'oauth-late-success', 'oauth-late-cancel'] as const)('locks aliases through the %s mutation and superseded readback', async source => {
    const lateLogin = source.startsWith('oauth-late-');
    const isImport = source.startsWith('import');
    let finishAuthorization!: () => void;
    const authorization = new Promise<void>(resolve => { finishAuthorization = resolve; });
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    // jsdom has no scrolling; the real Select still handles focus and selection.
    HTMLElement.prototype.scrollIntoView = vi.fn();
    let stored: CustomProviderConfig = { id: 'edit-existing', name: 'Old provider', runtimes: {
      codex: { baseUrl: 'https://old.example.invalid/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'private', name: 'Private', nameExplicit: true }] },
    } };
    if (source.endsWith('disconnect') || source.startsWith('oauth-')) {
      stored.runtimes.codex!.models[0]!.discoveredSource = { kind: 'magpie', providerId: 'Old account' };
      if (source.startsWith('oauth-')) stored.auth = { method: 'oauth', oauth: {
        clientId: 'test-client', scopes: '', tokenUrl: 'https://old.example.invalid/token',
        authorizeUrl: 'https://old.example.invalid/authorize',
      } };
    }
    providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: !['oauth-login', 'oauth-cancel', 'oauth-late-success', 'oauth-late-cancel'].includes(source) };
    providerSnapshotState.order = [stored.id];
    let finishMutation!: () => void;
    const mutation = new Promise<void>(resolve => { finishMutation = resolve; });
    let finishReadback!: () => void;
    const readback = new Promise<void>(resolve => { finishReadback = resolve; });
    const persist = vi.fn(async (config: CustomProviderConfig) => { stored = structuredClone(config); return { ok: true as const }; });
    const rename = vi.fn(async ({ name }: { name?: string }) => { await mutation; stored.name = name!; });
    const disconnect = vi.fn(async () => {
      await mutation;
      // Actual Main disconnect invalidates this metadata; the key/token stays Main-only.
      delete stored.runtimes.codex!.models[0]!.discoveredSource;
      return { ok: true as const };
    });
    const login = vi.fn(async () => {
      await mutation;
      if (source === 'import-oauth-cancel') await authorization;
      if (source === 'oauth-cancel' || source === 'oauth-late-cancel') return { ok: false as const, reason: 'login_cancelled' as const };
      delete stored.runtimes.codex!.models[0]!.discoveredSource;
      if (source === 'oauth-late-success') stored.runtimes.codex!.models.push({ id: 'after-login', name: 'After login' });
      return { ok: true as const };
    });
    const confirmImport = vi.fn(async (_id: string, target?: string) => {
      await mutation;
      expect(target).toBe(stored.id);
      return { ok: true as const, providerId: stored.id, authMethod: source === 'import-oauth-cancel' ? 'oauth' as const : 'apiKey' as const };
    });
    Object.assign(window.electronAPI.maker, {
      updateCustomProvider: persist, setProviderPresentation: rename,
      disconnectCustomProvider: disconnect, providerOAuthLogout: disconnect,
      providerOAuthLogin: login, providerOAuthCancel: vi.fn(async () => undefined),
      previewProviderImport: vi.fn(async (_id: string, target?: string) => ({
        importId: 'draft-existing', kind: 'custom', name: 'Import', authMethod: source === 'import-oauth-cancel' ? 'oauth' : 'apiKey',
        action: target ? 'update' : 'create', providerId: target || 'new', runtimes: [],
        updateTargets: [{ id: stored.id, name: 'Old provider' }],
      })),
      confirmProviderImport: confirmImport, cancelProviderImport: vi.fn(async () => ({ ok: true })),
      getModelContextLimit: async () => ({ limit: null, isCustomized: false }),
      getModelImageInputOverride: async () => ({ value: null, mixed: false }),
    });
    const actual = await vi.importActual<typeof import('@/lib/customProviders')>('@/lib/customProviders');
    vi.mocked(updateCustomProvider).mockImplementation(actual.updateCustomProvider);
    refetchProvidersSpy.mockImplementation(async () => { await readback; return false; });
    const page = () => <MemoryRouter initialEntries={[isImport ? '/?import=draft-existing' : '/']}><ProvidersSection /></MemoryRouter>;
    const view = render(page());
    try {
      if (source === 'oauth-login' || source === 'oauth-cancel' || lateLogin) {
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.authorize' }));
        await waitFor(() => expect(login).toHaveBeenCalledOnce());
      } else if (source.endsWith('disconnect')) {
        confirmSpy.mockResolvedValue(true);
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.disconnect' }));
        await waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
      } else if (!isImport) {
        fireEvent.doubleClick(screen.getByRole('button', { name: /Old provider/ }));
        fireEvent.change(await screen.findByRole('textbox', { name: 'settings.providers.wizard.nameLabel' }), { target: { value: 'New provider' } });
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
        await waitFor(() => expect(rename).toHaveBeenCalledOnce());
      } else {
        await screen.findByRole('button', { name: source === 'import-oauth-cancel' ? 'settings.providers.import.addAndAuthorize' : 'settings.providers.import.create' });
        fireEvent.click(screen.getByRole('combobox', { name: 'settings.providers.import.destination' }));
        fireEvent.click(await screen.findByRole('option', { name: /Old provider/ }));
        fireEvent.click(await screen.findByRole('button', { name: source === 'import-oauth-cancel' ? 'settings.providers.import.addAndAuthorize' : 'settings.providers.import.replaceKey' }));
        await waitFor(() => expect(confirmImport).toHaveBeenCalledOnce());
      }
      if (lateLogin) {
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.cancel' }));
        expect(window.electronAPI.maker.providerOAuthCancel).toHaveBeenCalledOnce();
      }
      if (source === 'rename' || source === 'owner-changed') {
        expect((screen.getByRole('button', { name: 'settings.providers.custom.save' }) as HTMLButtonElement).disabled).toBe(true);
        expect(persist).not.toHaveBeenCalled();
      } else if (!isImport) {
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.openAria' }));
        const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' });
        fireEvent.change(input, { target: { value: 'Work alias' } });
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }));
        expect(persist).not.toHaveBeenCalled();
      }
      if (source === 'owner-changed') setDataOwnerGeneration('owner-2');
      await act(async () => { finishMutation(); });
      if (source === 'owner-changed') {
        expect(refetchProvidersSpy).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
        return;
      }
      if (source === 'oauth-cancel' || source === 'oauth-late-cancel') {
        expect(refetchProvidersSpy).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
        expect((screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement).disabled).toBe(false);
        return;
      }
      if (source === 'import-oauth-cancel') {
        await waitFor(() => expect(login).toHaveBeenCalledOnce());
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.import.cancel' }));
      }
      await waitFor(() => expect(refetchProvidersSpy).toHaveBeenCalledOnce());
      const committed = structuredClone(stored);
      if (source === 'oauth-login' || lateLogin) {
        expect(screen.queryByRole('button', { name: 'settings.providers.button.cancel' })).toBeNull();
        expect(window.electronAPI.maker.providerOAuthCancel).toHaveBeenCalledTimes(lateLogin ? 1 : 0);
        if (lateLogin) expect(toast.success).not.toHaveBeenCalled();
      }
      expect(committed.name).toBe(source === 'rename' ? 'New provider' : 'Old provider');
      if (source.endsWith('disconnect') || source === 'oauth-login') expect(committed.runtimes.codex!.models[0]).not.toHaveProperty('discoveredSource');
      if (isImport || source === 'rename') fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.openAria' }));
      const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Work alias' } });
      const save = screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement;
      fireEvent.click(save);
      expect(persist).not.toHaveBeenCalled();
      await act(async () => { finishReadback(); });
      expect(save.disabled).toBe(true);
      expect(input.value).toBe('Work alias');
      providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
      view.rerender(page());
      await waitFor(() => expect(save.disabled).toBe(false));
      refetchProvidersSpy.mockResolvedValue(true);
      await act(async () => { fireEvent.click(save); });
      expect(persist).toHaveBeenCalledOnce();
      committed.runtimes.codex!.models[0]!.name = 'Work alias';
      expect(stored).toEqual(committed);
    } finally {
      finishMutation(); finishReadback(); finishAuthorization();
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
      vi.mocked(updateCustomProvider).mockReset(); refetchProvidersSpy.mockReset();
    }
  });
  // #6601 PRRT_kwDOTgdRUs66eH66, component/unit: real page and both real
  // save dialogs, then open the alias drawer while catalog readback is pending.
  // Prior refresh/removal cases did not exercise these external onSaved paths.
  it.each(['speech', 'connection'] as const)('keeps the %s dialog commit through an external alias readback', async source => {
    let stored: CustomProviderConfig = { id: 'external-save', name: 'My MiniMax', runtimes: {
      codex: { baseUrl: 'https://api.minimax.io/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'MiniMax-M3', name: 'Private chat', nameExplicit: true }] },
    } };
    providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
    providerSnapshotState.order = [stored.id];
    connectionDialogFixture.real = true;
    let finishReadback!: () => void;
    const readback = new Promise<void>(resolve => { finishReadback = resolve; });
    const persist = vi.fn<typeof window.electronAPI.maker.updateCustomProvider>(async (config, _keys, options) => {
      stored = options?.appendSpeechModelsOnly
        ? { ...stored, runtimes: { codex: { ...stored.runtimes.codex!,
          models: [...stored.runtimes.codex!.models, ...config.runtimes.codex!.models],
        } } } : structuredClone(config);
      return { ok: true };
    });
    Object.assign(window.electronAPI.maker, {
      updateCustomProvider: persist,
      listProviderPresets: vi.fn(async () => ({ presets: [] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [] })),
      getModelContextLimit: async () => ({ limit: null, isCustomized: false }),
      getModelImageInputOverride: async () => ({ value: null, mixed: false }),
    });
    const actual = await vi.importActual<typeof import('@/lib/customProviders')>('@/lib/customProviders');
    vi.mocked(updateCustomProvider).mockImplementation(actual.updateCustomProvider);
    const page = () => <MemoryRouter><ProvidersSection /></MemoryRouter>;
    const view = render(page());
    refetchProvidersSpy.mockImplementation(async () => { await readback; return false; });
    try {
      if (source === 'speech') {
        fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.models.manage.menu' }), { key: 'ArrowDown' });
        fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.speechSetup.add' }));
        const dialog = await screen.findByRole('dialog', { name: 'settings.providers.speechSetup.add' });
        await waitFor(() => expect(within(dialog).queryByRole('status')).toBeNull());
        fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.wizard.addManualModel' }));
      } else {
        fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
        fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.custom.editAria' }));
        const baseUrl = await screen.findByRole('textbox', { name: 'settings.providers.custom.fields.baseUrl' });
        fireEvent.change(baseUrl, { target: { value: 'https://api.minimax.io/custom/v1' } });
        await act(async () => {});
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      }
      await waitFor(() => expect(persist).toHaveBeenCalledOnce());
      await waitFor(() => expect(refetchProvidersSpy).toHaveBeenCalledOnce());
      const externalConfig = structuredClone(stored);
      if (source === 'speech') expect(externalConfig.runtimes.codex!.models.length).toBeGreaterThan(1);
      else expect(externalConfig.runtimes.codex!.baseUrl).toBe('https://api.minimax.io/custom/v1');
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.openAria' }));
      const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Work alias' } });
      const save = screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement;
      await act(async () => { fireEvent.click(save); });
      expect(persist).toHaveBeenCalledOnce();
      expect(save.disabled).toBe(true);
      await act(async () => { finishReadback(); });
      expect(save.disabled).toBe(true); // superseded read, without a catalog error
      expect(input.value).toBe('Work alias');
      providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
      view.rerender(page());
      await waitFor(() => expect(save.disabled).toBe(false));
      refetchProvidersSpy.mockResolvedValue(true);
      await act(async () => { fireEvent.click(save); });
      expect(persist).toHaveBeenCalledTimes(2);
      Object.assign(externalConfig.runtimes.codex!.models.find(model => model.id === 'MiniMax-M3')!,
        { name: 'Work alias', nameExplicit: true });
      expect(stored).toEqual(externalConfig);
    } finally {
      finishReadback(); connectionDialogFixture.real = false;
      vi.mocked(updateCustomProvider).mockReset(); refetchProvidersSpy.mockReset();
    }
  });
  // #6601 review / #5090, unit: real ProvidersSection → list → drawer. Existing
  // discovery tests only cover completed refreshes. One pending fetch/readback
  // must block alias writes, keep the draft, then save against the refreshed config.
  it.each(['success', 'failed', 'superseded', 'owner-changed'] as const)('keeps a name draft across a %s refresh readback', async (outcome) => {
    // The successful read adds the same row under Pi, changing its primary
    // engine without selecting another model. The old Codex-only input missed
    // this draft-loss branch; reuse the existing unit case, no extra I/O/waits.
    const initial = { id: 'refresh-rename', name: 'Relay', runtimes: {
      codex: { baseUrl: 'https://relay.example.invalid/v1', models: [{ id: 'private', name: 'Private', extra: { keep: true } }] },
      ...(outcome === 'success' ? { pi: { baseUrl: 'https://relay.example.invalid/v1', models: [] } } : {}),
    } };
    let stored: CustomProviderConfig = initial;
    providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
    providerSnapshotState.order = [stored.id];
    let finishFetch!: () => void;
    let discoveryReady = false;
    const discovery = { ok: true, models: [{ id: 'private', name: 'Discovered' }, { id: 'new', name: 'New' }] };
    const fetchModels = vi.fn(() => discoveryReady ? Promise.resolve(discovery) : new Promise(resolve => {
      finishFetch = () => { discoveryReady = true; resolve(discovery); };
    }));
    let finishReadback!: () => void;
    const readback = new Promise<void>(resolve => { finishReadback = resolve; });
    const persist = vi.fn(async (config: CustomProviderConfig) => {
      stored = structuredClone(config);
      if (outcome === 'owner-changed') setDataOwnerGeneration('owner-2');
      return { ok: true as const };
    });
    Object.assign(window.electronAPI.maker, { fetchProviderModels: fetchModels, updateCustomProvider: persist, getModelContextLimit: async () => ({ limit: null, isCustomized: false }) });
    const actual = await vi.importActual<typeof import('@/lib/customProviders')>('@/lib/customProviders');
    vi.mocked(updateCustomProvider).mockImplementation(actual.updateCustomProvider);
    const page = () => <MemoryRouter><ProvidersSection /></MemoryRouter>;
    const view = render(page());
    refetchProvidersSpy.mockImplementation(async () => {
      await readback;
      if (outcome === 'superseded') return false;
      if (outcome === 'failed') {
        providerSnapshotState.error = { reason: 'catalog-unavailable' };
        view.rerender(page());
        return false;
      }
      providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
      view.rerender(page());
      return true;
    });
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' }));
      await waitFor(() => expect(fetchModels).toHaveBeenCalledOnce());
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.openAria' }));
      const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Work Alias' } });
      const save = screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement;
      expect(save.disabled).toBe(true);
      fireEvent.click(save);
      expect(persist).not.toHaveBeenCalled();
      await act(async () => { finishFetch(); });
      if (outcome === 'owner-changed') {
        expect(persist).toHaveBeenCalledOnce();
        expect(refetchProvidersSpy).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() => expect(refetchProvidersSpy).toHaveBeenCalledOnce());
      expect(save.disabled).toBe(true);
      expect(persist).toHaveBeenCalledOnce();
      expect(fetchModels).toHaveBeenCalledTimes(Object.keys(initial.runtimes).length);
      const refreshed = structuredClone(stored);
      await act(async () => { finishReadback(); });
      if (outcome !== 'success') {
        expect(save.disabled).toBe(true);
        fireEvent.click(save);
        expect(persist).toHaveBeenCalledOnce();
        expect(input.value).toBe('Work Alias');
        refetchProvidersSpy.mockImplementation(async () => {
          providerSnapshotState.error = null;
          providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
          view.rerender(page());
          return true;
        });
        if (outcome === 'failed') {
          await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.catalogRecovery.retry' })); });
        } else {
          providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
          view.rerender(page());
        }
      }
      expect(input.value).toBe('Work Alias');
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(persist).toHaveBeenCalledTimes(2));
      const expected = structuredClone(refreshed);
      for (const runtime of Object.values(expected.runtimes)) {
        for (const model of runtime?.models ?? []) if (model.id === 'private') {
          Object.assign(model, { name: 'Work Alias', nameExplicit: true });
        }
      }
      expect(stored).toEqual(expected);
      if (outcome === 'success') expect(stored.runtimes.pi!.models.find(model => model.id === 'private')).toMatchObject({ name: 'Work Alias', nameExplicit: true });
      expect(stored.runtimes.codex!.models.map(model => model.id).sort()).toEqual(['new', 'private']);
    } finally { finishReadback(); vi.mocked(updateCustomProvider).mockReset(); refetchProvidersSpy.mockReset(); }
  });

  // #6601 inverse-order review: unit, real provider -> list -> drawer. The
  // name-save-first tests cannot expose a slow footer closing a later rename.
  // One deferred admission IPC distinguishes success (close) from failure
  // (retain the draft and permit retry), with no network or timed sleeps.
  it.each(['success', 'failed'] as const)('serializes a %s footer request before a name save', async outcome => {
    const config = { id: 'footer-rename', name: 'Relay', runtimes: { codex: {
      baseUrl: 'https://relay.example.invalid/v1', models: [{ id: 'private', name: 'Private' }],
    } } };
    providerSnapshotState.customOverride = { ...buildUserProvider(config), connected: true };
    providerSnapshotState.order = [config.id];
    refetchProvidersSpy.mockResolvedValue(true);
    let finish: (() => void) | undefined;
    const toggle = vi.fn<typeof window.electronAPI.maker.setModelDisable>(() => new Promise<{ ok: true }>((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve({ ok: true }) : reject(new Error('admission failed'));
    }));
    window.electronAPI.maker.setModelDisable = toggle;
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.advanced.openAria' }));
      const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Work Alias' } });
      const save = screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement;
      expect(save.disabled).toBe(false);
      // A queued name click must also be blocked before React renders the lock.
      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.disableModel' }));
        fireEvent.click(save);
      });
      expect(toggle).toHaveBeenCalledOnce();
      expect(updateCustomProvider).not.toHaveBeenCalled();
      expect(input.disabled).toBe(true);
      expect(save.disabled).toBe(true);
      await act(async () => { finish!(); });
      if (outcome === 'success') {
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(updateCustomProvider).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(save.disabled).toBe(false));
        expect(input.value).toBe('Work Alias');
        fireEvent.click(save);
        await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
        expect(vi.mocked(updateCustomProvider).mock.calls[0]![0]).toMatchObject({ runtimes: { codex: {
          models: [{ id: 'private', name: 'Work Alias', nameExplicit: true }],
        } } });
      }
    } finally { finish?.(); }
  });

  // Unit: the real settings page and received store must keep the selected
  // share's retry reachable after one unavailable snapshot, then retire it on removal.
  it('offers a retry for the selected received share after its list fails', async () => {
    const owner = getDataOwnerGeneration();
    const ownerStamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
    const share: ProviderShareReceived = {
      shareId: 'settings-retry', memberId: 'member', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'host', deviceName: 'Host', status: 'active', hostOnline: true, hostCapable: true,
      owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    };
    let snapshot = { ownerStamp, confirmedRegions: ['global'], received: [share], unavailableShareIds: [] as string[] };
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
      fireEvent.click(await screen.findByTestId('provider-share-received-row'));
      expect(await screen.findByTestId('provider-share-received-detail')).toBeTruthy();

      await act(async () => {
        snapshot = { ...snapshot, received: [], unavailableShareIds: [share.shareId] };
        push([]);
      });
      expect(screen.queryByTestId('provider-share-received-row')).toBeNull();
      expect(screen.queryByTestId('provider-share-received-detail')).toBeNull();
      const retry = screen.getByRole('button', { name: 'providerShare.received.retryModels' });
      expect(command.mock.calls.filter(([request]) => request.action === 'retry-model-catalog')).toHaveLength(0);
      await act(async () => fireEvent.click(retry));
      expect(command).toHaveBeenCalledWith({ action: 'retry-model-catalog', agentDeviceId: deviceId });

      await act(async () => {
        snapshot = { ...snapshot, unavailableShareIds: [] };
        push([]);
      });
      expect(screen.queryByRole('button', { name: 'providerShare.received.retryModels' })).toBeNull();
    } finally {
      cleanup();
      resetProviderShareStoreForTests();
    }
  });

  // Reuse receiver-side disable, retaining the settings row for re-enabling.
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
    // A disabled provider is folded into the 已停用 group, which starts closed after reopening.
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

  // Unit: an opaque enterprise UUID has no inferred brand. The settings rail
  // must still render the host-supplied artwork instead of a name initial.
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

  // Unit: render both production lists with one BYOK directory. The old custom-icon
  // wrapper replaced model artwork even though the spectrum only marks provider fallback.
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
  // #11298: refresh may offer to remove models upstream stopped listing, but only
  // after a complete catalog, never for manual models, and only what the user keeps checked.
  // Before this change refresh only appended, so stale models could not be cleared at all.
  const withdrawnConfig = (): CustomProviderConfig => ({
    id: 'gateway', name: 'Gateway', runtimes: {
      codex: { baseUrl: 'https://gateway.example/v1', models: [
        { id: 'old-a', name: 'Old A', discoveredMetadata: { name: 'Old A' }, listedUpstream: true },
        { id: 'keep-1', name: 'Keep 1', discoveredMetadata: { name: 'Keep 1' }, listedUpstream: true },
        { id: 'keep-2', name: 'Keep 2', discoveredMetadata: { name: 'Keep 2' }, listedUpstream: true },
        { id: 'keep-3', name: 'Keep 3', discoveredMetadata: { name: 'Keep 3' }, listedUpstream: true },
        { id: 'manual', name: 'Manual' },
        // Add-provider wizard rows (typed ID, preset, speech reference) save `{}` metadata
        // without the listing marker; review P1: they must never be offered.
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
  // Main owns the removal against the latest saved config; the mock answers with what it removed.
  const answerRemoval = (removed: { agent: 'codex' | 'pi'; modelId: string }[], gone: string[]) =>
    vi.mocked(updateCustomProvider).mockImplementation(async (_config, _keys, options) =>
      options?.removeWithdrawnModels ? { ok: true, withdrawnRemoved: removed, withdrawnGoneIds: gone } : { ok: true });

  // #6601 PRRT_kwDOTgdRUs66cozt: unit, real page -> withdrawal review ->
  // still-open drawer. Existing refresh/removal cases never rename through a
  // delayed removal readback. A stale full-config alias save must not resurrect
  // a confirmed removal, including a failed or superseded catalog read.
  it.each(['success', 'failed', 'superseded', 'owner-changed'] as const)('preserves confirmed removals across a %s alias readback', async outcome => {
    let stored = withdrawnConfig();
    providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
    providerSnapshotState.order = [stored.id];
    let finishRemoval!: () => void;
    const removal = new Promise<void>(resolve => { finishRemoval = resolve; });
    let finishReadback!: () => void;
    const readback = new Promise<void>(resolve => { finishReadback = resolve; });
    const persist = vi.fn<typeof window.electronAPI.maker.updateCustomProvider>(async (config, _keys, options) => {
      if (options?.removeWithdrawnModels) {
        await removal;
        // Main's committed response; normal saves below replace the full config.
        stored = { ...stored, runtimes: { codex: { ...stored.runtimes.codex!,
          models: stored.runtimes.codex!.models.filter(model => model.id !== 'old-a'),
        } } };
        return { ok: true, withdrawnRemoved: [{ agent: 'codex', modelId: 'old-a' }], withdrawnGoneIds: ['old-a'] };
      }
      stored = structuredClone(config);
      return { ok: true };
    });
    Object.assign(window.electronAPI.maker, {
      updateCustomProvider: persist,
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: current, complete: true })),
      getModelContextLimit: async () => ({ limit: null, isCustomized: false }),
      getModelImageInputOverride: async () => ({ value: null, mixed: false }),
      setModelDisable: vi.fn(async () => ({ ok: true })),
    });
    const actual = await vi.importActual<typeof import('@/lib/customProviders')>('@/lib/customProviders');
    vi.mocked(updateCustomProvider).mockImplementation(actual.updateCustomProvider);
    const page = () => <MemoryRouter><ProvidersSection /></MemoryRouter>;
    const view = render(page());
    const publish = () => {
      providerSnapshotState.error = null;
      providerSnapshotState.customOverride = { ...buildUserProvider(stored), connected: true };
      view.rerender(page());
      return true;
    };
    refetchProvidersSpy.mockImplementation(async () => publish());
    try {
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' })); });
      const row = screen.getByText('keep-1').parentElement!;
      fireEvent.click(within(row).getByRole('button', { name: 'settings.providers.models.advanced.openAria' }));
      const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Work Alias' } });
      const save = screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement;
      await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
      refetchProvidersSpy.mockImplementation(async () => {
        await readback;
        if (outcome === 'success') return publish();
        if (outcome === 'failed') providerSnapshotState.error = { reason: 'catalog-unavailable' };
        view.rerender(page());
        return false;
      });
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'settings.providers.models.withdrawn.confirm' }));
      await waitFor(() => expect(persist).toHaveBeenCalledTimes(2));
      await act(async () => { finishRemoval(); });
      await waitFor(() => expect(refetchProvidersSpy).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await act(async () => { fireEvent.click(save); });
      expect(persist).toHaveBeenCalledTimes(2);
      expect(save.disabled).toBe(true);
      expect(stored.runtimes.codex!.models.some(model => model.id === 'old-a')).toBe(false);
      if (outcome === 'owner-changed') {
        setDataOwnerGeneration('owner-2');
        await act(async () => { finishReadback(); });
        expect(resetModelVisibilities).not.toHaveBeenCalled();
        expect(window.electronAPI.maker.setModelDisable).not.toHaveBeenCalled();
        return;
      }
      await act(async () => { finishReadback(); });
      if (outcome !== 'success') {
        await act(async () => { fireEvent.click(save); });
        expect(persist).toHaveBeenCalledTimes(2);
        expect(save.disabled).toBe(true);
        // A later successful shared catalog publication, without another removal.
        await act(async () => { publish(); });
      }
      expect(input.value).toBe('Work Alias');
      await waitFor(() => expect(save.disabled).toBe(false));
      const removedConfig = structuredClone(stored);
      refetchProvidersSpy.mockImplementation(async () => publish());
      await act(async () => { fireEvent.click(save); });
      await waitFor(() => expect(persist).toHaveBeenCalledTimes(3));
      removedConfig.runtimes.codex!.models.find(model => model.id === 'keep-1')!.name = 'Work Alias';
      removedConfig.runtimes.codex!.models.find(model => model.id === 'keep-1')!.nameExplicit = true;
      expect(stored).toEqual(removedConfig);
    } finally {
      finishRemoval(); finishReadback();
      vi.mocked(updateCustomProvider).mockReset(); refetchProvidersSpy.mockReset();
    }
  });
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

  // PR #11550 review P1: a stale absence receipt must not survive a refresh whose
  // catalog was incomplete on any runtime, or an old review could delete a model that
  // merely sits on an unread page. Receipts are written only for a fully complete batch.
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

  // PR #11550 review P1: preference cleanup belongs to the account that removed the
  // models; after a switch, the new account's same-ID choices must stay untouched.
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

  // OAuth discovery stays additions-only even with a complete catalog (review P2);
  // cleanup is scoped to API key connections, so local no-auth ones are excluded too.
  it.each(['oauth', 'none'] as const)('does not offer removal for a %s connection', async (method) => {
    selectWithdrawnProvider(method === 'oauth' ? { method, oauth: providerPresetOAuth('openrouter')! } : { method });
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
    // The refresh save carries the absence receipt Main later requires for removal.
    expect(vi.mocked(updateCustomProvider).mock.calls[0]![0].runtimes.codex!.models
      .filter(model => model.missingUpstream).map(model => model.id)).toEqual(['old-a']);
    await act(async () => { vi.mocked(toast.info).mock.lastCall![1]!.action!.onClick(); });
    const dialog = await screen.findByRole('alertdialog');
    const boxes = within(dialog).getAllByRole('checkbox');
    // Select-all plus exactly one candidate: manual and still-listed models are never offered.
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

  // Runtimes may use different catalogs: a withdrawal seen by one runtime must not
  // remove the model from, or re-enable it on, a runtime that still lists it.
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

  // PR #11550 review: the disable IPC accepts at most 512 IDs, and a stale review
  // (Main removed nothing) must not report success.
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

  // Renderer unit: click the real provider refresh/menu, inspect the persisted
  // config and visible dialog. Earlier refresh cases only used chat-only proxies;
  // a MiniMax API connection with no speech is the minimal missing-default case.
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
      // Reference persistence is covered by the real Main handler tests. The
      // renderer must display Main's result and send only the discovery merge.
      if (kind === 'missing') vi.mocked(updateCustomProvider).mockResolvedValueOnce({
        ok: true, speechReferenceAdded: true,
      });
      const view = render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
      // Opening Settings only schedules discovery, never writes reference models.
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
        // A second click sees the saved reference; it does not add HD/other defaults.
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
  // #6928: a newly discovered ID has no pre-refresh projection or reported mode.
  // The active Registry must classify it before a reference can be persisted.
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
  // Keep raw saved settings through refresh. Main's real handler regression
  // separately proves classification and reference persistence for these modes.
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
  // #6928 P2, renderer unit: the empty-connection case above never suspended
  // its provider. Exercise the real menu and next snapshot so the enable entry
  // cannot disappear along with the speech setup action.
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
  // #6928 P1, renderer unit: real refresh -> existing confirmation -> save/retry.
  // Earlier chat-only cases did not protect a busy Responses image Host from
  // a speech-only addition. Cancel must stay silent; retry must retain discovery
  // options and use the final save result, even if Main no longer adds a model.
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

  it.each(['unavailable', 'unknown'] as const)('handles %s Flash access independently of a failed chat refresh', async access => {
    const chat = { id: 'glm-5', name: 'My chat', defaultEnabled: false };
    selectSpeechProvider({
      id: 'glm', name: 'GLM', runtimes: { codex: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        catalogPresetId: 'zhipu-glm-cn', models: [chat, { id: 'glm-realtime-flash', name: 'My Flash', nameExplicit: true,
          discoveredMetadata: { mode: 'realtime', modalities: { input: ['audio'], output: ['audio'] } } }] } },
    });
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({
      ok: false, code: 'AUTH_INVALID' as const, glmFlashProbe: access,
    }));
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    let releaseReadback!: () => void;
    const readback = new Promise<void>(resolve => { releaseReadback = resolve; });
    refetchProvidersSpy.mockImplementation(async () => { await readback; return false; });
    render(<MemoryRouter><ProvidersSection /></MemoryRouter>);
    const refresh = await screen.findByRole('button', { name: 'settings.providers.models.refreshAria' });
    await act(async () => { fireEvent.click(refresh); });
    expect(toast.error).toHaveBeenCalledWith('providerError.AUTH_INVALID');
    expect(toast.success).not.toHaveBeenCalled();
    if (access === 'unknown') {
      expect(updateCustomProvider).not.toHaveBeenCalled();
    } else {
      expect(updateCustomProvider).toHaveBeenCalledOnce();
      expect(refetchProvidersSpy).toHaveBeenCalledOnce();
      expect(refresh.isConnected).toBe(true);
      expect((refresh as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { releaseReadback(); });
      fireEvent.click(screen.getAllByRole('button', { name: 'settings.providers.models.advanced.openAria' })[0]);
      fireEvent.change(screen.getByRole('textbox', { name: 'settings.providers.models.advanced.displayName' }), { target: { value: 'Work alias' } });
      expect((screen.getByRole('button', { name: 'settings.providers.models.advanced.saveName' }) as HTMLButtonElement).disabled).toBe(true);
      const models = vi.mocked(updateCustomProvider).mock.calls[0][0].runtimes.codex!.models;
      expect(models).toContainEqual(expect.objectContaining(chat));
      const flash = models.find(m => m.id === 'glm-realtime-flash');
      expect(flash).toMatchObject({ name: 'My Flash', discoveredMetadata: { mode: 'realtime' } });
      expect(flash!.discoveredMetadata).not.toHaveProperty('modalities');
    }
  });

  // #9619: saved connection refresh must consume structured failures instead of
  // losing them in continue. Real component/button, in-memory IPC responses (unit).
  // Minimal failure: all configured runtimes reject discovery. Existing coverage
  // checked retry/saving but not the reason or OAuth recovery shown to the user.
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
    // Refresh adds membership without freezing a visibility choice. Codex speaks the
    // Responses API the supplier serves, so a Chat-native model is not local conversion.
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
  // Renderer unit: a saved binding must expose the original image preferences under
  // the new connection, even when no legacy API key has ever been configured.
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
      // Functional models use the enable axis, including models managed on a bound connection.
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

  it('首个可见供应商默认选中;未连接内置渠道不占行;零模型仍可手动刷新', async () => {
    // ProvidersSection 内部消费 useSearchParams(深链定位),测试需要 Router 上下文。
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));
    expect(requestAutoRefreshSpy).toHaveBeenCalledWith('providers-open');

    // 左栏保留品牌翻译，详情头使用连接的实际显示名。
    expect(
      (await screen.findAllByText('settings.providers.xd.title')).length,
    ).toBeGreaterThanOrEqual(1);
    // 详情标题的模型数/订阅标签必须在可用宽度内折行，不能溢出覆盖右侧连接操作。
    const identity = screen.getByTestId('provider-detail-identity');
    const metadata = screen.getByTestId('provider-detail-metadata');
    expect(identity.contains(metadata)).toBe(true);
    expect(identity.classList.contains('flex-auto')).toBe(true);
    expect(metadata.classList.contains('flex-wrap')).toBe(true);
    // 未连接的 Anthropic 不出现在左栏(无检测建议时整页不出现)。
    expect(screen.queryByText('Anthropic')).toBeNull();
    // xd 实时模型为空 → 详情仍渲染模型工具行与刷新入口，避免用户无从恢复。
    expect(screen.getByText('settings.providers.detail.emptyModels')).not.toBeNull();
    expect(screen.getByText('settings.providers.models.manage.title')).not.toBeNull();
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.providers.models.refreshBuiltinAria' }),
      );
    });
    expect(refreshBuiltinModelsSpy).toHaveBeenCalledWith('xd');
  });

  // 测试价值
  // - 生产入口与可观察结果：ProvidersSection；本机没登录 Claude、由同账号另一台电脑运行时，
  //   详情列出那台电脑开放的模型，刷新重新读取那台电脑的目录，不再调用本机 Claude Code。
  // - Bug／规则依据：PR #9740(0.1.133)把另一台电脑的供应商合进本机条目后，模型区仍读本机空目录、
  //   刷新走本机 CLI 必然失败；provider-sharing.md「同账号借用与运行于」要求整页按能用显示。
  // - 现有覆盖缺口：本文件只覆盖本机目录；借用状态此前没有任何设置页用例。
  // - 最小失败输入：本机 Anthropic 未连接 + 一台在线电脑提供已连接、开放远程调用的 Anthropic，
  //   用户把「运行于」改成那台(2026-11-18 起不再自动换过去，见 provider-sharing.md)。
  // - tier：unit(jsdom，内存 fake)。
  // 失败分支：真实目录预取吞掉请求异常时仍提示失败，模型区卸载后提示中的重试仍指向原电脑。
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

    // 左栏这一项按那台电脑的模型计数。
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

  it('检测到本机 CLI 且渠道未连接 → 建议行出现,点击直达向导授权步', async () => {
    scanResult = {
      detections: [
        { cli: 'claude-cli', providerId: 'anthropic', installed: true, loggedIn: true },
        { cli: 'codex-cli', providerId: 'openai', installed: false, loggedIn: false },
      ],
    };
    render(React.createElement(MemoryRouter, null, React.createElement(ProvidersSection)));

    // 建议组标签 + Anthropic 建议行(codex 未安装不出现)。
    expect(await screen.findByText('settings.providers.detect.groupLabel')).not.toBeNull();
    const action = screen.getByText('settings.providers.detect.action');
    fireEvent.click(action.closest('button')!);

    // 向导以 entry 直达 anthropic。向导按需加载(打开时才载入)，等它出现。
    expect(await screen.findByTestId('wizard-stub')).not.toBeNull();
    expect(wizardSpy).toHaveBeenCalledWith({ kind: 'builtin', providerId: 'anthropic' });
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
    // Renderer 只提交左栏顺序；Main 负责保留曾出现但当前隐藏的供应商槽位。
    expect(setProviderOrderSpy).toHaveBeenLastCalledWith('owner-1', 1, ['custom', 'xd']);
    const selectedRows = screen
      .getAllByRole('button')
      .filter((button) => button.getAttribute('aria-current') === 'true');
    expect(selectedRows).toHaveLength(1);
    expect(selectedRows[0]?.textContent).toContain('settings.providers.xd.title');
    expect(screen.queryByRole('button', { name: 'settings.providers.order.reset' })).toBeNull();

    // Main 对未观察隐藏项的权威结果会把它放到末尾。pending 只比较左栏可见顺序，
    // 收到该快照后应清除；后续 Main 顺序变化不得再被旧乐观状态覆盖。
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

    // B 窗口后写成为 Main 最终顺序；目录成员没变，但新快照必须结束 A 的 pending。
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
