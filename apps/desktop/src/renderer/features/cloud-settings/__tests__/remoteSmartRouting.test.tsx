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
const OWNER = 3;
const model = (id: string) => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null });
const providers = [
  {
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'codex' },
    routing: {}, models: { codex: [model('gpt-a')] }, connected: true,
  },
] as unknown as ProviderView[];

type Request = Record<string, unknown> & { op: string };

async function setup(options: { channel?: boolean } = {}) {
  let config: ModelGroupsConfig = {
    routes: [{ id: 'daily', name: 'Instance daily', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-a' }] }],
  };
  let revision = 1;
  const modelGroupsState = () => ({ status: 'ready', ownerGeneration: OWNER, revision: `r${revision}`, config, supportedOps: ['read', 'save'] });
  const invoke = vi.fn(async (_deviceId: string, channel: string, [request]: [Request]) => {
    if (channel === CLOUD_MODEL_GROUPS_CHANNEL) {
      if (options.channel === false) throw Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed');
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
  await act(async () => {
    render(
      <MemoryRouter>
        <RemoteProvidersPage client={{ manage: vi.fn(async () => ({ kind: 'page', section: 'providers', items: [] })) } as unknown as CloudSettingsClient}
          online active name="Cloud one" deviceId={DEVICE} />
      </MemoryRouter>,
    );
  });
  const sentTo = (channel: string) => invoke.mock.calls.filter((call) => call[1] === channel).map((call) => call[2][0]);
  return { invoke, localModelGroups, sentTo, config: () => config };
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
});
