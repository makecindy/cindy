// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ModelGroupsConfig } from '../../../../shared/modelGroups';
import { ModelGroupsSection } from '../ModelGroupsSection';

const stableI18n = { t: (key: string) => key, i18n: { language: 'zh-CN' } };
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => stableI18n,
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
vi.mock('@/components/new-chat/ModelSelector', () => ({ ProviderMark: () => null, ModelSelector: () => null }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({}) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../ModelGroupsOverview', () => ({
  ModelGroupsOverview: () => <div data-testid="model-groups-overview-stub" />,
  useModelGroupsOverviewData: () => ({ graph: { pools: new Map(), remotePools: new Map() } }),
}));
vi.mock('../ModelGroupsAutoRoutes', () => ({
  ModelSettingsElsewhere: () => null,
  ProviderAllocationRows: () => null,
  SourceRouteDetail: () => null,
  SourceRouteRow: () => null,
  useSourceOptions: () => ({ options: [], localProvidersLoaded: true }),
}));
vi.mock('../routingPrivacy', () => ({
  RoutingPrivacy: { Provider: ({ children }: { children: unknown }) => children },
  useRoutingAliases: () => null,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let gen = 100;
const nextGen = () => ++gen;
const noopUnsub = () => () => undefined;

function stubModelGroupsApi(get: () => Promise<ModelGroupsConfig>) {
  vi.stubGlobal('electronAPI', {
    modelGroups: { get, set: vi.fn(), resolve: vi.fn(), decisions: vi.fn().mockResolvedValue([]) },
    maker: { onProvidersChanged: noopUnsub, onPluginEnginesChanged: noopUnsub, listProviders: vi.fn().mockResolvedValue([]) },
    subscriptionAccounts: { onChanged: noopUnsub },
    providerShare: { onReceivedChanged: noopUnsub, listReceived: vi.fn().mockResolvedValue([]) },
    deviceLink: { onRemotePush: noopUnsub, listDevices: vi.fn().mockResolvedValue([]) },
  });
}

beforeEach(() => setDataOwnerGeneration('mg-a', nextGen()));
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

describe('ModelGroupsSection unloaded states', () => {
  it('hides overview and empty state while loading or failed, and renders them once loaded under StrictMode', async () => {
    const failed = deferred<ModelGroupsConfig>();
    const loaded = deferred<ModelGroupsConfig>();
    const queue = [failed, loaded];
    const get = vi.fn(() => queue.shift()!.promise);
    stubModelGroupsApi(get);

    render(<StrictMode><ModelGroupsSection /></StrictMode>);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();
    expect(screen.queryByText('modelGroups.settings.routesEmpty')).toBeNull();

    await act(async () => { failed.reject(new Error('IPC failed')); });
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();
    expect(screen.queryByText('modelGroups.settings.routesEmpty')).toBeNull();

    act(() => setDataOwnerGeneration('mg-b', nextGen()));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await act(async () => { loaded.resolve({ routes: [] }); });
    expect(screen.getByTestId('model-groups-overview-stub')).toBeTruthy();
    expect(screen.getByText('modelGroups.settings.routesEmpty')).toBeTruthy();
  });

  it('hides overview and empty state on account switch and ignores stale responses from the previous account', async () => {
    const acctA = deferred<ModelGroupsConfig>();
    const acctB = deferred<ModelGroupsConfig>();
    const queue = [acctA, acctB];
    const get = vi.fn(() => queue.shift()!.promise);
    stubModelGroupsApi(get);

    render(<ModelGroupsSection />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    act(() => setDataOwnerGeneration('mg-b', nextGen()));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();
    expect(screen.queryByText('modelGroups.settings.routesEmpty')).toBeNull();

    await act(async () => { acctA.resolve({ routes: [{ id: 'r-a', name: 'Stale Route', strategy: 'order', candidates: [] }] }); });
    expect(screen.queryByText('Stale Route')).toBeNull();
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();

    await act(async () => { acctB.resolve({ routes: [{ id: 'r-b', name: 'Beta Route', strategy: 'order', candidates: [] }] }); });
    expect(screen.getByText('Beta Route')).toBeTruthy();
    expect(screen.getByTestId('model-groups-overview-stub')).toBeTruthy();
  });
});
