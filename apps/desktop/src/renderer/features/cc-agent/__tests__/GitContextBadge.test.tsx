// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prCheckRerunFixture } from '@cindy/maker-shared/fixtures';

import { Tooltip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { copyTextToClipboard } from '../../../../main/textClipboard';
import { prStatusKey, type PrStatusResult, type SessionPrRef, type SessionPrRefAction } from '@cindy/maker-shared';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionGitContext } from '@/hooks/useSessionGitContext';

const { gitContextMock } = vi.hoisted(() => ({
  gitContextMock: vi.fn<() => SessionGitContext>(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}));
vi.mock('@/hooks/useSessionGitContext', () => ({
  useSessionGitContext: gitContextMock,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'test' }) }));

import { GitContextBadge } from '../GitContextBadge';
import { SessionPrManager } from '../SessionPrManager';

const managerMocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  confirmedStatuses: new Map<string, PrStatusResult>(),
  sharedRefs: [] as SessionPrRef[],
  sortables: [] as { element: HTMLElement; options: Record<string, unknown> }[],
}));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({ invalidateRemotePrRefs: managerMocks.invalidate }),
  usePrRefsForSession: () => managerMocks.sharedRefs,
  usePrStatuses: () => ({ successfulStatuses: managerMocks.confirmedStatuses }),
}));
vi.mock('sortablejs', () => ({
  default: {
    create: (element: HTMLElement, options: Record<string, unknown>) => {
      managerMocks.sortables.push({ element, options });
      return {
        option: (key: string, value: unknown) => {
          options[key] = value;
        },
        destroy: () => {},
      };
    },
  },
}));

const dialogueSession = {
  id: 'session-1',
  workspaceKind: 'dialogue',
  workingDir: '/Users/me/Cindy/dialogues/abc',
  remoteHostId: null,
} as Session;

afterEach(() => {
  cleanup();
  gitContextMock.mockReset();
  vi.useRealTimers();
});

describe('GitContextBadge', () => {
  it('对话目录不是 git 仓库时,仍显示消息里的 PR 徽标', () => {
    gitContextMock.mockReturnValue({
      head: null,
      branchSource: null,
      prRefs: [
        {
          id: 'ref-1',
          sessionId: 'session-1',
          owner: 'octo',
          repo: 'repo',
          prNumber: 7,
          url: 'https://github.com/octo/repo/pull/7',
          firstSeenAt: 1,
          lastSeenAt: 2,
        },
      ],
      prStatuses: new Map(),
    });

    render(
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );

    expect(screen.getByRole('button', { name: /pr.summaryAria/ }).textContent).toContain('#7');
    expect(screen.queryByLabelText(/ccAgent\.gitContext\.branchAria/)).toBeNull();
  });

  it('共享访客没有管理入口，同账号远程可从悬停面板进入，两者保留PR查看', () => {
    const { context, rerender } = renderHeader();
    for (const deviceLinkDeviceId of [
      sharedTaskHostPeer('shared-task', 'host-device'),
      'host-device',
    ]) {
      gitContextMock.mockReturnValue(context);
      rerender(
        <Tooltip.Provider>
          <GitContextBadge session={{ ...dialogueSession, deviceLinkDeviceId }} />
        </Tooltip.Provider>,
      );
      const triggers = screen.getAllByRole('button', { name: /pr.summaryAria/ });
      expect(triggers).toHaveLength(2);
      pointer(triggers[0], 'over');
      advance(300);
      expect(
        Boolean(screen.queryByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' })),
      ).toBe(deviceLinkDeviceId === 'host-device');
      pointer(triggers[0], 'out');
      advance(300);
    }
  });

  it('悬停面板进入管理后收起面板，管理打开期间悬停不再弹出', async () => {
    const {
      triggers: [trigger],
    } = renderHeader();
    pointer(trigger, 'over');
    advance(300);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' }));
    });
    expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-label'))).toEqual([
      'ccAgent.gitContext.pr.manage.title',
    ]);
    pointer(trigger, 'out');
    pointer(trigger, 'over');
    advance(300);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('管理面板不随被移除的PR卸载，打开期间悬停其它PR也不叠出汇总', async () => {
    const { context, rerender, triggers } = renderHeader();
    pointer(triggers[0], 'over');
    advance(300);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' }));
    });
    const manager = () =>
      screen.queryByRole('dialog', { name: 'ccAgent.gitContext.pr.manage.title' });
    expect(manager()).toBeTruthy();
    pointer(triggers[1], 'over');
    advance(300);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    gitContextMock.mockReturnValue({ ...context, prRefs: [] });
    rerender(
      <Tooltip.Provider>
        <input aria-label="composer" />
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );
    expect(screen.queryAllByRole('button', { name: /pr.summaryAria/ })).toHaveLength(0);
    expect(manager()).toBeTruthy();
  });

  it('键盘可从PR徽标Tab进入链接，预览不因焦点移入而关闭，Shift+Tab返回', async () => {
    const {
      triggers: [trigger],
    } = renderHeader();
    vi.spyOn(trigger, 'matches').mockImplementation((selector) => selector === ':focus-visible');
    fireEvent.focus(trigger);
    const gear = screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' });
    const link = screen.getByRole('link');
    fireEvent.keyDown(trigger, { key: 'Tab' });
    expect(document.activeElement).toBe(link);
    fireEvent.blur(trigger, { relatedTarget: link });
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(link, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(trigger);
    gear.focus();
    await act(async () => {
      fireEvent.click(gear);
    });
    expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-label'))).toEqual([
      'ccAgent.gitContext.pr.manage.title',
    ]);
  });

  it.each([
    { provider: 'github', fails: false },
    { provider: 'gitlab', fails: false },
    { provider: 'github', fails: true },
  ])('copies $provider links locally (write fails: $fails)', async ({ provider, fails }) => {
    const { context, rerender } = renderHeader();
    const ref = provider === 'gitlab'
      ? { ...context.prRefs[0], provider: 'gitlab' as const, host: 'git.example.com', owner: 'group/sub' }
      : context.prRefs[0];
    const url = provider === 'gitlab'
      ? 'https://git.example.com/group/sub/repo/-/merge_requests/7'
      : 'https://github.com/octo/repo/pull/7';
    let clipboardText = 'previous clipboard';
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn(async (text: string) => {
      if (fails) throw new Error('clipboard unavailable');
      clipboardText = text;
    });
    const nativeWrite = vi.fn();
    const copyIssuedText = (params: { text: string }) => copyTextToClipboard(
      {} as Parameters<typeof copyTextToClipboard>[0], params, {
        assertTrustedSender: () => {}, assertFocusedSender: () => {},
        write: nativeWrite, read: () => clipboardText,
      },
    );
    Object.assign(window.electronAPI, { copyTextToClipboard: copyIssuedText });
    await act(async () => {
      await expect(copyIssuedText({ text: url })).rejects.toThrow('PERMISSION_DENIED');
    });
    const success = vi.spyOn(toast, 'success');
    const error = vi.spyOn(toast, 'error');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      gitContextMock.mockReturnValue({ ...context, prRefs: [ref], prStatuses: new Map() });
      rerender(<Tooltip.Provider><GitContextBadge session={dialogueSession} /></Tooltip.Provider>);
      fireEvent.click(screen.getByRole('button', { name: /summaryAria/ }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'sharing.copyLink' }));
      });
      expect(clipboardText).toBe(fails ? 'previous clipboard' : url);
      expect(nativeWrite).not.toHaveBeenCalled();
      if (fails) {
        expect(error).toHaveBeenCalledWith('ccAgent.sidebar.deepLink.copyFailed');
        expect(success).not.toHaveBeenCalled();
      } else {
        expect(success).toHaveBeenCalledWith('ccAgent.sidebar.deepLink.copied');
        expect(error).not.toHaveBeenCalled();
      }
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      success.mockRestore();
      error.mockRestore();
    }
  });

  it('Windows 忽略缩放舍入误差，按徽标区实际余宽收起和恢复 PR', () => {
    const observers = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      readonly measure: () => void;
      constructor(measure: () => void) { this.measure = measure; }
      observe(element: Element) {
        if (element.querySelector('[data-pr-chip]')) observers.add(this.measure);
      }
      unobserve() {}
      disconnect() { observers.delete(this.measure); }
    });
    let end = 300;
    let secondWidth = 98;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute('data-pr-chip')) {
          return this.textContent?.includes('#7')
            ? new DOMRect(100, 0, 80, 28)
            : new DOMRect(184, 0, secondWidth, 28);
        }
        return new DOMRect(100, 0, end - 100, 28);
      },
    );
    try {
      const { triggers } = renderHeader(2, 'win32');
      const visible = () => screen.getAllByRole('button', { name: /pr.summaryAria/ });
      const resize = () => act(() => observers.forEach((measure) => measure()));
      expect(visible()).toEqual(triggers);
      fireEvent.click(triggers[1]);
      expect(screen.getByRole('dialog')).toBeTruthy();
      end = 281.5;
      resize();
      expect(visible()).toEqual([triggers[0]]);
      expect(screen.queryByRole('dialog')).toBeNull();
      end = 281.99998;
      resize();
      expect(visible()).toEqual(triggers);
      secondWidth = 112;
      resize();
      expect(visible()).toEqual([triggers[0]]);
      end = 179.99998;
      resize();
      expect(visible()).toEqual([triggers[0]]);
      fireEvent.click(triggers[0]);
      expect(screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' })).toBeTruthy();
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('Linux 同样按徽标区余宽收起溢出 PR，避免与窗口按钮重叠', () => {
    const observers = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      readonly measure: () => void;
      constructor(measure: () => void) { this.measure = measure; }
      observe(element: Element) {
        if (element.querySelector('[data-pr-chip]')) observers.add(this.measure);
      }
      unobserve() {}
      disconnect() { observers.delete(this.measure); }
    });
    let end = 300;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute('data-pr-chip')) {
          return this.textContent?.includes('#7')
            ? new DOMRect(100, 0, 80, 28)
            : new DOMRect(184, 0, 98, 28);
        }
        return new DOMRect(100, 0, end - 100, 28);
      },
    );
    try {
      const { triggers } = renderHeader(2, 'linux');
      const visible = () => screen.getAllByRole('button', { name: /pr.summaryAria/ });
      const resize = () => act(() => observers.forEach((measure) => measure()));
      expect(visible()).toEqual(triggers);
      end = 281.5;
      resize();
      expect(visible()).toEqual([triggers[0]]);
      end = 282;
      resize();
      expect(visible()).toEqual(triggers);
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  function renderHeader(unresolvedCount = 2, platform = 'darwin') {
    vi.useFakeTimers();
    const openExternal = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform,
        openExternal,
        gitContext: {
          githubSetupStatus: vi.fn().mockResolvedValue({ phase: 'idle' }),
          managePrRefs: vi.fn().mockResolvedValue([]),
          getPrStatuses: vi.fn().mockResolvedValue([]),
        },
      },
    });
    const refs = [7, 8].map((prNumber) => ({
      id: `ref-${prNumber}`,
      sessionId: dialogueSession.id,
      owner: 'octo',
      repo: 'repo',
      prNumber,
      url: `https://github.com/octo/repo/pull/${prNumber}`,
      firstSeenAt: 1,
      lastSeenAt: 2,
    }));
    const context: SessionGitContext = {
      head: null,
      branchSource: null,
      prRefs: refs,
      prStatuses: new Map(
        refs.map((ref) => [
          `github:github.com/octo/repo#${ref.prNumber}`,
          {
            ...ref,
            ok: true as const,
            status: 'open' as const,
            title: ref.prNumber === 7 ? 'A real PR title' : '',
            htmlUrl: ref.url,
            branch: 'fix',
            unresolvedCount,
            checks: { total: 7, failed: 2, passed: 4, pending: 1, skipped: 0 },
          },
        ]),
      ),
    };
    gitContextMock.mockReturnValue(context);
    const view = render(
      <Tooltip.Provider>
        <input aria-label="composer" />
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );
    const triggers = screen.getAllByRole('button', { name: /pr.summaryAria/ });
    const composer = screen.getByRole('textbox');
    composer.focus();
    return { ...view, triggers, composer, openExternal, context };
  }
  it('停留后才读取 CI 与审核，面板展示排序、评论与同仓链接', async () => {
    const { context, triggers, openExternal } = renderHeader();
    const status = context.prStatuses.get('github:github.com/octo/repo#7');
    if (!status?.ok) throw new Error('missing fixture');
    Object.assign(status, { commentCount: 13, headSha: 'details-head' });
    const read = vi.fn(async (_method: string, args: { kind: string }) => ({
      ok: true, head_sha: 'details-head', has_more: false,
      items: args.kind === 'checks' ? [
        { name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/octo/repo/actions/runs/4' },
      ] : [{ author: { login: 'alex' }, state: 'APPROVED' }],
    }));
    Object.assign(window.electronAPI.gitContext, { readGithub: read });
    pointer(triggers[0], 'over');
    advance(300);
    expect(read).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(read.mock.calls.map(([method, args]) => [method, args.kind])).toEqual([
      ['get_pr_details', 'checks'], ['get_pr_details', 'reviews'],
    ]);
    const dialog = screen.getByRole('dialog');
    expect([...dialog.querySelectorAll('[data-check-state]')].map(el => el.getAttribute('data-check-state'))).toEqual(['failed', 'passed']);
    expect(dialog.textContent).toContain('ccAgent.gitContext.pr.checksTotal {"count":7}');
    expect(dialog.textContent).toContain('2 ccAgent.gitContext.pr.notPassed');
    expect(dialog.querySelector('[data-pr-comments]')?.textContent).toContain('13 · ');
    expect(dialog.querySelector('[data-reviewer-verdict]')?.textContent).toBe('alex');
    fireEvent.click(screen.getByRole('link', { name: /lint/ }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/octo/repo/actions/runs/4');
  });

  it('shows distinct GitHub check outcomes and preserves the original run links', async () => {
    const { context, triggers, openExternal } = renderHeader();
    const status = context.prStatuses.get('github:github.com/octo/repo#7');
    if (!status?.ok) throw new Error('missing fixture');
    Object.assign(status, { checks: { total: 3, failed: 3, passed: 0, pending: 0, skipped: 0 } });
    const url = 'https://github.com/octo/repo/actions/runs/50810711148/job/156808813160';
    Object.assign(window.electronAPI.gitContext, {
      readGithub: async (_method: string, args: { kind: string }) => ({
        ok: true, has_more: false,
        items: args.kind === 'checks' ? [
          { name: 'Host', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: url },
          { name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' },
          { name: 'unit', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
        ] : [],
      }),
    });
    pointer(triggers[0], 'over');
    advance(300);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('3 ccAgent.gitContext.pr.notPassed');
    for (const state of ['cancelled', 'timedOut', 'failed']) {
      expect(dialog.querySelector('[data-check-state="' + state + '"]')?.textContent).toContain('ccAgent.gitContext.pr.' + state);
    }
    fireEvent.click(screen.getByRole('link', { name: /Host/ }));
    expect(openExternal).toHaveBeenCalledWith(url);
  });

  it.each([[101, 100], [1, 1]] as const)('counts effective checks after a same-head rerun with %i raw rows', async (total, effective) => {
    const { context, triggers } = renderHeader();
    const status = context.prStatuses.get('github:github.com/octo/repo#7');
    if (!status?.ok) throw new Error('missing fixture');
    const { headSha, page } = prCheckRerunFixture(total);
    Object.assign(status, { headSha, checks: { total, failed: 1, passed: total - 1, pending: 0, skipped: 0 } });
    Object.assign(window.electronAPI.gitContext, {
      readGithub: async (_method: string, args: Parameters<typeof page>[0]) => page(args),
    });
    pointer(triggers[0], 'over');
    advance(300);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('[data-check-state="passed"]')).toHaveLength(effective);
    expect(dialog.textContent).toContain('ccAgent.gitContext.pr.checksTotal {"count":' + effective + '}');
    expect(dialog.textContent).not.toContain('ccAgent.gitContext.pr.notPassed');
  });

  it('keeps the aggregate count without inventing failures when checks are inaccessible', async () => {
    const { triggers } = renderHeader();
    const readGithub = vi.fn().mockRejectedValue(new Error('GITHUB_READ_FORBIDDEN'));
    Object.assign(window.electronAPI.gitContext, { readGithub });
    pointer(triggers[0], 'over');
    advance(300);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const dialog = screen.getByRole('dialog');
    expect(readGithub).toHaveBeenCalledWith('get_pr_details', expect.objectContaining({ kind: 'checks' }));
    expect(dialog.textContent).toContain('2ccAgent.gitContext.pr.notPassed');
    expect(dialog.querySelector('[data-check-state]')).toBeNull();
  });

  function pointer(element: Element, type: 'over' | 'out' | 'down', pointerType = 'mouse') {
    fireEvent(
      element,
      Object.assign(new MouseEvent(`pointer${type}`, { bubbles: true }), { pointerType }),
    );
  }
  function advance(ms: number) {
    act(() => vi.advanceTimersByTime(ms));
  }

  it('首次hover延迟打开，不抢焦点；跨间隙重入取消关闭，离开300ms关闭', () => {
    const {
      triggers: [trigger],
      composer,
    } = renderHeader();
    pointer(trigger, 'over');
    advance(299);
    expect(screen.queryByRole('dialog')).toBeNull();
    advance(1);
    const panel = screen.getByRole('dialog');
    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('link').textContent).toContain('octo/repo #7');
    pointer(trigger, 'out');
    advance(299);
    pointer(panel, 'over');
    advance(300);
    expect(screen.getByRole('dialog')).toBe(panel);
    pointer(panel, 'out');
    advance(299);
    expect(screen.getByRole('dialog')).toBe(panel);
    advance(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(composer);
    pointer(trigger, 'over');
    advance(100);
    pointer(trigger, 'out');
    advance(500);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('已有面板时相邻PR立即切换，Escape关闭；任务切换清理计时器', () => {
    const {
      triggers: [a, b],
      rerender,
    } = renderHeader();
    pointer(a, 'over');
    advance(300);
    pointer(a, 'out');
    pointer(b, 'over');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const link = screen.getByRole('link');
    expect(link.firstElementChild?.textContent).toBe('octo/repo #8 · ccAgent.gitContext.pr.status.open');
    expect(link.querySelector('[data-pr-branch]')?.textContent).toBe('fix');
    fireEvent.keyDown(b, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    pointer(b, 'out');
    pointer(a, 'over');
    rerender(
      <Tooltip.Provider>
        <GitContextBadge session={{ ...dialogueSession, id: 'other' }} />
      </Tooltip.Provider>,
    );
    advance(500);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('点击PR、评论或检查区域固定浮窗，固定后再点标识或点浮窗内链接打开PR', () => {
    const {
      triggers: [trigger],
      openExternal,
    } = renderHeader();
    for (const target of [
      trigger,
      trigger.querySelector('.lucide-message-square')!,
      trigger.querySelector('.lucide-circle-x')!,
    ]) {
      pointer(trigger, 'over');
      advance(300);
      fireEvent.click(target);
      pointer(trigger, 'out');
      advance(500);
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(openExternal).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('link'));
      expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://github.com/octo/repo/pull/7');
      openExternal.mockClear();
      fireEvent.click(trigger);
      expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://github.com/octo/repo/pull/7');
      expect(screen.queryByRole('dialog')).toBeNull();
      openExternal.mockClear();
    }
  });

  it('点击立即打开，Escape关闭；切换PR后不残留固定状态', () => {
    const {
      triggers: [a, b],
      openExternal,
    } = renderHeader();
    fireEvent.click(a);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(a, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(a);
    pointer(b, 'over');
    expect(screen.getByRole('link').textContent).toContain('#8');
    pointer(b, 'out');
    pointer(a, 'over');
    pointer(a, 'out');
    advance(300);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('focus-visible显示只读面板且失焦/Escape关闭，鼠标及触屏焦点不打开', () => {
    const {
      triggers: [trigger],
    } = renderHeader();
    const matches = vi
      .spyOn(trigger, 'matches')
      .mockImplementation((selector) => selector === ':focus-visible');
    fireEvent.focus(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.blur(trigger);
    fireEvent.focus(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.blur(trigger);
    expect(screen.queryByRole('dialog')).toBeNull();
    pointer(trigger, 'down');
    fireEvent.focus(trigger);
    advance(500);
    expect(screen.queryByRole('dialog')).toBeNull();
    matches.mockRestore();
  });

  it('触屏和笔首次点击只打开浮窗，再点标识打开PR', () => {
    const {
      triggers: [trigger],
      openExternal,
    } = renderHeader();
    for (const type of ['touch', 'pen']) {
      pointer(trigger, 'over', type);
      pointer(trigger, 'down', type);
      fireEvent.focus(trigger);
      advance(500);
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(trigger);
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(openExternal).not.toHaveBeenCalled();
      fireEvent.click(trigger);
      expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://github.com/octo/repo/pull/7');
      expect(screen.queryByRole('dialog')).toBeNull();
      openExternal.mockClear();
      fireEvent.blur(trigger);
      pointer(trigger, 'out', type);
    }
  });

  it('尚无状态显示中性提示，真正获取失败仍显示失败提示', () => {
    const { context, rerender } = renderHeader();
    const header = (
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>
    );
    gitContextMock.mockReturnValue({ ...context, prStatuses: new Map() });
    rerender(header);
    pointer(screen.getAllByRole('button', { name: /pr.summaryAria/ })[0], 'over');
    advance(300);
    expect(screen.getByText('ccAgent.gitContext.pr.statusNotFetched')).toBeTruthy();
    expect(screen.queryByText('ccAgent.gitContext.pr.statusUnknown')).toBeNull();
    gitContextMock.mockReturnValue({
      ...context,
      prStatuses: new Map([
        [
          'github:github.com/octo/repo#7',
          {
            ok: false,
            owner: 'octo',
            repo: 'repo',
            prNumber: 7,
            reason: 'fetch-failed',
          },
        ],
      ]),
    });
    rerender(
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );
    expect(screen.getByText('ccAgent.gitContext.pr.statusUnknown')).toBeTruthy();
    expect(screen.queryByText('ccAgent.gitContext.pr.statusNotFetched')).toBeNull();
  });

  it.each(['glab-missing', 'glab-not-logged-in'] as const)(
    'shows host-specific MR guidance for %s and opens the MR from its summary',
    (reason) => {
      const { context, rerender, openExternal } = renderHeader();
      const ref = {
        ...context.prRefs[0],
        provider: 'gitlab' as const,
        host: 'git.example.com',
        owner: 'group/sub',
      };
      gitContextMock.mockReturnValue({
        ...context,
        prRefs: [ref],
        prStatuses: new Map([
          ['gitlab:git.example.com/group/sub/repo#7', { ...ref, ok: false as const, reason }],
        ]),
      });
      rerender(
        <Tooltip.Provider>
          <GitContextBadge session={dialogueSession} />
        </Tooltip.Provider>,
      );
      const trigger = screen.getByRole('button', { name: /gitlab.summaryAria/ });
      pointer(trigger, 'over');
      advance(300);
      expect(
        screen.getByText(
          new RegExp(reason === 'glab-missing' ? 'gitlab.missing' : 'gitlab.notLoggedIn'),
        ).textContent,
      ).toContain('git.example.com');
      expect(screen.queryByRole('button', { name: /guidance/ })).toBeNull();
      fireEvent.click(trigger);
      expect(openExternal).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('link'));
      expect(openExternal).toHaveBeenLastCalledWith(
        'https://git.example.com/group/sub/repo/-/merge_requests/7',
      );
      for (const origin of [
        { source: 'review' },
        { deviceLinkDeviceId: 'remote' },
        { remoteHostId: 'ssh' },
      ]) {
        rerender(
          <Tooltip.Provider>
            <GitContextBadge
              session={{ ...dialogueSession, ...origin, id: JSON.stringify(origin) } as Session}
            />
          </Tooltip.Provider>,
        );
        pointer(screen.getByRole('button', { name: /gitlab.summaryAria/ }), 'over');
        advance(300);
        expect(screen.queryByText(/gitlab\.(missing|notLoggedIn)/)).toBeNull();
        expect(
          screen.getByText('ccAgent.gitContext.pr.statusUnknown {"host":"git.example.com"}'),
        ).toBeTruthy();
      }
    },
  );

  it.each(['gh-missing', 'gh-not-logged-in'] as const)(
    '面板保留仓库、状态和安装登录提示：%s',
    async (reason) => {
      const { context, rerender } = renderHeader();
      gitContextMock.mockReturnValue({
        ...context,
        prStatuses: new Map([
          [
            'github:github.com/octo/repo#7',
            { ok: false, owner: 'octo', repo: 'repo', prNumber: 7, reason },
          ],
        ]),
      });
      rerender(
        <Tooltip.Provider>
          <GitContextBadge session={dialogueSession} />
        </Tooltip.Provider>,
      );
      const trigger = screen.getByRole('button', {
        name: /pr.summaryAria.*7/,
      });
      fireEvent.click(trigger);
      expect(screen.getByRole('link').textContent).toContain('octo/repo #7');
      expect(
        screen.getByText(
          reason === 'gh-missing'
            ? 'ccAgent.gitContext.pr.ghMissing'
            : 'ccAgent.gitContext.pr.ghNotLoggedIn',
        ),
      ).toBeTruthy();
      expect(screen.queryByText('ccAgent.gitContext.pr.unresolvedLabel')).toBeNull();
      expect(screen.queryByText('ccAgent.gitContext.pr.checks')).toBeNull();
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', {
            name: reason === 'gh-missing' ? /guidance.install.hint/ : /guidance.login.hint/,
          }),
        );
      });
      expect(screen.getByRole('dialog').textContent).toContain(
        reason === 'gh-missing' ? 'setup.stages.install' : 'setup.stages.login',
      );
    },
  );

  it('评论仅在大于零时显示，零评论且检查不可用时只保留面板头部', () => {
    const { context, rerender, triggers } = renderHeader(100);
    expect(triggers[0].querySelector('[aria-label*="pr.unresolved"]')?.textContent).toBe('99+');
    expect(
      triggers[0].querySelector('[aria-label*="pr.unresolved"]')?.getAttribute('aria-label'),
    ).toBe('ccAgent.gitContext.pr.unresolved {"count":100}');
    pointer(triggers[0], 'over');
    advance(300);
    expect(
      screen.getByText('ccAgent.gitContext.pr.unresolvedLabel').nextElementSibling?.textContent,
    ).toBe('100');

    const status = context.prStatuses.get('github:github.com/octo/repo#7')!;
    for (const checks of [status.ok ? status.checks : null, null]) {
      gitContextMock.mockReturnValue({
        ...context,
        prStatuses: new Map([
          ['github:github.com/octo/repo#7', { ...status, unresolvedCount: 0, checks }],
        ]),
      });
      rerender(
        <Tooltip.Provider>
          <input aria-label="composer" />
          <GitContextBadge session={dialogueSession} />
        </Tooltip.Provider>,
      );
      expect(screen.queryByText('ccAgent.gitContext.pr.unresolvedLabel')).toBeNull();
      if (checks !== null) {
        expect(screen.getByText('ccAgent.gitContext.pr.checks')).toBeTruthy();
      } else {
        expect(Array.from(screen.getByRole('dialog').children)).toEqual([
          screen.getByRole('link').parentElement,
        ]);
      }
    }
  });

  it.each([
    ['open', true, 'var(--warning-fg)', true],
    ['draft', true, 'var(--text-tertiary)', true],
    ['open', false, 'var(--diff-add-fg)', false],
    ['open', null, 'var(--diff-add-fg)', false],
    ['merged', true, 'var(--focus-ring)', false],
    ['closed', true, 'var(--error-fg)', false],
  ] as const)(
    'shows conflicts for %s/%s without replacing its state icon',
    (kind, conflicts, color, shown) => {
      const { context, rerender } = renderHeader(0);
      const status = context.prStatuses.get('github:github.com/octo/repo#7')!;
      gitContextMock.mockReturnValue({
        ...context,
        prStatuses: new Map([
          ['github:github.com/octo/repo#7', { ...status, status: kind, conflicts, checks: null }],
        ]),
      });
      rerender(
        <Tooltip.Provider>
          <GitContextBadge session={dialogueSession} />
        </Tooltip.Provider>,
      );
      const trigger = screen.getAllByRole('button', { name: /pr.summaryAria/ })[0];
      expect(trigger.querySelector('svg')?.style.color).toBe(color);
      expect(trigger.getAttribute('aria-label')?.includes('pr.conflicts')).toBe(shown);
      pointer(trigger, 'over');
      advance(300);
      expect(Boolean(screen.queryByText('ccAgent.gitContext.pr.merge'))).toBe(shown);
      expect(Boolean(screen.queryByText('ccAgent.gitContext.pr.conflicts'))).toBe(shown);
    },
  );

  it.each([
    [{ total: 3, passed: 3, skipped: 0, failed: 0, pending: 0 }, 'check'],
    [{ total: 3, passed: 2, skipped: 0, failed: 1, pending: 0 }, 'circle-x'],
    [null, 'circle-help'],
  ] as const)('已合并 PR 的徽标不显示检查状态：%j', (checks, icon) => {
    const { context, rerender } = renderHeader();
    const status = context.prStatuses.get('github:github.com/octo/repo#7')!;
    gitContextMock.mockReturnValue({
      ...context,
      prStatuses: new Map([
        ['github:github.com/octo/repo#7', { ...status, status: 'merged', checks }],
      ]),
    });
    rerender(
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );
    const trigger = screen.getAllByRole('button', { name: /pr.summaryAria/ })[0];
    expect(trigger.querySelector('.lucide-git-merge')).toBeTruthy();
    expect(trigger.querySelector(`.lucide-${icon}`)).toBeNull();
    pointer(trigger, 'over');
    advance(300);
    expect(Boolean(screen.queryByText('ccAgent.gitContext.pr.checks'))).toBe(checks !== null);
  });

  it.each([
    [{ total: 25, passed: 23, skipped: 2, failed: 0, pending: 0 }, 'check'],
    [{ total: 2, passed: 0, skipped: 2, failed: 0, pending: 0 }, 'check'],
    [{ total: 0, passed: 0, skipped: 0, failed: 0, pending: 0 }, 'circle-minus'],
    [null, 'circle-help'],
  ] as const)('检查汇总保留成功、无检查和未知区别：%j', (checks, icon) => {
    const { context, rerender } = renderHeader();
    const status = context.prStatuses.get('github:github.com/octo/repo#7')!;
    gitContextMock.mockReturnValue({
      ...context,
      prStatuses: new Map([['github:github.com/octo/repo#7', { ...status, checks }]]),
    });
    rerender(
      <Tooltip.Provider>
        <GitContextBadge session={dialogueSession} />
      </Tooltip.Provider>,
    );
    const trigger = screen.getAllByRole('button', { name: /pr.summaryAria/ })[0];
    expect(trigger.querySelector(`.lucide-${icon}`)).toBeTruthy();
    expect(trigger.querySelector(`.lucide-${icon}`)?.parentElement?.textContent).toBe('');
    pointer(trigger, 'over');
    advance(300);
    expect(Boolean(screen.queryByText('ccAgent.gitContext.pr.checks'))).toBe(checks !== null);
    for (const [label, count] of [
      ['failed', checks?.failed ?? 0],
      ['pending', checks?.pending ?? 0],
      ['passed', checks?.passed ?? 0],
      ['skippedLabel', checks?.skipped ?? 0],
    ] as const) {
      const category = screen.queryByText(`ccAgent.gitContext.pr.${label}`);
      if (count > 0) expect(category?.previousElementSibling?.textContent).toBe(String(count));
      else expect(category).toBeNull();
    }
  });
});

function dropManagerRow(id: string, oldIndex: number, newIndex: number) {
  const list = managerMocks.sortables.find(({ element }) =>
    element.querySelector(`[data-sortable-id="${id}"]`),
  )!;
  return act(async () => {
    const item = list.element.children[oldIndex]!;
    const siblings = [...list.element.children].filter((child) => child !== item);
    list.element.insertBefore(item, siblings[newIndex] ?? null);
    (list.options.onEnd as (event: unknown) => void)({ item, from: list.element, oldIndex, newIndex });
  });
}

describe('SessionPrManager', () => {
  function fixture(deviceId?: string, activeCount = 4, readOnly = false) {
    managerMocks.sortables.length = 0;
    managerMocks.invalidate.mockClear();
    managerMocks.confirmedStatuses.clear();
    managerMocks.sharedRefs = [];
    let refs: SessionPrRef[] = Array.from({ length: activeCount + 1 }, (_, index) => index + 1).map(
      (prNumber) => ({
        id: `manager-${prNumber}`,
        sessionId: dialogueSession.id,
        owner: 'octo',
        repo: 'repo',
        prNumber,
        url: `https://github.com/octo/repo/pull/${prNumber}`,
        firstSeenAt: 1,
        lastSeenAt: 1,
        pinned: prNumber === 1,
        removedAt: prNumber === activeCount + 1 ? 1 : null,
      }),
    );
    const statusFor = (prNumber: number): PrStatusResult =>
      prNumber === 3
        ? { ok: false, owner: 'octo', repo: 'repo', prNumber, reason: 'fetch-failed' }
        : {
            ok: true,
            owner: 'octo',
            repo: 'repo',
            prNumber,
            status: 'open',
            title: `Title ${prNumber}`,
            htmlUrl: `https://github.com/octo/repo/pull/${prNumber}`,
            branch: 'main',
            unresolvedCount: 0,
          };
    const statuses = vi.fn(async (queries: { prNumber: number }[]) =>
      queries.map((q) => statusFor(q.prNumber)),
    );
    const manage = vi.fn(async (action: SessionPrRefAction | { action: 'list' }) => {
      if (action.action === 'reorder') {
        const group = action.ids.map((id) => refs.find((row) => row.id === id)!);
        refs = [...refs.filter((row) => !action.ids.includes(row.id)), ...group];
        refs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      }
      if (action.action === 'restore')
        refs = refs.map((row) => (row.id === action.id ? { ...row, removedAt: null } : row));
      return refs;
    });
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-status')
        return statuses((args[0] as { queries: { prNumber: number }[] }).queries);
      return manage(args[0] as SessionPrRefAction);
    });
    const openExternal = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal,
        gitContext: { managePrRefs: manage, getPrStatuses: statuses },
        deviceLink: { invoke },
      },
    });
    const session = { ...dialogueSession, deviceLinkDeviceId: deviceId };
    const rowClick = vi.fn();
    function Harness() {
      const anchor = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(false);
      return (
        <>
          <button
            ref={anchor}
            aria-label="ccAgent.gitContext.pr.manage.title"
            onClick={() => setOpen(true)}
          />
          <div onClick={rowClick}>
            {open && (
              <SessionPrManager
                session={readOnly ? { ...session, source: 'review' } : session}
                anchorRef={anchor}
                returnFocus={() => anchor.current?.focus()}
                onClose={() => setOpen(false)}
              />
            )}
          </div>
        </>
      );
    }
    const view = render(
      <Tooltip.Provider>
        <Harness />
      </Tooltip.Provider>,
    );
    const open = async () => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' }));
      });
    };
    return {
      ...view,
      open,
      rowClick,
      manage,
      statuses,
      invoke,
      statusFor,
      refs,
      openExternal,
      addRef: (prNumber: number) => {
        refs = [
          ...refs,
          {
            ...refs[0],
            id: `manager-${prNumber}`,
            prNumber,
            url: `https://github.com/octo/repo/pull/${prNumber}`,
            pinned: false,
          },
        ];
      },
    };
  }

  it.each([false, true])(
    'opens PR links without exposing review-task mutations (%s)',
    async (readOnly) => {
      const f = fixture(undefined, 4, readOnly);
      await f.open();
      const panel = screen.getByRole('dialog');
      if (!readOnly) expect(document.activeElement).toBe(screen.getByRole('textbox'));
      for (const [name, number] of [
        ['Title 4', 4],
        ['repo #3', 3],
      ] as const) {
        const link = screen.getByRole('link', { name });
        await act(async () => {
          fireEvent.click(link);
        });
        expect(f.openExternal).toHaveBeenLastCalledWith(
          `https://github.com/octo/repo/pull/${number}`,
        );
      }
      panel.querySelector('details')!.open = true;
      await act(async () => {
        fireEvent.click(screen.getByRole('link', { name: 'repo #5' }));
      });
      expect(f.openExternal).toHaveBeenLastCalledWith('https://github.com/octo/repo/pull/5');
      expect(f.rowClick).not.toHaveBeenCalled();
      if (readOnly) {
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(panel.querySelector('[data-pr-drag-handle]')).toBeNull();
        expect(
          screen
            .getAllByRole('button')
            .filter((b) => panel.contains(b))
            .map((b) => b.getAttribute('aria-label')),
        ).toEqual(['common.dismiss']);
        expect(managerMocks.sortables).toHaveLength(0);
        expect(f.manage.mock.calls.map(([op]) => op.action)).toEqual(['list']);
      }
      await act(async () => {
        fireEvent.keyDown(panel, { key: 'Escape' });
      });
      await act(() => new Promise((done) => setTimeout(done, 0)));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.title' }),
      );
    },
  );

  it('refreshes the group after rejected reorder and retains the retry explanation', async () => {
    const f = fixture();
    await f.open();
    f.addRef(9);
    f.manage.mockRejectedValueOnce(new Error('[INVALID_PARAMS] Incomplete group'));
    const move = () => dropManagerRow('manager-2', 0, 1);
    await move();
    expect(f.manage.mock.calls.map(([op]) => op.action)).toEqual(['list', 'reorder', 'list']);
    expect(screen.getByRole('alert').textContent).toBe(
      'ccAgent.gitContext.pr.manage.errors.reorderFailed',
    );
    expect(screen.getByText('Title 9')).toBeTruthy();
    expect(f.statuses.mock.calls.at(-1)![0].map((q) => q.prNumber)).toEqual([9]);
    await move();
    expect(f.manage).toHaveBeenLastCalledWith({
      sessionId: dialogueSession.id,
      action: 'reorder',
      ids: ['manager-3', 'manager-2', 'manager-4', 'manager-9'],
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([undefined, 'device-2'])(
    'queries all active titles once and falls back on failed status (%s)',
    async (deviceId) => {
      const f = fixture(deviceId);
      await f.open();
      expect(screen.getByText('Title 4').getAttribute('title')).toBe('Title 4');
      expect(screen.getByText('repo #3')).toBeTruthy();
      expect(screen.queryByText('Title 3')).toBeNull();
      expect(f.statuses.mock.calls[0][0].map((q) => q.prNumber)).toEqual([1, 2, 3, 4]);
      expect(f.statuses).toHaveBeenCalledTimes(1);
      if (deviceId)
        expect(f.invoke).toHaveBeenCalledWith(deviceId, 'git-context:pr-status', [
          {
            sessionId: dialogueSession.id,
            queries: [1, 2, 3, 4].map((prNumber) => ({ owner: 'octo', repo: 'repo', prNumber })),
          },
        ]);
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', {
            name: 'ccAgent.gitContext.pr.manage.restore',
            hidden: true,
          }),
        );
      });
      expect(f.statuses.mock.calls[1][0].map((q) => q.prNumber)).toEqual([5]);
      expect(screen.getByText('Title 5')).toBeTruthy();
    },
  );

  it('uses the confirmed merge and still requests the status of a closed PR', async () => {
    const f = fixture();
    const merge = f.statusFor(1);
    const closed = f.statusFor(2);
    if (!merge.ok || !closed.ok) throw new Error('Expected confirmed fixture statuses');
    managerMocks.confirmedStatuses.set(prStatusKey(merge), { ...merge, status: 'merged' });
    managerMocks.confirmedStatuses.set(prStatusKey(closed), { ...closed, status: 'closed' });
    await f.open();
    expect(f.statuses.mock.calls.map(([queries]) => queries.map((query) => query.prNumber))).toEqual([[3, 4, 2]]);
    expect(screen.getByText('Title 1')).toBeTruthy();
  });

  it('orders rows using manager-fetched status when the shared cache has refs but no statuses', async () => {
    const f = fixture();
    managerMocks.sharedRefs = f.refs.filter((ref) => ref.removedAt == null);
    f.statuses.mockImplementation(async (queries) => queries.map(({ prNumber }) => {
      const status = f.statusFor(prNumber);
      return prNumber === 2 && status.ok ? { ...status, status: 'closed' } : status;
    }));

    await f.open();

    const dialog = screen.getByRole('dialog');
    expect(Array.from(dialog.querySelectorAll('[data-sortable-id]'), (row) =>
      row.getAttribute('data-sortable-id'))).toEqual(['manager-1', 'manager-3', 'manager-4', 'manager-2']);
    expect(screen.getByRole('link', { name: 'Title 2' })).toBeTruthy();
  });

  it.each([
    ['newer fetched status', 1, 2, ['manager-1', 'manager-2', 'manager-3', 'manager-4']],
    ['newer shared status', 2, 1, ['manager-1', 'manager-3', 'manager-4', 'manager-2']],
    ['matching timestamps', 2, 2, ['manager-1', 'manager-3', 'manager-4', 'manager-2']],
    ['unavailable fetched status', 1, null, ['manager-1', 'manager-3', 'manager-4', 'manager-2']],
  ] as const)('orders a reopened PR by %s', async (_case, sharedAt, fetchedAt, expectedOrder) => {
    const f = fixture();
    const open = f.statusFor(2);
    if (!open.ok) throw new Error('Expected a confirmed fixture status');
    managerMocks.confirmedStatuses.set(prStatusKey(open), {
      ...open, status: 'closed', observedAt: sharedAt,
    });
    f.statuses.mockImplementation(async (queries) => queries.map(({ prNumber }) => {
      if (prNumber !== 2) return f.statusFor(prNumber);
      return fetchedAt === null
        ? { owner: open.owner, repo: open.repo, prNumber, ok: false, reason: 'fetch-failed' }
        : { ...open, observedAt: fetchedAt };
    }));

    await f.open();

    const dialog = screen.getByRole('dialog');
    expect(Array.from(dialog.querySelectorAll('[data-sortable-id]'), (row) =>
      row.getAttribute('data-sortable-id'))).toEqual(expectedOrder);
  });

  it.each([undefined, 'device-2'])(
    'queries 12 rows in serial batches and stops after close (%s)',
    async (deviceId) => {
      const f = fixture(deviceId, 12);
      let resolve!: (statuses: PrStatusResult[]) => void;
      f.statuses.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      await f.open();
      expect(f.statuses).toHaveBeenCalledTimes(1);
      expect(f.statuses.mock.calls[0][0].map((q) => q.prNumber)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
      ]);
      await act(async () => {
        resolve(f.statuses.mock.calls[0][0].map((q) => f.statusFor(q.prNumber)));
      });
      expect(f.statuses.mock.calls[1][0].map((q) => q.prNumber)).toEqual([11, 12]);
      expect(screen.getByText('Title 11')).toBeTruthy();
      expect(screen.getByText('Title 12')).toBeTruthy();
      expect(f.statuses).toHaveBeenCalledTimes(2);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
      });
      f.statuses.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      await f.open();
      expect(f.statuses).toHaveBeenCalledTimes(3);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
      });
      await act(async () => {
        resolve(f.statuses.mock.calls[2][0].map((q) => f.statusFor(q.prNumber)));
      });
      expect(f.statuses).toHaveBeenCalledTimes(3);
      expect(screen.queryByText('Title 11')).toBeNull();
    },
  );

  it('limits status queries to 20 displayed rows and leaves overflow links usable', async () => {
    const f = fixture(undefined, 25);
    await f.open();
    expect(f.statuses.mock.calls.map(([queries]) => queries.map((q) => q.prNumber))).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    ]);
    expect(screen.getByRole('link', { name: 'Title 20' })).toBeTruthy();
    for (const number of [21, 22, 23, 24, 25]) {
      expect(screen.getByRole('link', { name: `repo #${number}` })).toBeTruthy();
      expect(screen.queryByText(`Title ${number}`)).toBeNull();
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'repo #21' }));
      fireEvent.click(
        screen.getByRole('button', {
          name: 'ccAgent.gitContext.pr.manage.restore',
          hidden: true,
        }),
      );
    });
    expect(f.openExternal).toHaveBeenLastCalledWith('https://github.com/octo/repo/pull/21');
    expect(f.statuses).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('link', { name: 'repo #26' })).toBeTruthy();

    const list = managerMocks.sortables.find((item) =>
      item.element.querySelector('[data-sortable-id="manager-26"]'),
    )!;
    await act(async () => {
      const moved = list.element.lastElementChild as HTMLElement;
      list.element.prepend(moved);
      (list.options.onEnd as (event: unknown) => void)({
        item: moved,
        from: list.element,
        oldIndex: 24,
        newIndex: 0,
      });
    });
    expect(f.statuses.mock.calls[2][0].map((q) => q.prNumber)).toEqual([26]);
    expect(screen.getByRole('link', { name: 'Title 26' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'repo #20' })).toBeTruthy();
    expect(screen.queryByText('Title 20')).toBeNull();
  });

  it('continues with the next batch after a silent status failure', async () => {
    const f = fixture(undefined, 12);
    f.statuses.mockRejectedValueOnce(new Error('offline'));
    await f.open();
    expect(screen.getByText('repo #1')).toBeTruthy();
    expect(screen.getByText('Title 12')).toBeTruthy();
    expect(f.statuses).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('enables spill reversion on both pinned and unpinned PR lists', async () => {
    const f = fixture();
    await f.open();
    const groups = managerMocks.sortables.filter(({ element }) => element.isConnected);
    expect(groups.map(({ options }) => options.revertOnSpill)).toEqual([true, true]);
  });

  it('reorders only by dragging within a group and excludes removed rows', async () => {
    const f = fixture();
    await f.open();
    const handleName = (number: number) =>
      `ccAgent.gitContext.pr.manage.dragHandle {"repo":"repo","numberLabel":"#${number}"}`;
    const handle = screen.getByRole('img', { name: handleName(3) });
    const row = handle.closest('[data-sortable-id]')!;
    expect(handle.tabIndex).toBe(-1);
    expect(screen.queryByRole('img', { name: handleName(5), hidden: true })).toBeNull();
    fireEvent.keyDown(handle, { key: 'ArrowUp', altKey: true });
    fireEvent.click(handle);
    expect(f.manage).toHaveBeenCalledTimes(1);
    expect(f.rowClick).not.toHaveBeenCalled();
    const list = managerMocks.sortables.find(({ element }) => element.contains(handle))!;
    expect(handle.matches(list.options.handle as string)).toBe(true);
    expect(handle.closest(list.options.filter as string)).toBeNull();
    expect(row.querySelector('button')!.matches(list.options.filter as string)).toBe(true);
    await dropManagerRow('manager-3', 1, 0);
    expect(f.manage).toHaveBeenLastCalledWith({
      sessionId: dialogueSession.id,
      action: 'reorder',
      ids: ['manager-3', 'manager-2', 'manager-4'],
    });
    expect(f.statuses).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved order on failure and explains reorder, add and pin errors separately', async () => {
    const f = fixture();
    await f.open();
    const failure = () => new Error('[INVALID_PARAMS] Unknown PR action');
    const order = () =>
      Array.from(screen.getByRole('dialog').querySelectorAll('[data-sortable-id]')).map((row) =>
        row.getAttribute('data-sortable-id'),
      );
    const original = order();
    const list = managerMocks.sortables.find((item) =>
      item.element.querySelector('[data-sortable-id="manager-2"]'),
    )!;
    f.manage.mockRejectedValueOnce(failure());
    await act(async () => {
      const moved = list.element.children[0] as HTMLElement;
      list.element.append(moved);
      (list.options.onEnd as (event: unknown) => void)({
        item: moved,
        from: list.element,
        oldIndex: 0,
        newIndex: 2,
      });
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'ccAgent.gitContext.pr.manage.errors.reorderFailed',
    );
    expect(order()).toEqual(original);
    f.manage.mockRejectedValueOnce(failure());
    await dropManagerRow('manager-2', 0, 1);
    expect(screen.getByRole('alert').textContent).toBe(
      'ccAgent.gitContext.pr.manage.errors.reorderFailed',
    );
    expect(order()).toEqual(original);

    f.manage.mockRejectedValueOnce(failure());
    await act(async () => {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'not a PR URL' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ccAgent.gitContext.pr.manage.add' }));
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'ccAgent.gitContext.pr.manage.errors.invalidUrl',
    );
    f.manage.mockRejectedValueOnce(failure());
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole('button', { name: 'ccAgent.gitContext.pr.manage.pin' })[0],
      );
    });
    expect(screen.getByRole('alert').textContent).toBe('ccAgent.gitContext.pr.manage.pinLimit');

    f.manage.mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unavailable'));
    await dropManagerRow('manager-2', 0, 1);
    expect(screen.getByRole('alert').textContent).toBe(
      'ccAgent.gitContext.pr.manage.errors.unsupported',
    );
    expect(order()).toEqual(original);
  });

  it('invalidates the original remote session after close without replacing a newer list', async () => {
    const f = fixture('device-2');
    await f.open();
    const originalRows: SessionPrRef[] = await f.manage.mock.results[0].value;
    let finishPin!: (rows: SessionPrRef[]) => void;
    f.manage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPin = resolve;
        }),
    );
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole('button', { name: 'ccAgent.gitContext.pr.manage.pin' })[0],
      );
    });
    expect(f.manage).toHaveBeenLastCalledWith({
      sessionId: dialogueSession.id,
      action: 'pin',
      id: 'manager-2',
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(managerMocks.invalidate).not.toHaveBeenCalled();
    f.addRef(9);
    await f.open();
    expect(screen.getByRole('link', { name: 'Title 9' })).toBeTruthy();
    await act(async () => {
      finishPin(
        originalRows.map((row) => (row.id === 'manager-2' ? { ...row, pinned: true } : row)),
      );
    });
    expect(managerMocks.invalidate).toHaveBeenCalledExactlyOnceWith(dialogueSession.id);
    expect(screen.getByRole('link', { name: 'Title 9' })).toBeTruthy();
    expect(f.statuses).toHaveBeenCalledTimes(2);
  });

  it('discards late title results after close and reopens with a fresh request', async () => {
    const f = fixture();
    let resolve!: (statuses: PrStatusResult[]) => void;
    f.statuses.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await f.open();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
    });
    await f.open();
    expect(screen.getByText('Title 4')).toBeTruthy();
    await act(async () => {
      resolve([{ ...f.statusFor(4), title: 'Stale title' } as PrStatusResult]);
    });
    expect(screen.queryByText('Stale title')).toBeNull();
    expect(screen.getByText('Title 4')).toBeTruthy();
    expect(f.statuses).toHaveBeenCalledTimes(2);
  });
});
