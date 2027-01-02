// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Layout } from '../../../shared/layoutTree';
import { acquireDragSurface, getDragSurfaceOwnerCount } from '../../lib/dragSurfaceLock';
import {
  computePanelDropIntent,
  computePanelDropZone,
  computeTriggerRange,
  isDroppableRect,
  isPointerInTargetZone,
  PanelDragController,
} from '../PanelDragController';
import { TabDragController } from '../../features/right-sidebar/TabDragController';

describe('computeTriggerRange', () => {
  const LEFT = 800;
  const RIGHT = 1400;

  it('源在目标左侧 → 只内缩目标左边缘(共享边),右缘到底', () => {
    expect(computeTriggerRange(LEFT, RIGHT, true)).toEqual({ left: 812, right: 1400 });
  });

  it('源在目标右侧 → 只内缩目标右边缘(共享边),左缘到底', () => {
    expect(computeTriggerRange(LEFT, RIGHT, false)).toEqual({ left: 800, right: 1388 });
  });

  it('自定义余量生效', () => {
    expect(computeTriggerRange(LEFT, RIGHT, true, 50)).toEqual({ left: 850, right: 1400 });
  });
});

describe('isPointerInTargetZone', () => {
  const range = { left: 812, right: 1400 };

  it('区间内 → true(含两端)', () => {
    expect(isPointerInTargetZone(812, range)).toBe(true);
    expect(isPointerInTargetZone(1000, range)).toBe(true);
    expect(isPointerInTargetZone(1400, range)).toBe(true);
  });

  it('区间外 → false(共享边内缩生效:811 仍在目标矩形里但不点亮)', () => {
    expect(isPointerInTargetZone(811, range)).toBe(false);
    expect(isPointerInTargetZone(1401, range)).toBe(false);
    expect(isPointerInTargetZone(0, range)).toBe(false);
  });

  it('非法区间(right ≤ left)→ false,不抛错', () => {
    expect(isPointerInTargetZone(500, { left: 900, right: 800 })).toBe(false);
    expect(isPointerInTargetZone(700, { left: 700, right: 700 })).toBe(false);
  });
});

describe('isDroppableRect', () => {
  it('正常面板矩形够格当落点', () => {
    expect(isDroppableRect(300, 800)).toBe(true);
  });

  it('折叠(w-0)/隐藏(全 0)/窄条的面板没有身体,不算落点', () => {
    expect(isDroppableRect(0, 800)).toBe(false);
    expect(isDroppableRect(0, 0)).toBe(false);
    expect(isDroppableRect(300, 0)).toBe(false);
    expect(isDroppableRect(20, 800)).toBe(false);
  });
});

describe('根级区域换位落点', () => {
  const paneRect = { left: 100, top: 100, width: 400, height: 600, right: 500, bottom: 700 };

  it('指针落在另一块根级区域里 → swap;同一根级区域(聊天列内)或矩形外 → null', () => {
    expect(
      computePanelDropIntent({
        pointerX: 300,
        pointerY: 400,
        paneRect,
        sourceRootIndex: 0,
        targetRootIndex: 1,
      }),
    ).toBe('swap');
    expect(
      computePanelDropIntent({
        pointerX: 300,
        pointerY: 400,
        paneRect,
        sourceRootIndex: 1,
        targetRootIndex: 1,
      }),
    ).toBeNull();
    expect(
      computePanelDropIntent({
        pointerX: 50,
        pointerY: 400,
        paneRect,
        sourceRootIndex: 0,
        targetRootIndex: 1,
      }),
    ).toBeNull();
  });

  it('高亮整块根级区域(聊天列时是整列,而不是列里的单个 pane),四边内缩 6px', () => {
    const columnRect = { left: 80, top: 80, width: 440, height: 640, right: 520, bottom: 720 };
    expect(computePanelDropZone(columnRect)).toEqual({
      left: 86,
      top: 86,
      width: 428,
      height: 628,
    });
  });
});

const RIGHT_SIDEBAR_LAYOUT: Layout = {
  schemaVersion: 1,
  sidebar: { type: 'pane', id: 'side', panelKind: 'session-list', edge: 'left' },
  content: {
    type: 'split',
    id: 'root',
    direction: 'row',
    children: [
      { fraction: 0.5, node: { type: 'pane', id: 'chat', panelKind: 'chat-main' } },
      { fraction: 0.5, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ],
  },
  float: [],
};

function dragSurfaceState() {
  return {
    pointerEvents: document.body.style.pointerEvents,
    cursor: document.documentElement.style.cursor,
    resizingPane: document.body.classList.contains('resizing-pane'),
  };
}

const IDLE_SURFACE = { pointerEvents: '', cursor: '', resizingPane: false };

function renderPanelDrag(extra?: ReturnType<typeof createElement>) {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    layout: {
      getStateSync: () => ({ layout: RIGHT_SIDEBAR_LAYOUT }),
      set: vi.fn(async () => ({ persisted: true })),
    },
  };
  const view = render(
    createElement(
      'div',
      null,
      createElement(PanelDragController, {
        rowRef: { current: null },
        sidebarBlockRef: { current: null },
        enabled: true,
      }),
      extra ?? null,
    ),
  );
  const mount = view.container.firstElementChild as HTMLElement;
  mount.innerHTML = `
    <main data-panel-drag-root="chat-main">
      <div data-panel-drag-handle=""><span data-handle-blank="chat">空白</span></div>
    </main>
    <aside data-panel-drag-root="right-tabs">
      <div data-panel-drag-handle="">
        <div data-tab-group-strip="right">
          <div data-tab-pill="system-monitor">系统状态</div>
        </div>
        <span data-handle-blank="right">空白</span>
      </div>
    </aside>
  `;
  const measure = (selector: string, x: number, width: number, height: number) => {
    vi.spyOn(mount.querySelector(selector)!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(x, 0, width, height),
    );
  };
  measure('[data-panel-drag-root="chat-main"]', 0, 400, 600);
  measure('[data-panel-drag-root="right-tabs"]', 400, 400, 600);
  measure('[data-tab-group-strip="right"]', 400, 400, 40);
  return { ...view, mount, query: (selector: string) => mount.querySelector(selector)! };
}

describe('拖拽收尾后整窗仍可点可滚', () => {
  beforeEach(({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      try {
        vi.runOnlyPendingTimers();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  afterEach(() => {
    try {
      cleanup();
    } finally {
      document.body.removeAttribute('style');
      document.body.classList.remove('resizing-pane');
      document.documentElement.removeAttribute('style');
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });
  it('拖面板中途窗口失焦(pointerup 不再到达)也收尾,不卡抓手', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        clientX: 500,
        clientY: 18,
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { clientX: 460, clientY: 40, buttons: 1 });
      fireEvent(window, new Event('blur'));
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    } finally {
      view.unmount();
    }
  });

  it('页面被切到后台(visibilitychange hidden)也收尾', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        clientX: 500,
        clientY: 18,
      });
      fireEvent.pointerMove(document, { clientX: 460, clientY: 40, buttons: 1 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      try {
        fireEvent(document, new Event('visibilitychange'));
      } finally {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      }
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    } finally {
      view.unmount();
    }
  });

  it('pointerup 丢失时,下一次已松开的移动同样收尾', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        clientX: 500,
        clientY: 18,
      });
      fireEvent.pointerMove(document, { clientX: 460, clientY: 40, buttons: 1 });
      fireEvent.pointerMove(document, { clientX: 450, clientY: 42, buttons: 0 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    } finally {
      view.unmount();
    }
  });

  it('页签 pill 上的按下不起面板拖拽:一次手势只归一个拖拽控制器', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-tab-pill="system-monitor"]'), {
        button: 0,
        clientX: 460,
        clientY: 18,
      });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('两个拖拽控制器真的同时跑时,先收尾的一方不把 none / grabbing 写回去', () => {
    const view = renderPanelDrag(
      createElement(TabDragController, { enabled: true, sessionId: null }),
    );
    try {
      fireEvent.pointerDown(view.query('[data-tab-pill="system-monitor"]'), {
        button: 0,
        clientX: 460,
        clientY: 18,
      });
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        clientX: 500,
        clientY: 18,
      });
      expect(getDragSurfaceOwnerCount()).toBe(1);
      fireEvent.pointerMove(document, { clientX: 480, clientY: 300, buttons: 1 });
      expect(getDragSurfaceOwnerCount()).toBe(2);
      fireEvent.pointerUp(document, { clientX: 480, clientY: 300 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('pointerup 丢了也不用等移动:下一次按下就把上一个手势收尾', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        clientX: 500,
        clientY: 18,
      });
      fireEvent.pointerMove(document, { clientX: 460, clientY: 40, buttons: 1 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        clientX: 200,
        clientY: 300,
      });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('长按还没浮起就关掉拖拽(组件不再接管):定时器不再起拖', () => {
    let view: ReturnType<typeof render> | null = null;
    try {
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        layout: {
          getStateSync: () => ({ layout: RIGHT_SIDEBAR_LAYOUT }),
          set: vi.fn(async () => ({ persisted: true })),
        },
      };
      const rowRef = { current: null };
      const sidebarBlockRef = { current: null };
      view = render(
        createElement('div', null, createElement(PanelDragController, {
          rowRef,
          sidebarBlockRef,
          enabled: true,
        })),
      );
      const mount = view.container.firstElementChild as HTMLElement;
      mount.innerHTML = `
        <main data-panel-drag-root="chat-main">
          <div data-panel-drag-handle=""><span data-handle-blank="chat">空白</span></div>
        </main>
        <aside data-panel-drag-root="right-tabs">
          <div data-panel-drag-handle="">
            <div data-tab-group-strip="right">
              <div data-tab-pill="system-monitor">系统状态</div>
            </div>
            <span data-handle-blank="right">空白</span>
          </div>
        </aside>
      `;
      const measure = (selector: string, x: number, width: number) => {
        vi.spyOn(mount.querySelector(selector)!, 'getBoundingClientRect').mockReturnValue(
          new DOMRect(x, 0, width, 600),
        );
      };
      measure('[data-panel-drag-root="chat-main"]', 0, 400);
      measure('[data-panel-drag-root="right-tabs"]', 400, 400);
      fireEvent.pointerDown(mount.querySelector('[data-panel-drag-root="chat-main"]')!, {
        button: 0,
        clientX: 200,
        clientY: 300,
      });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      view.rerender(
        createElement('div', null, createElement(PanelDragController, {
          rowRef,
          sidebarBlockRef,
          enabled: false,
        })),
      );
      vi.advanceTimersByTime(1000);
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view?.unmount();
    }
  });

  it('长按松手丢了、600ms 内再按一次:旧定时器不会到点起拖', () => {
    let view: ReturnType<typeof renderPanelDrag> | null = null;
    try {
      view = renderPanelDrag();
      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        clientX: 200,
        clientY: 300,
      });
      fireEvent.pointerDown(view.query('[data-panel-drag-root="right-tabs"]'), {
        button: 0,
        clientX: 500,
        clientY: 60,
      });
      fireEvent.pointerUp(document, { clientX: 500, clientY: 60 });
      vi.advanceTimersByTime(1000);
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view?.unmount();
    }
  });

  it('拖拽期间其他 pointerId 的按下不会取消当前面板拖拽', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        pointerId: 7,
        clientX: 500,
        clientY: 18,
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        pointerId: 1,
        clientX: 200,
        clientY: 300,
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      expect(getDragSurfaceOwnerCount()).toBe(1);
      fireEvent.pointerMove(document, { pointerId: 7, clientX: 480, clientY: 300, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 7, clientX: 480, clientY: 300 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('长按等待期间其他 pointerId 的按下不会取消或抢占这次长按', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        pointerId: 7,
        clientX: 200,
        clientY: 300,
      });
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        pointerId: 1,
        clientX: 500,
        clientY: 18,
      });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      expect(getDragSurfaceOwnerCount()).toBe(1);
      fireEvent.pointerUp(document, { pointerId: 1, clientX: 500, clientY: 18 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { pointerId: 7, clientX: 190, clientY: 290, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 7, clientX: 190, clientY: 290 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('拖拽期间其他 pointerId 的悬停移动(buttons 0)不会误取消当前拖拽', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        pointerId: 7,
        clientX: 500,
        clientY: 18,
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { pointerId: 1, clientX: 200, clientY: 100, buttons: 0 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      expect(getDragSurfaceOwnerCount()).toBe(1);
      fireEvent.pointerMove(document, { pointerId: 7, clientX: 200, clientY: 100, buttons: 0 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('长按等待期间窗口失焦或切后台，到点不再起拖', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        pointerId: 5,
        clientX: 200,
        clientY: 300,
      });
      fireEvent(window, new Event('blur'));
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);

      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        pointerId: 6,
        clientX: 200,
        clientY: 300,
      });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      try {
        fireEvent(document, new Event('visibilitychange'));
      } finally {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      }
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('长按等待期间其他 pointerId 的移动或松手不会误取消当前长按', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-panel-drag-root="chat-main"]'), {
        button: 0,
        pointerId: 7,
        clientX: 200,
        clientY: 300,
      });
      fireEvent.pointerMove(document, { pointerId: 1, clientX: 280, clientY: 360, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 1, clientX: 280, clientY: 360 });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      expect(getDragSurfaceOwnerCount()).toBe(1);
      fireEvent.pointerUp(document, { pointerId: 7, clientX: 200, clientY: 300 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('拖拽松手后 100ms 内卸载组件，立即清理临时点击拦截监听', () => {
    const view = renderPanelDrag();
    try {
      fireEvent.pointerDown(view.query('[data-handle-blank="right"]'), {
        button: 0,
        pointerId: 8,
        clientX: 500,
        clientY: 18,
      });
      fireEvent.pointerMove(document, { pointerId: 8, clientX: 460, clientY: 40, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 8, clientX: 460, clientY: 40 });
    } finally {
      view.unmount();
    }
    expect(fireEvent.click(window)).toBe(true);
  });
});
