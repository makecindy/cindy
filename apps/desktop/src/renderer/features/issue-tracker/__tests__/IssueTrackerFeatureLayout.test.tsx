// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyIssueItem, MyIssuesResult } from '@/../shared/myIssues';

const useMyIssuesMock = vi.fn();
let contentHeaderHidden = false;

vi.mock('../hooks/useMyIssues', () => ({
  useMyIssues: () => useMyIssuesMock(),
}));
vi.mock('@/components/layout/ContentHeader', () => ({
  useIsContentHeaderHidden: () => contentHeaderHidden,
}));
vi.mock('@/features/cc-agent/useRegisterCCAgentSidebar', () => ({
  useRegisterCCAgentSidebar: () => undefined,
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && 'count' in vars ? `${key}:${String(vars.count)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));

const { IssueTrackerFeatureLayout } = await import('../IssueTrackerFeatureLayout');
const { useMyIssues: realUseMyIssues } =
  await vi.importActual<typeof import('../hooks/useMyIssues')>('../hooks/useMyIssues');

function item(over: Partial<MyIssueItem> = {}): MyIssueItem {
  return {
    number: 1061,
    url: 'https://github.com/makecindy/cindy/issues/1061',
    title: '已经加载出来的那条 issue',
    type: 'feature',
    state: 'open',
    createdAt: '2026-07-30T09:12:49Z',
    updatedAt: null,
    commentCount: null,
    sources: ['cindy-tool'],
    ...over,
  };
}

function result(items: MyIssueItem[], over: Partial<MyIssuesResult> = {}): MyIssuesResult {
  return {
    items,
    githubEnhancement: null,
    githubEnhancementFailed: false,
    degraded: null,
    truncated: false,
    ...over,
  };
}

function state(over: Record<string, unknown> = {}) {
  return {
    data: null,
    hasFreshData: true,
    loading: false,
    refreshing: false,
    error: null,
    refresh: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  useMyIssuesMock.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openExternal: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  contentHeaderHidden = false;
});

describe('IssueTrackerFeatureLayout 内容区分支', () => {
  it('keeps connect hidden when search fails for a resolved GitHub account', () => {
    const connected = result([], { githubEnhancement: { login: 'test', source: 'gh-cli' } });
    useMyIssuesMock.mockReturnValue(state({ data: connected }));
    const { rerender } = render(<IssueTrackerFeatureLayout />);
    expect(screen.queryByText('ccAgent.gitContext.pr.setup.stages.login.title')).toBeNull();
    useMyIssuesMock.mockReturnValue(
      state({ data: { ...connected, githubEnhancementFailed: true } }),
    );
    rerender(<IssueTrackerFeatureLayout />);
    expect(screen.queryByText('ccAgent.gitContext.pr.setup.stages.login.title')).toBeNull();
    useMyIssuesMock.mockReturnValue(state({ data: result([], { githubEnhancementFailed: true }) }));
    rerender(<IssueTrackerFeatureLayout />);
    expect(screen.getByText('ccAgent.gitContext.pr.setup.stages.login.title')).toBeTruthy();
  });
  it('connects GitHub without hiding existing issues and refreshes after success', async () => {
    useMyIssuesMock.mockImplementation(realUseMyIssues);
    const list = vi
      .fn()
      .mockResolvedValueOnce({ success: true, ...result([item()]) })
      .mockResolvedValue({
        success: true,
        ...result([item()], { githubEnhancement: { source: 'gh-cli', login: 'test' } }),
      });
    let connected!: () => void;
    Object.assign(window.electronAPI, {
      maker: { listMyIssues: list, getMyIssuesSnapshot: async () => null },
      gitContext: {
        onGithubConnected: (listener: () => void) => {
          connected = listener;
          return () => {};
        },
        githubSetupStatus: async () => ({ phase: 'connected' }),
        startGithubSetup: async () => {
          connected();
          return { phase: 'connected' };
        },
      },
    });
    render(<IssueTrackerFeatureLayout />);
    await screen.findByText('已经加载出来的那条 issue');
    fireEvent.click(screen.getByText('ccAgent.gitContext.pr.setup.stages.login.title'));
    fireEvent.click(await screen.findByText('ccAgent.gitContext.pr.setup.connect'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(list).toHaveBeenLastCalledWith({ force: true });
    expect(screen.getByText('已经加载出来的那条 issue')).toBeTruthy();
    expect(screen.queryByText('ccAgent.gitContext.pr.setup.stages.login.title')).toBeNull();
    fireEvent.click(screen.getByText('ccAgent.gitContext.pr.setup.done'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('刷新失败但已有数据:保留列表,错误降级成提示条', () => {
    useMyIssuesMock.mockReturnValue(state({ data: result([item()]), error: 'ECONNRESET' }));
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getByText('已经加载出来的那条 issue')).toBeTruthy();
    expect(screen.getAllByText('issueTracker.list.loadFailed').length).toBe(1);
    expect(screen.getAllByText('issueTracker.list.retry').length).toBe(1);
  });

  it('重试进行中:保留失败提示但禁用重试按钮(不清 error,避免消失又出现两次跳变)', () => {
    useMyIssuesMock.mockReturnValue(
      state({ data: result([item()]), error: 'unexpected', refreshing: true }),
    );
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getByText('issueTracker.list.loadFailed')).toBeTruthy();
    expect(screen.getByText('issueTracker.list.retry').hasAttribute('disabled')).toBe(true);
  });

  it('从未加载成功过:才用整页错误态', () => {
    useMyIssuesMock.mockReturnValue(state({ data: null, error: 'ECONNRESET' }));
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getByText('issueTracker.list.loadFailed')).toBeTruthy();
    expect(screen.queryByText('已经加载出来的那条 issue')).toBeNull();
  });

  it('首屏取数期间保留引导内容,不换成 loading 文案(engineering-conventions §7)', () => {
    useMyIssuesMock.mockReturnValue(state({ loading: true, data: null, hasFreshData: false }));
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getByRole('button', { name: 'issueTracker.mine.startIssueChat' })).toBeTruthy();
    expect(screen.queryByText('issueTracker.mine.emptyTitle')).toBeNull();
    expect(screen.queryByText('issueTracker.mine.emptyTitleUnverified')).toBeNull();
    expect(screen.queryByText('issueTracker.detail.loading')).toBeNull();
  });

  it('落盘快照顶上来时同样不下结论 —— 快照的空列表不算查证过', () => {
    useMyIssuesMock.mockReturnValue(state({ data: result([]), hasFreshData: false }));
    render(<IssueTrackerFeatureLayout />);

    expect(screen.queryByText('issueTracker.mine.emptyTitle')).toBeNull();
    expect(screen.queryByText('issueTracker.mine.emptyTitleUnverified')).toBeNull();
  });

  it('首屏取数完成后引导原子切成列表 —— 中间不经过第三种形态', () => {
    useMyIssuesMock.mockReturnValue(state({ loading: true, data: null, hasFreshData: false }));
    const view = render(<IssueTrackerFeatureLayout />);
    expect(screen.getByRole('button', { name: 'issueTracker.mine.startIssueChat' })).toBeTruthy();

    useMyIssuesMock.mockReturnValue(state({ loading: false, data: result([item()]) }));
    view.rerender(<IssueTrackerFeatureLayout />);
    expect(screen.getByText('已经加载出来的那条 issue')).toBeTruthy();
  });

  it('有快照时首屏直接出列表 —— 常见路径上不存在等待态', () => {
    useMyIssuesMock.mockReturnValue(
      state({ loading: true, data: result([item()]), hasFreshData: false }),
    );
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getByText('已经加载出来的那条 issue')).toBeTruthy();
    expect(screen.queryByText('issueTracker.mine.platformUnavailableHint')).toBeNull();
  });

  it('空列表:三路都真查过且成功才敢说「还没有提交过」', () => {
    useMyIssuesMock.mockReturnValue(
      state({
        data: result([], { githubEnhancement: { login: 'octocat', source: 'ghost' } }),
      }),
    );
    render(<IssueTrackerFeatureLayout />);
    expect(screen.getByText('issueTracker.mine.emptyTitle')).toBeTruthy();
  });

  it('空列表但没配增强:改说「暂时查不到」', () => {
    useMyIssuesMock.mockReturnValue(state({ data: result([], { githubEnhancement: null }) }));
    render(<IssueTrackerFeatureLayout />);
    expect(screen.getByText('issueTracker.mine.emptyTitleUnverified')).toBeTruthy();
    expect(screen.queryByText('issueTracker.mine.emptyTitle')).toBeNull();
  });

  it('空列表 + 任一路没查成:改说「暂时查不到」,不断言用户从未提交', () => {
    for (const over of [
      { degraded: 'platform-unavailable' as const },
      { degraded: 'fetch-failed' as const },
      { githubEnhancementFailed: true },
    ]) {
      useMyIssuesMock.mockReturnValue(state({ data: result([], over) }));
      const view = render(<IssueTrackerFeatureLayout />);
      expect(screen.getByText('issueTracker.mine.emptyTitleUnverified')).toBeTruthy();
      expect(screen.queryByText('issueTracker.mine.emptyTitle')).toBeNull();
      view.unmount();
    }
  });

  it('一条都没有:显示空态引导,不显示常驻说明条(避免与引导里的说明重复)', () => {
    useMyIssuesMock.mockReturnValue(
      state({
        data: result([], { githubEnhancement: { login: 'octocat', source: 'ghost' } }),
      }),
    );
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getByText('issueTracker.mine.emptyTitle')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'issueTracker.mine.startIssueChat' }).length).toBe(
      1,
    );
  });

  it('有数据:顶部常驻说明条在场', () => {
    useMyIssuesMock.mockReturnValue(state({ data: result([item()]) }));
    render(<IssueTrackerFeatureLayout />);

    expect(screen.getAllByRole('button', { name: 'issueTracker.mine.startIssueChat' }).length).toBe(
      1,
    );
    expect(screen.queryByText('issueTracker.mine.emptyTitle')).toBeNull();
  });

  it('仅在 ContentHeader 隐藏时渲染拖拽条，且顶栏操作区位于拖拽条之上并标记 no-drag', () => {
    useMyIssuesMock.mockReturnValue(state({ data: result([item()]) }));
    const getAppRegion = (element: Element) => {
      const style = (element as HTMLElement).style as CSSStyleDeclaration & { WebkitAppRegion?: string };
      return (style.WebkitAppRegion ?? '').trim();
    };
    const collectDragRegions = (root: HTMLElement) =>
      Array.from(root.querySelectorAll('*')).filter(
        (element): element is HTMLElement => getAppRegion(element) === 'drag',
      );

    contentHeaderHidden = false;
    const visibleView = render(<IssueTrackerFeatureLayout />);
    expect(collectDragRegions(visibleView.container)).toEqual([]);
    visibleView.unmount();

    contentHeaderHidden = true;
    const hiddenView = render(<IssueTrackerFeatureLayout />);
    const dragRegions = collectDragRegions(hiddenView.container);
    expect(dragRegions).toHaveLength(1);
    const dragStrip = dragRegions[0];
    expect(dragStrip.className).toContain('z-raised');

    const refreshButton = screen.getByRole('button', { name: 'issueTracker.mine.refresh' });
    let boundary: HTMLElement | null = refreshButton;
    while (
      boundary &&
      !(
        getAppRegion(boundary) === 'no-drag' &&
        boundary.className.includes('relative') &&
        boundary.className.includes('z-page-float')
      )
    ) {
      boundary = boundary.parentElement;
    }
    expect(boundary).not.toBeNull();
    expect(Boolean(dragStrip.compareDocumentPosition(boundary!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });
});
