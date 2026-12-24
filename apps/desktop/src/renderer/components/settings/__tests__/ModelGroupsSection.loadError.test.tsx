// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    modelGroups: {
      get,
      set: vi.fn(),
      resolve: vi.fn(),
      decisions: vi.fn().mockResolvedValue([]),
    },
    maker: {
      onProvidersChanged: noopUnsub,
      onPluginEnginesChanged: noopUnsub,
      listProviders: vi.fn().mockResolvedValue([]),
    },
    subscriptionAccounts: { onChanged: noopUnsub },
    providerShare: { onReceivedChanged: noopUnsub, listReceived: vi.fn().mockResolvedValue([]) },
    deviceLink: { onRemotePush: noopUnsub, listDevices: vi.fn().mockResolvedValue([]) },
  });
}

beforeEach(() => {
  setDataOwnerGeneration('mg-a', nextGen());
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

describe('ModelGroupsSection load and retry states', () => {
  it('shows loading first, surfaces read failure with retry (no double-click), handles repeated failure and recovery', async () => {
    const first = deferred<ModelGroupsConfig>();
    const second = deferred<ModelGroupsConfig>();
    const third = deferred<ModelGroupsConfig>();
    const queue = [first, second, third];
    const get = vi.fn(() => queue.shift()!.promise);
    stubModelGroupsApi(get);

    render(<ModelGroupsSection />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

    expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading');
    expect(screen.queryByText('modelGroups.settings.routesEmpty')).toBeNull();
    expect((screen.getByRole('button', { name: 'modelGroups.settings.newRoute' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      first.reject(new Error('IPC timeout'));
    });

    expect(screen.getByRole('alert').textContent).toContain('bots.remoteSettings.loadFailed');
    expect(screen.queryByText('modelGroups.settings.routesEmpty')).toBeNull();
    expect((screen.getByRole('button', { name: 'modelGroups.settings.newRoute' }) as HTMLButtonElement).disabled).toBe(true);

    const retryBtn = screen.getByRole('button', { name: 'commonUi.retry' });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading');
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();

    await act(async () => {
      second.reject(new Error('still failing'));
    });

    expect(screen.getByRole('alert').textContent).toContain('bots.remoteSettings.loadFailed');
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));

    await act(async () => {
      third.resolve({
        routes: [{ id: 'r-1', name: 'Coding', strategy: 'order', candidates: [] }],
      });
    });

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Coding')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'modelGroups.settings.newRoute' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('ignores a late failure or late config from the previous account after switching accounts', async () => {
    const acctAFail = deferred<ModelGroupsConfig>();
    const acctARetry = deferred<ModelGroupsConfig>();
    const acctBLoad = deferred<ModelGroupsConfig>();
    const queue = [acctAFail, acctARetry, acctBLoad];
    const get = vi.fn(() => queue.shift()!.promise);
    stubModelGroupsApi(get);

    render(<ModelGroupsSection />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

    await act(async () => {
      acctAFail.reject(new Error('acct-a failed'));
    });
    expect(screen.getByRole('alert')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));

    act(() => {
      setDataOwnerGeneration('mg-b', nextGen());
    });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      acctARetry.reject(new Error('stale retry failed'));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading');

    await act(async () => {
      acctBLoad.resolve({
        routes: [{ id: 'r-b', name: 'Beta Route', strategy: 'order', candidates: [] }],
      });
    });
    expect(screen.getByText('Beta Route')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('hides the overview map while loading or failed and shows it only after routes load', async () => {
    const first = deferred<ModelGroupsConfig>();
    const second = deferred<ModelGroupsConfig>();
    const queue = [first, second];
    const get = vi.fn(() => queue.shift()!.promise);
    stubModelGroupsApi(get);

    render(<ModelGroupsSection />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();

    await act(async () => {
      first.reject(new Error('load failed'));
    });
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('model-groups-overview-stub')).toBeNull();

    await act(async () => {
      second.resolve({ routes: [] });
    });
    expect(screen.getByTestId('model-groups-overview-stub')).toBeTruthy();
  });

  it('keeps the empty state when routes load cleanly with zero routes', async () => {
    const get = vi.fn(async () => ({ routes: [] }));
    stubModelGroupsApi(get);

    render(<ModelGroupsSection />);
    await waitFor(() => expect(screen.getByText('modelGroups.settings.routesEmpty')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: 'modelGroups.settings.newRoute' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
