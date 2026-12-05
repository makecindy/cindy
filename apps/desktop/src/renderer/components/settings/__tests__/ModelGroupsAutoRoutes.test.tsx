// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：智能路由页路由列表里的 `ProviderAllocationRows`(真实组件)，看单个供应商那一行写了什么、点了去哪。
 * - Bug／规则依据：model-groups.md §3.5「在设置里」。2026-11-28 用户裁决：单个供应商的行与路由行同一种画法，整行可点，点了去它的
 *   供应商页；同一个供应商内部怎么分、谁先谁后都在供应商页里设置，这里只写现状(取代 11-26 的「选法只在智能路由里改」)。
 *   main 2026-11-25 加入的 OpenAI 订阅与 API key 混合账号组在这一行里按「几个账号」数，不当成「几台电脑」。
 * - 现有覆盖缺口：这一行改成只读的导航行以后没有组件测试；原来的下拉框与排序测试已随控件移到供应商页的测试里。
 * - 最小失败输入：一个混合组(本机 OpenAI + 一个 API key 账号)，选法为「按顺序」。
 * - tier：unit(jsdom，假 IPC 与假目录)。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { ProviderGroupConfig } from '../../../../shared/providerGroup';

const h = vi.hoisted(() => ({
  groups: {} as Record<string, unknown>,
  localPluginEngines: [] as unknown[],
  sharedPluginDevices: [] as Array<{ deviceId: string; name: string }>,
  receivedShares: [] as Array<Record<string, unknown>>,
  remotePluginCatalogues: new Map<string, readonly unknown[] | null>(),
  providers: [
    { id: 'openai', name: 'OpenAI', connected: true, agents: [], routing: {}, models: {} },
    { id: 'key-1', name: 'Fixture key', connected: true, agents: [], routing: {}, models: {} },
  ] as Array<Record<string, unknown>>,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, args?: { count?: number; time?: string }) => {
      return args?.time ?? (args?.count !== undefined ? `${key}:${args.count}` : key);
    },
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: h.providers }),
}));
vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngines: () => h.localPluginEngines,
  useDevicesPluginEngines: () => ({ catalogues: h.remotePluginCatalogues, read: vi.fn() }),
  useRemotePluginEngines: () => [],
}));
vi.mock('@/hooks/useControllableDevices', () => ({
  useSelectableDevices: () => ({ devices: [] }),
}));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderShareReceived: () => ({ received: h.receivedShares, loaded: true }),
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({
    devices: [],
    pluginEngineDevices: h.sharedPluginDevices,
    loaded: true,
    nameFor: (id: string) => h.sharedPluginDevices.find((device) => device.deviceId === id)?.name ?? null,
    isKnown: (id: string) => h.sharedPluginDevices.some((device) => device.deviceId === id),
    isReceived: (id: string) => h.sharedPluginDevices.some((device) => device.deviceId === id),
  }),
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: [], leadAgentDeviceId: null }),
}));
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: () => new Map(),
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({ useLocalProviderGroups: () => h.groups }));
vi.mock('react-router-dom', () => ({ useInRouterContext: () => false }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('@/components/new-chat/ModelSelector', () => ({ ProviderMark: () => null, ModelSelector: () => null }));
// 「试一下」照常渲染(拆平账号那条测试要点它)，旁边另记一份它收到的路由名字，给「显示的模型」那条测试看。
vi.mock('../ModelGroupRoutePreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ModelGroupRoutePreview')>();
  return {
    ...actual,
    ModelGroupRoutePreview: (props: Parameters<typeof actual.ModelGroupRoutePreview>[0]) => (
      <>
        <div data-testid="preview-models">{props.routes.map((route) => route.name).join(',')}</div>
        <actual.ModelGroupRoutePreview {...props} />
      </>
    ),
  };
});

import { ProviderAllocationRows, SourceRouteDetail, SourceRouteRow, useSourceOptions, WholeProviderAddRow, type SourceOption } from '../ModelGroupsAutoRoutes';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { modelGroupSourceKey, normalizeModelGroupsConfig, type ModelGroupsConfig, type ModelGroupSourceRoute } from '../../../../shared/modelGroups';
import { ProviderOpenerContext } from '../ProviderLink';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';

afterEach(() => cleanup());

// 2026-11-29 用户裁决后，别家插件引擎里同名的模型是 Anthropic、OpenAI 合并路由的来源(model-groups.md §3.5)；2026-11-30 自审：
// 界面只在供应商变了时重读路由，引擎晚于界面就绪、或用户在引擎里停用了 Claude 之后，选择器和关系图一直停在旧的一份。
// 生产入口：useModelGroups(选择器、设置页、关系图读路由的同一个 hook)。覆盖缺口：此前只有「供应商变了重读」这一条路。
// 最小失败输入：挂着的界面收到一次「插件引擎变了」，以及首读尚未返回时收到账号池暂停/恢复推送。卸载后不再读。
it('reads the routes again when plugin engines or account pools change, coalesces in-flight refreshes, and stops once unmounted', async () => {
  let resolveSlowGet!: (value: ModelGroupsConfig) => void;
  let latestConfig: ModelGroupsConfig = { routes: [{ id: 'before-pause', name: 'Before', strategy: 'order', candidates: [] }] };
  const get = vi.fn(async () => latestConfig)
    .mockImplementationOnce(() => new Promise<ModelGroupsConfig>((resolve) => { resolveSlowGet = resolve; }));
  const engineListeners = new Set<() => void>();
  const accountListeners = new Set<(event: { providerId: string; change?: string }) => void>();
  const previous = window.electronAPI;
  setDataOwnerGeneration('owner-a', 1);
  Object.assign(window, { electronAPI: {
    modelGroups: { get },
    maker: {
      onProvidersChanged: () => () => {},
      onPluginEnginesChanged: (listener: () => void) => { engineListeners.add(listener); return () => { engineListeners.delete(listener); }; },
    },
    subscriptionAccounts: {
      onChanged: (listener: (event: { providerId: string; change?: string }) => void) => {
        accountListeners.add(listener);
        return () => { accountListeners.delete(listener); };
      },
    },
  } });
  try {
    let observedIds: string[] = [];
    let secondaryIds: string[] = [];
    const Probe = () => {
      const { config } = useModelGroups();
      observedIds = config.routes.map((route) => route.id);
      return null;
    };
    const SecondaryProbe = () => {
      const { config } = useModelGroups();
      secondaryIds = config.routes.map((route) => route.id);
      return null;
    };
    // 同时挂载两个消费者（如设置页主视图与展开子面板）：共享同一套底层 IPC 订阅且合并同一次首读 GET（只发 1 次 get）。
    const view = render(<><Probe /><SecondaryProbe /></>);
    await act(async () => { await Promise.resolve(); });
    const firstCallCount = get.mock.calls.length;
    expect(firstCallCount).toBe(1);
    expect(engineListeners.size).toBe(1);
    expect(accountListeners.size).toBe(1);

    // 首读在途期间再动态挂载第 3 个消费者也不置 dirty；usage/load 不排队补读；
    // 连续两次结构变更推送(暂停+移出)在多消费者同时挂载下仍只合并为首读结束后的 1 次尾随重读，发布最新快照。
    const thirdView = render(<SecondaryProbe />);
    latestConfig = { routes: [{ id: 'after-pause', name: 'After', strategy: 'order', candidates: [] }] };
    await act(async () => {
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'usage' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'load' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy' });
      resolveSlowGet({ routes: [{ id: 'stale-before-pause', name: 'Stale', strategy: 'order', candidates: [] }] });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(firstCallCount + 1);
    expect(observedIds).toEqual(['after-pause']);
    expect(secondaryIds).toEqual(['after-pause']);

    // 空闲状态下多消费者同屏收到单次通知：只发 1 次 modelGroups.get()，不因第二个消费者设 dirty 多读一次。
    const before = get.mock.calls.length;
    latestConfig = { routes: [{ id: 'after-single-broadcast', name: 'Broadcast', strategy: 'order', candidates: [] }] };
    await act(async () => { for (const listener of engineListeners) listener(); await Promise.resolve(); });
    expect(get.mock.calls.length).toBe(before + 1);
    expect(observedIds).toEqual(['after-single-broadcast']);
    expect(secondaryIds).toEqual(['after-single-broadcast']);

    // 卸载部分消费者后共享订阅保持存活；全部卸载后才统一解绑。
    thirdView.unmount();
    expect(engineListeners.size).toBe(1);

    // 空闲期额度/并发计数的 change 推送及非 ACP 订阅池事件同样不触发重读；换账号后不混淆旧缓存。
    await act(async () => {
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'usage' });
      for (const listener of accountListeners) listener({ providerId: 'acp-plugin:agy:agy', change: 'load' });
      for (const listener of accountListeners) listener({ providerId: 'anthropic' });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(before + 1);

    latestConfig = { routes: [{ id: 'owner-b-route', name: 'Owner B', strategy: 'order', candidates: [] }] };
    await act(async () => {
      setDataOwnerGeneration('owner-b', 1);
      await Promise.resolve();
    });
    expect(observedIds).toEqual(['owner-b-route']);

    // 同账号修复导致 generation 递增时，不卸载也会自动重读最新代次，不卡在旧缓存上。
    latestConfig = { routes: [{ id: 'owner-b-gen2-route', name: 'Owner B Gen2', strategy: 'order', candidates: [] }] };
    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
      await Promise.resolve();
    });
    expect(observedIds).toEqual(['owner-b-gen2-route']);

    view.unmount();
    expect(engineListeners.size).toBe(0);
    expect(accountListeners.size).toBe(0);

    // 零订阅间隙回归：前一个订阅者发起 GET 后全部卸载（监听已拆下，期间广播被漏过），
    // 若在旧 GET 完成前有新订阅者重新挂载，必须补读一次最新快照而不是只发布间隙前的旧响应。
    let resolveGapGet!: (value: ModelGroupsConfig) => void;
    get.mockImplementationOnce(() => new Promise<ModelGroupsConfig>((resolve) => { resolveGapGet = resolve; }));
    const gapFirst = render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    expect(engineListeners.size).toBe(1);
    gapFirst.unmount();
    expect(engineListeners.size).toBe(0);
    // 间隙内主进程状态已变为 after-gap-route（此时无监听器收广播）。
    latestConfig = { routes: [{ id: 'after-gap-route', name: 'After Gap', strategy: 'order', candidates: [] }] };
    const gapSecond = render(<Probe />);
    await act(async () => {
      resolveGapGet({ routes: [{ id: 'stale-before-gap', name: 'Stale Gap', strategy: 'order', candidates: [] }] });
      await Promise.resolve();
    });
    expect(observedIds).toEqual(['after-gap-route']);
    gapSecond.unmount();
    expect(engineListeners.size).toBe(0);
  } finally {
    setDataOwnerGeneration(null, 0);
    Object.assign(window, { electronAPI: previous });
  }
});

const mixed: ProviderGroupConfig = {
  strategy: 'order', autoSwitch: true,
  members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 4, paused: false }],
  localAccountIds: ['key-1'],
};

it('shows one provider as a row that opens its provider page, stating how its accounts are picked', () => {
  h.groups = { openai: mixed };
  const command = vi.fn();
  Object.assign(window, { electronAPI: { providerGroup: { command } } });
  const opened: string[] = [];
  render(
    <ProviderOpenerContext.Provider value={(source) => () => opened.push(source.providerId)}>
      <ProviderAllocationRows config={{ routes: [] } as never} />
    </ProviderOpenerContext.Provider>,
  );

  const row = document.querySelector('[data-auto-route="computers:openai"]')!;
  // 混合组里是两个账号，不是两台电脑；后面跟着现在的选法。
  expect(row.textContent).toContain('modelGroups.auto.accounts:2 · modelGroups.strategy.order.title');
  expect(row.textContent).not.toContain('modelGroups.auto.computers');
  // 只写现状：这里没有选法下拉框，也不列账号、不排先后。
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(document.querySelector('[data-auto-route-member]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.providers.order.handle' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
  expect(opened).toEqual(['openai']);
  expect(command).not.toHaveBeenCalled();
});

// 2026-11-27(用户反馈：智能路由「添加整个供应商」无法加入本机与分享的 Antigravity ACP 插件引擎)：
// 验证 useSourceOptions + WholeProviderAddRow 列出本机与分享的 ACP 引擎，选中后回调带出 acp-plugin: 与 share: 位置。
it('lists local and shared ACP plugin engines in WholeProviderAddRow and emits their source on select', async () => {
  const localAgy = {
    key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
    name: 'Antigravity', availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  const sharedAgy = {
    ...localAgy,
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  h.localPluginEngines = [localAgy];
  h.sharedPluginDevices = [{ deviceId: 'share:dash-agy', name: '来自 dash 的分享' }];
  h.remotePluginCatalogues = new Map([['share:dash-agy', [sharedAgy]]]);
  Element.prototype.scrollIntoView ??= () => undefined;
  const onAdd = vi.fn();
  function Harness() {
    const { options } = useSourceOptions();
    return <WholeProviderAddRow options={options} taken={[]} onAdd={onAdd} />;
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.sources.addWhole' }));
  const optionLabels = (await screen.findAllByRole('option')).map((option) => option.textContent);
  expect(optionLabels).toContain('Antigravity');
  expect(optionLabels).toContain('Antigravity · 来自 dash 的分享');
  fireEvent.click(screen.getByRole('option', { name: 'Antigravity · 来自 dash 的分享' }));
  expect(onAdd).toHaveBeenCalledWith({ providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' });
  h.localPluginEngines = [];
  h.sharedPluginDevices = [];
  h.remotePluginCatalogues = new Map();
});

// 2026-11-27 回归：供应商路由被隐藏(hidden)或本机成员被取消参与(source.off)后，
// 该本机供应商的账号/电脑分配行应恢复在「分配」栏显示，不能继续被当成合并成员隐藏。
it('restores local allocation row when source route is hidden or member is turned off', () => {
  h.groups = { openai: {
    strategy: 'expiring', autoSwitch: true,
    members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 4, paused: false }],
    localAccountIds: ['key-1'],
  } };
  const merged = render(<ProviderAllocationRows config={{
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }] }],
  } as never} />);
  expect(document.querySelector('[data-auto-route="computers:openai"]')).toBeNull();
  merged.unmount();

  const turnedOff = render(<ProviderAllocationRows config={{
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai', off: true }] }],
  } as never} />);
  expect(document.querySelector('[data-auto-route="computers:openai"]')).toBeTruthy();
  turnedOff.unmount();

  render(<ProviderAllocationRows config={{
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', hidden: true, sources: [{ providerId: 'openai' }] }],
  } as never} />);
  expect(document.querySelector('[data-auto-route="computers:openai"]')).toBeTruthy();
});

// 2026-11-28 用户裁决：路由选项里不出现再次合并的嵌套自动来源（无两层自动）。
// 本机多账号池直接拆平为 1、2、3、4 各自独立的开关行；「试一下」直接列出每个扁平账号与配额；
// 手动「添加来源」下拉也直接列出拆平后的单个账号，不列出被包裹的整池。
it('renders flattened local accounts as individual toggleable sources with flat preview and no nested auto rows', async () => {
  const prevProviders = h.providers;
  h.groups = {
    openai: {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 4, paused: false }],
    },
  };
  h.providers = [
    {
      id: 'openai', name: 'OpenAI', connected: true, subscriptionAccountPool: 'openai',
      subscriptionAccountKeys: ['a', 'b'], agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'byok-1', name: 'OpenAI-Codex', connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    // The old connection name is no longer an independent account or addable source.
    { id: 'old-openai', name: 'Old OpenAI alias', connected: true, subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai',
      subscriptionAccountPool: 'openai', agents: ['codex'], routing: {}, models: {} },
  ];
  const readPool = vi.fn(async () => ({
    provider: 'openai',
    providerId: 'openai',
    strategy: 'expiring',
    accounts: [
      { id: 'default', identity: 'first@example.com', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
      { id: 'second', identity: 'second@example.com', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
    ],
  }));
  const resolveMock = vi.fn(async () => ({
    outcome: 'routed',
    groupName: 'OpenAI',
    route: { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
    modelName: 'GPT-6.2',
    sourceName: 'OpenAI · first@example.com',
    why: 'expiring',
    quota: { usedPercent: 18, resetAtMs: Date.now() + 7_200_000, windowMs: 18_000_000 },
    trace: [
      {
        agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2',
        modelName: 'GPT-6.2', sourceName: 'OpenAI · first@example.com', state: 'picked', why: 'expiring',
        quota: { usedPercent: 18, resetAtMs: Date.now() + 7_200_000, windowMs: 18_000_000 },
      },
      {
        agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2',
        modelName: 'GPT-6.2', sourceName: 'OpenAI · second@example.com', state: 'standby', why: 'standby',
        quota: { usedPercent: 55, resetAtMs: Date.now() + 14_400_000, windowMs: 18_000_000 },
      },
      {
        agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6.2',
        modelName: 'GPT-6.2', sourceName: 'OpenAI-Codex', state: 'standby', why: 'standby',
        quota: null,
      },
    ],
  }));
  const save = vi.fn(async (change: (latest: Record<string, unknown>) => Record<string, unknown>) => {
    change({
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [
          { providerId: 'openai', accountId: 'default' },
          { providerId: 'openai', accountId: 'second' },
          { providerId: 'byok-1' },
        ],
      }],
    });
    return true;
  });
  Object.assign(window, {
    electronAPI: {
      subscriptionAccounts: { command: readPool, onChanged: () => () => undefined },
      modelGroups: { resolve: resolveMock },
    },
  });
  try {
    const expandedRoute = {
      id: 'src:openai-gpt',
      name: 'GPT-6.2',
      strategy: 'expiring' as const,
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [
        { agentKind: 'codex' as const, providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
        { agentKind: 'codex' as const, providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
        { agentKind: 'codex' as const, providerId: 'byok-1', model: 'gpt-6.2' },
      ],
    };
    const onAdd = vi.fn();
    function Harness() {
      const { options } = useSourceOptions();
      return (
        <>
          <SourceRouteDetail
            route={{
              id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
              sources: [
                { providerId: 'openai', accountId: 'default' },
                { providerId: 'openai', accountId: 'second' },
                { providerId: 'byok-1' },
              ],
            }}
            config={{ routes: [expandedRoute] } as never}
            options={options}
            save={save as never}
            onBack={vi.fn()}
          />
          <WholeProviderAddRow options={options} taken={[]} onAdd={onAdd} />
        </>
      );
    }
    render(<Harness />);
    await screen.findByText('first@example.com');
    await screen.findByText('second@example.com');
    // 无任何嵌套账号/电脑分配行（绝不出现两层自动）。
    expect(document.querySelector('[data-auto-route^="accounts:"]')).toBeNull();
    expect(document.querySelector('[data-auto-route^="computers:"]')).toBeNull();
    expect(screen.queryByText(/modelGroups\.auto\.accounts/)).toBeNull();
    // 三个扁平来源各自一行，依次编号 1、2、3；同品牌路由行主标题直接突出账号，去重不叠写 OpenAI ·。
    const rows = [0, 1, 2].map((i) => document.querySelector(`[data-source-route-member="${i}"]`)?.textContent ?? '');
    expect(rows[0]).toContain('first@example.com');
    expect(rows[0]).not.toContain('OpenAI · first@example.com');
    expect(rows[1]).toContain('second@example.com');
    expect(rows[1]).not.toContain('OpenAI · second@example.com');
    expect(rows[2]).toContain('OpenAI-Codex');

    // 点击「试一下」：直接列出每个扁平账号与 BYOK，没有被包裹的 auto。
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'modelGroups.settings.try.run' }));
    });
    const preview = await screen.findByTestId('model-group-preview');
    expect(preview.textContent).toContain('GPT-6.2 · OpenAI · first@example.com');
    expect(preview.textContent).toContain('GPT-6.2 · OpenAI · second@example.com');
    expect(preview.textContent).toContain('GPT-6.2 · OpenAI-Codex');

    // 手动「添加来源」下拉只列单账号，不列整池。
    fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.sources.addWhole' }));
    expect(screen.queryByRole('option', { name: /Old OpenAI alias/ })).toBeNull();
    expect(readPool).not.toHaveBeenCalledWith(expect.objectContaining({ providerId: 'old-openai' }));
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI · second@example.com' }));
    expect(onAdd).toHaveBeenCalledWith({ providerId: 'openai', accountId: 'second' });
  } finally {
    h.providers = prevProviders;
    h.groups = {};
  }
});

// 2026-11-29 用户裁决：一条按供应商合并的路由下显示哪些模型可以在路由详情里设置。开关只管模型选择器里列不列，默认跟着
// 成员的显示开关(成员都没显示的默认关着、写明原因，可以在路由里打开)；只记用户定得和默认不一样的(自动合成的记在
// autoModelShown，自己建的记在路由的 modelShown)，改回与默认一致就把记录去掉。成员里停用的模型是另一回事：单独列出、不给开关。
// 失效后果：成员只是不显示的模型在路由里找不回来；开关存不下来、存错了地方或留下多余记录；不显示的模型仍计入「N 个模型」；
// 停用的模型被当成可以在这里打开。
// 最小输入：一条自动路由展开出三个模型——跟着成员显示的、用户在路由下关掉的、成员没显示的(目录默认不显示)；另有一个成员里停用的。
it('lets the user choose which models a provider route shows, following the members by default and keeping disabled models apart', async () => {
  h.groups = {};
  const prevProviders = h.providers;
  // 成员的显示开关：gpt-niche 在成员那里默认不显示(没拨过开关的跟目录默认)，另外两个显示。
  h.providers = [
    { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-new', name: 'GPT New' }, { id: 'gpt-old', name: 'GPT Old' }, { id: 'gpt-niche', name: 'GPT Niche', defaultEnabled: false }] } },
    { id: 'key-1', name: 'Fixture key', connected: true, agents: [], routing: {}, models: {} },
  ];
  const child = (id: string, name: string, model: string, extra: { hidden?: boolean } = {}) => ({
    id, name, strategy: 'expiring', candidates: [{ agentKind: 'codex', providerId: 'openai', model }],
    parent: { id: 'auto:openai', name: 'OpenAI', model },
    ...(extra.hidden ? { hidden: true } : {}),
  });
  const route = {
    id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }, { providerId: 'key-1' }], auto: true,
    modelShown: { 'gpt-old': false }, stoppedModels: [{ model: 'gpt-stopped', name: 'GPT Stopped' }],
  };
  const config = {
    routes: [
      child('src:a', 'GPT New', 'gpt-new'),
      child('src:b', 'GPT Old', 'gpt-old', { hidden: true }),
      child('src:c', 'GPT Niche', 'gpt-niche'),
    ],
    sourceRoutes: [route], autoModelShown: { 'auto:openai': { 'gpt-old': false } },
  } as unknown as ModelGroupsConfig;
  const changes: ModelGroupsConfig[] = [];
  const save = vi.fn(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => { changes.push(change(config)); return true; });
  function Harness() {
    const { options } = useSourceOptions();
    return (<>
      <SourceRouteRow route={route as never} config={config} options={options} onOpen={() => undefined} />
      <SourceRouteDetail route={route as never} config={config} options={options} save={save} onBack={() => undefined} />
    </>);
  }
  try {
  render(<Harness />);
  // 不显示的两个不计入模型数，也不进「试一下」。
  expect(document.querySelector('[data-source-route="auto:openai"]')!.textContent).toContain('modelGroups.sources.models:1');
  expect(screen.getByTestId('preview-models').textContent).toBe('GPT New');
  const switches = screen.getAllByRole('switch', { name: 'modelGroups.sources.showModel' });
  expect(switches.map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
  // 成员都没显示的那一行写明原因；停用的单独列、没有开关。
  expect(document.querySelector('[data-source-route-model="gpt-niche"]')!.textContent).toContain('modelGroups.sources.memberHidden');
  expect(document.querySelector('[data-source-route-model="gpt-new"]')!.textContent).not.toContain('modelGroups.sources.memberHidden');
  const stopped = document.querySelector('[data-source-route-stopped-model="gpt-stopped"]')!;
  expect(stopped.textContent).toContain('GPT Stopped');
  expect(stopped.querySelector('[role="switch"]')).toBeNull();
  fireEvent.click(switches[0]!);
  fireEvent.click(switches[1]!);
  fireEvent.click(switches[2]!);
  await vi.waitFor(() => expect(changes).toHaveLength(3));
  // 关掉成员显示的：记一条 false。
  expect(changes[0]!.autoModelShown).toEqual({ 'auto:openai': { 'gpt-old': false, 'gpt-new': false } });
  // 把自己关掉的再打开 = 回到成员默认：去掉记录，保存下来不留这条路由的空记录；别的字段原样。
  expect(normalizeModelGroupsConfig(changes[1]).autoModelShown).toBeUndefined();
  expect(changes[1]!.sourceRoutes).toBe(config.sourceRoutes);
  // 打开成员都没显示的：记一条 true。
  expect(changes[2]!.autoModelShown).toEqual({ 'auto:openai': { 'gpt-old': false, 'gpt-niche': true } });
  } finally {
    h.providers = prevProviders;
  }
});

// 2026-12-01 回归：收到或更新分享列表、以及收到分享端 maker:provider:changed 推送时，
// useModelGroups 应立即重读智能路由，卸载后解除监听。
it('refreshes model groups when received provider shares or shared catalogs change', async () => {
  const get = vi.fn(async () => ({ routes: [] }));
  const shareListeners = new Set<() => void>();
  const remotePushListeners = new Set<(event: { deviceId: string; channel: string }) => void>();
  const previous = window.electronAPI;
  Object.assign(window, {
    electronAPI: {
      modelGroups: { get },
      maker: { onProvidersChanged: () => () => {}, onPluginEnginesChanged: () => () => {} },
      providerShare: {
        onReceivedChanged: (listener: () => void) => {
          shareListeners.add(listener);
          return () => { shareListeners.delete(listener); };
        },
      },
      deviceLink: {
        onRemotePush: (listener: (event: { deviceId: string; channel: string }) => void) => {
          remotePushListeners.add(listener);
          return () => { remotePushListeners.delete(listener); };
        },
      },
    },
  });
  try {
    const Probe = () => { useModelGroups(); return null; };
    const view = render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    const base = get.mock.calls.length;
    expect(shareListeners.size).toBe(1);
    expect(remotePushListeners.size).toBe(1);

    await act(async () => { for (const listener of shareListeners) listener(); await Promise.resolve(); });
    expect(get.mock.calls.length).toBe(base + 1);

    // 非分享或无关频道不触发；分享端 maker:provider:changed 触发重读。
    await act(async () => {
      for (const listener of remotePushListeners) listener({ deviceId: 'peer-mac', channel: 'maker:provider:changed' });
      for (const listener of remotePushListeners) listener({ deviceId: 'share:agy-1', channel: 'other:channel' });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(base + 1);

    await act(async () => {
      for (const listener of remotePushListeners) listener({ deviceId: 'share:agy-1', channel: 'maker:provider:changed' });
      await Promise.resolve();
    });
    expect(get.mock.calls.length).toBe(base + 2);

    view.unmount();
    expect(shareListeners.size).toBe(0);
    expect(remotePushListeners.size).toBe(0);
  } finally {
    Object.assign(window, { electronAPI: previous });
  }
});

// 2026-12-01 回归：别人分享的插件引擎即使本机未安装该插件、未合成路由，也应以独立行出现在智能路由列表并可点开分享详情；
// 整条并入未隐藏合并路由后不再重复显示，但仅 sameModelsOnly 或路由隐藏时保持独立显示；
// 已加入手动路由的暂停/离线分享插件引擎在 useSourceOptions 中保留名字。
it('shows standalone received shared plugin engines in ProviderAllocationRows and preserves paused share names in useSourceOptions', () => {
  const prevGroups = h.groups;
  const shareProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const shareDeviceId = 'share:share-agy-1';
  const sharedAgy = {
    key: '_root__cindy-antigravity-acp:agy',
    providerId: shareProviderId,
    ghostId: '_root__cindy-antigravity-acp',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  h.groups = {};
  h.localPluginEngines = [];
  h.sharedPluginDevices = [{ deviceId: shareDeviceId, name: '来自朋友的分享' }];
  h.remotePluginCatalogues = new Map([[shareDeviceId, [sharedAgy]]]);
  h.receivedShares = [{
    shareId: 'share-agy-1',
    providerId: shareProviderId,
    providerLabel: 'Antigravity',
    ownerDisplayName: '朋友',
    paused: false,
  }];
  try {
    const opened: Array<{ providerId: string; agentDeviceId?: string }> = [];
    const openCtx = (source: { providerId: string; agentDeviceId?: string }) => () => opened.push(source);

    // 1) 未合入任何路由：显示独立行，点击打开该分享的供应商详情页。
    const standalone = render(
      <ProviderOpenerContext.Provider value={openCtx}>
        <ProviderAllocationRows config={{ routes: [], sourceRoutes: [] } as never} />
      </ProviderOpenerContext.Provider>,
    );
    const row = document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)!;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain('Antigravity');
    expect(row.textContent).toContain('来自朋友的分享');
    fireEvent.click(row);
    expect(opened).toEqual([{ providerId: shareProviderId, agentDeviceId: shareDeviceId }]);
    standalone.unmount();

    // 2) 仅以 sameModelsOnly 参与 Anthropic 路由：独立行仍保留。
    const sameModels = render(
      <ProviderAllocationRows config={{
        routes: [],
        sourceRoutes: [{
          id: 'auto:anthropic',
          name: 'Anthropic',
          strategy: 'expiring',
          sources: [{ providerId: 'anthropic' }, { providerId: shareProviderId, agentDeviceId: shareDeviceId, sameModelsOnly: true }],
        }],
      } as never} />,
    );
    expect(document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)).toBeTruthy();
    sameModels.unmount();

    // 3) 整条并入未隐藏的合并路由：独立行收起；若该合并路由隐藏则重新显示。
    const merged = render(
      <ProviderAllocationRows config={{
        routes: [],
        sourceRoutes: [{
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          sources: [{ providerId: shareProviderId, agentDeviceId: shareDeviceId }],
        }],
      } as never} />,
    );
    expect(document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)).toBeNull();
    merged.unmount();

    const hiddenRoute = render(
      <ProviderAllocationRows config={{
        routes: [],
        sourceRoutes: [{
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          hidden: true,
          sources: [{ providerId: shareProviderId, agentDeviceId: shareDeviceId }],
        }],
      } as never} />,
    );
    expect(document.querySelector(`[data-auto-route="shared-engine:${shareDeviceId}"]`)).toBeTruthy();
    hiddenRoute.unmount();

    // 4) 分享被暂停、远端目录为空时，已在手动路由里的 rememberedDeviceIds 仍能从 receivedShares 保留名字。
    h.sharedPluginDevices = [{ deviceId: shareDeviceId, name: '来自朋友的分享' }];
    h.remotePluginCatalogues = new Map();
    h.receivedShares = [{
      shareId: 'share-agy-1',
      providerId: shareProviderId,
      providerLabel: 'Antigravity',
      ownerDisplayName: '朋友',
      paused: true,
    }];
    let capturedOptions: SourceOption[] = [];
    function OptionsProbe() {
      capturedOptions = useSourceOptions([shareDeviceId]).options;
      return null;
    }
    const probe = render(<OptionsProbe />);
    expect(capturedOptions).toContainEqual(expect.objectContaining({
      providerId: shareProviderId,
      agentDeviceId: shareDeviceId,
      label: 'Antigravity · 来自朋友的分享',
      usable: false,
    }));
    probe.unmount();
  } finally {
    h.groups = prevGroups;
    h.localPluginEngines = [];
    h.sharedPluginDevices = [];
    h.remotePluginCatalogues = new Map();
    h.receivedShares = [];
  }
});

// 2026-12-03 用户裁决：自动选法下每个来源默认归为「主力(订阅) / 备用(企业 BYOK、分享) / 兜底(个人按量 API Key)」，
// 且允许用户逐个来源调整档位；改回默认时删除 tier 覆盖字段，非自动选法不展示档位选择器。
it('displays default priority tiers per source in automatic routes and persists only non-default overrides', async () => {
  const prevProviders = h.providers;
  const prevGroups = h.groups;
  Element.prototype.scrollIntoView ??= () => undefined;
  h.groups = {};
  h.providers = [
    {
      id: 'openai', name: 'OpenAI', source: 'builtin', connected: true,
      access: { kind: 'subscription', product: 'ChatGPT' },
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'byok-1', name: 'OpenAI-Codex', source: 'organization', connected: true,
      auth: { method: 'managed' }, access: { kind: 'managed' },
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'byok-codex/gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'openai-api', name: 'OpenAI API', source: 'user', connected: true,
      auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
  ];
  try {
    let latestConfig: ModelGroupsConfig = {
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'openai' },
          { providerId: 'byok-1' },
          { providerId: 'openai-api' },
        ],
      }],
    };
    const save = vi.fn(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
      latestConfig = normalizeModelGroupsConfig(change(latestConfig));
      return true;
    });
    function Harness({ strategy = 'expiring' as const }: { strategy?: 'expiring' | 'order' }) {
      const { options } = useSourceOptions();
      const base = latestConfig.sourceRoutes![0];
      const route = { ...base, strategy, sources: latestConfig.autoSources?.['auto:openai'] ?? base.sources };
      return <SourceRouteDetail route={route} config={latestConfig} options={options} save={save} onBack={() => undefined} />;
    }
    const view = render(<Harness />);
    const tiers = () => [...document.querySelectorAll<HTMLElement>('[data-model-group-source-tier]')].map((el) => el.dataset.modelGroupSourceTier);
    expect(tiers()).toEqual(['primary', 'secondary', 'fallback']);

    // 把企业 BYOK 从默认「备用」改为「主力」→ 保存 tier: 'primary' 到 autoSources
    const byokCombo = screen.getAllByRole('combobox').find((el) => el.getAttribute('aria-label')?.includes('modelGroups.settings.tierAria') && el.closest('[data-source-route-provider="byok-1"]'));
    expect(byokCombo).toBeTruthy();
    fireEvent.click(byokCombo!);
    fireEvent.click(await screen.findByRole('option', { name: /modelGroups\.settings\.tierOptions\.primary/ }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(latestConfig.autoSources?.['auto:openai']?.find((s) => s.providerId === 'byok-1')?.tier).toBe('primary');

    // 重新渲染后切回默认「备用」→ 清除 tier 覆盖字段
    view.rerender(<Harness />);
    expect(tiers()).toEqual(['primary', 'primary', 'fallback']);
    const byokComboAfter = screen.getAllByRole('combobox').find((el) => el.getAttribute('aria-label')?.includes('modelGroups.settings.tierAria') && el.closest('[data-source-route-provider="byok-1"]'));
    fireEvent.click(byokComboAfter!);
    fireEvent.click(await screen.findByRole('option', { name: /modelGroups\.settings\.tierOptions\.secondary/ }));
    expect(latestConfig.autoSources?.['auto:openai']?.find((s) => s.providerId === 'byok-1')?.tier).toBeUndefined();

    // 切到「按顺序用」策略时不渲染优先级档位控件
    view.rerender(<Harness strategy="order" />);
    expect(document.querySelectorAll('[data-model-group-source-tier]')).toHaveLength(0);
    view.unmount();
  } finally {
    h.providers = prevProviders;
    h.groups = prevGroups;
  }
});

it.each([true, false])('can pin any tier and restore per-engine defaults for a mixed source (auto: %s)', async (auto) => {
  const previousProviders = h.providers;
  Element.prototype.scrollIntoView ??= () => undefined;
  const coding = { upstream: 'https://api.kimi.com/coding/v1' };
  const mixed = {
    id: 'mixed', name: 'Mixed billing', source: 'user', connected: true,
    auth: { method: 'apiKey' }, access: { kind: 'api' }, agents: ['claude-code', 'pi'],
    routing: { 'claude-code': coding, pi: { upstream: 'https://api.kimi.com/v1' } },
    models: { 'claude-code': [{ id: 'kimi-a', name: 'Kimi A' }], pi: [{ id: 'kimi-b', name: 'Kimi B' }] },
  };
  h.providers = [mixed];
  const routeId = auto ? 'auto:kimi' : 'mine';
  let config: ModelGroupsConfig = {
    routes: [],
    sourceRoutes: [{ id: routeId, name: 'Kimi', strategy: 'expiring', auto: auto ? true : undefined, sources: [{ providerId: mixed.id }] }],
  };
  const save = vi.fn(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
    config = normalizeModelGroupsConfig(change(config));
    return true;
  });
  const source = () => config.autoSources?.[routeId]?.[0] ?? config.sourceRoutes![0].sources[0];
  function Harness() {
    const { options } = useSourceOptions();
    const route = { ...config.sourceRoutes![0], sources: [source()] };
    return <SourceRouteDetail route={route} config={config} options={options} save={save} onBack={() => undefined} />;
  }
  const control = () => screen.getByRole('combobox', { name: /modelGroups.settings.tierAria/ });
  try {
    const rendered = render(<Harness />);
    const choose = async (label: string) => {
      fireEvent.click(control());
      fireEvent.click(await screen.findByRole('option', { name: label }));
      rendered.rerender(<Harness />);
    };
    expect(control().textContent).toContain('modelGroups.settings.tierFollowSource');
    expect(source().tier).toBeUndefined();
    for (const tier of ['primary', 'fallback', 'secondary', 'primary'] as const) {
      await choose('modelGroups.settings.tierOptions.' + tier);
      expect(source().tier).toBe(tier);
    }

    h.providers = [{ ...mixed, routing: { 'claude-code': coding, pi: coding } }];
    rendered.rerender(<Harness />);
    expect(source().tier).toBe('primary');
    await choose('modelGroups.settings.tierFollowSource');
    expect(source().tier).toBeUndefined();
    expect(control().textContent).toContain('modelGroups.settings.tierOptions.primary');

    h.providers = [mixed];
    rendered.rerender(<Harness />);
    expect(control().textContent).toContain('modelGroups.settings.tierFollowSource');
  } finally {
    h.providers = previousProviders;
  }
});

// Tier: unit. Whole-provider details must distinguish a confirmed billing hold from a missing remote catalog.
// A switch stays on in both cases. An unread catalog is insufficient to mark a source unavailable.
it('shows a billing hold and preserves its weight while waiting for an unknown source', () => {
  const source = { providerId: 'openai', accountId: 'key', weight: 2 };
  const unknown = { providerId: 'other', agentDeviceId: 'unread-device' };
  const ready = { providerId: 'ready' };
  const route = { id: 'auto:test', auto: true as const, name: 'Demo', strategy: 'weighted' as const, sources: [source, unknown, ready] };
  const options: SourceOption[] = [
    { key: modelGroupSourceKey({ providerId: 'openai' }), providerId: 'openai', label: 'Pool', usable: true,
      pool: { providerId: 'openai', configured: true, strategy: 'order' as const, accounts: [
        { id: 'key', paused: false, status: 'unavailable' as const, running: 0, limit: 1, weight: 1, directory: '',
          apiKey: { connectionId: 'key-connection', checks: [{ agent: 'codex' as const, blocked: true as const,
            result: { ok: false, code: 'QUOTA_EXCEEDED' as const } }] } },
      ] } },
    { key: modelGroupSourceKey(source), ...source, label: 'Demo key', usable: false },
    { key: modelGroupSourceKey(ready), ...ready, label: 'Demo subscription', usable: true },
  ];
  const props = { config: { routes: [], sourceRoutes: [route] }, options, save: async () => true, onBack: () => {} };
  const view = render(<SourceRouteDetail {...props} route={route} />);
  expect(screen.getByText('modelGroups.settings.billingRecovery')).toBeTruthy();
  expect(view.container.querySelector('[data-source-route-member="0"]')!.className).toContain('opacity-60');
  const unread = view.container.querySelector('[data-source-route-member="1"]')!;
  expect(unread.textContent).not.toContain('modelGroups.settings.temporarilyUnavailable');
  expect(unread.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  const keyRow = view.container.querySelector('[data-source-route-member="0"]')!;
  expect(keyRow.querySelector('input')?.value).toBe('2');
  expect(keyRow.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  view.rerender(<SourceRouteDetail {...props} route={{ ...route, sources: [{ ...source, off: true }, unknown, ready] }} />);
  expect(keyRow.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  expect(keyRow.textContent).not.toContain('modelGroups.why.off');
  expect(keyRow.textContent).not.toContain('modelGroups.settings.billingRecovery');
  const pool = options[0]!.pool!;
  const account = pool.accounts[0]!;
  const rateLimited = { agent: 'codex' as const, result: { ok: false, code: 'RATE_LIMITED' as const } };
  const invalidKey = { agent: 'pi' as const, blocked: true as const, result: { ok: false, code: 'AUTH_INVALID' as const } };
  const changeChecks = (checks: NonNullable<typeof account.apiKey>['checks']) => {
    const updated = { ...pool, accounts: [{ ...account, apiKey: { ...account.apiKey!, checks } }] };
    view.rerender(<SourceRouteDetail {...props} route={route} options={[{ ...options[0]!, pool: updated }, ...options.slice(1)]} />);
  };
  const ordinaryText = keyRow.textContent;
  for (const checks of [[rateLimited], [{ ...rateLimited, blocked: true as const }], [rateLimited, invalidKey]]) {
    changeChecks(checks);
    expect(keyRow.className).not.toContain('opacity-60');
    expect(keyRow.textContent).toBe(ordinaryText);
  }
  changeChecks([invalidKey]);
  expect(keyRow.className).toContain('opacity-60');
  expect(screen.getByText('modelGroups.settings.invalidKey')).toBeTruthy();
});

// A saved source stays in the route after local removal. Wait for its own catalog
// before reporting a disconnect; a remote catalog or an unread pool proves nothing.
it('marks a removed local provider and named account once their catalogs are known', () => {
  const route = { id: 'auto:demo', name: 'Demo', strategy: 'order' as const, sources: [
    { providerId: 'deleted' }, { providerId: 'pool', accountId: 'gone' }, { providerId: 'remote', agentDeviceId: 'elsewhere' },
  ] };
  const parent = { key: modelGroupSourceKey({ providerId: 'pool' }), providerId: 'pool', label: 'Pool', usable: true };
  const detail = (localProvidersLoaded: boolean, options: SourceOption[]) => <SourceRouteDetail route={route}
    config={{ routes: [], sourceRoutes: [route] }} options={options} localProvidersLoaded={localProvidersLoaded}
    save={async () => true} onBack={() => {}} />;
  const view = render(detail(false, [parent]));
  expect(screen.queryByText('modelGroups.settings.notConnected')).toBeNull();
  view.rerender(detail(true, [parent]));
  const row = (index: number) => view.container.querySelector(`[data-source-route-member="${index}"]`)!;
  expect(row(0).textContent).toContain('modelGroups.settings.notConnected');
  expect(row(1).textContent).not.toContain('modelGroups.settings.notConnected');
  view.rerender(detail(true, [{ ...parent, pool: { providerId: 'pool', configured: true, strategy: 'order', accounts: [] } }]));
  expect(row(1).textContent).toContain('modelGroups.settings.notConnected');
  expect(row(2).textContent).not.toContain('modelGroups.settings.notConnected');
});

// Tier: unit. The combined-provider detail must show a spent subscription’s reset time and
// restore it on a pool update, including OpenAI accounts with credits and a separate, unspent model bucket.
it('shows the quota reset until the subscription recovers', () => {
  const source = { providerId: 'pool', accountId: 'sub' };
  const ready = { providerId: 'other' };
  const route = { id: 'auto:pool', name: 'Pool', strategy: 'rotate' as const, sources: [source, ready] };
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const time = new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const renderDetail = (status: 'limited' | 'ready', credits: 'available' | 'unknown' | null = null, resetsAt: number | null = reset) => {
    const bucket = (id: string, usedPercent: number) => ({
      limitId: id, limitName: id, updatedAt: Date.now(), secondary: null, primary: { windowMinutes: 300, usedPercent, resetsAt },
    });
    const options: SourceOption[] = [
      { key: modelGroupSourceKey({ providerId: 'pool' }), providerId: 'pool', label: 'Pool', usable: true,
        pool: { providerId: 'pool', kind: credits ? 'openai' : 'anthropic', configured: true, strategy: 'order', accounts: [
          { id: 'sub', status, weight: 1, limit: 1, paused: false, running: 0, directory: '',
            usage: credits ? { codex: { buckets: { codex: bucket('codex', status === 'limited' ? 100 : 20), spark: bucket('gpt-spark', 10) }, credits: credits === 'available' ? { hasCredits: true, unlimited: false, balance: '10' } : null } }
              : { claude: { fiveHour: { utilization: 100, resetsAt } } } },
        ] } },
      { key: modelGroupSourceKey(source), ...source, label: 'Subscription', usable: true },
      { key: modelGroupSourceKey(ready), ...ready, label: 'Other', usable: true },
    ];
    return <SourceRouteDetail config={{ routes: [] }} route={route} options={options} save={async () => true} onBack={() => {}} />;
  };
  const view = render(renderDetail('limited'));
  expect(screen.getByText(time)).toBeTruthy();
  view.rerender(renderDetail('ready'));
  expect(screen.queryByText(time)).toBeNull();
  view.rerender(renderDetail('limited', 'available'));
  expect(screen.getByText(time)).toBeTruthy();
  view.rerender(renderDetail('limited', 'unknown'));
  expect(screen.getByText(time)).toBeTruthy();
  expect(screen.queryByText('modelGroups.settings.temporarilyUnavailable')).toBeNull();
  view.rerender(renderDetail('limited', null, null));
  expect(view.container.querySelector('[data-source-route-member="0"]')!.className).not.toContain('opacity-60');
});

// 测试价值
// - 生产入口与可观察结果：useSourceOptions + SourceRouteDetail + WholeProviderAddRow 渲染仍带旧自动生成名
//   ("OpenAI · sub1@huang.co") 的多账号供应商与自定义命名池；验证不出现重复/双邮箱串接、账号备注名优先展示、
//   同品牌路由隐藏冗余品牌副标题、跨品牌/自定义容器在副标题保留容器名。
// - Bug／规则依据：docs/product-rules/model-groups.md §3.5（2026-12-05 用户裁决：3B 账号优先层级与去重）。
// - 现有覆盖缺口：此前用例只测内置名 "OpenAI"，未覆盖多账号供应商仍带 "OpenAI · email" 自动名及账号备注名场景。
// - 最小失败输入：provider.name="OpenAI · sub1@huang.co" 且池内含 sub1@huang.co（带 label）与 dashhuang@gmail.com。
// - tier：unit（jsdom 组件渲染，无真实 IPC / 磁盘）。
it('strips stale generated single-account email suffixes, honors account labels, and shows container hints only when non-redundant', async () => {
  const prevProviders = h.providers;
  const prevGroups = h.groups;
  Element.prototype.scrollIntoView ??= () => undefined;
  h.groups = {};
  h.providers = [
    {
      id: 'openai-sub-a1b2c3d4', name: 'OpenAI · sub1@huang.co', source: 'builtin', connected: true,
      subscriptionPool: 'openai', subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['k1', 'k2'],
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'openai-sub-custom', name: '工作池', source: 'builtin', customName: true, connected: true,
      subscriptionPool: 'openai', subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['k3', 'k4'],
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
    {
      id: 'byok-1', name: 'OpenAI-Codex', source: 'organization', connected: true,
      agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    },
  ];
  const readPool = vi.fn(async ({ providerId }: { providerId: string }) => (
    providerId === 'openai-sub-custom'
      ? {
          provider: 'openai', providerId, strategy: 'expiring',
          accounts: [
            { id: 'c1', identity: 'work1@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
            { id: 'c2', identity: 'work2@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
          ],
        }
      : {
          provider: 'openai', providerId, strategy: 'expiring',
          accounts: [
            { id: 'a1', label: '主号', identity: 'sub1@huang.co', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
            { id: 'a2', identity: 'dashhuang@gmail.com', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
          ],
        }
  ));
  Object.assign(window, {
    electronAPI: {
      subscriptionAccounts: { command: readPool, onChanged: () => () => undefined },
    },
  });
  try {
    function Harness({ routeName, auto }: { routeName: string; auto?: true }) {
      const { options } = useSourceOptions();
      const route: ModelGroupSourceRoute = {
        id: auto ? 'auto:openai' : 'custom-route',
        name: routeName,
        strategy: 'expiring',
        ...(auto ? { auto } : {}),
        sources: [
          { providerId: 'openai-sub-a1b2c3d4', accountId: 'a1' },
          { providerId: 'openai-sub-a1b2c3d4', accountId: 'a2' },
          { providerId: 'openai-sub-custom', accountId: 'c1' },
          { providerId: 'byok-1' },
        ],
      };
      return (
        <>
          <SourceRouteDetail route={route} config={{ routes: [] } as never} options={options} save={async () => true} onBack={() => undefined} />
          <WholeProviderAddRow options={options} taken={[]} onAdd={vi.fn()} />
        </>
      );
    }
    const view = render(<Harness routeName="OpenAI" auto />);
    await screen.findByText('主号');
    await screen.findByText('dashhuang@gmail.com');

    const row = (index: number) => view.container.querySelector(`[data-source-route-member="${index}"]`)!.textContent ?? '';
    // 行 0：备注名「主号」作主标题，原始邮箱作副标题，不出现重复或双邮箱，也不重复路由名 OpenAI。
    expect(row(0)).toContain('主号');
    expect(row(0)).toContain('sub1@huang.co');
    expect(row(0)).not.toContain('OpenAI');
    // 行 1：纯邮箱作主标题，不带 stale sub1@huang.co，也不重复路由名 OpenAI。
    expect(row(1)).toContain('dashhuang@gmail.com');
    expect(row(1)).not.toContain('sub1@huang.co');
    expect(row(1)).not.toContain('OpenAI');
    // 行 2：自定义命名池与路由名不同，副标题保留「工作池」。
    expect(row(2)).toContain('work1@example.test');
    expect(row(2)).toContain('工作池');
    // 行 3：组织 BYOK 原样显示。
    expect(row(3)).toContain('OpenAI-Codex');

    // 单行下拉选项完整显示「品牌/容器 · 账号」，不串出双邮箱。
    fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.sources.addWhole' }));
    const optionTexts = (await screen.findAllByRole('option')).map((item) => item.textContent);
    expect(optionTexts).toContain('OpenAI · 主号');
    expect(optionTexts).toContain('OpenAI · dashhuang@gmail.com');
    expect(optionTexts).toContain('工作池 · work1@example.test');
    expect(optionTexts.some((text) => text?.includes('sub1@huang.co · '))).toBe(false);

    // 切到跨品牌自定义路由名：OpenAI 与路由名不同，副标题展示 OpenAI 帮助辨认品牌。
    view.rerender(<Harness routeName="主力编程" />);
    expect(row(0)).toContain('OpenAI · sub1@huang.co');
    expect(row(1)).toContain('OpenAI');
    expect(row(1)).not.toContain('sub1@huang.co');
    view.unmount();

    // Anthropic 路由下的独立 Claude 池：Claude 与 Anthropic 属同品牌，不重复显示 Claude 副标题；
    // 且多账号池在尚未加载或全员暂停时，不会用 openAiAccount.identity 误标整池。
    h.providers = [
      {
        id: 'anthropic-sub-1', name: 'Claude · alice@example.test', source: 'builtin', connected: true,
        subscriptionPool: 'anthropic', subscriptionAccountPool: 'anthropic', subscriptionAccountKeys: ['c1', 'c2'],
        agents: ['claude-code'], routing: { 'claude-code': {} }, models: { 'claude-code': [] },
      },
      {
        id: 'openai-paused-pool', name: 'OpenAI · default@example.test', source: 'builtin', connected: true,
        subscriptionPool: 'openai', subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['p1', 'p2'],
        openAiAccount: { source: 'oauth', identity: 'default@example.test' },
        agents: ['codex'], routing: { codex: {} }, models: { codex: [] },
      },
    ];
    Object.assign(window, {
      electronAPI: {
        subscriptionAccounts: {
          command: vi.fn(async ({ providerId }: { providerId: string }) => (
            providerId === 'anthropic-sub-1'
              ? {
                  provider: 'anthropic', providerId, strategy: 'expiring',
                  accounts: [
                    { id: 'a1', identity: 'alice@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
                    { id: 'a2', identity: 'bob@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: false },
                  ],
                }
              : {
                  provider: 'openai', providerId, strategy: 'expiring',
                  accounts: [
                    { id: 'p1', identity: 'default@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: true },
                    { id: 'p2', identity: 'second@example.test', status: 'ready', running: 0, weight: 1, limit: 4, paused: true },
                  ],
                }
          )),
          onChanged: () => () => undefined,
        },
      },
    });
    function AliasHarness() {
      const { options } = useSourceOptions();
      const route: ModelGroupSourceRoute = {
        id: 'auto:anthropic',
        name: 'Anthropic',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'anthropic-sub-1', accountId: 'a1' },
          { providerId: 'openai-paused-pool' },
        ],
      };
      return <SourceRouteDetail route={route} config={{ routes: [] } as never} options={options} save={async () => true} onBack={() => undefined} />;
    }
    const aliasView = render(<AliasHarness />);
    await screen.findByText('alice@example.test');
    const claudeRow = aliasView.container.querySelector('[data-source-route-member="0"]')!.textContent ?? '';
    expect(claudeRow).toContain('alice@example.test');
    expect(claudeRow).not.toContain('Claude');
    const pausedPoolRow = aliasView.container.querySelector('[data-source-route-member="1"]')!.textContent ?? '';
    expect(pausedPoolRow).toContain('OpenAI');
    expect(pausedPoolRow).not.toContain('default@example.test');
    aliasView.unmount();
  } finally {
    h.providers = prevProviders;
    h.groups = prevGroups;
  }
});
