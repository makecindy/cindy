// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/components/settings/ModelGroupsSection';
import type { ProviderView } from '@cindy/model-providers';

import {
  CLOUD_PROVIDER_SETTINGS_CHANNEL,
  CLOUD_PROVIDER_SETTINGS_OPS,
} from '../../../../shared/cloudProviderSettings';
import { CLOUD_MODEL_GROUPS_CHANNEL } from '../../../../shared/cloudModelGroups';
import { MODEL_GROUPS_IPC, type ModelGroupsConfig } from '../../../../shared/modelGroups';
import type { CloudSettingsClient } from '../client';
import { RemoteProvidersPage } from '../RemoteProvidersPage';

const translation = vi.hoisted(() => ({
  t: (key: string) => key,
  i18n: { language: 'en', resolvedLanguage: 'en' },
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => translation,
}));
vi.mock('@/contexts/AuthContext', async (original) => ({
  ...(await original<typeof import('@/contexts/AuthContext')>()),
  useAuth: () => ({ mode: 'cloud', user: { membershipKind: 'personal' }, dataOwnerId: 'account-1', exitLocalMode: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));
vi.mock('@/hooks/useDeviceProviders', async (original) => ({
  ...(await original<typeof import('@/hooks/useDeviceProviders')>()),
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));
vi.mock('@/components/settings/useProviderSubscriptionCard', () => ({
  useDeviceProviderSubscriptionCard: () => null,
}));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderSharePendingRequests: () => [],
  useProviderShareReceived: () => ({ received: [], loaded: true }),
  ensureProviderShareReceivedStarted: () => undefined,
  requestProviderShareJoin: () => undefined,
}));
vi.mock('@/components/icons/ProviderLogoMark', () => ({
  hasProviderLogo: () => false,
  ProviderLogoMark: () => null,
}));

const DEVICE = 'cloud-device-000000000000000000000001';
const DEVICE_B = 'cloud-device-000000000000000000000002';
const OWNER = 3;
const model = (id: string) => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null });
const providers = [
  {
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'codex' },
    routing: {}, models: { codex: [model('gpt-a')] }, connected: true,
  },
] as unknown as ProviderView[];

type Request = Record<string, unknown> & { op: string };

async function setup(options: {
  channel?: boolean;
  online?: boolean;
  deviceId?: string;
  onModelGroupsRead?: (deviceId: string, request: Request, fallback: () => unknown) => Promise<unknown> | unknown;
} = {}) {
  let config: ModelGroupsConfig = {
    routes: [{ id: 'daily', name: 'Instance daily', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-a' }] }],
  };
  let revision = 1;
  const modelGroupsState = () => ({ status: 'ready', ownerGeneration: OWNER, revision: `r${revision}`, config, supportedOps: ['read', 'save'] });
  const invoke = vi.fn(async (deviceId: string, channel: string, [request]: [Request]) => {
    if (channel === CLOUD_MODEL_GROUPS_CHANNEL) {
      if (options.channel === false) throw Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed');
      if (request.op === 'read' && options.onModelGroupsRead) {
        return options.onModelGroupsRead(deviceId, request, modelGroupsState);
      }
      if (request.op === 'save') {
        config = { routes: (request.update as ModelGroupsConfig).routes };
        revision += 1;
      }
      return modelGroupsState();
    }
    if (channel === MODEL_GROUPS_IPC.RESOLVE) return { outcome: 'routed', trace: [] };
    if (channel !== CLOUD_PROVIDER_SETTINGS_CHANNEL) throw Error(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] ${channel}`);
    const receipt = (value: unknown) => ({ ok: true, ownerGeneration: OWNER, catalogChanged: false, value });
    switch (request.op) {
      case 'list':
        return {
          version: 1, ownerGeneration: OWNER, providers, providerOrder: ['openai'],
          visibility: { status: 'ready', revision: 'v1', overrides: {} }, supportedOps: [...CLOUD_PROVIDER_SETTINGS_OPS],
          shareActions: ['received', 'get-credential-consent', 'set-credential-consent', 'leave', 'insights'],
        };
      case 'xd':
        return receipt({ state: 'ok', source: 'server', endpoint: null, accountTier: null });
      case 'byok':
        return receipt({ state: 'ready', providers: [] });
      case 'share':
        return receipt([]);
      default:
        return receipt(null);
    }
  });
  const localModelGroups = { get: vi.fn(), set: vi.fn(), resolve: vi.fn(), decisions: vi.fn() };
  Object.assign(window, {
    electronAPI: new Proxy(
      { deviceLink: { invoke }, openExternal: async () => ({ success: true }), modelGroups: localModelGroups },
      {
        get(target, key) {
          if (key in target) return target[key as keyof typeof target];
          if (key === 'providerShare') return { command: async () => [], onReceivedChanged: () => () => undefined };
          return undefined;
        },
      },
    ),
  });
  vi.stubGlobal('requestIdleCallback', () => 1);
  vi.stubGlobal('cancelIdleCallback', () => undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const client = { manage: vi.fn(async () => ({ kind: 'page', section: 'providers', items: [] })) } as unknown as CloudSettingsClient;
  const page = (deviceId = options.deviceId ?? DEVICE, online = options.online ?? true) => (
    <MemoryRouter>
      <RemoteProvidersPage client={client} online={online} active name={deviceId === DEVICE_B ? 'Cloud two' : 'Cloud one'} deviceId={deviceId} />
    </MemoryRouter>
  );
  let rendered!: ReturnType<typeof render>;
  await act(async () => {
    rendered = render(page());
  });
  const sentTo = (channel: string) => invoke.mock.calls.filter((call) => call[1] === channel).map((call) => call[2][0]);
  return {
    invoke,
    localModelGroups,
    sentTo,
    config: () => config,
    rerenderPage: async (deviceId: string, online = true) => {
      await act(async () => {
        rendered.rerender(page(deviceId, online));
      });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('smart routing of another computer', () => {
  it('opens the instance routes and saves a rename to the instance against its revision', async () => {
    const { localModelGroups, sentTo, config } = await setup();
    const bar = screen.getByTestId('provider-routing-bar');
    await act(async () => {
      fireEvent.click(within(bar).getByRole('button'));
    });
    const pane = screen.getByTestId('provider-routing-pane');
    const map = within(pane).getByTestId('model-groups-map');
    fireEvent.click(within(map).getByRole('button', { name: 'modelGroups.overview.openRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    fireEvent.click(within(detail).getByRole('button', { name: 'modelGroups.settings.name' }));
    const name = within(detail).getByRole('textbox', { name: 'modelGroups.settings.name' });
    fireEvent.change(name, { target: { value: 'Renamed remotely' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    await waitFor(() => expect(config().routes[0]?.name).toBe('Renamed remotely'));
    expect(sentTo(CLOUD_MODEL_GROUPS_CHANNEL)).toContainEqual(expect.objectContaining({ op: 'save', ownerGeneration: OWNER, revision: 'r1' }));
    expect(localModelGroups.get).not.toHaveBeenCalled();
    expect(localModelGroups.set).not.toHaveBeenCalled();
    expect(localModelGroups.resolve).not.toHaveBeenCalled();
  });

  it('keeps smart routing out of the page for a computer that cannot manage it remotely', async () => {
    const { sentTo } = await setup({ channel: false });
    await screen.findByRole('region', { name: 'settings.providers.title' });
    await waitFor(() => expect(sentTo(CLOUD_MODEL_GROUPS_CHANNEL)).toEqual([{ op: 'read' }]));
    expect(document.querySelector('[data-provider-routing-entry]')).toBeNull();
  });

  it('keeps the smart routing entry visible while loading and shows loading state until routes arrive', async () => {
    const pending = Promise.withResolvers<unknown>();
    await setup({
      onModelGroupsRead: () => pending.promise,
    });

    const bar = screen.getByTestId('provider-routing-bar');
    await act(async () => {
      fireEvent.click(within(bar).getByRole('button'));
    });
    const pane = screen.getByTestId('provider-routing-pane');
    expect(within(pane).getByRole('status').textContent).toContain('ccAgent.common.loading');

    await act(async () => {
      pending.resolve({
        status: 'ready',
        ownerGeneration: OWNER,
        revision: 'r1',
        config: {
          routes: [{ id: 'daily', name: 'Loaded daily', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-a' }] }],
        },
        supportedOps: ['read', 'save'],
      });
    });

    await waitFor(() => expect(within(pane).getByTestId('model-groups-map')).toBeTruthy());
    expect(within(pane).queryByRole('status')).toBeNull();
  });

  it('keeps the entry visible on unavailable or unreadable reads, shows an error notice, and retries cleanly', async () => {
    let attempt = 0;
    const retryPending = Promise.withResolvers<unknown>();
    const { sentTo } = await setup({
      onModelGroupsRead: (_deviceId, _req, fallback) => {
        attempt += 1;
        if (attempt === 1) throw new Error('[DEVICE_LINK_TIMEOUT] timeout');
        if (attempt === 2) return retryPending.promise;
        return fallback();
      },
    });

    await waitFor(() => expect(sentTo(CLOUD_MODEL_GROUPS_CHANNEL)).toHaveLength(1));
    const bar = screen.getByTestId('provider-routing-bar');
    await act(async () => {
      fireEvent.click(within(bar).getByRole('button'));
    });

    const pane = screen.getByTestId('provider-routing-pane');
    const alert = within(pane).getByRole('alert');
    expect(alert.textContent).toContain('bots.remoteSettings.loadFailed');

    fireEvent.click(within(pane).getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(sentTo(CLOUD_MODEL_GROUPS_CHANNEL)).toHaveLength(2));
    expect(within(pane).getByRole('status').textContent).toContain('ccAgent.common.loading');
    expect(within(pane).queryByRole('alert')).toBeNull();

    await act(async () => {
      retryPending.resolve({ status: 'unreadable', ownerGeneration: OWNER, supportedOps: ['read', 'save'] });
    });
    expect(within(pane).getByRole('alert').textContent).toContain('bots.remoteSettings.loadFailed');

    fireEvent.click(within(pane).getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(within(pane).getByTestId('model-groups-map')).toBeTruthy());
    expect(within(pane).queryByRole('alert')).toBeNull();
  });

  it('keeps the smart routing entry hidden when the remote computer is offline before loading', async () => {
    const { sentTo, rerenderPage } = await setup({ online: true, onModelGroupsRead: () => new Promise(() => undefined) });
    await waitFor(() => expect(sentTo(CLOUD_MODEL_GROUPS_CHANNEL)).toHaveLength(1));
    await rerenderPage(DEVICE, false);
    expect(document.querySelector('[data-provider-routing-entry]')).toBeNull();
  });

  it('does not leak previous computer smart routing state or late responses after switching computers', async () => {
    const lateA = Promise.withResolvers<unknown>();
    const pendingB = Promise.withResolvers<unknown>();
    const { rerenderPage } = await setup({
      deviceId: DEVICE,
      onModelGroupsRead: (deviceId) => (deviceId === DEVICE ? lateA.promise : pendingB.promise),
    });

    const barA = screen.getByTestId('provider-routing-bar');
    await act(async () => {
      fireEvent.click(within(barA).getByRole('button'));
    });
    expect(screen.getByTestId('provider-routing-pane')).toBeTruthy();

    await rerenderPage(DEVICE_B, true);
    expect(screen.queryByTestId('provider-routing-pane')).toBeNull();

    await act(async () => {
      lateA.resolve({
        status: 'ready',
        ownerGeneration: OWNER,
        revision: 'r1',
        config: {
          routes: [{ id: 'only-a', name: 'Computer A Route', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-a' }] }],
        },
        supportedOps: ['read', 'save'],
      });
    });

    const barB = screen.getByTestId('provider-routing-bar');
    await act(async () => {
      fireEvent.click(within(barB).getByRole('button'));
    });
    const paneB = screen.getByTestId('provider-routing-pane');
    expect(within(paneB).getByRole('status').textContent).toContain('ccAgent.common.loading');
    expect(within(paneB).queryByText('Computer A Route')).toBeNull();

    await act(async () => {
      pendingB.resolve({
        status: 'ready',
        ownerGeneration: OWNER,
        revision: 'r1',
        config: {
          routes: [{ id: 'only-b', name: 'Computer B Route', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-a' }] }],
        },
        supportedOps: ['read', 'save'],
      });
    });
    await waitFor(() => expect(within(paneB).getAllByText('Computer B Route').length).toBeGreaterThan(0));
    expect(within(paneB).queryByText('Computer A Route')).toBeNull();
  });
});
