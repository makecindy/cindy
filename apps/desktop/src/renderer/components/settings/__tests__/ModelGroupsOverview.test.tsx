// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import { resetSharedQuotaReadsForTest } from '@/features/model-groups/providerAccountPools';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import { beginProvidersRefresh, commitProvidersSnapshot, invalidateProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { __testing as localGroups } from '@/features/provider-group/useLocalProviderGroups';
import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../../shared/subscriptionAccounts';
import type { LocalProviderKeyChecks } from '../../../../shared/providerGroup';
import type { ModelSelectorProps } from '@/components/new-chat/ModelSelector';
import type { ModelGroupResolveResult, ModelGroupsConfig } from '../../../../shared/modelGroups';

const i18nValue = {
  t: (key: string, values?: { count?: number; index?: number }) => key === 'modelGroups.sourceCount' ? `${key}:${values?.count}`
    : values?.index ? `${key}:${values.index}` : key,
  i18n: { language: 'en' },
};
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => i18nValue,
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
const pickerSelections = new Map<string, Parameters<NonNullable<ModelSelectorProps['onUnifiedSelect']>>[0]>();
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ProviderMark: () => null,
  ModelSelector: ({ onUnifiedSelect, modelId, vendorKey, remoteAgent }: ModelSelectorProps) => (
    <button type="button" data-current-harness={vendorKey} data-current-device={remoteAgent?.selectedDeviceId}
      onClick={() => {
        const selection = pickerSelections.get(modelId);
        if (selection) void onUnifiedSelect?.(selection);
      }}>
      {modelId || 'add candidate'}
    </button>
  ),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({}) }));
const namesOf = (candidate: { agentKind?: string; model: string; providerId: string; agentDeviceId?: string }) => ({
  provider: candidate.agentKind !== 'acp' && candidate.agentDeviceId ? { subscriptionAccountPool: candidate.providerId } : undefined,
  pluginEngine: candidate.agentKind === 'acp'
    ? {
        providerId: candidate.providerId,
        name: candidate.providerId,
        ...(candidate.providerId.includes('antigravity') ? { accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] } } : {}),
      }
    : undefined,
  modelName: candidate.model, sourceName: candidate.providerId,
  sourceLabel: candidate.providerId, known: true, connected: true,
  ...(candidate.agentDeviceId ? { location: candidate.agentDeviceId } : {}),
});
const saveSpy = vi.fn<(change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => Promise<void>>();
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  modelGroupWhyText: () => '',
  saveModelGroups: (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => saveSpy(change),
  useModelGroupCandidateNames: () => namesOf,
  useModelGroups: () => ({ config, loaded: true }),
}));

import type { SourceOption } from '../ModelGroupsAutoRoutes';
import { ModelGroupsOverview as Overview, useModelGroupsOverviewData } from '../ModelGroupsOverview';
import { RoutingPrivacy, useRoutingAliases } from '../routingPrivacy';
import { ModelGroupsSection } from '../ModelGroupsSection';
import { ProviderOpenerContext } from '../ProviderLink';
import { SettingsEscapeHarness } from './SettingsEscapeHarness';

function ModelGroupsOverview({ hidden = false, ...props }: Omit<React.ComponentProps<typeof Overview>, 'data'> & { hidden?: boolean }) {
  const data = useModelGroupsOverviewData(props.config);
  const privacy = useRoutingAliases(hidden, [], props.config, data.graph.pools, data.graph.remotePools);
  return <RoutingPrivacy.Provider value={privacy}><Overview {...props} data={data} /></RoutingPrivacy.Provider>;
}

const SOL = { agentKind: 'codex', providerId: 'openai', model: 'sol' } as const;
const TERRA = { agentKind: 'codex', providerId: 'openai', model: 'terra' } as const;
let config: ModelGroupsConfig = { routes: [{ id: 'r1', name: 'Dev', strategy: 'order', candidates: [SOL, TERRA] }] } as ModelGroupsConfig;
const quota = (usedPercent: number) => ({ usedPercent, resetAtMs: Date.now() + 3_600_000, windowMs: 7 * 86_400_000 });

describe('ModelGroupsOverview list visibility and aliases', () => {
  it('refreshes a received share after returning to the list and retains the reading while the list is hidden', async ({ onTestFinished }) => {
    const shareId = '718a8782-c7c4-4f03-b453-c0cf01cc685f';
    const routed: ModelGroupsConfig = { routes: [{
      id: 'shared-route', name: 'Shared', strategy: 'order', candidates: [{ ...SOL, agentDeviceId: `share:${shareId}` }],
    }] };
    const reading = (remainingPercent: number) => ({
      status: { quota: 'ready' },
      quota: { group: false, accounts: [{ usage: { plugin: { windows: [{ remainingPercent }] } } }] },
    });
    const command = vi.fn().mockResolvedValue(reading(71));
    const started = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    onTestFinished(() => clock.mockRestore());
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare: { command },
    } });
    const { result, rerender } = renderHook(({ visible }) => useModelGroupsOverviewData(routed, undefined, visible),
      { initialProps: { visible: true } });
    const readQuota = () => result.current.graph.shareQuota.get(shareId)?.accounts;
    await waitFor(() => expect(readQuota()).toEqual(reading(71).quota.accounts));
    expect(command).toHaveBeenCalledTimes(1);

    rerender({ visible: false });
    clock.mockReturnValue(started + 31_000);
    command.mockResolvedValue(reading(43));
    expect(readQuota()).toEqual(reading(71).quota.accounts);
    expect(command).toHaveBeenCalledTimes(1);

    rerender({ visible: true });
    await waitFor(() => expect(readQuota()).toEqual(reading(43).quota.accounts));
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('uses each automatic route family for both parent and expanded model IDs after sources are reordered', () => {
    const antigravity = { providerId: 'acp-plugin:antigravity:agy' };
    const anthropic = { providerId: 'anthropic' };
    const routed: ModelGroupsConfig = {
      routes: [{ id: 'expanded-opus', name: 'Opus', strategy: 'order', candidates: [],
        parent: { id: 'auto:anthropic', name: 'Anthropic · demo@example.com' } }],
      sourceRoutes: [
        { id: 'auto:anthropic', name: 'Anthropic · demo@example.com', auto: true, strategy: 'order',
          sources: [{ ...antigravity, sameModelsOnly: true }, anthropic] },
        { id: 'auto:antigravity', name: 'Antigravity · demo@example.com', auto: true, strategy: 'order', sources: [antigravity] },
      ],
    };
    const options: SourceOption[] = [{
      key: antigravity.providerId, providerId: antigravity.providerId, label: 'Antigravity', usable: true,
      pluginEngine: {
        key: 'antigravity:agy', providerId: antigravity.providerId, ghostId: 'antigravity', harnessId: 'agy',
        name: 'Antigravity', availability: { state: 'available' }, models: [], permissionModes: [],
        defaultPermissionMode: 'ask',
      },
    }];
    const { result } = renderHook(() => useRoutingAliases(true, options, routed, new Map(), new Map()));
    expect(result.current?.route('auto:anthropic')).toBe('Anthropic');
    expect(result.current?.route('expanded-opus')).toBe('Anthropic');
    expect(result.current?.route('auto:antigravity')).toBe('Antigravity');
  });
});

describe('ModelGroupsOverview source quota', () => {
  it('shows the current quota on every source, including ones never picked before', async () => {
    const preview: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Dev', modelName: 'sol', sourceName: 'openai', route: SOL, why: 'order', quota: quota(3),
      trace: [
        { ...SOL, modelName: 'sol', sourceName: 'openai', state: 'picked', why: 'order', quota: quota(3) },
        { ...TERRA, modelName: 'terra', sourceName: 'openai', state: 'standby', why: 'order', quota: quota(3) },
      ],
    } as ModelGroupResolveResult;
    const resolve = vi.fn().mockResolvedValue(preview);
    Object.assign(window, { electronAPI: { modelGroups: { resolve, decisions: vi.fn().mockResolvedValue([]) } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

    render(<ModelGroupsOverview config={config} onOpenRoute={vi.fn()} />);

    await waitFor(() => expect(screen.getAllByText('97%')).toHaveLength(3));
    expect(resolve).toHaveBeenCalledWith({ selection: { type: 'route', id: 'r1' }, dryRun: true });
  });

  it('shows the readings on hand at once and replaces them when the usual read arrives', async () => {
    const trace = (used: number) => ({
      outcome: 'routed', groupName: 'Dev', modelName: 'sol', sourceName: 'openai', route: SOL, why: 'order', quota: quota(used),
      trace: [{ ...SOL, modelName: 'sol', sourceName: 'openai', state: 'picked', why: 'order', quota: quota(used) }],
    }) as ModelGroupResolveResult;
    let finishUsual: (value: ModelGroupResolveResult) => void = () => {};
    const resolve = vi.fn((request: { cachedQuota?: boolean }) => (request.cachedQuota
      ? Promise.resolve(trace(40))
      : new Promise<ModelGroupResolveResult>((done) => { finishUsual = done; })));
    Object.assign(window, { electronAPI: { modelGroups: { resolve, decisions: vi.fn().mockResolvedValue([]) } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

    render(<ModelGroupsOverview config={config} onOpenRoute={vi.fn()} />);

    expect(await screen.findAllByText('60%')).toHaveLength(2);
    expect(resolve).toHaveBeenCalledWith({ selection: { type: 'route', id: 'r1' }, dryRun: true, cachedQuota: true });
    finishUsual(trace(10));
    expect(await screen.findAllByText('90%')).toHaveLength(2);
    expect(screen.queryByText('60%')).toBeNull();
  });

  it('drops a remote reading missing from the refreshed route', async () => {
    const remote = { ...SOL, agentDeviceId: 'my-laptop' };
    const route = { ...config.routes[0]!, candidates: [SOL, remote] };
    const entry = (candidate: typeof SOL, used: number) => ({
      ...candidate, modelName: 'sol', sourceName: 'OpenAI', state: 'picked', why: 'order', quota: quota(used),
    });
    let finish!: (result: unknown) => void;
    const resolve = vi.fn(({ cachedQuota }: { cachedQuota?: boolean }) => cachedQuota
      ? Promise.resolve({ trace: [entry(remote, 80)] })
      : new Promise((done) => { finish = done; }));
    Object.assign(window, { electronAPI: { modelGroups: { resolve, decisions: vi.fn().mockResolvedValue([]) } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    render(<ModelGroupsOverview config={{ ...config, routes: [route] }} onOpenRoute={vi.fn()} />);
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('20%')).toBeNull();
    finish({ trace: [entry(SOL, 20)] });
    await waitFor(() => expect(screen.getAllByText('80%')).toHaveLength(2));
    expect(screen.queryByText('20%')).toBeNull();
  });

  it('removes a previously live remote trace when its computer goes offline', async () => {
    const remote = { ...SOL, agentDeviceId: 'laptop' };
    const route = { ...config.routes[0]!, candidates: [SOL, remote] };
    const trace = [SOL, remote].map((candidate, index) => ({
      ...candidate, state: 'standby', why: 'order', quota: quota(index ? 80 : 20),
    }));
    let presence!: (event: { deviceId: string; online: boolean }) => void;
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue({ trace }), decisions: vi.fn().mockResolvedValue([]) },
      deviceLink: { onPresenceChanged: (fn: typeof presence) => { presence = fn; return () => {}; } },
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    render(<ModelGroupsOverview config={{ ...config, routes: [route] }} onOpenRoute={vi.fn()} />);
    expect(await screen.findByText('50%')).toBeTruthy();
    act(() => presence({ deviceId: 'laptop', online: false }));
    expect(screen.getAllByText('80%')).toHaveLength(2);
    expect(screen.queryByText('20%')).toBeNull();
    act(() => presence({ deviceId: 'laptop', online: true }));
    expect(await screen.findByText('50%')).toBeTruthy();
  });
});

it.each(['button', 'Escape'])('opens a route at the top and restores the model group list position on %s', async (action) => {
  Object.assign(window, { electronAPI: { modelGroups: {
    decisions: vi.fn().mockResolvedValue([]), resolve: vi.fn().mockResolvedValue({ trace: [] }),
  } } });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const scrollRef = createRef<HTMLDivElement>();
  render(<SettingsEscapeHarness><div ref={scrollRef}><ModelGroupsSection scrollRef={scrollRef} /></div></SettingsEscapeHarness>);
  const container = scrollRef.current!;
  container.scrollTop = 560;
  fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.openRoute' }));
  expect(await screen.findByTestId('model-group-route-detail')).toBeTruthy();
  expect(container.scrollTop).toBe(0);

  container.scrollTop = 120;
  if (action === 'Escape') fireEvent.keyDown(document.body, { key: 'Escape' });
  else fireEvent.click(screen.getByRole('button', { name: 'modelGroups.settings.back' }));
  expect(await screen.findByTestId('model-groups-settings')).toBeTruthy();
  expect(container.scrollTop).toBe(560);
});

describe('ModelGroupsOverview providers split by account', () => {
  const account = (accountId: string) => ({ agentKind: 'cc', providerId: 'anthropic', model: 'opus', accountId }) as const;
  const mapConfig = (workAccounts: string[], workOff: string[] = []) => ({
    sourceRoutes: [
      { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true, sources: ['a', 'b'].map((accountId) => ({ providerId: 'anthropic', accountId })) },
      { id: 'work', name: 'Work', strategy: 'order', sources: workAccounts.map((accountId) => ({ providerId: 'anthropic', accountId, ...(workOff.includes(accountId) ? { off: true } : {}) })) },
    ],
    routes: [
      { id: 'src:all', name: 'Opus', strategy: 'expiring', parent: { id: 'auto:anthropic', name: 'Anthropic' }, candidates: ['a', 'b'].map(account) },
      { id: 'src:work', name: 'Opus', strategy: 'order', parent: { id: 'work', name: 'Work' }, candidates: workAccounts.map((accountId) => ({ ...account(accountId), ...(workOff.includes(accountId) ? { off: true } : {}) })) },
    ],
  }) as unknown as ModelGroupsConfig;
  const providerCells = () => [...document.querySelectorAll('[data-model-group-node^="source:provider"]')];

  it('draws one provider cell per route when the routes name different accounts, and one shared cell when they name the same', async () => {
    Object.assign(window, { electronAPI: { modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const view = render(<ModelGroupsOverview config={mapConfig(['a'])} onOpenRoute={vi.fn()} />);
    await waitFor(() => expect(providerCells()).toHaveLength(2));
    const merged = document.querySelector('[data-model-group-node="route:auto:anthropic"]')!.textContent ?? '';
    expect(merged).toContain('modelGroups.sourceCount');
    expect(merged).not.toContain('modelGroups.sources.models');
    view.rerender(<ModelGroupsOverview config={mapConfig(['b', 'a'])} onOpenRoute={vi.fn()} />);
    await waitFor(() => expect(providerCells()).toHaveLength(1));
    view.unmount();
  });

  it('draws only expanded members of a combined provider in Settings', async () => {
    const previous = config;
    const merged = mapConfig(['a']);
    const [route] = merged.sourceRoutes!;
    config = { ...merged, sourceRoutes: [{ ...route!, sources: [...route!.sources, { providerId: 'offline-key', off: true }] }] };
    Object.assign(window, { electronAPI: { modelGroups: { resolve: async () => null, decisions: async () => [] } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    try {
      render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
      await waitFor(() => expect(providerCells().length).toBeGreaterThan(0));
      expect(providerCells().some(cell => cell.getAttribute('data-model-group-node')?.includes('offline-key'))).toBe(false);
    } finally {
      config = previous;
    }
  });

  it('separates provider cells when the same accounts have different route switches', async () => {
    Object.assign(window, { electronAPI: { modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    render(<ModelGroupsOverview config={mapConfig(['a', 'b'], ['a'])} onOpenRoute={vi.fn()} />);
    await waitFor(() => expect(providerCells()).toHaveLength(2));
  });
});

describe('ModelGroupsOverview accounts on another computer of the user', () => {
  it('draws the accounts read from own computers, shares one cell for the same login on two of them, and never asks a share', async ({ onTestFinished }) => {
    const SHARE = 'share:11111111-1111-4111-8111-111111111111';
    const claude = (agentDeviceId?: string) => ({ agentKind: 'cc', providerId: 'anthropic', model: 'opus', ...(agentDeviceId ? { agentDeviceId } : {}) }) as const;
    const routed = { routes: [{ id: 'r1', name: 'Dev', strategy: 'order', candidates: [claude('mini'), claude('studio'), claude(SHARE)] }] } as unknown as ModelGroupsConfig;
    const usage = (used: number) => ({ claude: { fiveHour: { utilization: used, resetsAt: Math.floor(Date.now() / 1000) + 3_600 } } });
    const account = (id: string, identity: string, accountKey: string, used: number) => ({
      id, identity, accountKey, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0, usage: usage(used),
    });
    const there: Record<string, unknown[]> = {
      mini: [account('default', 'same@example.com', 'login-same', 30), account('second', 'ops@example.com', 'login-ops', 60)],
      studio: [account('main', 'same@example.com', 'login-same', 30)],
    };
    const invoke = vi.fn(async (deviceId: string) => (there[deviceId]
      ? { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: there[deviceId] }
      : Promise.reject(new Error('not an own computer'))));
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue(['studio', 'mini'].map((device, index) => ({
        at: Date.now() + index, groupType: 'route', groupId: 'r1', groupName: 'Dev', outcome: 'routed', ...claude(device),
        accountId: device === 'mini' ? 'default' : 'main', sourceName: 'same@example.com',
      }))) },
      deviceLink: { invoke, onRemotePush: () => () => {}, onPresenceChanged: () => () => {} },
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

    const rows = new Map<string, number>();
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.modelGroupNode;
      if (id && !rows.has(id)) rows.set(id, rows.size + 1);
      return new DOMRect(0, id ? rows.get(id)! : 0, 0, 0);
    });
    onTestFinished(() => bounds.mockRestore());
    const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
    const lineTo = (from: Element, to: Element) => {
      const start = from.getBoundingClientRect().top;
      const end = to.getBoundingClientRect().top;
      return view.container.querySelector(`svg path[d^="M0 ${start} C"][d$=", 0 ${end}"]`);
    };

    const accountCells = () => [...document.querySelectorAll('[data-model-group-node^="account:"]')].map((cell) => cell.getAttribute('data-model-group-node'));
    await waitFor(() => expect(accountCells()).toEqual(['account:mini\u0000anthropic\u0000default', 'account:mini\u0000anthropic\u0000second']));
    const onlyThere = [...document.querySelectorAll('[data-model-group-node^="account:"]')]
      .find((cell) => cell.getAttribute('data-model-group-node') === 'account:mini\u0000anthropic\u0000second');
    expect(onlyThere?.textContent).toMatch(/ops@example\.com.*40%.*mini/);
    expect(invoke.mock.calls.map((call) => call[0]).sort()).toEqual(['mini', 'studio']);
    const closed = { ...routed.routes[0]!, candidates: [{ ...claude('mini'), off: true }, claude('studio'), claude(SHARE)] };
    view.rerender(<ModelGroupsOverview config={{ ...routed, routes: [closed] }} onOpenRoute={vi.fn()} />);
    const sourceCells = document.querySelectorAll('[data-model-group-node^="source:"]');
    const mini = [...sourceCells].find((cell) => cell.querySelector('[data-model-group-node-detail]')?.textContent === 'mini')!;
    const studio = [...sourceCells].find((cell) => cell.querySelector('[data-model-group-node-detail]')?.textContent === 'studio')!;
    const sharedAccount = screen.getByText('same@example.com').closest('button')!;
    expect(mini.getAttribute('aria-label')).toContain('modelGroups.why.off');
    expect(onlyThere?.getAttribute('aria-label')).toContain('modelGroups.why.off');
    expect(sharedAccount.getAttribute('aria-label')).not.toContain('modelGroups.why.off');
    expect(lineTo(mini, onlyThere!)?.getAttribute('stroke-dasharray')).toBe('3 3');
    expect(lineTo(mini, sharedAccount)?.getAttribute('stroke-dasharray')).toBe('3 3');
    expect(lineTo(studio, sharedAccount)?.getAttribute('stroke-dasharray')).toBeNull();
    view.rerender(<ModelGroupsOverview config={{ ...routed, routes: [closed, { ...closed, id: 'r2', candidates: [claude('mini')] }] }} onOpenRoute={vi.fn()} />);
    expect(mini.getAttribute('aria-label')).not.toContain('modelGroups.why.off');
    expect(onlyThere?.getAttribute('aria-label')).not.toContain('modelGroups.why.off');
    expect(lineTo(mini, onlyThere!)?.getAttribute('stroke-dasharray')).toBeNull();
    view.rerender(<ModelGroupsOverview hidden config={routed} onOpenRoute={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.recentTitle' }));
    const hiddenAccount = Array.from(view.container.querySelectorAll('[data-model-group-node^="account:"]'))
      .find((cell) => cell.getAttribute('data-model-group-node') === sharedAccount.getAttribute('data-model-group-node'));
    const accountLabel = hiddenAccount?.querySelector('span.truncate')?.textContent;
    expect(accountLabel).toMatch(/^providerGroup.member.accountFallback:/);
    const decisions = within(screen.getByTestId('model-groups-recent'));
    expect(decisions.getAllByText((label) => label.includes(accountLabel!))).toHaveLength(2);
    expect(view.container.textContent).not.toMatch(/same@example\.com|ops@example\.com/);
  });

  it('reads and draws accounts for own remote plugin engines that declare accounts, deduplicates by accountKey, and skips engines without accounts or shares', async () => {
    const SHARE = 'share:22222222-2222-4222-8222-222222222222';
    const AGY = 'acp-plugin:antigravity:agy';
    const GROK = 'acp-plugin:grok:harness';
    const agy = (agentDeviceId?: string) => ({ agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon', ...(agentDeviceId ? { agentDeviceId } : {}) }) as const;
    const grok = (agentDeviceId: string) => ({ agentKind: 'acp', providerId: GROK, model: 'grok-4', agentDeviceId }) as const;
    const routed = {
      routes: [{
        id: 'r-acp',
        name: 'Plugin',
        strategy: 'order',
        candidates: [agy('cindy-mini'), agy('studio'), agy(SHARE), grok('cindy-mini')],
      }],
    } as unknown as ModelGroupsConfig;
    const pluginUsage = (remaining: number) => ({
      plugin: {
        windows: [{ label: 'Gemini', remainingPercent: remaining, resetsAt: Date.now() + 3_600_000, models: ['gemini-4-neon'] }],
      },
    });
    const pluginAccount = (id: string, identity: string, accountKey: string, remaining: number) => ({
      id, identity, accountKey, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0, usage: pluginUsage(remaining),
    });
    const remotePools: Record<string, unknown[]> = {
      'cindy-mini': [
        pluginAccount('acc-1', 'shared-agy@huang.co', 'plugin:antigravity:agy:fp-shared', 99),
        pluginAccount('acc-2', 'mini-only@huang.co', 'plugin:antigravity:agy:fp-mini', 84),
      ],
      studio: [
        pluginAccount('acc-studio', 'shared-agy@huang.co', 'plugin:antigravity:agy:fp-shared', 99),
      ],
    };
    const invoke = vi.fn(async (deviceId: string, _channel: string, args: unknown[]) => {
      const cmd = args[0] as { providerId?: string };
      return remotePools[deviceId] && cmd?.providerId === AGY
        ? { providerId: AGY, configured: true, strategy: 'expiring', accounts: remotePools[deviceId] }
        : Promise.reject(new Error('not readable'));
    });
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      deviceLink: { invoke, onRemotePush: () => () => {}, onPresenceChanged: () => () => {} },
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

    render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);

    const accountCells = () => [...document.querySelectorAll('[data-model-group-node^="account:"]')].map((cell) => cell.getAttribute('data-model-group-node'));
    await waitFor(() => expect(accountCells()).toEqual([
      `account:cindy-mini\u0000${AGY}\u0000acc-1`,
      `account:cindy-mini\u0000${AGY}\u0000acc-2`,
    ]));
    const miniOnly = [...document.querySelectorAll('[data-model-group-node^="account:"]')]
      .find((cell) => cell.getAttribute('data-model-group-node') === `account:cindy-mini\u0000${AGY}\u0000acc-2`);
    expect(miniOnly?.textContent).toMatch(/mini-only@huang\.co.*84%.*cindy-mini/);
    expect(invoke.mock.calls.map(([deviceId, , args]) => [deviceId, (args as [{ providerId: string }])[0].providerId]).sort())
      .toEqual([['cindy-mini', AGY], ['studio', AGY]]);
  });

  it('shows Gemini quota on Google Gemini and switches account badges to Gemini when hovering Google Gemini', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const now = Date.now();
    const geminiReset = now + 5 * 86_400_000;
    const claudeReset = now + 2 * 86_400_000;
    const makeAccount = (id: string, identity: string, geminiLeft: number | null, claudeLeft: number) => ({
      id,
      identity,
      accountKey: `plugin:agy:${id}`,
      paused: false,
      limit: 4,
      weight: 1,
      directory: id,
      status: 'ready',
      running: 0,
      usage: {
        plugin: {
          updatedAt: now - 1_000,
          windows: [
            ...(geminiLeft === null
              ? []
              : [{ label: 'Gemini models · weekly', remainingPercent: geminiLeft, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] }]),
            { label: 'Claude and GPT models · weekly', remainingPercent: claudeLeft, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
          ],
        },
      },
    });
    const geminiConfig = {
      sourceRoutes: [
        {
          id: 'auto:antigravity',
          name: 'Google Gemini',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: AGY }, { providerId: AGY, agentDeviceId: 'mini' }],
        },
      ],
      routes: [
        {
          id: 'auto:antigravity:claude',
          name: 'Claude Opus 4.6',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'claude-opus-4-6-thinking' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'claude-opus-4-6-thinking' },
            { agentKind: 'acp', providerId: AGY, agentDeviceId: 'mini', model: 'claude-opus-4-6-thinking' },
          ],
        },
        {
          id: 'auto:antigravity:gemini',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-4-neon' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: AGY, agentDeviceId: 'mini', model: 'gemini-4-neon' },
          ],
        },
      ],
    } as unknown as ModelGroupsConfig;
    const localPool = {
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [makeAccount('sub1', 'sub1@huang.co', 84, 0), makeAccount('claude-only', 'claude-only@huang.co', null, 0)],
    };
    const remotePool = {
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [makeAccount('cherry', 'cherry@huang.co', 96, 0)],
    };
    resetPluginEnginesStoreForTests();
    Object.assign(window, {
      electronAPI: {
        maker: {
          listPluginEngines: vi.fn().mockResolvedValue([
            {
              key: '_root__cindy-antigravity-acp:agy',
              providerId: AGY,
              ghostId: '_root__cindy-antigravity-acp',
              name: 'Google Gemini',
              harnessBrand: 'antigravity',
              models: [],
              availability: { state: 'available' },
              accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
            },
          ]),
          onPluginEnginesChanged: () => () => {},
        },
        modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
        subscriptionAccounts: {
          command: vi.fn().mockResolvedValue(localPool),
          onChanged: () => () => {},
        },
        deviceLink: {
          invoke: vi.fn().mockResolvedValue(remotePool),
          onRemotePush: () => () => {},
          onPresenceChanged: () => () => {},
        },
      },
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const view = render(<ModelGroupsOverview config={geminiConfig} onOpenRoute={vi.fn()} />);
    try {
      const routeButton = () => document.querySelector<HTMLElement>('[data-model-group-node="route:auto:antigravity"]');
      const accountButton = (id: string) => [...document.querySelectorAll<HTMLElement>('[data-model-group-node^="account:"]')]
        .find((cell) => cell.getAttribute('data-model-group-node') === id);

      await waitFor(() => expect(routeButton()?.querySelector('[data-model-group-node-left]')?.textContent).toBe('90%'));
      expect(accountButton(`account:${AGY}\u0000sub1`)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('84%');
      expect(accountButton(`account:mini\u0000${AGY}\u0000cherry`)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('96%');
      expect(accountButton(`account:${AGY}\u0000claude-only`)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('0%');

      fireEvent.mouseEnter(routeButton()!);
      expect(accountButton(`account:${AGY}\u0000sub1`)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('84%');
      expect(accountButton(`account:mini\u0000${AGY}\u0000cherry`)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('96%');
      expect(accountButton(`account:${AGY}\u0000claude-only`)?.querySelector('[data-model-group-node-left]')).toBeNull();
    } finally {
      view.unmount();
      resetPluginEnginesStoreForTests();
    }
  });

  it('defaults shared and local Antigravity account cards to Gemini weekly at rest and on account hover when Claude weekly is higher', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const SHARE_ID = '99999999-9999-4999-8999-999999999999';
    const SHARE = `share:${SHARE_ID}`;
    const now = Date.now();
    const geminiReset = now + 46 * 3_600_000;
    const claudeReset = now + 63 * 3_600_000;
    const shortReset = now + 3 * 3_600_000;
    const geminiConfig = {
      sourceRoutes: [
        {
          id: 'auto:antigravity',
          name: 'Google Gemini',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: AGY }, { providerId: AGY, agentDeviceId: SHARE }],
        },
      ],
      routes: [
        {
          id: 'auto:antigravity:gemini',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-4-neon' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: AGY, agentDeviceId: SHARE, model: 'gemini-4-neon' },
          ],
        },
      ],
    } as unknown as ModelGroupsConfig;
    const localPool = {
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [
        {
          id: 'sub1',
          identity: 'sub1@example.com',
          accountKey: 'plugin:agy:sub1',
          paused: false,
          limit: 4,
          weight: 1,
          directory: 'sub1',
          status: 'ready',
          running: 0,
          usage: {
            plugin: {
              updatedAt: now - 1_000,
              windows: [
                { label: 'Gemini Models · weekly', remainingPercent: 21, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
                { label: 'Gemini Models · 5h', remainingPercent: 91, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-4-neon'] },
                { label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
                { label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
              ],
            },
          },
        },
        {
          id: 'sub2',
          identity: 'sub2@example.com',
          accountKey: 'plugin:agy:sub2',
          paused: false,
          limit: 4,
          weight: 1,
          directory: 'sub2',
          status: 'ready',
          running: 0,
          usage: {
            plugin: {
              updatedAt: now - 1_000,
              windows: [
                { label: 'Gemini Models · weekly', remainingPercent: 55, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
                { label: 'Claude and GPT models · weekly', remainingPercent: 90, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
              ],
            },
          },
        },
      ],
    };
    const providerShare = {
      command: vi.fn(async () => ({
        status: { quota: 'ready' },
        quota: {
          group: false,
          accounts: [
            {
              state: 'ready' as const,
              updatedAt: now - 1_000,
              balance: null,
              windows: [
                { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
                { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
              ],
            },
            {
              state: 'ready' as const,
              updatedAt: now - 1_000,
              balance: null,
              windows: [
                { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 21, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 91, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-4-neon'] },
                { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
                { kind: 'session' as const, label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
              ],
            },
          ],
        },
      })),
    };
    resetPluginEnginesStoreForTests();
    Object.assign(window, {
      electronAPI: {
        maker: {
          listPluginEngines: vi.fn().mockResolvedValue([
            {
              key: '_root__cindy-antigravity-acp:agy',
              providerId: AGY,
              ghostId: '_root__cindy-antigravity-acp',
              name: 'Google Gemini',
              harnessBrand: 'antigravity',
              models: [],
              availability: { state: 'available' },
              accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
            },
          ]),
          onPluginEnginesChanged: () => () => {},
        },
        modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
        subscriptionAccounts: {
          command: vi.fn().mockResolvedValue(localPool),
          onChanged: () => () => {},
        },
        providerShare,
      },
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const view = render(<ModelGroupsOverview config={geminiConfig} onOpenRoute={vi.fn()} />);
    try {
      const routeButton = () => document.querySelector<HTMLElement>('[data-model-group-node="route:auto:antigravity"]');
      const accountButton = (id: string) => [...document.querySelectorAll<HTMLElement>('[data-model-group-node^="account:"]')]
        .find((cell) => cell.getAttribute('data-model-group-node') === id);
      const sharedAccountId = `account:${SHARE}\u0000${AGY}\u0000#1`;
      const localAccountId = `account:${AGY}\u0000sub1`;

      await waitFor(() => expect(accountButton(sharedAccountId)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('21%'));
      expect(accountButton(localAccountId)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('21%');

      fireEvent.mouseEnter(accountButton(sharedAccountId)!);
      expect(accountButton(sharedAccountId)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('21%');

      fireEvent.mouseEnter(routeButton()!);
      expect(accountButton(sharedAccountId)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('21%');
      expect(accountButton(localAccountId)?.querySelector('[data-model-group-node-left]')?.textContent).toBe('21%');
    } finally {
      view.unmount();
      resetPluginEnginesStoreForTests();
    }
  });

  it('shows per-model scoped balance on merged Antigravity candidates in the route detail page', async () => {
    const previous = config;
    const now = Date.now();
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const makeAccount = (id: string, identity: string, geminiLeft: number, claudeLeft: number) => ({
      id,
      identity,
      accountKey: `plugin:agy:${id}`,
      paused: false,
      status: 'ready',
      running: 0,
      usage: {
        plugin: {
          updatedAt: now - 1_000,
          windows: [
            { label: 'Gemini models · weekly', remainingPercent: geminiLeft, resetsAt: now + 5 * 86_400_000, windowMinutes: 10_080, models: ['gemini-4-neon'] },
            { label: 'Claude and GPT models · weekly', remainingPercent: claudeLeft, resetsAt: now + 2 * 86_400_000, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
          ],
        },
      },
    });
    config = {
      sourceRoutes: [
        {
          id: 'auto:antigravity',
          name: 'Google Gemini',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: AGY }, { providerId: AGY, agentDeviceId: 'mini' }],
        },
      ],
      routes: [
        {
          id: 'coding',
          name: 'Coding',
          strategy: 'expiring',
          candidates: [
            {
              agentKind: 'acp',
              providerId: AGY,
              model: 'claude-opus-4-6-thinking',
              merged: { id: 'auto:antigravity', model: 'claude-opus-4-6-thinking' },
            },
            {
              agentKind: 'acp',
              providerId: AGY,
              model: 'gemini-4-neon',
              merged: { id: 'auto:antigravity', model: 'gemini-4-neon' },
            },
          ],
        },
        {
          id: 'auto:antigravity:claude',
          name: 'Claude Opus 4.6',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'claude-opus-4-6-thinking' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'claude-opus-4-6-thinking' },
            { agentKind: 'acp', providerId: AGY, agentDeviceId: 'mini', model: 'claude-opus-4-6-thinking' },
          ],
        },
        {
          id: 'auto:antigravity:gemini',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-4-neon' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: AGY, agentDeviceId: 'mini', model: 'gemini-4-neon' },
          ],
        },
      ],
    } as unknown as ModelGroupsConfig;
    const localPool = {
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [makeAccount('sub1', 'sub1@huang.co', 84, 0)],
    };
    const remotePool = {
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [makeAccount('cherry', 'cherry@huang.co', 96, 0)],
    };
    resetPluginEnginesStoreForTests();
    const prevElectronApi = window.electronAPI;
    let view: ReturnType<typeof render> | null = null;
    try {
      Object.assign(window, {
        electronAPI: {
          maker: {
            listPluginEngines: vi.fn().mockResolvedValue([
              {
                key: '_root__cindy-antigravity-acp:agy',
                providerId: AGY,
                ghostId: '_root__cindy-antigravity-acp',
                name: 'Google Gemini',
                harnessBrand: 'antigravity',
                models: [],
                availability: { state: 'available' },
                accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
              },
            ]),
            onPluginEnginesChanged: () => () => {},
          },
          modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
          subscriptionAccounts: {
            command: vi.fn().mockResolvedValue(localPool),
            onChanged: () => () => {},
          },
          deviceLink: {
            invoke: vi.fn().mockResolvedValue(remotePool),
            listDevices: vi.fn().mockResolvedValue([]),
            onRemotePush: () => () => {},
            onPresenceChanged: () => () => {},
            onStatusChanged: () => () => {},
            onControlTargetChanged: () => () => {},
          },
        },
      });
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
      view = render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
      await waitFor(() => expect(document.querySelector('[data-model-group-node="route:coding"]')).not.toBeNull());
      fireEvent.click(document.querySelector<HTMLElement>('[data-model-group-node="route:coding"]')!);
      const detail = await screen.findByTestId('model-group-route-detail');
      await waitFor(() => {
        const claudeBalance = detail.querySelector('[data-model-group-candidate="0"] [data-model-group-candidate-balance]');
        const geminiBalance = detail.querySelector('[data-model-group-candidate="1"] [data-model-group-candidate-balance]');
        expect(claudeBalance?.textContent).toBe('0%');
        expect(geminiBalance?.textContent).toBe('90%');
      });
    } finally {
      view?.unmount();
      config = previous;
      Object.assign(window, { electronAPI: prevElectronApi });
      resetPluginEnginesStoreForTests();
    }
  });
});

it('updates a standalone key in the map and route editor from all of its credential scopes', async () => {
  const previous = config;
  const candidate = { ...SOL, providerId: 'standalone' };
  config = { routes: [{ ...config.routes[0]!, candidates: [candidate] }] };
  localGroups.reset();
  const token = beginProvidersRefresh();
  commitProvidersSnapshot(token, { dataOwnerId: token.owner.dataOwnerId, ownerGeneration: 1, providerOrder: [],
    providers: [{ id: candidate.providerId, name: 'Fixture key', connected: true, models: {} } as ProviderView] });
  const codex = { agent: 'codex', hold: 'QUOTA_EXCEEDED' } as const;
  const pi = { agent: 'pi', hold: 'QUOTA_EXCEEDED' } as const;
  let keyChecks: LocalProviderKeyChecks[] = [{ providerId: candidate.providerId, checks: [codex, pi] }];
  let notify!: () => void;
  const poolRead = vi.fn();
  Object.assign(window, { electronAPI: {
    providerGroup: { command: async () => ({ groups: {}, keyChecks }), onChanged: (fn: () => void) => { notify = fn; return () => {}; } },
    subscriptionAccounts: { command: poolRead },
    modelGroups: { decisions: async () => [], resolve: async () => ({ trace: [{ ...candidate, why: 'unavailable', state: 'skipped' }] }) },
  } });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const view = render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
  try {
    await screen.findByRole('button', { name: /billingRecovery/ });
    expect(screen.getByTestId('model-groups-map').querySelector('path[stroke-dasharray]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.openRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    const row = detail.querySelector('[data-model-group-candidate="0"]')!;
    expect(row.textContent).toContain('modelGroups.settings.billingRecovery');
    expect(row.className).toContain('opacity-60');
    for (const checks of [[codex, { agent: 'pi' } as const], []]) {
      keyChecks = checks.length ? [{ providerId: candidate.providerId, checks }] : [];
      await act(async () => notify());
      expect(row.textContent).not.toContain('modelGroups.settings.billingRecovery');
      expect(row.className).not.toContain('opacity-60');
    }
    expect(poolRead).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    localGroups.reset();
    config = previous;
    act(() => invalidateProvidersSnapshot());
  }
});

it('keeps throttled keys and cooldown-only rows normal across the graph and details without repeating probes', async () => {
  const previous = config;
  const cooled = { ...TERRA, providerId: 'subscription' };
  const spent = { ...cooled, model: 'spent' };
  const tight = { ...cooled, model: 'tight' };
  const resetAtMs = Date.now() + 3_600_000;
  config = { routes: [{ ...previous.routes[0]!, candidates: [SOL, cooled, spent, tight] }] };
  const token = beginProvidersRefresh();
  const providers = [
    { id: 'openai', name: 'OpenAI', connected: true, subscriptionAccountPool: 'openai', models: {} },
    { id: 'subscription', name: 'Subscription', connected: true, models: {} },
  ] as ProviderView[];
  commitProvidersSnapshot(token, { dataOwnerId: token.owner.dataOwnerId, ownerGeneration: 1, providers, providerOrder: [] });
  const resolve = vi.fn().mockResolvedValue({ trace: [
    { ...SOL, why: 'unavailable', state: 'skipped' },
    { ...cooled, why: 'soonest', state: 'picked', limitedUntilMs: resetAtMs },
    { ...tight, why: 'tight', state: 'skipped' },
    { ...spent, why: 'limited', state: 'skipped', limitedUntilMs: resetAtMs + 300_000,
      quota: { usedPercent: 100, resetAtMs, windowMs: 3_600_000 } },
  ] });
  const command = vi.fn().mockResolvedValue({ providerId: 'openai', configured: true, accounts: [
    { id: 'key', status: 'unavailable', apiKey: { connectionId: 'demo-key', checks: [
      { agent: 'codex', blocked: true, result: { ok: false, code: 'RATE_LIMITED' } },
    ] } },
  ] });
  Object.assign(window, { electronAPI: { modelGroups: { decisions: async () => [], resolve }, subscriptionAccounts: { command, onChanged: () => () => {} } } });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  try {
    const view = render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
    await screen.findByRole('button', { name: /spent.*quotaReset/ });
    expect(command).toHaveBeenCalledWith({ action: 'read', providerId: 'openai' });
    const graph = screen.getByTestId('model-groups-map');
    expect(graph.querySelectorAll('svg path[stroke-dasharray]')).toHaveLength(1);
    for (const model of ['sol', 'terra', 'tight']) {
      const cell = graph.querySelector(`[data-model-group-node*="${model}"]`)!;
      expect(cell.getAttribute('aria-label')).not.toMatch(/unavailable|quotaReset|rateLimited/i);
    }
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.openRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    for (const i of [0, 1, 3]) {
      const row = detail.querySelector(`[data-model-group-candidate="${i}"]`)!;
      expect(row.className).not.toContain('opacity-60');
      expect(row.textContent).not.toMatch(/unavailable|quotaReset|rateLimited/i);
      expect(row.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
    }
    expect(detail.querySelector('[data-model-group-candidate="2"]')?.textContent).toContain('modelGroups.settings.quotaReset');
    fireEvent.click(within(detail).getByRole('button', { name: 'modelGroups.settings.back' }));
    await screen.findByRole('button', { name: 'modelGroups.overview.openRoute' });
    expect(resolve).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(resolve).toHaveBeenCalledTimes(2);
  } finally {
    config = previous;
    act(() => invalidateProvidersSnapshot());
  }
});

it('updates the source reason on switch changes without a new probe', async () => {
  const original = config;
  config = { routes: [{ ...config.routes[0]!, strategy: 'rotate', candidates: [{ ...SOL, off: true }, TERRA] }] };
  const setConnection = (connected: boolean) => {
    const token = beginProvidersRefresh();
    const provider = { id: 'openai', name: 'OpenAI', connected, models: {} } as ProviderView;
    commitProvidersSnapshot(token, { dataOwnerId: token.owner.dataOwnerId, ownerGeneration: 1, providers: [provider], providerOrder: [] });
  };
  setConnection(true);
  const resolve = vi.fn().mockResolvedValue({ trace: [{ ...SOL, why: 'off' }, { ...TERRA, why: 'order' }] });
  Object.assign(window, { electronAPI: { modelGroups: { decisions: async () => [], resolve } } });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  saveSpy.mockReset().mockImplementation(async change => { config = change(config); });
  const page = () => <SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>;
  try {
    const view = render(page());
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.openRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    const row = detail.querySelector('[data-model-group-candidate="0"]')!;
    const toggle = async () => {
      resolve.mockClear();
      await act(async () => { fireEvent.click(within(row as HTMLElement).getByRole('switch')); });
      view.rerender(page());
      expect(resolve).not.toHaveBeenCalled();
    };
    act(() => setConnection(false));
    await toggle();
    const reason = within(row as HTMLElement).getByText('modelGroups.settings.notConnected');
    expect(reason.parentElement?.textContent).toBe('openai · Codex · modelGroups.settings.notConnected');
    await toggle();
    expect(row.textContent).not.toContain('modelGroups.settings.notConnected');
  } finally {
    act(() => invalidateProvidersSnapshot());
    config = original;
    saveSpy.mockReset();
  }
});

describe('ModelGroupsSection route edits', () => {
  const openDetail = async () => {
    Object.assign(window, { electronAPI: { modelGroups: {
      decisions: vi.fn().mockResolvedValue([]), resolve: vi.fn().mockResolvedValue({ trace: [] }),
    } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const scrollRef = createRef<HTMLDivElement>();
    render(<SettingsEscapeHarness><div ref={scrollRef}><ModelGroupsSection scrollRef={scrollRef} /></div></SettingsEscapeHarness>);
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.openRoute' }));
    return screen.findByTestId('model-group-route-detail');
  };

  it.each(['missing owner', 'missing model', 'empty model'] as const)(
    'dims the merged reference and breaks its graph path when the configuration has a %s, without adding detail text', async (state) => {
      const previous = config;
      const merged = { id: 'auto:openai', model: 'src:sol' };
      const child = {
        id: merged.model, name: 'Sol', strategy: 'order' as const,
        candidates: state === 'empty model' ? [] : [SOL], parent: { id: merged.id, name: 'OpenAI' },
      };
      const sibling = { ...child, id: 'src:terra', name: 'Terra', candidates: [TERRA] };
      const token = beginProvidersRefresh();
      const provider = { id: 'openai', name: 'OpenAI', connected: state !== 'missing owner', models: {} } as ProviderView;
      commitProvidersSnapshot(token, { dataOwnerId: token.owner.dataOwnerId, ownerGeneration: 1, providers: [provider], providerOrder: [] });
      config = {
        routes: [{ ...previous.routes[0]!, candidates: [{ ...SOL, merged }] }, state === 'missing model' ? sibling : child],
        sourceRoutes: state === 'missing owner' ? [] : [{ id: merged.id, name: 'OpenAI', strategy: 'order', sources: [SOL] }],
      };
      const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return new DOMRect(this.dataset.modelGroupNode === 'route:r1' ? 10 : 0, 0, 0, 0);
      });
      try {
        Object.assign(window, { electronAPI: { modelGroups: { decisions: async () => [], resolve: async () => ({ trace: [] }) } } });
        render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
        const map = screen.getByTestId('model-groups-map');
        const source = map.querySelector('[data-model-group-kind="model"] [data-model-group-column="sources"] [data-model-group-node]')!;
        expect(source.getAttribute('aria-label')).toContain('modelGroups.settings.mergedUnavailable');
        expect(map.querySelector('svg path[d^="M10 0 C"]')?.getAttribute('stroke-dasharray')).toBe('3 3');
        fireEvent.click(document.querySelector('[data-model-group-route="r1"]')!);
        const detail = await screen.findByTestId('model-group-route-detail');
        const row = detail.querySelector<HTMLElement>('[data-model-group-candidate="0"]')!;
        expect(row.className).toContain('opacity-60');
        expect(within(row).getByRole('switch').getAttribute('aria-checked')).toBe('true');
        expect(within(row).queryAllByText('modelGroups.settings.mergedUnavailable')).toHaveLength(state === 'empty model' ? 0 : 1);
        expect(row.textContent).not.toContain('modelGroups.settings.notConnected');
        if (state === 'empty model') expect(row.textContent).toContain('modelGroups.sourceCount');
      } finally {
        bounds.mockRestore();
        config = previous;
        act(() => invalidateProvidersSnapshot());
      }
    },
  );

  it('restores the merged row and its path when one member reopens with unknown availability', async () => {
    const previous = config;
    const merged = { id: 'merged', model: 'sol' };
    const reference = { ...SOL, merged };
    const route = { ...previous.routes[0]!, candidates: [reference] };
    const other = { ...route, id: 'other', candidates: [{ ...reference, off: true }] };
    const member = { ...SOL, agentDeviceId: 'unobserved-device' };
    const closed = { ...member, agentDeviceId: 'other-device', off: true };
    const withMemberOff = (off: boolean): ModelGroupsConfig => ({
      routes: [route, other, { ...route, id: 'child', parent: { ...merged, name: 'Merged' }, candidates: [closed, { ...member, off }] }],
      sourceRoutes: [{ id: merged.id, name: 'Merged', strategy: 'order', sources: [closed, { ...member, off }] }],
    });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.modelGroupNode;
      return new DOMRect(id === 'route:r1' ? 10 : id === 'route:other' ? 20 : 0, 0, 0, 0);
    });
    try {
      config = withMemberOff(true);
      Object.assign(window, { electronAPI: { modelGroups: { decisions: async () => [], resolve: async () => ({ trace: [] }) } } });
      const page = () => <SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>;
      const view = render(page());
      const edge = (x: number) => screen.getByTestId('model-groups-map').querySelector(`svg path[d^="M${x} 0 C"]`)!;
      expect(edge(10).getAttribute('stroke-dasharray')).toBe('3 3');
      fireEvent.click(document.querySelector('[data-model-group-route="r1"]')!);
      const detail = await screen.findByTestId('model-group-route-detail');
      const row = detail.querySelector<HTMLElement>('[data-model-group-candidate="0"]')!;
      expect(row.className).toContain('opacity-60');
      expect(row.textContent).toContain('modelGroups.sourceCount:0');
      expect(row.textContent).not.toContain('modelGroups.settings.mergedUnavailable');
      expect(within(row).getByRole('switch').getAttribute('aria-checked')).toBe('true');

      config = withMemberOff(false);
      view.rerender(page());
      expect(row.className).not.toContain('opacity-60');
      expect(row.textContent).toContain('modelGroups.sourceCount:1');
      await act(async () => { fireEvent.click(within(detail).getByRole('button', { name: 'modelGroups.settings.back' })); });
      expect(edge(10).getAttribute('stroke-dasharray')).toBeNull();
      expect(edge(20).getAttribute('stroke-dasharray')).toBe('3 3');
    } finally {
      config = previous;
      bounds.mockRestore();
    }
  });

  it.each([25, 100])('uses the expanded Spark bucket in the merged row and edge with %i%% used', async (sparkUsed) => {
    const previous = config;
    const previousApi = window.electronAPI;
    const spark = { ...SOL, model: 'gpt-5.3-codex-spark' };
    const merged = { id: 'auto:openai', model: spark.model };
    config = {
      routes: [
        { id: 'merged-spark', name: 'Merged Spark', strategy: 'order', candidates: [{ ...spark, merged }] },
        { id: 'spark-child', name: 'Spark', strategy: 'order', parent: { ...merged, name: 'OpenAI' }, candidates: [spark] },
      ],
      sourceRoutes: [{ id: merged.id, name: 'OpenAI', strategy: 'order', sources: [spark] }],
    };
    const token = beginProvidersRefresh();
    const provider = { id: 'openai', name: 'OpenAI', connected: true, models: {}, subscriptionAccountPool: 'openai' } as ProviderView;
    commitProvidersSnapshot(token, { dataOwnerId: token.owner.dataOwnerId, ownerGeneration: 1, providers: [provider], providerOrder: [] });
    const bucket = (limitId: string, limitName: string | null, usedPercent: number) => ({
      limitId, limitName, updatedAt: Date.now(), secondary: null,
      primary: { usedPercent, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3_600 },
    });
    const command = vi.fn().mockResolvedValue({ providerId: 'openai', configured: true, strategy: 'auto', accounts: [{
      id: 'spark-account', status: 'limited', paused: false, identity: 'spark@example.com',
      usage: { codex: { credits: null, buckets: { codex: bucket('codex', null, 100), spark: bucket('spark', 'GPT-5.3-Codex-Spark', sparkUsed) } } },
    }] });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(this.dataset.modelGroupNode === 'route:merged-spark' ? 10 : 0, 0, 0, 0);
    });
    try {
      Object.assign(window, { electronAPI: {
        modelGroups: { decisions: async () => [], resolve: async () => ({ trace: [] }) },
        subscriptionAccounts: { command, onChanged: () => () => {} },
      } });
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
      const view = render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
      const exhausted = sparkUsed === 100;
      const source = () => view.container.querySelector('[data-model-group-kind="model"] [data-model-group-column="sources"] [data-model-group-node]');
      await waitFor(() => expect(source()?.querySelector('[data-model-group-node-left]')?.textContent)
        .toMatch(exhausted ? /modelGroups\.settings\.quotaReset/ : `${100 - sparkUsed}%`));
      const edge = view.container.querySelector('svg path[d^="M10 0 C"]')!;
      expect(edge).not.toBeNull();
      expect(edge.getAttribute('stroke-dasharray')).toBe(exhausted ? '3 3' : null);
      fireEvent.click(view.container.querySelector('[data-model-group-route="merged-spark"]')!);
      const detail = await screen.findByTestId('model-group-route-detail');
      await waitFor(() => {
        const row = detail.querySelector('[data-model-group-candidate="0"]')!;
        expect(row.className.includes('opacity-60')).toBe(exhausted);
        expect(row.textContent?.includes('modelGroups.settings.quotaReset')).toBe(exhausted);
      });
    } finally {
      cleanup();
      bounds.mockRestore();
      config = previous;
      Object.assign(window, { electronAPI: previousApi });
      act(() => invalidateProvidersSnapshot());
    }
  });

  it('moves the clicked source even when the list has not caught up with the last move', async () => {
    let latest = config;
    saveSpy.mockReset().mockImplementation(async (change) => { latest = change(latest); });
    const detail = await openDetail();
    const handle = within(detail).getAllByRole('button', { name: 'settings.providers.order.handle' })[0]!;
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    expect(latest.routes[0]!.candidates.map((item) => item.model)).toEqual(['terra', 'sol']);
  });

  it('adds and edits distinct Harness candidates without losing saved route options', async () => {
    let latest: ModelGroupsConfig = { ...config, routes: [{ ...config.routes[0]!,
      candidates: [{ ...SOL, off: true, weight: 3 }, TERRA],
    }] };
    saveSpy.mockReset().mockImplementation(async (change) => { latest = change(latest); });
    pickerSelections.set('', { engine: 'pi', modelId: SOL.model, providerId: SOL.providerId, fast: false, favoriteUid: null });
    pickerSelections.set(SOL.model, { engine: 'cc', modelId: SOL.model, providerId: SOL.providerId,
      fast: false, favoriteUid: null, agentDevice: { deviceId: 'remote', name: 'Office' } });
    const detail = await openDetail();
    try {
      fireEvent.click(within(detail).getByRole('button', { name: 'add candidate' }));
      await waitFor(() => expect(latest.routes[0]?.candidates).toHaveLength(3));
      const editor = within(detail).getAllByRole('button', { name: 'sol' })[0]!;
      expect(editor.getAttribute('data-current-harness')).toBe('codex');
      fireEvent.click(editor);
      await waitFor(() => expect(latest.routes[0]?.candidates).toEqual([
        { ...SOL, agentKind: 'cc', agentDeviceId: 'remote', off: true, weight: 3 },
        TERRA,
        { ...SOL, agentKind: 'pi' },
      ]));
      fireEvent.click(within(detail).getByRole('button', { name: 'add candidate' }));
      await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(3));
      expect(latest.routes[0]?.candidates).toHaveLength(3);
    } finally {
      pickerSelections.clear();
    }
  });

  it('supports inline header rename, cancels on Escape without leaving detail, and retries after a failed save', async () => {
    saveSpy.mockReset().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const detail = await openDetail();
    fireEvent.click(within(detail).getByRole('button', { name: 'modelGroups.settings.name' }));
    const firstInput = within(detail).getByRole('textbox', { name: 'modelGroups.settings.name' });
    fireEvent.change(firstInput, { target: { value: 'Temp' } });
    fireEvent.keyDown(firstInput, { key: 'Escape' });
    expect(screen.getByTestId('model-group-route-detail')).toBeTruthy();
    expect(saveSpy).not.toHaveBeenCalled();

    fireEvent.click(within(detail).getByRole('button', { name: 'modelGroups.settings.name' }));
    const name = within(detail).getByRole('textbox', { name: 'modelGroups.settings.name' });
    fireEvent.change(name, { target: { value: 'Daily' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    fireEvent.keyDown(name, { key: 'Enter' });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
  });
});

describe('local subscription accounts that ran out of quota', () => {
  const optedInRoutes: ModelGroupsConfig['routes'] = [
    { id: 'r1', name: 'Dev', strategy: 'order', candidates: [{ ...SOL, allowCredits: true }] },
  ];
  const spentAccount = (credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null, id = 'sub') => {
    const now = Date.now();
    return {
      id, identity: `${id}@example.com`, accountKey: `codex:${id}`, paused: false, directory: id, status: 'limited', running: 0,
      usage: { codex: {
        buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: now - 1_000,
          primary: { usedPercent: 40, windowMinutes: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
          secondary: { usedPercent: 100, windowMinutes: 10_080, resetsAt: Math.floor((now + 3 * 86_400_000) / 1000) } } },
        credits,
      } },
    };
  };
  const renderSpent = async (credits: Parameters<typeof spentAccount>[0],
    { routes, multipleAccounts = false }: { routes?: ModelGroupsConfig['routes']; multipleAccounts?: boolean } = {},
  ) => {
    const previous = config;
    config = { routes: routes ?? [{ ...previous.routes[0]!, candidates: [SOL] }] };
    const token = beginProvidersRefresh();
    commitProvidersSnapshot(token, { dataOwnerId: token.owner.dataOwnerId, ownerGeneration: 1, providerOrder: [],
      providers: [{ id: 'openai', name: 'OpenAI', connected: true, subscriptionAccountPool: 'openai', models: {} } as ProviderView] });
    const accounts = [spentAccount(credits), ...(multipleAccounts ? [spentAccount(null, 'second')] : [])];
    const command = vi.fn().mockResolvedValue({ providerId: 'openai', kind: 'openai', configured: true, strategy: 'auto', accounts });
    const resolve = vi.fn().mockResolvedValue({ trace: [{ ...SOL, modelName: 'sol', sourceName: 'OpenAI', accountId: 'sub', state: 'skipped', why: 'limited',
      quota: { usedPercent: 100, resetAtMs: Date.now() + 3 * 86_400_000, windowMs: 7 * 86_400_000 } }] });
    Object.assign(window, { electronAPI: { modelGroups: { decisions: async () => [], resolve }, subscriptionAccounts: { command, onChanged: () => () => {} } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const view = render(<SettingsEscapeHarness><ModelGroupsSection /></SettingsEscapeHarness>);
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'read', providerId: 'openai' }));
    await waitFor(() => expect(resolve).toHaveBeenCalled());
    const cell = () => screen.getByTestId('model-groups-map').querySelector<HTMLElement>('[data-model-group-node^="source:"]')!;
    await waitFor(() => expect(cell().querySelector('[data-model-group-node-left]')).not.toBeNull());
    return {
      cell,
      cleanup: () => {
        view.unmount();
        config = previous;
        act(() => invalidateProvidersSnapshot());
      },
    };
  };

  it('keeps the source usable and shows the remaining credits in the warning tone', async () => {
    const { cell, cleanup } = await renderSpent({ hasCredits: true, unlimited: false, balance: '33804.31' }, { routes: optedInRoutes });
    try {
      await waitFor(() => expect(cell().querySelector('[data-model-group-node-credits]')?.textContent).toBe('0% · modelGroups.overview.balance.creditsAmount'));
      expect(cell().className).not.toContain('opacity-60');
      expect(cell().getAttribute('aria-label')).not.toMatch(/quotaReset/);
      expect(cell().querySelector('[data-source-quota-percent]')!.className).toContain('--quota-bar-crit');
      expect(cell().querySelector('[data-source-credits-balance]')!.className).toContain('--quota-bar-warn');
      expect(screen.getByTestId('model-groups-map').querySelector('path[stroke-dasharray]')).toBeNull();
      const route = screen.getByTestId('model-groups-map').querySelector('[data-model-group-node^="route:"] [data-model-group-node-left]')!;
      expect(route.textContent).toBe('0%');
      expect(route.className).toContain('--quota-bar-warn');
    } finally {
      cleanup();
    }
  });

  it.each(['unapproved', 'mixed', 'pool'] as const)('distinguishes unapproved, mixed, and pooled credits in the map (%s)', async (mode) => {
    const account = { ...SOL, accountId: 'sub' };
    const routes: ModelGroupsConfig['routes'] = [
      { id: 'explicit', name: 'Explicit account', strategy: 'order', candidates: [account] },
    ];
    if (mode !== 'unapproved') {
      routes.push({ id: 'other', name: 'Other route', strategy: 'order',
        candidates: [mode === 'mixed' ? { ...account, allowCredits: true } : SOL] });
    }
    const { cell, cleanup } = await renderSpent({ hasCredits: true, unlimited: false, balance: '33804.31' }, {
      routes, multipleAccounts: mode === 'pool',
    });
    try {
      await waitFor(() => {
        const badge = cell().querySelector('[data-model-group-node-credits]');
        expect(badge?.textContent).toBe(mode === 'unapproved'
          ? '0% · modelGroups.overview.balance.creditsAmountDisabled' : '0% · modelGroups.overview.balance.creditsAmount');
        expect(badge?.querySelector('[data-source-quota-percent]')?.className).toContain('--quota-bar-crit');
        expect(badge?.querySelector('[data-source-credits-balance]')?.className).toContain(mode === 'unapproved' ? '--text-secondary' : '--quota-bar-warn');
        if (mode === 'pool') {
          const accountBadge = screen.getByText('sub@example.com').closest('button')?.querySelector('[data-model-group-node-credits]');
          expect(accountBadge?.textContent).toBe('0% · modelGroups.overview.balance.creditsAmount');
          expect(accountBadge?.querySelector('[data-source-credits-balance]')?.className).toContain('--quota-bar-warn');
        }
      });
    } finally {
      cleanup();
    }
  });

  it('uses the same quota tone in the map and in the source row for an account with credits', async () => {
    const { cell, cleanup } = await renderSpent({ hasCredits: true, unlimited: false, balance: '33804.31' }, { routes: optedInRoutes });
    try {
      const mapBalance = await waitFor(() => {
        const balance = cell().querySelector('[data-model-group-node-credits]');
        expect(balance).not.toBeNull();
        return balance!;
      });
      const tone = [...mapBalance.querySelector('[data-source-credits-balance]')!.classList].find(className => className.includes('--quota-bar-'));
      expect(tone).toContain('--quota-bar-warn');
      fireEvent.click(screen.getByTestId('model-groups-map').querySelector('button[data-model-group-node^="route:"]')!);
      await waitFor(() => {
        const rowBalance = document.querySelector('[data-model-group-candidate="0"] [data-source-credits-balance]');
        expect(rowBalance?.classList.contains(tone!)).toBe(true);
      });
    } finally {
      cleanup();
    }
  });

  it('greys the source out with the reset time once credits run out', async () => {
    const { cell, cleanup } = await renderSpent({ hasCredits: false, unlimited: false, balance: '0' });
    try {
      await waitFor(() => expect(cell().getAttribute('aria-label')).toMatch(/quotaReset/));
      expect(cell().className).toContain('opacity-60');
      expect(cell().querySelector('[data-model-group-node-credits]')).toBeNull();
      expect(cell().querySelector('[data-source-quota-percent]')).toBeNull();
      expect(cell().querySelector('[data-model-group-node-left]')?.textContent).toMatch(/quotaReset/);
    } finally {
      cleanup();
    }
  });
});

describe('ModelGroupsOverview local single-account badges', () => {
  const local = { ...SOL, model: 'gpt-5.3-codex' };
  const spark = { ...local, model: 'gpt-5.3-codex-spark', allowCredits: true as const };
  const anchor = { ...SOL, providerId: 'demo-pool' };
  const makeAccount = (id: string, primary: number, spark: number, accountKey = id): SubscriptionAccountView => {
    const now = Date.now();
    const reset = Math.floor((now + 3_600_000) / 1000);
    return {
      id, identity: `${id}@example.com`, accountKey, paused: false, directory: id, status: 'ready', running: 0, weight: 1, limit: 1,
      usage: { codex: {
        buckets: {
          codex: { limitId: 'codex', limitName: null, updatedAt: now,
            primary: { usedPercent: primary, windowMinutes: 300, resetsAt: reset },
            secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: reset } },
          spark: { limitId: 'spark', limitName: 'GPT-5.3-Codex-Spark', updatedAt: now,
            primary: { usedPercent: spark, windowMinutes: 10_080, resetsAt: reset }, secondary: null },
        },
        credits: { hasCredits: true, unlimited: false, balance: '19000' },
      } },
    };
  };
  const renderGraph = (
    routes: ModelGroupsConfig['routes'],
    accounts: Record<string, SubscriptionAccountView[]>,
    providerGroups: ReturnType<typeof useModelGroupsOverviewData>['graph']['providerGroups'] = {},
  ) => {
    const testConfig = { routes };
    const opened = vi.fn();
    const pools = new Map<string, SubscriptionPoolView>(Object.entries({
      ...accounts, [anchor.providerId]: [makeAccount('pool-a', 10, 10), makeAccount('pool-b', 20, 20)],
    }).map(([providerId, accounts]) => [providerId, { providerId, accounts, strategy: 'weighted', configured: true }]));
    function Graph() {
      const data = useModelGroupsOverviewData(testConfig, undefined, false);
      return <ProviderOpenerContext.Provider value={({ providerId }) => () => opened(providerId)}>
        <Overview config={testConfig} data={{ ...data, graph: { ...data.graph, pools, providerGroups } }}
          onOpenRoute={vi.fn()} />
      </ProviderOpenerContext.Provider>;
    }
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const view = render(<Graph />);
    const nodes = (prefix: string) => [...screen.getByTestId('model-groups-map')
      .querySelectorAll<HTMLButtonElement>(`[data-model-group-node^="${prefix}:"]`)];
    return { view, nodes, opened };
  };

  it('formats fractional weekly balances on multi-account Codex route and model hover', () => {
    const low = makeAccount('low', 40, 20);
    low.usage!.codex!.buckets.codex!.secondary!.usedPercent = 99.75;
    const { view, nodes } = renderGraph([
      { id: 'base', name: 'Base route', strategy: 'weighted', candidates: [local, anchor] },
    ], { openai: [low, makeAccount('other', 50, 20)] });
    try {
      const account = nodes('account').find(node => node.textContent?.includes('low@example.com'))!;
      const source = nodes('source').find(node => node.textContent?.includes(local.model))!;
      const route = nodes('route').find(node => node.textContent?.includes('Base route'))!;
      for (const trigger of [route, source]) {
        fireEvent.mouseEnter(trigger);
        expect(account.querySelector('[data-source-quota-percent]')?.textContent).toBe('<1%');
        fireEvent.mouseLeave(trigger);
      }
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { primary: 100, sparkUsed: 75, standardLeft: 0, sparkLeft: 25 },
    { primary: 90, sparkUsed: 100, standardLeft: 10, sparkLeft: 0 },
  ])('uses the hovered bucket for both remaining quota and credits tone ($primary / $sparkUsed)',
    ({ primary, sparkUsed, standardLeft, sparkLeft }) => {
      const { view, nodes } = renderGraph([
        { id: 'base', name: 'Base route', strategy: 'weighted', candidates: [{ ...local, allowCredits: true }, anchor] },
        { id: 'spark', name: 'Spark route', strategy: 'weighted', candidates: [spark] },
      ], { openai: [makeAccount('demo', primary, sparkUsed)] });
      try {
        const account = nodes('account').find(node => node.textContent?.includes('demo@example.com'))!;
        const expectBadge = (left: number) => {
          expect(account.querySelector('[data-source-quota-percent]')?.textContent).toBe(`${left}%`);
          expect(account.querySelector('[data-source-credits-balance]')?.className)
            .toContain(left === 0 ? '--quota-bar-warn' : '--text-secondary');
        };
        expectBadge(standardLeft);
        for (const trigger of [nodes('source').find(node => node.textContent?.includes(spark.model))!, within(screen.getByTestId('model-groups-map')).getByText('Spark route')]) {
          fireEvent.mouseEnter(trigger.closest('button')!);
          expectBadge(sparkLeft);
          fireEvent.mouseLeave(trigger.closest('button')!);
          expectBadge(standardLeft);
        }
        const baseSource = nodes('source').find(node => node.textContent?.includes(local.model) && !node.textContent?.includes(spark.model))!;
        const baseRoute = within(screen.getByTestId('model-groups-map')).getByText('Base route');
        for (const trigger of [baseSource, baseRoute]) {
          fireEvent.mouseEnter(trigger.closest('button')!);
          expectBadge(standardLeft);
          fireEvent.mouseLeave(trigger.closest('button')!);
        }
      } finally {
        view.unmount();
        vi.unstubAllGlobals();
      }
    });

  it.each([false, true])('picks the active shared-login card and keeps unapproved credits visible (reversed: %s)', (reversed) => {
    const disabled = { ...local, off: true, allowCredits: true };
    const active = { ...local, providerId: 'demo-active' };
    const candidates = reversed ? [active, disabled] : [disabled, active];
    const { view, nodes, opened } = renderGraph([
      { id: 'shared', name: 'Shared login', strategy: 'weighted', candidates: [...candidates, anchor] },
    ], { openai: [makeAccount('off-account', 90, 75, 'same-login')], 'demo-active': [makeAccount('active-account', 90, 75, 'same-login')] });
    try {
      const cards = nodes('account').filter(node => node.textContent?.includes('-account@example.com'));
      expect(cards).toHaveLength(1);
      const [account] = cards;
      expect(account?.getAttribute('data-model-group-node')).toBe('account:demo-active\u0000active-account');
      expect(account?.querySelector('[data-model-group-node-credits]')?.textContent)
        .toContain('modelGroups.overview.balance.creditsAmountDisabled');
      fireEvent.click(account!);
      expect(opened).toHaveBeenCalledExactlyOnceWith('demo-active');
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])('only dims a grouped local account when the account itself is paused (%s)', (paused) => {
    const { view, nodes } = renderGraph([
      { id: 'local', name: 'Local route', strategy: 'weighted', candidates: [local, anchor] },
    ], { openai: [{ ...makeAccount('demo', 90, 75), paused }] }, { openai: { strategy: 'weighted', autoSwitch: true,
      members: [{ key: 'local', kind: 'local', providerId: 'openai', agentDeviceId: null, paused: true, weight: 1, limit: 4 }] } });
    try {
      expect(nodes('source').find(node => node.textContent?.includes(local.model))?.className).not.toContain('opacity-60');
      const account = nodes('account').find(node => node.textContent?.includes('demo@example.com'))!;
      expect(account.className.includes('opacity-60')).toBe(paused);
      expect(account.getAttribute('aria-label')?.includes('settings.remoteControl.v2.providers.status.paused')).toBe(paused);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });
});

describe('ModelGroupsOverview exhausted share and remote account edges', () => {
  afterEach(() => {
    cleanup();
    resetSharedQuotaReadsForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const bindLineTracker = () => {
    let nextY = 10;
    const ys = new WeakMap<Element, number>();
    const yOf = (element: Element) => {
      let y = ys.get(element);
      if (y === undefined) {
        y = nextY;
        nextY += 20;
        ys.set(element, y);
      }
      return y;
    };
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.modelGroupNode ? new DOMRect(0, yOf(this), 0, 0) : new DOMRect(0, 0, 0, 0);
    });
    const lineTo = (container: HTMLElement, from: Element, to: Element) => {
      const start = yOf(from);
      const end = yOf(to);
      return container.querySelector(`svg path[d^="M0 ${start} C"][d$=", 0 ${end}"]`);
    };
    return { bounds, lineTo };
  };

  it.each([false, true])('clears expired share quota edges without another snapshot (hidden account: %s)', async (withHiddenAccount) => {
    const previousApi = window.electronAPI;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const now = Date.now();
    const shareId = 'f917e67b-9118-4c15-b441-66fae7ac4768';
    const shared = `share:${shareId}`;
    const exhausted = (delayMs: number) => ({
      state: 'ready' as const, updatedAt: now, balance: null,
      windows: [{ kind: 'week' as const, label: null, remainingPercent: 0, resetsAt: now + delayMs, windowMinutes: 10_080 }],
    });
    const accounts = withHiddenAccount ? [...Array.from({ length: 12 }, () => exhausted(2_000)), exhausted(1_000)] : [exhausted(1_000)];
    const command = vi.fn().mockResolvedValue({ status: { quota: 'ready' }, quota: { group: withHiddenAccount, accounts } });
    const routed: ModelGroupsConfig = { routes: [{ id: 'reset-share', name: 'Shared Claude', strategy: 'order', candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6', agentDeviceId: shared },
    ] }] };
    const { bounds, lineTo } = bindLineTracker();
    try {
      Object.assign(window, { electronAPI: {
        modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
        providerShare: { command },
      } });
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      await act(async () => {});
      const route = view.container.querySelector('[data-model-group-node="route:reset-share"]')!;
      const source = view.container.querySelector('[data-model-group-node^="source:"]')!;
      const account = view.container.querySelector('[data-model-group-node^="account:"]');
      const dash = (from: Element, to: Element) => lineTo(view.container, from, to)!.getAttribute('stroke-dasharray');
      expect(dash(route, source)).toBe('3 3');
      expect(source.className).toContain('opacity-60');
      if (withHiddenAccount) expect(dash(source, account!)).toBe('3 3');

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(dash(route, source)).toBeNull();
      expect(source.className).not.toContain('opacity-60');
      if (withHiddenAccount) {
        expect(dash(source, account!)).toBe('3 3');
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        expect(dash(source, account!)).toBeNull();
      }
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      bounds.mockRestore();
      vi.useRealTimers();
      Object.assign(window, { electronAPI: previousApi });
    }
  });

  it('dashes exhausted shared accounts individually and dashes the share source when every account is exhausted', async () => {
    const SHARE_ID = '11111111-1111-4111-8111-111111111111';
    const SHARE = `share:${SHARE_ID}`;
    const now = Date.now();
    const resetSoon = now + 2 * 3_600_000;
    const resetLater = now + 6 * 3_600_000;
    const shareAccount = (remainingPercent: number, resetsAt: number) => ({
      state: 'ready' as const,
      updatedAt: now - 1_000,
      balance: null,
      windows: [{ kind: 'week' as const, label: '7d', remainingPercent, resetsAt, windowMinutes: 10_080 }],
    });
    let shareAccounts = [
      shareAccount(66, resetLater),
      shareAccount(0, resetSoon),
      shareAccount(0, resetLater),
    ];
    const providerShare = {
      command: vi.fn(async () => ({ status: { quota: 'ready' }, quota: { group: true, accounts: shareAccounts } })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [{
        id: 'child:gpt',
        name: 'GPT',
        strategy: 'order',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5', agentDeviceId: SHARE }],
      }],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        auto: true,
        strategy: 'order',
        sources: [{ providerId: 'openai', agentDeviceId: SHARE }],
      }],
    } as unknown as ModelGroupsConfig;

    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const accountNode = (idx: number) => findNode(view.container, `account:${SHARE}\u0000openai\u0000#${idx}`);
      await waitFor(() => expect(accountNode(2)).not.toBeNull());

      const routeNode = findNode(view.container, 'route:auto:openai')!;
      const sourceNode = view.container.querySelector('[data-model-group-node^="source:"]')!;
      const acc0 = accountNode(0)!;
      const acc1 = accountNode(1)!;
      const acc2 = accountNode(2)!;

      expect(lineTo(view.container, routeNode, sourceNode)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(sourceNode.className).not.toContain('opacity-60');
      expect(lineTo(view.container, sourceNode, acc0)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(acc0.className).not.toContain('opacity-60');
      expect(lineTo(view.container, sourceNode, acc1)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(acc1.className).toContain('opacity-60');
      expect(acc1.getAttribute('aria-label')).toMatch(/quotaReset/);
      expect(lineTo(view.container, sourceNode, acc2)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(acc2.className).toContain('opacity-60');

      view.unmount();
      resetSharedQuotaReadsForTest();
      shareAccounts = [shareAccount(0, resetLater), shareAccount(0, resetSoon)];
      const allSpent = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const spentAcc = (idx: number) => findNode(allSpent.container, `account:${SHARE}\u0000openai\u0000#${idx}`);
      await waitFor(() => expect(spentAcc(1)).not.toBeNull());

      const spentRoute = findNode(allSpent.container, 'route:auto:openai')!;
      const spentSource = allSpent.container.querySelector('[data-model-group-node^="source:"]')!;
      expect(lineTo(allSpent.container, spentRoute, spentSource)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(spentSource.className).toContain('opacity-60');
      expect(spentSource.getAttribute('aria-label')).toMatch(/quotaReset/);
      expect(lineTo(allSpent.container, spentSource, spentAcc(0)!)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(lineTo(allSpent.container, spentSource, spentAcc(1)!)?.getAttribute('stroke-dasharray')).toBe('3 3');
    } finally {
      bounds.mockRestore();
    }
  });

  it('dashes remote plugin accounts only when the scoped pool is exhausted with a known reset time', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const now = Date.now();
    const geminiReset = now + 2 * 3_600_000;
    const claudeReset = now + 24 * 3_600_000;
    let geminiLeft = 0;
    let claudeLeft = 75;
    const invoke = vi.fn(async () => ({
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [{
        id: 'remote-agy',
        identity: 'remote-agy@gmail.com',
        accountKey: 'plugin:agy:remote-agy',
        paused: false,
        limit: 4,
        weight: 1,
        directory: 'remote-agy',
        status: 'ready',
        running: 0,
        usage: {
          plugin: {
            updatedAt: now - 1_000,
            windows: [
              { label: 'Gemini Models · 5h', remainingPercent: geminiLeft, resetsAt: geminiReset, windowMinutes: 300, models: ['gemini-4-neon'] },
              { label: 'Claude and GPT models · weekly', remainingPercent: claudeLeft, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
            ],
          },
        },
      }],
    }));
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      deviceLink: { invoke, onRemotePush: () => () => {}, onPresenceChanged: () => () => {} },
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [{
        id: 'child:gemini',
        name: 'Gemini 4 Neon',
        strategy: 'order',
        parent: { id: 'auto:google-gemini', name: 'Google Gemini' },
        candidates: [{ agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon', agentDeviceId: 'mac-remote' }],
      }],
      sourceRoutes: [{
        id: 'auto:google-gemini',
        name: 'Google Gemini',
        auto: true,
        strategy: 'order',
        sources: [{ providerId: AGY, agentDeviceId: 'mac-remote' }],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const exhaustedView = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const accId = `account:mac-remote\u0000${AGY}\u0000remote-agy`;
      await waitFor(() => expect(findNode(exhaustedView.container, accId)).not.toBeNull());

      const routeNode = findNode(exhaustedView.container, 'route:auto:google-gemini')!;
      const sourceNode = exhaustedView.container.querySelector('[data-model-group-node^="source:"]')!;
      const accountNode = findNode(exhaustedView.container, accId)!;
      expect(lineTo(exhaustedView.container, routeNode, sourceNode)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(lineTo(exhaustedView.container, sourceNode, accountNode)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(sourceNode.className).toContain('opacity-60');
      expect(accountNode.className).toContain('opacity-60');
      expect(accountNode.getAttribute('aria-label')).toMatch(/quotaReset/);

      exhaustedView.unmount();
      resetSharedQuotaReadsForTest();
      geminiLeft = 8;
      claudeLeft = 0;

      const availableView = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      await waitFor(() => expect(findNode(availableView.container, accId)).not.toBeNull());
      const okRoute = findNode(availableView.container, 'route:auto:google-gemini')!;
      const okSource = availableView.container.querySelector('[data-model-group-node^="source:"]')!;
      const okAccount = findNode(availableView.container, accId)!;
      expect(lineTo(availableView.container, okRoute, okSource)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(lineTo(availableView.container, okSource, okAccount)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(okSource.className).not.toContain('opacity-60');
      expect(okAccount.className).not.toContain('opacity-60');
    } finally {
      bounds.mockRestore();
    }
  });

  it('keeps a multi-model shared plugin account solid when another scoped model pool still has quota', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const SHARE_ID = '22222222-2222-4222-8222-222222222222';
    const SHARE = `share:${SHARE_ID}`;
    const now = Date.now();
    const proReset = now + 2 * 3_600_000;
    const flashReset = now + 3 * 3_600_000;
    const weekReset = now + 41 * 3_600_000;
    const providerShare = {
      command: vi.fn(async () => ({
        status: { quota: 'ready' },
        quota: {
          group: true,
          accounts: [
            {
              state: 'ready' as const,
              updatedAt: now - 1_000,
              balance: null,
              windows: [
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: proReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: flashReset, windowMinutes: 300, models: ['gemini-3-flash'] },
                { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: weekReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
              ],
            },
            {
              state: 'ready' as const,
              updatedAt: now - 1_000,
              balance: null,
              windows: [
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: proReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: flashReset, windowMinutes: 300, models: ['gemini-3-flash'] },
                { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: weekReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
              ],
            },
          ],
        },
      })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [
        {
          id: 'child:pro',
          name: 'Gemini 3.1 Pro',
          strategy: 'order',
          parent: { id: 'auto:google-gemini', name: 'Google Gemini' },
          candidates: [{ agentKind: 'acp', providerId: AGY, model: 'gemini-3.1-pro-high', agentDeviceId: SHARE }],
        },
        {
          id: 'child:flash',
          name: 'Gemini 3 Flash',
          strategy: 'order',
          parent: { id: 'auto:google-gemini', name: 'Google Gemini' },
          candidates: [{ agentKind: 'acp', providerId: AGY, model: 'gemini-3-flash', agentDeviceId: SHARE }],
        },
      ],
      sourceRoutes: [{
        id: 'auto:google-gemini',
        name: 'Google Gemini',
        auto: true,
        strategy: 'order',
        sources: [{ providerId: AGY, agentDeviceId: SHARE }],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const acc0Id = `account:${SHARE}\u0000${AGY}\u0000#0`;
      const acc1Id = `account:${SHARE}\u0000${AGY}\u0000#1`;
      await waitFor(() => expect(findNode(view.container, acc1Id)).not.toBeNull());

      const routeNode = findNode(view.container, 'route:auto:google-gemini')!;
      const sourceNode = view.container.querySelector('[data-model-group-node^="source:"]')!;
      const acc0 = findNode(view.container, acc0Id)!;
      const acc1 = findNode(view.container, acc1Id)!;
      expect(lineTo(view.container, routeNode, sourceNode)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(sourceNode.className).not.toContain('opacity-60');
      expect(lineTo(view.container, sourceNode, acc0)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(acc0.className).not.toContain('opacity-60');
      expect(lineTo(view.container, sourceNode, acc1)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(acc1.className).toContain('opacity-60');
    } finally {
      bounds.mockRestore();
    }
  });

  it('keeps an unscoped shared Claude provider solid when only the Sonnet sub-window is 0%, while dashing a Sonnet-only route', async () => {
    const SHARE_ID = '33333333-3333-4333-8333-333333333333';
    const SHARE = `share:${SHARE_ID}`;
    const now = Date.now();
    const shortReset = now + 2 * 3_600_000;
    const weekReset = now + 48 * 3_600_000;
    const providerShare = {
      command: vi.fn(async () => ({
        status: { quota: 'ready' },
        quota: {
          group: false,
          accounts: [{
            state: 'ready' as const,
            updatedAt: now - 1_000,
            balance: null,
            windows: [
              { kind: 'session' as const, label: null, remainingPercent: 90, resetsAt: shortReset, windowMinutes: 300 },
              { kind: 'week' as const, label: null, remainingPercent: 80, resetsAt: weekReset, windowMinutes: 10_080 },
              { kind: 'scoped' as const, label: 'Sonnet', remainingPercent: 0, resetsAt: weekReset, windowMinutes: 10_080 },
            ],
          }],
        },
      })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [
        {
          id: 'r:sonnet',
          name: 'Sonnet Route',
          strategy: 'order',
          candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6', agentDeviceId: SHARE }],
        },
        {
          id: 'child:sonnet',
          name: 'Claude Sonnet',
          strategy: 'order',
          parent: { id: 'auto:anthropic', name: 'Anthropic' },
          candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6', agentDeviceId: SHARE }],
        },
        {
          id: 'child:opus',
          name: 'Claude Opus',
          strategy: 'order',
          parent: { id: 'auto:anthropic', name: 'Anthropic' },
          candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-6', agentDeviceId: SHARE }],
        },
      ],
      sourceRoutes: [{
        id: 'auto:anthropic',
        name: 'Anthropic',
        auto: true,
        strategy: 'order',
        sources: [{ providerId: 'anthropic', agentDeviceId: SHARE }],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const sonnetRoute = findNode(view.container, 'route:r:sonnet')!;
      const providerRoute = findNode(view.container, 'route:auto:anthropic')!;
      const sonnetSource = view.container.querySelector('[data-model-group-kind="model"] [data-model-group-column="sources"] [data-model-group-node]')!;
      const providerSource = view.container.querySelector('[data-model-group-kind="provider"] [data-model-group-column="sources"] [data-model-group-node]')!;
      await waitFor(() => expect(sonnetSource.className).toContain('opacity-60'));

      expect(lineTo(view.container, sonnetRoute, sonnetSource)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(sonnetSource.getAttribute('aria-label')).toMatch(/quotaReset/);
      expect(lineTo(view.container, providerRoute, providerSource)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(providerSource.className).not.toContain('opacity-60');
    } finally {
      bounds.mockRestore();
    }
  });

  it('keeps multi-model remote and shared Gemini accounts solid when one model is 0% and another model quota is missing', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const SHARE_ID = '44444444-4444-4444-8444-444444444444';
    const SHARE = `share:${SHARE_ID}`;
    const now = Date.now();
    const proReset = now + 2 * 3_600_000;
    const invoke = vi.fn(async () => ({
      providerId: AGY,
      configured: true,
      strategy: 'expiring',
      accounts: [{
        id: 'remote-partial',
        identity: 'remote-partial@gmail.com',
        accountKey: 'plugin:agy:remote-partial',
        paused: false,
        limit: 4,
        weight: 1,
        directory: 'remote-partial',
        status: 'ready',
        running: 0,
        usage: {
          plugin: {
            updatedAt: now - 1_000,
            windows: [
              { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: proReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
            ],
          },
        },
      }],
    }));
    const providerShare = {
      command: vi.fn(async () => ({
        status: { quota: 'ready' },
        quota: {
          group: true,
          accounts: [
            {
              state: 'ready' as const,
              updatedAt: now - 1_000,
              balance: null,
              windows: [
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: proReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
              ],
            },
            {
              state: 'ready' as const,
              updatedAt: now - 1_000,
              balance: null,
              windows: [
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: proReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
                { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0.4, resetsAt: proReset, windowMinutes: 300, models: ['gemini-3-flash'] },
              ],
            },
          ],
        },
      })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      deviceLink: { invoke, onRemotePush: () => () => {}, onPresenceChanged: () => () => {} },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [
        {
          id: 'child:pro',
          name: 'Gemini 3.1 Pro',
          strategy: 'order',
          parent: { id: 'auto:google-gemini', name: 'Google Gemini' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'gemini-3.1-pro-high', agentDeviceId: 'mac-remote' },
            { agentKind: 'acp', providerId: AGY, model: 'gemini-3.1-pro-high', agentDeviceId: SHARE },
          ],
        },
        {
          id: 'child:flash',
          name: 'Gemini 3 Flash',
          strategy: 'order',
          parent: { id: 'auto:google-gemini', name: 'Google Gemini' },
          candidates: [
            { agentKind: 'acp', providerId: AGY, model: 'gemini-3-flash', agentDeviceId: 'mac-remote' },
            { agentKind: 'acp', providerId: AGY, model: 'gemini-3-flash', agentDeviceId: SHARE },
          ],
        },
      ],
      sourceRoutes: [{
        id: 'auto:google-gemini',
        name: 'Google Gemini',
        auto: true,
        strategy: 'order',
        sources: [
          { providerId: AGY, agentDeviceId: 'mac-remote' },
          { providerId: AGY, agentDeviceId: SHARE },
        ],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const remoteAccId = `account:mac-remote\u0000${AGY}\u0000remote-partial`;
      const shareAcc0Id = `account:${SHARE}\u0000${AGY}\u0000#0`;
      const shareAcc1Id = `account:${SHARE}\u0000${AGY}\u0000#1`;
      await waitFor(() => expect(findNode(view.container, remoteAccId)).not.toBeNull());
      await waitFor(() => expect(findNode(view.container, shareAcc1Id)).not.toBeNull());

      const routeNode = findNode(view.container, 'route:auto:google-gemini')!;
      const sourceNodes = [...view.container.querySelectorAll('[data-model-group-column="sources"] [data-model-group-node]')];
      expect(sourceNodes).toHaveLength(2);
      for (const sourceNode of sourceNodes) {
        expect(lineTo(view.container, routeNode, sourceNode)?.getAttribute('stroke-dasharray')).toBeNull();
        expect(sourceNode.className).not.toContain('opacity-60');
      }
      const remoteAccount = findNode(view.container, remoteAccId)!;
      const remoteSource = sourceNodes.find((node) => lineTo(view.container, node, remoteAccount))!;
      expect(lineTo(view.container, remoteSource, remoteAccount)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(remoteAccount.className).not.toContain('opacity-60');

      const shareAcc0 = findNode(view.container, shareAcc0Id)!;
      const shareAcc1 = findNode(view.container, shareAcc1Id)!;
      const shareSource = sourceNodes.find((node) => lineTo(view.container, node, shareAcc0))!;
      expect(lineTo(view.container, shareSource, shareAcc0)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(shareAcc0.className).not.toContain('opacity-60');
      expect(lineTo(view.container, shareSource, shareAcc1)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(shareAcc1.className).not.toContain('opacity-60');
    } finally {
      bounds.mockRestore();
    }
  });

  it('keeps partially observed share sources solid for both multi-account and single-account snapshots', async () => {
    const MULTI_ID = '55555555-5555-4555-8555-555555555555';
    const SINGLE_ID = '66666666-6666-4666-8666-666666666666';
    const MULTI = `share:${MULTI_ID}`;
    const SINGLE = `share:${SINGLE_ID}`;
    const now = Date.now();
    const resetAt = now + 2 * 3_600_000;
    const spent = {
      state: 'ready' as const,
      updatedAt: now - 1_000,
      balance: null,
      windows: [{ kind: 'session' as const, label: null, remainingPercent: 0, resetsAt: resetAt, windowMinutes: 300 }],
    };
    const providerShare = {
      command: vi.fn(async ({ shareId }: { shareId: string }) => ({
        status: { quota: 'ready' },
        quota: shareId === MULTI_ID
          ? { group: true, partial: true, accounts: [spent, spent] }
          : { group: true, partial: true, accounts: [spent] },
      })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [{
        id: 'child:gpt',
        name: 'GPT-5.4',
        strategy: 'order',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: MULTI },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: SINGLE },
        ],
      }],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        auto: true,
        strategy: 'order',
        sources: [
          { providerId: 'openai', agentDeviceId: MULTI },
          { providerId: 'openai', agentDeviceId: SINGLE },
        ],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const acc0Id = `account:${MULTI}\u0000openai\u0000#0`;
      const acc1Id = `account:${MULTI}\u0000openai\u0000#1`;
      await waitFor(() => expect(findNode(view.container, acc1Id)).not.toBeNull());
      await waitFor(() => expect(providerShare.command).toHaveBeenCalledWith(expect.objectContaining({ shareId: SINGLE_ID })));

      const routeNode = findNode(view.container, 'route:auto:openai')!;
      const sourceNodes = [...view.container.querySelectorAll('[data-model-group-column="sources"] [data-model-group-node]')];
      expect(sourceNodes).toHaveLength(2);
      for (const sourceNode of sourceNodes) {
        expect(lineTo(view.container, routeNode, sourceNode)?.getAttribute('stroke-dasharray')).toBeNull();
        expect(sourceNode.className).not.toContain('opacity-60');
      }
      const acc0 = findNode(view.container, acc0Id)!;
      const acc1 = findNode(view.container, acc1Id)!;
      const multiSource = sourceNodes.find((node) => lineTo(view.container, node, acc0))!;
      expect(lineTo(view.container, multiSource, acc0)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(acc0.className).toContain('opacity-60');
      expect(lineTo(view.container, multiSource, acc1)?.getAttribute('stroke-dasharray')).toBe('3 3');
      expect(acc1.className).toContain('opacity-60');
    } finally {
      bounds.mockRestore();
    }
  });

  it('requires model-scoped evidence before dashing a model-scoped shared Codex candidate', async () => {
    const SUMMARY_ID = '77777777-7777-4777-8777-777777777777';
    const SCOPED_ID = '88888888-8888-4888-8888-888888888888';
    const XAI_ID = '99999999-9999-4999-8999-999999999999';
    const SUMMARY = `share:${SUMMARY_ID}`;
    const SCOPED = `share:${SCOPED_ID}`;
    const XAI = `share:${XAI_ID}`;
    const now = Date.now();
    const resetAt = now + 2 * 3_600_000;
    const providerShare = {
      command: vi.fn(async ({ shareId }: { shareId: string }) => ({
        status: { quota: 'ready' },
        quota: shareId === SUMMARY_ID
          ? {
              group: true,
              partial: false,
              accounts: [
                {
                  state: 'ready' as const,
                  updatedAt: now - 1_000,
                  balance: null,
                  windows: [{ kind: 'session' as const, label: null, remainingPercent: 0, resetsAt: resetAt, windowMinutes: 300 }],
                },
                {
                  state: 'ready' as const,
                  updatedAt: now - 1_000,
                  balance: null,
                  windows: [{ kind: 'week' as const, label: null, remainingPercent: 0, resetsAt: resetAt, windowMinutes: 10_080 }],
                },
              ],
            }
          : shareId === XAI_ID
            ? {
                group: false,
                partial: false,
                accounts: [{
                  state: 'ready' as const,
                  updatedAt: now - 1_000,
                  balance: null,
                  windows: [{ kind: 'week' as const, label: null, remainingPercent: 0, resetsAt: resetAt, windowMinutes: 10_080 }],
                }],
              }
            : {
                group: false,
                partial: false,
                accounts: [{
                  state: 'ready' as const,
                  updatedAt: now - 1_000,
                  balance: null,
                  windows: [{ kind: 'session' as const, label: 'Spark', remainingPercent: 0, resetsAt: resetAt, windowMinutes: 300, models: ['gpt-5.3-codex-spark'] }],
                }],
              },
      })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [{
        id: 'r:spark',
        name: 'Spark Route',
        strategy: 'order',
        candidates: [
          { agentKind: 'pi', providerId: 'openai-a1b2c3d4', model: 'gpt-5.3-codex-spark', agentDeviceId: SUMMARY },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex-spark', agentDeviceId: SCOPED },
          { agentKind: 'codex', providerId: 'xai', model: 'grok-4', agentDeviceId: XAI },
        ],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const summaryAcc0Id = `account:${SUMMARY}\u0000openai-a1b2c3d4\u0000#0`;
      const summaryAcc1Id = `account:${SUMMARY}\u0000openai-a1b2c3d4\u0000#1`;
      await waitFor(() => expect(findNode(view.container, summaryAcc1Id)).not.toBeNull());

      const routeNode = findNode(view.container, 'route:r:spark')!;
      const sourceNodes = [...view.container.querySelectorAll('[data-model-group-column="sources"] [data-model-group-node]')];
      expect(sourceNodes).toHaveLength(3);
      const summaryAcc0 = findNode(view.container, summaryAcc0Id)!;
      const summaryAcc1 = findNode(view.container, summaryAcc1Id)!;
      const summarySource = sourceNodes.find((node) => lineTo(view.container, node, summaryAcc0))!;
      const dashedSources = sourceNodes.filter((node) => node !== summarySource);
      await waitFor(() => expect(dashedSources.every((node) => node.className.includes('opacity-60'))).toBe(true));

      expect(lineTo(view.container, routeNode, summarySource)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(summarySource.className).not.toContain('opacity-60');
      expect(lineTo(view.container, summarySource, summaryAcc0)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(summaryAcc0.className).not.toContain('opacity-60');
      expect(lineTo(view.container, summarySource, summaryAcc1)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(summaryAcc1.className).not.toContain('opacity-60');
      for (const dashedSource of dashedSources) {
        expect(lineTo(view.container, routeNode, dashedSource)?.getAttribute('stroke-dasharray')).toBe('3 3');
      }
    } finally {
      bounds.mockRestore();
    }
  });

  it('dashes exhausted shared OpenAI accounts for standard models while keeping separate-bucket models solid without scoped windows', async () => {
    const MULTI_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SINGLE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const MULTI = `share:${MULTI_ID}`;
    const SINGLE = `share:${SINGLE_ID}`;
    const now = Date.now();
    const resetAt = now + 2 * 3_600_000;
    const providerShare = {
      command: vi.fn(async ({ shareId }: { shareId: string }) => ({
        status: { quota: 'ready' },
        quota: shareId === MULTI_ID
          ? {
              group: true,
              partial: false,
              accounts: [
                {
                  state: 'ready' as const,
                  updatedAt: now - 1_000,
                  balance: null,
                  windows: [{ kind: 'week' as const, label: null, remainingPercent: 0, resetsAt: resetAt, windowMinutes: 10_080 }],
                },
                {
                  state: 'ready' as const,
                  updatedAt: now - 1_000,
                  balance: null,
                  windows: [{ kind: 'week' as const, label: null, remainingPercent: 66, resetsAt: resetAt, windowMinutes: 10_080 }],
                },
              ],
            }
          : {
              group: false,
              partial: false,
              accounts: [{
                state: 'ready' as const,
                updatedAt: now - 1_000,
                balance: null,
                windows: [{ kind: 'week' as const, label: null, remainingPercent: 0, resetsAt: resetAt, windowMinutes: 10_080 }],
              }],
            },
      })),
    };
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      providerShare,
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { bounds, lineTo } = bindLineTracker();
    const routed = {
      routes: [
        {
          id: 'r:win-gpt',
          name: 'win-gpt',
          strategy: 'order',
          candidates: [
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: MULTI },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex-spark', agentDeviceId: MULTI },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.1-sol', agentDeviceId: SINGLE },
          ],
        },
        {
          id: 'src:gpt-6.2-sol',
          name: 'GPT-6.2-Sol',
          strategy: 'expiring',
          parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt-6.2-sol' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: MULTI }],
        },
      ],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId: 'openai', agentDeviceId: MULTI }],
      }],
    } as unknown as ModelGroupsConfig;
    const findNode = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll('[data-model-group-node]')].find((el) => el.getAttribute('data-model-group-node') === id) ?? null;

    try {
      const view = render(<ModelGroupsOverview config={routed} onOpenRoute={vi.fn()} />);
      const acc0Id = `account:${MULTI}\u0000openai\u0000#0`;
      const acc1Id = `account:${MULTI}\u0000openai\u0000#1`;
      await waitFor(() => expect(findNode(view.container, acc1Id)).not.toBeNull());

      const userRoute = findNode(view.container, 'route:r:win-gpt')!;
      const providerRoute = findNode(view.container, 'route:auto:openai')!;
      const acc0 = findNode(view.container, acc0Id)!;
      const acc1 = findNode(view.container, acc1Id)!;
      const sourceNodes = [...view.container.querySelectorAll('[data-model-group-column="sources"] [data-model-group-node]')];
      const solSource = sourceNodes.find((node) => node.getAttribute('data-model-group-node')?.includes('gpt-6.2-sol'))!;
      const sparkSource = sourceNodes.find((node) => node.getAttribute('data-model-group-node')?.includes('gpt-5.3-codex-spark'))!;
      const singleSolSource = sourceNodes.find((node) => node.getAttribute('data-model-group-node')?.includes('gpt-6.1-sol'))!;
      const providerSource = sourceNodes.find((node) => node.getAttribute('data-model-group-node')?.startsWith('source:provider\u0000'))!;

      await waitFor(() => {
        expect(lineTo(view.container, solSource, acc0)?.getAttribute('stroke-dasharray')).toBe('3 3');
        expect(lineTo(view.container, providerSource, acc0)?.getAttribute('stroke-dasharray')).toBe('3 3');
        expect(lineTo(view.container, userRoute, singleSolSource)?.getAttribute('stroke-dasharray')).toBe('3 3');
      });

      expect(lineTo(view.container, userRoute, solSource)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(lineTo(view.container, solSource, acc1)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(lineTo(view.container, providerRoute, providerSource)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(lineTo(view.container, providerSource, acc1)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(lineTo(view.container, sparkSource, acc0)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(lineTo(view.container, sparkSource, acc1)?.getAttribute('stroke-dasharray')).toBeNull();
      expect(singleSolSource.className).toContain('opacity-60');
    } finally {
      bounds.mockRestore();
    }
  });
});
