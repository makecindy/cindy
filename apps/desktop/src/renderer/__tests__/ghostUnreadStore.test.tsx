// @vitest-environment jsdom

import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhostBadgePush, GhostUnreadEntry } from '../../shared/ghost';

const listeners: Array<(p: GhostBadgePush) => void> = [];
const snapshotListeners: Array<
  (p: { entries: GhostUnreadEntry[] }) => void
> = [];
const clearUnread = vi.fn(() => Promise.resolve({ ok: true }));
const unreadSync = vi.fn((): { entries: GhostUnreadEntry[] } => ({
  entries: [{ ghostId: 'inbox', summary: '3 条新工单', at: 100 }],
}));

beforeEach(() => {
  listeners.length = 0;
  snapshotListeners.length = 0;
  clearUnread.mockClear();
  unreadSync.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    ghosts: {
      unreadSync,
      clearUnread,
      onBadge: (cb: (typeof listeners)[number]) => {
        listeners.push(cb);
        return () => {
          const i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      onUnreadSnapshot: (cb: (typeof snapshotListeners)[number]) => {
        snapshotListeners.push(cb);
        return () => {
          const i = snapshotListeners.indexOf(cb);
          if (i >= 0) snapshotListeners.splice(i, 1);
        };
      },
    },
  };
  vi.resetModules();
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

async function loadStore() {
  const mod = await import('../cindy-brain/ghostUnreadStore');
  mod.__resetGhostUnreadForTest();
  return mod;
}

function push(payload: GhostBadgePush): void {
  act(() => {
    for (const cb of [...listeners]) cb(payload);
  });
}

describe('ghostUnreadStore', () => {
  it('replaces action flags on new badges and owner snapshots', async () => {
    unreadSync.mockReturnValueOnce({ entries: [{ ghostId: 'inbox', at: 1, needsAction: true }] });
    const { useGhostBadgeTone } = await loadStore();
    function Probe() {
      return <span data-testid="tone">{useGhostBadgeTone(['inbox']) ?? 'off'}</span>;
    }
    render(<Probe />);
    const tone = screen.getByTestId('tone');
    expect(tone.textContent).toBe('error');
    push({ ghostId: 'inbox', unread: true, at: 2 });
    expect(tone.textContent).toBe('done');
    act(() => snapshotListeners[0]({ entries: [{ ghostId: 'inbox', at: 3, needsAction: true }] }));
    expect(tone.textContent).toBe('error');
    act(() => snapshotListeners[0]({ entries: [] }));
    expect(tone.textContent).toBe('off');
  });

  it('首帧就带上 unreadSync 的快照(绿点与插件入口同帧,不晚一帧跳出来)', async () => {
    const { useGhostUnread, useGhostUnreadSummary } = await loadStore();
    function Probe() {
      return (
        <span data-testid="row">
          {useGhostUnread('inbox') ? 'on' : 'off'}:{useGhostUnreadSummary('inbox') ?? '-'}
        </span>
      );
    }
    render(<Probe />);
    expect(screen.getByTestId('row').textContent).toBe('on:3 条新工单');
    expect(unreadSync).toHaveBeenCalledTimes(1);
  });

  it('首帧就正确:快照必须在**第一次 getSnapshot** 之前就绪,不许晚一帧', async () => {
    const { useGhostUnread, useGhostUnreadSummary, useAnyGhostUnread } = await loadStore();
    const frames: string[] = [];
    function Probe() {
      frames.push(
        `${useGhostUnread('inbox')}|${useGhostUnreadSummary('inbox') ?? '-'}|${useAnyGhostUnread()}`,
      );
      return null;
    }
    render(<Probe />);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]).toBe('true|3 条新工单|true');
    expect(new Set(frames).size).toBe(1);
  });

  it('先绑监听再取快照 —— 同步读期间到达的推送不会丢', async () => {
    unreadSync.mockImplementationOnce(() => {
      for (const cb of [...listeners]) cb({ ghostId: 'mail', unread: true, at: 9 });
      return { entries: [] };
    });
    const { useGhostUnread } = await loadStore();
    function Probe() {
      return <span data-testid="row">{useGhostUnread('mail') ? 'on' : 'off'}</span>;
    }
    render(<Probe />);
    expect(listeners.length).toBeGreaterThan(0);
    expect(screen.getByTestId('row').textContent).toBe('on');
  });

  it('推送点亮 / 熄灭都反映到订阅者;摘要跟着最新一次点亮走', async () => {
    const { useGhostUnread, useGhostUnreadSummary } = await loadStore();
    function Probe() {
      return (
        <span data-testid="row">
          {useGhostUnread('mail') ? 'on' : 'off'}:{useGhostUnreadSummary('mail') ?? '-'}
        </span>
      );
    }
    render(<Probe />);
    expect(screen.getByTestId('row').textContent).toBe('off:-');
    push({ ghostId: 'mail', unread: true, summary: '1 封新邮件', at: 1 });
    expect(screen.getByTestId('row').textContent).toBe('on:1 封新邮件');
    push({ ghostId: 'mail', unread: true, summary: '2 封新邮件', at: 2 });
    expect(screen.getByTestId('row').textContent).toBe('on:2 封新邮件');
    push({ ghostId: 'mail', unread: false });
    expect(screen.getByTestId('row').textContent).toBe('off:-');
  });

  it('按 ghostId 精准订阅:别的意识点亮不重渲染本行(性能不变量)', async () => {
    const { useGhostUnread } = await loadStore();
    const renders = { count: 0 };
    function Row() {
      renders.count += 1;
      return <span>{useGhostUnread('mail') ? 'on' : 'off'}</span>;
    }
    render(<Row />);
    const before = renders.count;
    push({ ghostId: 'other', unread: true, at: 1 });
    expect(renders.count).toBe(before);
    push({ ghostId: 'mail', unread: true, at: 2 });
    expect(renders.count).toBeGreaterThan(before);
  });

  it('聚合 hook:任一意识有未读即为真(侧栏插件入口的静态点)', async () => {
    const { useAnyGhostUnread, __resetGhostUnreadForTest } = await loadStore();
    unreadSync.mockReturnValueOnce({ entries: [] });
    __resetGhostUnreadForTest();
    function Probe() {
      return <span data-testid="any">{useAnyGhostUnread() ? 'yes' : 'no'}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId('any').textContent).toBe('no');
    push({ ghostId: 'a', unread: true, at: 1 });
    push({ ghostId: 'b', unread: true, at: 2 });
    expect(screen.getByTestId('any').textContent).toBe('yes');
    push({ ghostId: 'a', unread: false });
    expect(screen.getByTestId('any').textContent).toBe('yes');
    push({ ghostId: 'b', unread: false });
    expect(screen.getByTestId('any').textContent).toBe('no');
  });

  it('用户已读:本地先熄灭再报主机(面板已在眼前,点还亮着半秒是可见的错)', async () => {
    const { useGhostUnread, clearGhostUnread } = await loadStore();
    function Probe() {
      return <span data-testid="row">{useGhostUnread('inbox') ? 'on' : 'off'}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId('row').textContent).toBe('on');
    act(() => clearGhostUnread('inbox'));
    expect(screen.getByTestId('row').textContent).toBe('off');
    expect(clearUnread).toHaveBeenCalledWith('inbox', 100);
  });

  it('换账号快照整表替换 —— 账号 A 的点与摘要不许留在账号 B 的界面上', async () => {
    const { useGhostUnread, useGhostUnreadSummary } = await loadStore();
    function Probe({ id }: { id: string }) {
      return (
        <span data-testid={id}>
          {useGhostUnread(id) ? 'on' : 'off'}:{useGhostUnreadSummary(id) ?? '-'}
        </span>
      );
    }
    render(
      <>
        <Probe id="inbox" />
        <Probe id="mail" />
      </>,
    );
    expect(screen.getByTestId('inbox').textContent).toBe('on:3 条新工单');

    act(() => {
      for (const cb of [...snapshotListeners]) {
        cb({ entries: [{ ghostId: 'mail', summary: 'B 的邮件', at: 5 }] });
      }
    });
    expect(screen.getByTestId('inbox').textContent).toBe('off:-');
    expect(screen.getByTestId('mail').textContent).toBe('on:B 的邮件');

    act(() => {
      for (const cb of [...snapshotListeners]) cb({ entries: [] });
    });
    expect(screen.getByTestId('mail').textContent).toBe('off:-');
  });

  it('前台判据:窗口最小化 / 失焦时为假 —— 常开面板不许把用户没看见的未读吞掉', async () => {
    const { useHostWindowForeground } = await loadStore();
    let visibility: DocumentVisibilityState = 'visible';
    let focused = true;
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);

    function Probe() {
      return <span data-testid="fg">{useHostWindowForeground() ? 'fg' : 'bg'}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId('fg').textContent).toBe('fg');

    visibility = 'hidden';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.getByTestId('fg').textContent).toBe('bg');

    visibility = 'visible';
    focused = false;
    act(() => window.dispatchEvent(new Event('blur')));
    expect(screen.getByTestId('fg').textContent).toBe('bg');

    focused = true;
    act(() => window.dispatchEvent(new Event('focus')));
    expect(screen.getByTestId('fg').textContent).toBe('fg');

    vi.restoreAllMocks();
  });

  it('元素可见判据:已挂载但被压成零宽/隐藏时为假,切回可见才转真', async () => {
    type IoCb = (entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void;
    let fire: IoCb | null = null;
    const disconnect = vi.fn();
    const observed: Element[] = [];
    class FakeIO {
      constructor(cb: IoCb) {
        fire = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      disconnect = disconnect;
    }
    vi.stubGlobal('IntersectionObserver', FakeIO);

    const { useElementVisible } = await loadStore();
    function Probe({ show = true }: { show?: boolean }) {
      const { ref, visible } = useElementVisible();
      return show ? (
        <div ref={ref} data-testid="vis">
          {visible ? 'vis' : 'hidden'}
        </div>
      ) : (
        <span data-testid="vis">gone</span>
      );
    }
    const { unmount, rerender } = render(<Probe />);
    expect(screen.getByTestId('vis').textContent).toBe('hidden');
    act(() => fire?.([{ isIntersecting: false, intersectionRatio: 0 }]));
    expect(screen.getByTestId('vis').textContent).toBe('hidden');
    act(() => fire?.([{ isIntersecting: true, intersectionRatio: 1 }]));
    expect(screen.getByTestId('vis').textContent).toBe('vis');

    const before = observed.length;
    rerender(<Probe show={false} />);
    expect(disconnect).toHaveBeenCalled();
    rerender(<Probe show />);
    expect(observed.length).toBeGreaterThan(before);
    act(() => fire?.([{ isIntersecting: true, intersectionRatio: 1 }]));
    expect(screen.getByTestId('vis').textContent).toBe('vis');
    unmount();
    expect(disconnect).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('环境不支持 IntersectionObserver 时 fail-open —— 不因判据缺失而永远清不掉', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const { useElementVisible } = await loadStore();
    function Probe() {
      const { ref, visible } = useElementVisible();
      return (
        <span ref={ref} data-testid="vis">
          {visible ? 'vis' : 'hidden'}
        </span>
      );
    }
    render(<Probe />);
    expect(screen.getByTestId('vis').textContent).toBe('vis');
    vi.unstubAllGlobals();
  });

  it('unreadSync 抛错时按"全无未读"起步,后续推送照常生效(未读是提醒不是内容)', async () => {
    unreadSync.mockImplementationOnce(() => {
      throw new Error('store broken');
    });
    const { useGhostUnread } = await loadStore();
    function Probe() {
      return <span data-testid="row">{useGhostUnread('inbox') ? 'on' : 'off'}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId('row').textContent).toBe('off');
    push({ ghostId: 'inbox', unread: true, at: 1 });
    expect(screen.getByTestId('row').textContent).toBe('on');
  });
});
