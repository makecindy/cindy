// @vitest-environment jsdom

// 2026-11-13 产品试用反馈：关系图里的来源只在被选中过之后才显示余量，同一个订阅账号的其它来源一片空白。
// 余量现在来自打开总览时只看不选的解析(与「试一下」同一份)，从没被选中过的来源也要显示。
// 真实入口：ModelGroupsOverview 渲染 + window.electronAPI.modelGroups 的 resolve / decisions。Tier: unit。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import { beginProvidersRefresh, commitProvidersSnapshot, invalidateProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { __testing as localGroups } from '@/features/provider-group/useLocalProviderGroups';
import type { LocalProviderKeyChecks } from '../../../../shared/providerGroup';
import type { ModelSelectorProps } from '@/components/new-chat/ModelSelector';
import type { ModelGroupResolveResult, ModelGroupsConfig } from '../../../../shared/modelGroups';

// 与真实 i18next 一样，t 与 i18n 在多次渲染之间保持同一个引用。
const i18nValue = {
  t: (key: string, values?: { count?: number }) => key === 'modelGroups.sourceCount' ? `${key}:${values?.count}` : key,
  i18n: { language: 'en' },
};
vi.mock('react-i18next', () => ({ useTranslation: () => i18nValue }));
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
// 与真实 hook 一样返回稳定的函数(真实实现经 useCallback)。
// 别的电脑上的来源：目录里那台电脑的供应商带着账号池(自己的电脑才有)，位置写它的 id。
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

import { ModelGroupsOverview } from '../ModelGroupsOverview';
import { ModelGroupsSection } from '../ModelGroupsSection';
import { SettingsEscapeHarness } from './SettingsEscapeHarness';

const SOL = { agentKind: 'codex', providerId: 'openai', model: 'sol' } as const;
const TERRA = { agentKind: 'codex', providerId: 'openai', model: 'terra' } as const;
let config: ModelGroupsConfig = { routes: [{ id: 'r1', name: 'Dev', strategy: 'order', candidates: [SOL, TERRA] }] } as ModelGroupsConfig;
const quota = (usedPercent: number) => ({ usedPercent, resetAtMs: Date.now() + 3_600_000, windowMs: 7 * 86_400_000 });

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

    // 两个来源各一个数；路由那一格也写(2026-11-29 用户裁决：每一层都写订阅余额)，是两个来源的平均。
    await waitFor(() => expect(screen.getAllByText('97%')).toHaveLength(3));
    expect(resolve).toHaveBeenCalledWith({ selection: { type: 'route', id: 'r1' }, dryRun: true });
  });

  // 2026-11-25 用户反馈：打开页面后余量要等两秒才出来。额度没读全时照常的解析会等满上限，
  // 所以先要手头已有的读数立刻显示，再用照常读到的换掉。失效后果：余量每次都晚两秒出现，或被旧数盖回去。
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

    // 来源格与路由格各写一次(路由是它读得到的来源的平均，这里只有一个来源有数)。
    expect(await screen.findAllByText('60%')).toHaveLength(2);
    expect(resolve).toHaveBeenCalledWith({ selection: { type: 'route', id: 'r1' }, dryRun: true, cachedQuota: true });
    finishUsual(trace(10));
    expect(await screen.findAllByText('90%')).toHaveLength(2);
    expect(screen.queryByText('60%')).toBeNull();
  });

  // #14738 (unit): a successful local read and an empty remote refresh used
  // to leave the remote's cached 20% in the overview, averaging to 50%.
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

// Unit: the overview quota test does not navigate. Enter a route from a
// scrolled list, scroll its detail independently, then return to the list.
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

// 2026-11-26 排查(unit)：路由详情里的改动经真实 ModelGroupsSection 存到 saveModelGroups，按「最新配置」改。
// 覆盖缺口：原来按界面上的序号挪、改名失败后同一个名字再也提交不了，现有用例都不进详情页保存。
// 最小输入：两个来源的路由，配置推回来之前在手柄上连按两次下方向键；改名第一次保存失败、原样再回车。
// 2026-11-28 主干把本机有几个账号的供应商按账号拆成路由里的几个来源；2026-11-29 关系图对齐：图上仍是一个供应商一格，
// 路由点名的账号画在账号那一列。两条路由点名的账号不一样时各画一格(合成一格会让只用其中一个账号的路由看起来连到了全部账号)，
// 点名的账号一样时共用一格(同一个东西整张图只画一格)。
// 真实入口：ModelGroupsOverview 渲染。失效后果：每个账号各画一个供应商格，或两条路由的账号被画成并集。
// 最小输入：两条合并路由用同一个供应商，一条点名两个账号、一条只点名其中一个。Tier: unit。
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
    // 合并的供应商那一格第二行写合了几个来源，不写模型数(2026-11-29 用户裁决：写模型数让人以为它是模型列表)。
    const merged = document.querySelector('[data-model-group-node="route:auto:anthropic"]')!.textContent ?? '';
    expect(merged).toContain('modelGroups.sourceCount');
    expect(merged).not.toContain('modelGroups.sources.models');
    view.rerender(<ModelGroupsOverview config={mapConfig(['b', 'a'])} onOpenRoute={vi.fn()} />);
    await waitFor(() => expect(providerCells()).toHaveLength(1));
    view.unmount();
  });

  // Tier: unit. A configured source without an expanded model belongs in the editor only.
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

  // 两条路由点名同一组账号，但开关不同：共用供应商格会把各自可用的账号合成并集，错画连线和余额。
  // 真实入口为关系图；最小输入是 A、B 两个账号，一条路由关 A，另一条全开。Tier: unit。
  it('separates provider cells when the same accounts have different route switches', async () => {
    Object.assign(window, { electronAPI: { modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) } } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    render(<ModelGroupsOverview config={mapConfig(['a', 'b'], ['a'])} onOpenRoute={vi.fn()} />);
    await waitFor(() => expect(providerCells()).toHaveLength(2));
  });
});

// 2026-11-30 用户要求：共享的电脑下也要看得到对应的账号。自己的另一台电脑上的账号走账号管理通道读得到(电脑组页已在用)，
// 关系图原来只画到那台电脑；别人分享来的读不到，也不该去读。依据 model-groups.md §3.5「在设置里」。
// 真实入口：ModelGroupsOverview 渲染 + window.electronAPI.deviceLink.invoke。覆盖缺口：关系图此前没有任何远程账号读取。
// 失效后果：别的电脑后面仍是空的；向别人的分享发账号读取；同一个登录在两台电脑上被画成两份配额。
// 最小输入：一条路由三个来源——自己的两台电脑(一台两个账号，另一台登着其中同一个)、别人的分享。与本机同一个登录时连到
// 本机那一格，由界面夹具 model-groups-overview 覆盖。Tier: unit。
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
      // 另一台电脑上登着的就是 mini 上的第一个账号(同一个账号指纹)，槽位 id 不同。
      studio: [account('main', 'same@example.com', 'login-same', 30)],
    };
    const invoke = vi.fn(async (deviceId: string) => (there[deviceId]
      ? { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: there[deviceId] }
      : Promise.reject(new Error('not an own computer'))));
    Object.assign(window, { electronAPI: {
      modelGroups: { resolve: vi.fn().mockResolvedValue(null), decisions: vi.fn().mockResolvedValue([]) },
      deviceLink: { invoke, onRemotePush: () => () => {}, onPresenceChanged: () => () => {} },
    } });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

    // jsdom 没有布局。给每一格独立的纵坐标，从真实 SVG 的两端识别哪两格相连。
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
    // 两台电脑上一共三个账号槽位，同一个登录只画一格：两格。
    await waitFor(() => expect(accountCells()).toEqual(['account:mini\u0000anthropic\u0000default', 'account:mini\u0000anthropic\u0000second']));
    // 只在那台电脑上的登录写明余额和它在哪。
    // (id 里有 NUL，选择器写不了，按属性找。)
    const onlyThere = [...document.querySelectorAll('[data-model-group-node^="account:"]')]
      .find((cell) => cell.getAttribute('data-model-group-node') === 'account:mini\u0000anthropic\u0000second');
    expect(onlyThere?.textContent).toMatch(/ops@example\.com.*40%.*mini/);
    // 只问了自己的两台电脑，各一次；别人的分享不问。
    expect(invoke.mock.calls.map((call) => call[0]).sort()).toEqual(['mini', 'studio']);
    // §3.5 关系图，unit：原用例只核对账号去重。关闭 mini 后，它独有的账号也应读出停用，
    // 两台机器共用的登录仍能从 studio 到达；再用第二条路由启用 mini，来源和独有账号都恢复。
    const closed = { ...routed.routes[0]!, candidates: [{ ...claude('mini'), off: true }, claude('studio'), claude(SHARE)] };
    view.rerender(<ModelGroupsOverview config={{ ...routed, routes: [closed] }} onOpenRoute={vi.fn()} />);
    const sourceCells = document.querySelectorAll('[data-model-group-node^="source:"]');
    const mini = [...sourceCells].find((cell) => cell.querySelector('[data-model-group-node-detail]')?.textContent === 'mini')!;
    const studio = [...sourceCells].find((cell) => cell.querySelector('[data-model-group-node-detail]')?.textContent === 'studio')!;
    const sharedAccount = screen.getByText('same@example.com').closest('button')!;
    expect(mini.getAttribute('aria-label')).toContain('modelGroups.why.off');
    expect(onlyThere?.getAttribute('aria-label')).toContain('modelGroups.why.off');
    expect(sharedAccount.getAttribute('aria-label')).not.toContain('modelGroups.why.off');
    // 只关 mini 时，独有账号的进线也要变虚；共用账号从 studio 进来的线仍是实线。
    expect(lineTo(mini, onlyThere!)?.getAttribute('stroke-dasharray')).toBe('3 3');
    expect(lineTo(mini, sharedAccount)?.getAttribute('stroke-dasharray')).toBe('3 3');
    expect(lineTo(studio, sharedAccount)?.getAttribute('stroke-dasharray')).toBeNull();
    view.rerender(<ModelGroupsOverview config={{ ...routed, routes: [closed, { ...closed, id: 'r2', candidates: [claude('mini')] }] }} onOpenRoute={vi.fn()} />);
    expect(mini.getAttribute('aria-label')).not.toContain('modelGroups.why.off');
    expect(onlyThere?.getAttribute('aria-label')).not.toContain('modelGroups.why.off');
    expect(lineTo(mini, onlyThere!)?.getAttribute('stroke-dasharray')).toBeNull();
  });

  // 2026-12-04 用户要求(model-groups.md §3.5)：自己另一台电脑上声明了账号的插件引擎(如 Antigravity · Cindy's Mac mini)
  // 也要把读得到的账号画在最右侧、与同指纹登录去重；未声明账号的插件引擎和别人分享来的不发账号池读取。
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
    // 只读了两台同账号电脑上声明了账号的 Antigravity；未声明账号的 Grok 与别人分享来的都不请求。
    expect(invoke.mock.calls.map(([deviceId, , args]) => [deviceId, (args as [{ providerId: string }])[0].providerId]).sort())
      .toEqual([['cindy-mini', AGY], ['studio', AGY]]);
  });
});

// Unit via the real settings page. No pool knows this key. A generic unavailable
// trace (including a 429) alone must never dim it, even in a Codex-only row.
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

// Tier: unit, #15304. A key's 429 can appear as unavailable, and the deadline of a
// cooled subscription can look like a quota reset. Only a measured exhausted window proves it.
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
    await screen.findByRole('button', { name: /spent.*quotaResetTime/ });
    expect(command).toHaveBeenCalledWith({ action: 'read', providerId: 'openai' });
    const graph = screen.getByTestId('model-groups-map');
    expect(graph.querySelectorAll('svg path[stroke-dasharray]')).toHaveLength(1);
    for (const model of ['sol', 'terra', 'tight']) {
      const cell = graph.querySelector(`[data-model-group-node*="${model}"]`)!;
      expect(cell.getAttribute('aria-label')).not.toMatch(/unavailable|quotaResetTime|rateLimited/i);
    }
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.overview.openRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    for (const i of [0, 1, 3]) {
      const row = detail.querySelector(`[data-model-group-candidate="${i}"]`)!;
      expect(row.className).not.toContain('opacity-60');
      expect(row.textContent).not.toMatch(/unavailable|quotaResetTime|rateLimited/i);
      expect(row.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
    }
    expect(detail.querySelector('[data-model-group-candidate="2"]')?.textContent).toContain('modelGroups.settings.quotaResetTime');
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

// Tier: unit. Opening an off model used to keep its disabled trace until Settings reopened.
// Save through the row switch, then deliver the updated config to the still-mounted detail.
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

  // Tier: unit, #15304. A saved merged reference can no longer expand. The tag-only
  // regression missed the solid edge and the enabled-looking row in the real settings page.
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
      // Identify the one edge leaving the custom route even when the provider also has a route.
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

  // Tier: unit, #15304. A populated child with only off members used to keep a solid edge.
  // Reopen one unobserved member in the mounted Settings page; a second route keeps its reference off.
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

  it('moves the clicked source even when the list has not caught up with the last move', async () => {
    let latest = config;
    saveSpy.mockReset().mockImplementation(async (change) => { latest = change(latest); });
    const detail = await openDetail();
    // 2026-11-28(dash)：先后改用每行最左边的拖动手柄，键盘聚焦手柄后按方向键挪一格。
    const handle = within(detail).getAllByRole('button', { name: 'settings.providers.order.handle' })[0]!;
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    expect(latest.routes[0]!.candidates.map((item) => item.model)).toEqual(['terra', 'sol']);
  });

  // Unit: settings must save the chosen Harness and execution device as part
  // of the candidate identity. Changing an existing source must preserve its
  // position and weight even when another row now points to the same model.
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
      // 已有来源用与「添加来源」同一种字段(ModelSelector)编辑；第一行是原来的 Sol。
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
    // 点击页头标题进入原地编辑；按 Esc 取消不保存、也不退回列表。
    fireEvent.click(within(detail).getByRole('button', { name: 'modelGroups.settings.name' }));
    const firstInput = within(detail).getByRole('textbox', { name: 'modelGroups.settings.name' });
    fireEvent.change(firstInput, { target: { value: 'Temp' } });
    fireEvent.keyDown(firstInput, { key: 'Escape' });
    expect(screen.getByTestId('model-group-route-detail')).toBeTruthy();
    expect(saveSpy).not.toHaveBeenCalled();

    // 重新点击标题输入新名字：首次保存失败后仍停留在输入框，可再次回车重试成功。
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
