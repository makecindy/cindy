// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  DEFAULT_MENUBAR_SETTINGS,
  type MenubarRouteNode,
  type MenubarRouting,
  type MenubarSourceCell,
  type MenubarSourceGroup,
  type MenubarView,
} from '../../shared/menubarQuota';
import type { QuotaTrayBridge } from '../../shared/quotaTray';
import { QuotaTray } from '../quota-tray-panel';
import { buildAllModelsRows, isCellDrained, layerExpiringItems, reconcileRoutingState, resolveRouteLayer, type RoutingUiState } from '../quota-tray-routing';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

function makeCell(overrides: Partial<MenubarSourceCell> & { id: string; name: string }): MenubarSourceCell {
  return {
    kind: 'subscription',
    logoSvg: SVG,
    value: '50',
    valueUnit: '%',
    valueLabel: null,
    level: 'normal',
    fill: 0.5,
    reserve: false,
    emphasized: false,
    active: false,
    when: '2天',
    whenLevel: 'normal',
    accessibilityLabel: overrides.name,
    ...overrides,
  };
}

function makeRoutingFixture(): MenubarRouting {
  const grok = makeCell({ id: 'grok', name: 'Grok', value: '83', fill: 0.83, when: '5天14时', accountCount: 1 });
  const anthropic = makeCell({ id: 'anthropic', name: 'Anthropic', value: '32', fill: 0.32, when: '5时56分', accountCount: 8 });
  const openai = makeCell({ id: 'openai', name: 'OpenAI', value: '46', fill: 0.46, when: '4天20时', accountCount: 2 });
  const gemini = makeCell({ id: 'gemini', name: 'Google Gemini', value: '8', fill: 0.08, level: 'error', when: '2天19时', accountCount: 4 });
  const claudeA = makeCell({ id: 'claude-a', name: 'lizi-1', value: '73', fill: 0.73, when: '28分' });
  const claudeB = makeCell({ id: 'claude-b', name: 'lizi-2', value: '12', fill: 0.12, level: 'warn', when: '3天', expiringPercent: 40, unusedAtReset: true, whenLevel: 'warn' });
  const routeNode = makeCell({ id: 'route-fast', name: '快速路由', value: '90', fill: 0.9, when: '6天', accountCount: 2 });

  const nodes: Record<string, MenubarRouteNode> = {
    grok: {
      id: 'grok', cell: grok, title: 'Grok', subtitle: '', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: [], detailId: 'grok',
    },
    anthropic: {
      id: 'anthropic', cell: anthropic, title: 'Anthropic', subtitle: '8 个账号', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: ['claude-a', 'claude-b'],
    },
    openai: {
      id: 'openai', cell: openai, title: 'OpenAI', subtitle: '2 个账号', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: [], detailId: 'openai',
    },
    gemini: {
      id: 'gemini', cell: gemini, title: 'Google Gemini', subtitle: '4 个账号', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: [], detailId: 'gemini', detailGroupId: 'gemini-pool',
    },
    'claude-a': {
      id: 'claude-a', cell: claudeA, title: 'lizi-1', subtitle: '', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: [], detailId: 'claude-a', detailGroupId: 'opus',
    },
    'claude-b': {
      id: 'claude-b', cell: claudeB, title: 'lizi-2', subtitle: '', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: [], detailId: 'claude-b',
    },
    'route-fast': {
      id: 'route-fast', cell: routeNode, title: '快速路由', subtitle: '', headlinePrimary: '', headlineSecondary: null, headlineAlert: false,
      childIds: [], detailId: 'grok',
    },
  };

  return {
    defaultScope: 'merged',
    scopes: [
      {
        id: 'merged',
        label: '供应商',
        headlinePrimary: '',
        headlineSecondary: '1 份配额即将回满，尽情用',
        headlineAlert: false,
        headlineExpiringPercent: 40,
        headlineExpiringBadge: '1 份尽情用',
        expiringItems: [
          {
            id: 'exp-1',
            cell: claudeB,
            title: 'Anthropic · lizi-2',
            subtitle: 'Claude',
            detailId: 'claude-a',
            detailGroupId: 'opus',
            resetsAtMs: Date.now() + 3600_000,
          },
        ],
        nodeIds: ['grok', 'anthropic', 'openai', 'gemini'],
      },
      {
        id: 'routes',
        label: '智能路由',
        headlinePrimary: '',
        headlineSecondary: null,
        headlineAlert: false,
        nodeIds: ['route-fast'],
      },
    ],
    nodes,
    allModels: { label: '所有模型' },
  };
}

function makeView(overrides: Partial<MenubarView> = {}): MenubarView {
  const s1 = makeCell({ id: 'claude-a', name: 'lizi-1', value: '73', fill: 0.73, groupId: 'grp-claude' });
  const s2 = makeCell({ id: 'claude-b', name: 'lizi-2', value: '12', fill: 0.12, level: 'warn', low: true, groupId: 'grp-claude' });
  const s3 = makeCell({ id: 'claude-c', name: 'lizi-3', value: '88', fill: 0.88, groupId: 'grp-claude' });
  const s4 = makeCell({ id: 'grok', name: 'Grok', value: '83', fill: 0.83 });
  const groups: MenubarSourceGroup[] = [
    {
      id: 'grp-claude',
      logoSvg: SVG,
      name: 'Claude',
      fill: 0.58,
      level: 'normal',
      summary: null,
      accessibilityLabel: 'Claude 3 accounts',
    },
  ];
  return {
    locale: 'zh-CN',
    moneySymbol: '$',
    strings: {
      pinPanel: '固定卡片',
      unpinPanel: '取消固定',
      tabUnread: '未读',
      tabOngoing: '进行中',
      tabUsage: '今日用量',
      noUnread: '没有未读任务',
      noOngoing: '没有进行中的任务',
      noTasksToday: '今天没有任务',
      openApp: '打开 Cindy',
      settings: '设置',
      refresh: '刷新',
      back: '返回',
      done: '完成',
      manageTitle: '管理',
      usageTitle: '用量',
      devicesTitle: '设备',
      expand: '展开',
      expandUsage: '展开用量',
      monthScopeAll: '近 30 天 · 全部设备',
      monthScopeLocal: '近 30 天 · 本机',
      tokenUnit: 'token',
      updatedJustNow: '刚刚更新',
      routingOpenLayer: '查看 {{name}}',
    },
    statusTextByMode: { icon: null, lowest: null, today: null, task: null },
    updatedAtMs: Date.now(),
    headlinePrimary: 'jiali 余量最足。',
    headlineSecondary: null,
    headlineAlert: false,
    providersLabel: '供应商',
    expiringLabel: '尽情用',
    sources: [s1, s2, s3, s4],
    quotaVerdict: { text: 'lizi-2 快见底', level: 'warn', detail: null, count: '4 个账号' },
    sourceGroups: groups,
    routing: makeRoutingFixture(),
    details: {
      'claude-a': {
        id: 'claude-a',
        logoSvg: SVG,
        title: 'Anthropic · lizi-1',
        plan: 'Max',
        rings: [{ fraction: 0.73, color: 'claude' }],
        bigValue: '73',
        bigUnit: '%',
        bigColor: null,
        bigCompact: false,
        bigCaption: '剩余',
        legend: [],
        sayPrimary: '余量充足',
        saySecondary: '',
        facts: [],
        action: { kind: 'none' },
        actionLabel: '',
        defaultGroupId: 'sonnet',
        groups: [
          {
            id: 'sonnet', label: 'Sonnet', value: '90%', level: 'normal',
            rings: [{ fraction: 0.9, color: 'claude' }], bigValue: '90', bigUnit: '%', bigColor: null, bigCompact: false, bigCaption: 'Sonnet',
            legend: [], sayPrimary: 'Sonnet 充足', saySecondary: '', facts: [],
          },
          {
            id: 'opus', label: 'Opus', value: '73%', level: 'normal',
            rings: [{ fraction: 0.73, color: 'claude' }], bigValue: '73', bigUnit: '%', bigColor: null, bigCompact: false, bigCaption: 'Opus',
            legend: [], sayPrimary: 'Opus 充足', saySecondary: '', facts: [],
          },
        ],
      },
    },
    taskSummary: '今日',
    tasks: [],
    usage: {
      days: ['2026-12-06'],
      scopes: {
        local: { daily: [{ money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] }], models: { '7': [], '30': [], '90': [] }, note: '' },
        all: { daily: [{ money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] }], models: { '7': [], '30': [], '90': [] }, note: '' },
      },
    },
    manage: [],
    settings: { ...DEFAULT_MENUBAR_SETTINGS },
    ...overrides,
  };
}

describe('quota-tray routing helpers', () => {
  it('holds the current tab while panel is open if All models reappears', () => {
    const base = makeRoutingFixture();
    const withoutAll: MenubarRouting = { ...base, defaultScope: 'all', allModels: undefined };
    const withAll: MenubarRouting = { ...base, defaultScope: 'all', allModels: { label: '所有模型' } };
    const initial: RoutingUiState = { routeScope: null, routePath: [], routeScopeHeld: false };

    const next = reconcileRoutingState(initial, withAll, withoutAll, true);
    expect(next.routeScope).toBe('merged');
    expect(next.routeScopeHeld).toBe(true);
  });

  it('builds collapsible All models rows showing low accounts while folded and all when open', () => {
    const view = makeView();
    const folded = buildAllModelsRows(view.sources, view.sourceGroups ?? [], new Set());
    expect(folded.map(row => `${row.kind}:${row.id}`)).toEqual([
      'pool:grp-claude',
      'account:claude-b',
      'account:grok',
    ]);

    const expanded = buildAllModelsRows(view.sources, view.sourceGroups ?? [], new Set(['grp-claude']));
    expect(expanded.map(row => `${row.kind}:${row.id}`)).toEqual([
      'pool:grp-claude',
      'account:claude-a',
      'account:claude-b',
      'account:claude-c',
      'account:grok',
    ]);
  });

  it('marks a cell drained only when main flags it low at 0 fill', () => {
    expect(isCellDrained(makeCell({ id: 'a', name: 'A', fill: 0, low: true }))).toBe(true);
    expect(isCellDrained(makeCell({ id: 'b', name: 'B', fill: 0, low: false }))).toBe(false);
    expect(isCellDrained(makeCell({ id: 'c', name: 'C', fill: 0 }))).toBe(false);
    expect(isCellDrained(makeCell({ id: 'd', name: 'D', fill: 0.1, low: true }))).toBe(false);
  });

  it('keeps drilled-down expiring items scoped to the opened node instead of falling back to the scope', () => {
    const routing = makeRoutingFixture();
    const top = resolveRouteLayer(routing, 'merged', [])!;
    const drilled = resolveRouteLayer(routing, 'merged', ['anthropic'])!;
    expect(layerExpiringItems(top)).toHaveLength(1);
    expect(layerExpiringItems(drilled)).toEqual([]);
  });
});

describe('QuotaTray routing UI parity with macOS', () => {
  let publishView: ((view: MenubarView | null, pinned?: boolean) => void) | null = null;
  let notifyHidden: ((hidden: boolean) => void) | null = null;
  let updateSettings: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    publishView = null;
    notifyHidden = null;
    updateSettings = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    if (!HTMLImageElement.prototype.decode) {
      HTMLImageElement.prototype.decode = () => Promise.resolve();
    }
    if (!('fonts' in document) || !document.fonts) {
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { ready: Promise.resolve() },
      });
    }
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = () => {};
    }
    window.quotaTray = {
      ready: vi.fn(),
      setPinned: vi.fn(),
      painted: vi.fn(),
      refresh: vi.fn(),
      openApp: vi.fn(),
      openSession: vi.fn(),
      detailAction: vi.fn(),
      updateSettings,
      openProviderSettings: vi.fn(),
      openDeviceManagement: vi.fn(),
      resize: vi.fn(),
      onWindowHiddenChange(listener) {
        notifyHidden = listener;
        listener(false);
        return () => {};
      },
      subscribe(listener) {
        publishView = listener;
        return () => {};
      },
    } as QuotaTrayBridge;
  });

  afterEach(() => {
    cleanup();
  });

  it('offers pin controls only when supported and follows the window state', () => {
    render(<QuotaTray/>);
    act(() => publishView?.(makeView()));
    expect(screen.queryByRole('button', { name: '固定卡片' })).toBeNull();
    act(() => publishView?.(makeView(), false));
    fireEvent.click(screen.getByRole('button', { name: '固定卡片' }));
    expect(window.quotaTray.setPinned).toHaveBeenCalledWith(true);
    act(() => publishView?.(makeView(), true));
    fireEvent.click(screen.getByRole('button', { name: '取消固定' }));
    expect(window.quotaTray.setPinned).toHaveBeenLastCalledWith(false);
  });

  it('renders aggregated provider tubes with glass stack echoes, ×N counts, drill-down breadcrumbs, and Detail group preselection', () => {
    const { container } = render(<QuotaTray/>);
    act(() => publishView?.(makeView()));

    expect(screen.getByText('Grok')).toBeTruthy();
    expect(screen.getByText('Anthropic')).toBeTruthy();
    expect(screen.getByText('×8')).toBeTruthy();
    expect(screen.getByText('×2')).toBeTruthy();
    expect(screen.getByText('×4')).toBeTruthy();

    const stages = [...container.querySelectorAll('.tube-stage')];
    expect(stages.map(el => el.getAttribute('data-stack'))).toEqual(['0', '2', '1', '2']);
    const echo1MaskRect = stages[1]?.querySelector('mask rect.tube-echo-1');
    expect(echo1MaskRect?.getAttribute('fill')).toBe('black');
    expect(echo1MaskRect?.classList.contains('tube-echo-shape')).toBe(false);
    expect(stages[3]?.querySelector('.tube-glow')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    expect(container.querySelector('.branch-rail')).toBeTruthy();
    expect(screen.getByText('lizi-1')).toBeTruthy();
    expect(screen.getByText('lizi-2')).toBeTruthy();
    expect(screen.getByText('32%')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'lizi-1' }));
    const opusTab = screen.getByRole('tab', { name: /Opus/ });
    expect(opusTab.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    fireEvent.click(screen.getByRole('button', { name: '供应商' }));
    expect(screen.getByText('Grok')).toBeTruthy();
  });

  it('shows both windows on an All models row and leaves single-window rows alone', () => {
    const view = makeView();
    view.routing!.defaultScope = 'all';
    view.sourceGroups = undefined;
    const window = { label: '5时', value: '0', fill: 0, cycleFill: 0.6, level: 'error' as const, when: '2时', whenLevel: 'normal' as const };
    view.sources = [
      makeCell({ id: 'both', name: 'both', windowPair: {
        short: window, week: { ...window, label: '7天', value: '60', fill: 0.6, cycleFill: undefined, level: 'normal', when: '3天' },
        accessibilityLabel: 'both windows',
      } }),
      makeCell({ id: 'credits', name: 'credits', reserve: true, value: '1.2K', valueUnit: 'credits', when: '3小时前', windowPair: {
        short: { ...window, when: '' }, week: { ...window, label: '7天', when: '' }, accessibilityLabel: 'credits windows',
      } }),
      makeCell({ id: 'single', name: 'single' }),
    ];
    render(<QuotaTray/>);
    act(() => publishView?.(view));
    const texts = (row: HTMLElement, selector: string) => [...row.querySelectorAll(selector)].map(item => item.textContent);
    const both = screen.getByRole('button', { name: 'both windows' });
    expect(texts(both, '.all-pair-label')).toEqual(['5时', '7天']);
    expect(texts(both, '.all-row-value .count > :first-child')).toEqual(['0', '60']);
    expect(texts(both, '.all-row-when')).toEqual(['2时', '3天']);
    expect(both.querySelectorAll('.cycle-fill')).toHaveLength(1);
    const credits = screen.getByRole('button', { name: 'credits windows' });
    expect(texts(credits, '.all-pair-credits')).toEqual(['1.2K credits']);
    expect(texts(credits, '.all-row-when')).toEqual(['3小时前']);
    const single = screen.getByRole('button', { name: 'single' });
    expect(texts(single, '.all-row-value .count > :first-child')).toEqual(['50']);
    expect(single.querySelector('.all-pair')).toBeNull();
  });

  it('switches scope tabs, persists routingScope, and toggles All models provider pools', () => {
    render(<QuotaTray/>);
    act(() => publishView?.(makeView()));

    fireEvent.click(screen.getByRole('tab', { name: '所有模型' }));
    expect(updateSettings).toHaveBeenCalledWith({ routingScope: 'all' });
    expect(screen.getByText('lizi-2 快见底')).toBeTruthy();
    expect(screen.getByText('lizi-2')).toBeTruthy();
    expect(screen.queryByText('lizi-3')).toBeNull();

    const poolBtn = screen.getByRole('button', { name: 'Claude 3 accounts' });
    fireEvent.click(poolBtn);
    expect(screen.getByText('lizi-3')).toBeTruthy();

    act(() => notifyHidden?.(true));
    act(() => notifyHidden?.(false));
    expect(screen.getByText('×8')).toBeTruthy();
  });

  it('opens the expiring focus layer from the expiring pill and jumps to Detail with groupId', () => {
    render(<QuotaTray/>);
    act(() => publishView?.(makeView()));

    fireEvent.click(screen.getByRole('button', { name: '1 份配额即将回满，尽情用' }));
    expect(screen.getByText('尽情用')).toBeTruthy();
    expect(screen.getByText('Anthropic · lizi-2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'lizi-2' }));
    expect(screen.getByRole('tab', { name: /Opus/ }).getAttribute('aria-selected')).toBe('true');
  });
});
