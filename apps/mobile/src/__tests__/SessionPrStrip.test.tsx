// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果:`SessionPrStrip`(真实 hook、homeSessionPrStore 与 sessionPrStripModel 加载器),
 *   只替换 device-link 的 invoke;断言用户看到的卡片数量、顺序、状态图标、分段 CI 条、点按打开的链接,
 *   以及发往电脑的 PR 状态查询条数。
 * - 规则依据:P5-2 手机端关联 PR 横条规格(0 条不占位、最多 10 张、进行中置前、分段 CI、点按打开);
 *   docs/dev-rules/server-channel-review.md(已合并 PR 不随轮询重查)。
 * - 现有覆盖缺口:新组件;菜单 PR 入口(SessionMenuPrLinks)只取 3 条、无 CI 条,相邻测试不覆盖。
 * - 最小失败输入:任务没有关联 PR;12 条关联引用(含固定、已合并、已关闭、草稿无检查);第二轮轮询。
 *   最近 10 条已结束、更早 1 条仍开放;移除关联;列表或 GitHub 状态请求在失焦时尚未返回。
 * - tier:unit(jsdom,内存 fake invoke,fake timers)。
 * - 实测耗时:见 PR 描述。
 */
import { act, createElement as el, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrIdentity, PrStatusResult, SessionPrRef } from '@cindy/maker-shared';

const h = vi.hoisted(() => ({
  refs: [] as unknown[],
  statuses: new Map<number, Record<string, unknown>>(),
  invoke: null as null | ((deviceId: string, channel: string, args: unknown[]) => Promise<unknown>),
  openURL: null as null | ((url: string) => Promise<void>),
  alert: null as null | ((message: string) => void),
  online: true,
  appState: { currentState: 'active' },
  onAppStateChange: null as null | ((state: string) => void),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
    multiRemove: async () => undefined,
  },
}));
vi.mock('react-native', () => {
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return style as Record<string, unknown>;
  };
  return {
    Animated: { Value: class {}, View: () => null },
    Alert: { alert: (message: string) => h.alert?.(message) },
    AppState: Object.assign(h.appState, {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        h.onAppStateChange = listener;
        return { remove: () => { h.onAppStateChange = null; } };
      },
    }),
    Linking: { openURL: (url: string) => h.openURL!(url) },
    StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1, flatten },
    ScrollView: ({ children, testID, horizontal, accessibilityLabel }: any) =>
      el('div', { 'data-testid': testID, 'data-horizontal': String(!!horizontal), 'aria-label': accessibilityLabel }, children),
    Pressable: ({ children, testID, onPress, accessibilityLabel, style }: any) =>
      el('button', {
        'data-testid': testID,
        'aria-label': accessibilityLabel,
        'data-height': flatten(typeof style === 'function' ? style({ pressed: false }) : style).height,
        onClick: onPress,
      }, children),
    View: ({ children, style, testID }: any) => {
      const flat = flatten(style);
      return el('div', { 'data-testid': testID, 'data-bg': flat.backgroundColor, 'data-grow': flat.flexGrow }, children);
    },
  };
});
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => false }));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, title, children, onClose, onClosed }: any) => visible
    ? el('section', { role: 'dialog', 'aria-label': title }, children,
        el('button', { onClick: () => { onClose(); onClosed(); } }, 'close'))
    : null,
}));
vi.mock('@/session/sessionDurationFormat', () => ({ formatLocalizedSeconds: (n: number) => Math.floor(n) + 's' }));
vi.mock('lucide-react-native', () => ({
  Check: () => el('i', { 'data-glyph': 'check' }),
  CircleX: () => el('i', { 'data-glyph': 'failed' }),
  Clock: () => el('i', { 'data-glyph': 'pending' }),
  GitMerge: () => el('i', { 'data-icon': 'merged' }),
  GitPullRequest: () => el('i', { 'data-icon': 'open' }),
  GitPullRequestClosed: () => el('i', { 'data-icon': 'closed' }),
  GitPullRequestDraft: () => el('i', { 'data-icon': 'draft' }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/MobilePrimitives', () => ({
  ActionPill: ({ disabled, label, onPress }: { disabled?: boolean; label: string; onPress: () => void }) =>
    el('button', { disabled, onClick: onPress }, label),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: React.ReactNode }) => el('span', {}, children),
  TextInput: () => el('input'),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1, user: { id: 'u1' } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = {
    get status() { return h.online ? 'online' : 'offline'; },
    connectionEpoch: 1,
    getPresenceAvailability: () => true,
    invoke: (deviceId: string, channel: string, args: unknown[]) => h.invoke!(deviceId, channel, args),
  };
  return { useDeviceLink: () => link };
});
vi.mock('@/theme', async () => {
  const { iconSize, iconStroke, lightColors } = await import('@/theme/tokens');
  return {
    iconSize,
    iconStroke,
    useTheme: () => ({ colors: lightColors }),
    useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors),
  };
});

import { PR_STATUS_REFRESH_INTERVAL_MS } from '@cindy/maker-shared';
import { __testing } from '@/session/homeSessionPrStore';
import { SessionPrStrip } from '@/session/SessionPrStrip';
import { SessionPrLinks } from '@/session/SessionPrLinks';
import { lightColors } from '@/theme/tokens';

function ref(prNumber: number, extra: Partial<SessionPrRef> = {}): SessionPrRef {
  return {
    id: `pr-${prNumber}`,
    sessionId: 's-1',
    owner: 'o',
    repo: 'r',
    prNumber,
    url: `https://github.com/o/r/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
    associationSource: 'explicit',
    removedAt: null,
    ...extra,
  };
}

let root: Root;
let node: HTMLDivElement;
let statusQueries: PrIdentity[][];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __testing.reset();
  h.online = true;
  h.appState.currentState = 'active';
  statusQueries = [];
  h.refs = [];
  h.statuses = new Map();
  h.openURL = vi.fn(async () => undefined);
  h.alert = vi.fn();
  h.invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:github-read') {
      const [{ method, args: request }] = args as [{ method: string; args: { kind: string } }];
      if (method !== 'get_pr_details') throw new Error('unexpected detail method');
      const items = request.kind === 'checks'
        ? [{ id: 'run', name: 'build', status: 'IN_PROGRESS', startedAt: '2026-12-04T23:59:58Z',
            detailsUrl: 'https://github.com/o/r/actions/runs/5' }]
        : [{ author: { login: 'sam' }, state: 'APPROVED' }];
      return { ok: true, items, has_more: false };
    }
    if (channel === 'git-context:pr-refs:list') return h.refs;
    if (channel === 'git-context:pr-status') {
      const queries = (args[0] as { queries: PrIdentity[] }).queries;
      statusQueries.push(queries);
      return queries.map((query): PrStatusResult => ({
        ...query,
        ok: true,
        status: 'open',
        title: `Title ${query.prNumber}`,
        htmlUrl: `https://github.com/o/r/pull/${query.prNumber}`,
        branch: 'b',
        unresolvedCount: 0,
        ...h.statuses.get(query.prNumber),
      } as PrStatusResult));
    }
    throw new Error(`unexpected channel ${channel}`);
  });
  node = document.createElement('div');
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

async function renderStrip({ enabled = true, manage = false } = {}) {
  await act(async () => {
    root.render(el(Fragment, null,
      el(SessionPrStrip, { deviceId: 'dev-1', sessionId: 's-1', enabled, horizontalInset: 16 }),
      manage && el(SessionPrLinks, { deviceId: 'dev-1', sessionId: 's-1' }),
    ));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

function cardIds(): string[] {
  return [...node.querySelectorAll('[data-testid^="session.prStrip.card."]')]
    .map((card) => card.getAttribute('data-testid')!.replace('session.prStrip.card.', ''));
}

function card(id: string): HTMLElement {
  return node.querySelector(`[data-testid="session.prStrip.card.${id}"]`) as HTMLElement;
}

describe('SessionPrStrip', () => {
  it('renders nothing and asks for no statuses when the task has no linked PR', async () => {
    await renderStrip();
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(node.innerHTML).toBe('');
    expect(statusQueries).toEqual([]);
  });

  it('shows at most 10 cards: explicit order first, running PRs before merged / closed', async () => {
    h.refs = [
      ref(100, { pinned: true }),
      ...Array.from({ length: 11 }, (_, index) => ref(101 + index)),
      ref(99, { removedAt: 5 }),
      ref(111),
    ];
    h.statuses.set(111, { status: 'merged' });
    h.statuses.set(110, { status: 'closed' });
    h.statuses.set(109, { status: 'draft', checks: null });
    await renderStrip();
    expect(node.querySelector('[data-testid="session.prStrip"]')?.getAttribute('data-horizontal')).toBe('true');
    // #101 / #102 fall outside the 10 most relevant; the removed #99 and duplicate #111 are ignored.
    expect(cardIds()).toEqual(['pr-100', 'pr-109', 'pr-108', 'pr-107', 'pr-106', 'pr-105', 'pr-104', 'pr-103', 'pr-111', 'pr-110']);
    expect(statusQueries).toHaveLength(1);
    expect(statusQueries[0]).toHaveLength(10);
    const icons = Object.fromEntries(['pr-100', 'pr-109', 'pr-111', 'pr-110']
      .map((id) => [id, card(id).querySelector('[data-icon]')!.getAttribute('data-icon')]));
    expect(icons).toEqual({ 'pr-100': 'open', 'pr-109': 'draft', 'pr-111': 'merged', 'pr-110': 'closed' });
    expect(card('pr-100').getAttribute('data-height')).toBe('52');
  });

  it('draws segmented checks by count with semantic colours and omits the bar without checks', async () => {
    h.refs = [ref(1), ref(2), ref(3)];
    h.statuses.set(1, { checks: { total: 10, passed: 6, skipped: 1, failed: 2, pending: 1 } });
    h.statuses.set(2, { status: 'draft', checks: null });
    h.statuses.set(3, { checks: { total: 0, passed: 0, skipped: 0, failed: 0, pending: 0 } });
    await renderStrip();
    const segments = [...card('pr-1').querySelectorAll('[data-testid^="session.prStrip.segment."]')]
      .map((segment) => [
        segment.getAttribute('data-testid')!.replace('session.prStrip.segment.', ''),
        segment.getAttribute('data-grow'),
        segment.getAttribute('data-bg'),
      ]);
    expect(segments).toEqual([
      ['passed', '6', lightColors.statusDone],
      ['skipped', '1', lightColors.borderStrong],
      ['failed', '2', lightColors.statusError],
      ['pending', '1', lightColors.statusAccent],
    ]);
    expect(card('pr-1').querySelector('[data-glyph]')?.getAttribute('data-glyph')).toBe('failed');
    expect(card('pr-1').getAttribute('aria-label')).toBe(
      'o/r #1 · Title 1 · session.githubPrs.status.open · 2 plugins.prStatus.checksFailed · '
      + '1 plugins.prStatus.checksPending · 6 plugins.prStatus.checksPassed · 1 plugins.prStatus.checksSkipped',
    );
    for (const id of ['pr-2', 'pr-3']) {
      expect(card(id).querySelector('[data-testid^="session.prStrip.checks."]')).toBeNull();
      expect(card(id).querySelector('[data-glyph]')).toBeNull();
    }
    expect(card('pr-2').textContent).toContain('#2 · session.githubPrs.status.draft');
  });

  it('opens the PR page derived from the association and reports a failed open', async () => {
    h.refs = [ref(7), ref(8, { provider: 'gitlab', host: 'gitlab.example.com', owner: 'group/sub', repo: 'web', url: '' })];
    await renderStrip();
    await act(async () => { card('pr-7').click(); });
    expect(h.openURL).not.toHaveBeenCalled();
    const open = () => (node.querySelector('[data-testid="session.prDetails.open"]') as HTMLElement).click();
    expect(node.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('o/r #7');
    await act(async () => { open(); });
    expect(h.openURL).toHaveBeenCalledWith('https://github.com/o/r/pull/7');
    vi.mocked(h.openURL!).mockRejectedValueOnce(new Error('no handler'));
    await act(async () => { (node.querySelector('[role="dialog"] button:last-child') as HTMLElement).click(); });
    await act(async () => { card('pr-8').click(); });
    await act(async () => { open(); });
    expect(h.openURL).toHaveBeenLastCalledWith('https://gitlab.example.com/group/sub/web/-/merge_requests/8');
    expect(h.alert).toHaveBeenCalledWith('devices.glance.openFailed');
  });

  it('reads only checks and reviews on tap, ticks elapsed time and keeps the open link inside the associated repo', async () => {
    h.refs = [ref(43)];
    h.statuses.set(43, { commentCount: 13, unresolvedCount: 2, baseBranch: 'main',
      checks: { total: 1, pending: 1, passed: 0, skipped: 0, failed: 0 } });
    await renderStrip();
    const detailRequests = () => vi.mocked(h.invoke!).mock.calls.filter(([, channel]) => channel === 'git-context:github-read');
    expect(detailRequests()).toEqual([]);
    await act(async () => { card('pr-43').click(); });
    expect(detailRequests().map(([device, , args]) => [device, (args[0] as { args: { kind: string } }).args.kind]))
      .toEqual([['dev-1', 'checks'], ['dev-1', 'reviews']]);
    const dialog = node.querySelector('[role="dialog"]')!;
    for (const part of ['Title 43', 'b → main', 'build', '2s', '13 · ', 'sam']) expect(dialog.textContent).toContain(part);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(dialog.textContent).toContain('3s');
    const check = [...dialog.querySelectorAll('button')].find(button => button.textContent?.includes('build'))!;
    await act(async () => { check.click(); });
    expect(h.openURL).toHaveBeenCalledWith('https://github.com/o/r/actions/runs/5');
    expect(detailRequests()).toHaveLength(2);
  });

  it('stops re-querying merged PRs on later polls but keeps checking the rest', async () => {
    h.refs = [ref(1), ref(2), ref(3)];
    h.statuses.set(2, { status: 'merged' });
    await renderStrip();
    expect(statusQueries.map((queries) => queries.map((query) => query.prNumber))).toEqual([[3, 2, 1]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(statusQueries.map((queries) => queries.map((query) => query.prNumber))).toEqual([[3, 2, 1], [3, 1]]);
    expect(card('pr-2').querySelector('[data-icon]')!.getAttribute('data-icon')).toBe('merged');
  });

  it('discovers an older open PR after the first batch settles without growing the status budget', async () => {
    h.refs = Array.from({ length: 11 }, (_, index) => ref(index + 1));
    for (let number = 2; number <= 11; number++) {
      h.statuses.set(number, { status: number % 2 === 0 ? 'merged' : 'closed' });
    }
    await renderStrip();
    expect(cardIds()).not.toContain('pr-1');
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(cardIds()).toHaveLength(10);
    expect(cardIds()[0]).toBe('pr-1');
    expect(card('pr-1').querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('open');
    expect(statusQueries.map((queries) => queries.length)).toEqual([10, 6]);
  });

  it('refreshes after a successful association edit but not after opening the manager', async () => {
    h.refs = [ref(1)];
    const invoke = h.invoke!;
    h.invoke = vi.fn(async (deviceId, channel, args) => {
      if (channel !== 'git-context:pr-refs:manage') return invoke(deviceId, channel, args);
      if ((args[0] as { action: string }).action === 'remove') h.refs = [];
      return h.refs;
    });
    const listReads = () => vi.mocked(invoke).mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list').length;
    const press = async (label: string) => {
      const button = [...node.querySelectorAll('button')].find((item) => item.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button!.click(); });
    };
    await renderStrip({ manage: true });
    await press('session.githubPrs.title');
    expect(listReads()).toBe(1);
    await press('session.githubPrs.remove');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(cardIds()).toEqual([]);
    expect(listReads()).toBe(2);
    expect(statusQueries).toHaveLength(1);
  });

  it.each([
    ['blur', 'git-context:pr-refs:list'],
    ['offline', 'git-context:pr-status'],
    ['background', 'git-context:pr-status'],
  ])('does not start another provider read after %s during %s', async (stop, heldChannel) => {
    h.refs = [ref(1), ref(2, { provider: 'gitlab', host: 'gitlab.example.com' })];
    const invoke = h.invoke!;
    const pending = Promise.withResolvers<unknown>();
    const gate = vi.fn((deviceId: string, channel: string, args: unknown[]) =>
      channel === heldChannel ? pending.promise : invoke(deviceId, channel, args));
    h.invoke = gate;
    await renderStrip();
    const expectedChannels = heldChannel === 'git-context:pr-refs:list'
      ? ['git-context:pr-refs:list']
      : ['git-context:pr-refs:list', 'git-context:pr-status'];
    if (stop === 'background') {
      await act(async () => {
        h.appState.currentState = 'background';
        h.onAppStateChange?.('background');
      });
    } else {
      h.online = stop !== 'offline';
      await renderStrip({ enabled: stop !== 'blur' });
    }
    await act(async () => {
      pending.resolve(heldChannel === 'git-context:pr-refs:list' ? h.refs : []);
    });
    expect(gate.mock.calls.map(([, channel]) => channel)).toEqual(expectedChannels);
    h.online = true;
    if (stop === 'background') {
      await act(async () => {
        h.appState.currentState = 'active';
        h.onAppStateChange?.('active');
      });
    } else await renderStrip();
    expect(gate.mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list')).toHaveLength(2);
  });
});
