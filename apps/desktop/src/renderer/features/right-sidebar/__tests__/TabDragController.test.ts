// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDragSurfaceOwnerCount } from '@/lib/dragSurfaceLock';
import { moveTabToGroup } from '../moveTab';
import {
  computeChatEdgeZones,
  isPointerOutsideWindow,
  pickTabDropZone,
  TabDragController,
} from '../TabDragController';
import { getTabGroup, setTabGroup } from '../tabGroups';

vi.mock('../moveTab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../moveTab')>();
  return { ...actual, moveTabToGroup: vi.fn(actual.moveTabToGroup) };
});

describe('computeChatEdgeZones / pickTabDropZone', () => {
  const chat = { left: 100, top: 50, width: 1000, height: 800 };

  it('四条边带厚度取短边 22% 并夹到 [72,180];排除源组所在的边', () => {
    const zones = computeChatEdgeZones(chat, new Set(['right']));
    expect(zones.map((z) => z.group)).toEqual(['left', 'top', 'bottom']);
    const left = zones.find((z) => z.group === 'left')!.rect;
    expect(left).toEqual({ left: 100, top: 50, width: 176, height: 800 });
    const bottom = zones.find((z) => z.group === 'bottom')!.rect;
    expect(bottom).toEqual({ left: 100, top: 674, width: 1000, height: 176 });

    const tiny = computeChatEdgeZones({ left: 0, top: 0, width: 200, height: 200 });
    expect(tiny[0].rect.width).toBe(72);
    expect(computeChatEdgeZones({ left: 0, top: 0, width: 0, height: 0 })).toEqual([]);
  });

  it('命中按先到先得:角落归左右边;边带外与无落点返回 null', () => {
    const zones = computeChatEdgeZones(chat);
    expect(pickTabDropZone(150, 60, zones)?.group).toBe('left');
    expect(pickTabDropZone(600, 60, zones)?.group).toBe('top');
    expect(pickTabDropZone(1090, 840, zones)?.group).toBe('right');
    expect(pickTabDropZone(600, 400, zones)).toBeNull();
    expect(pickTabDropZone(600, 400, [])).toBeNull();
  });

  it('窗外判定:可视区外(含右 / 下边界本身)为真,区内为假', () => {
    expect(isPointerOutsideWindow(-1, 10, 800, 600)).toBe(true);
    expect(isPointerOutsideWindow(10, -1, 800, 600)).toBe(true);
    expect(isPointerOutsideWindow(800, 10, 800, 600)).toBe(true);
    expect(isPointerOutsideWindow(10, 600, 800, 600)).toBe(true);
    expect(isPointerOutsideWindow(0, 0, 800, 600)).toBe(false);
    expect(isPointerOutsideWindow(799, 599, 800, 600)).toBe(false);
  });
});

it('右侧还有页签时，可将左侧对话拖回右侧栏正文', () => {
  const { container, queryByTestId, unmount } = render(
    createElement(TabDragController, { enabled: true, sessionId: null }),
  );
  container.innerHTML = `
    <div data-tab-group-strip="left"><button data-tab-pill="side-a">对话 A</button></div>
    <main data-panel-drag-root="chat-main"></main>
    <aside data-panel-drag-root="right-tabs">
      <div data-tab-group-strip="right"><button data-tab-pill="side-b">对话 B</button></div>
    </aside>
  `;
  const measure = (selector: string, x: number, y: number, width: number, height: number) => {
    vi.spyOn(container.querySelector(selector)!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(x, y, width, height),
    );
  };
  measure('[data-tab-group-strip="left"]', 0, 0, 240, 40);
  measure('[data-panel-drag-root="chat-main"]', 240, 0, 480, 600);
  measure('[data-panel-drag-root="right-tabs"]', 720, 0, 280, 600);
  measure('[data-tab-group-strip="right"]', 720, 0, 280, 40);
  vi.useFakeTimers();
  try {
    setTabGroup('side-a', 'left');
    fireEvent.pointerDown(container.querySelector('[data-tab-pill="side-a"]')!, {
      button: 0,
      clientX: 100,
      clientY: 20,
    });
    fireEvent.pointerMove(document, { clientX: 480, clientY: 300, buttons: 1 });
    fireEvent.pointerMove(document, { clientX: 860, clientY: 300, buttons: 1 });
    const highlighted = queryByTestId('tab-drop-zone') !== null;
    fireEvent.pointerUp(document, { clientX: 860, clientY: 300 });
    expect(getTabGroup('side-a')).toBe('right');
    expect(getTabGroup('side-b')).toBe('right');
    expect(highlighted).toBe(true);
  } finally {
    unmount();
    setTabGroup('side-a', 'right');
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  }
});

function dragSurfaceState() {
  return {
    pointerEvents: document.body.style.pointerEvents,
    cursor: document.documentElement.style.cursor,
    resizingPane: document.body.classList.contains('resizing-pane'),
  };
}

const IDLE_SURFACE = { pointerEvents: '', cursor: '', resizingPane: false };

function renderTabDrag() {
  const view = render(createElement(TabDragController, { enabled: true, sessionId: null }));
  view.container.innerHTML = `
    <div data-tab-group-strip="left"><button data-tab-pill="tear-a">对话 A</button></div>
    <main data-panel-drag-root="chat-main"></main>
    <aside data-panel-drag-root="right-tabs">
      <div data-tab-group-strip="right"><button data-tab-pill="tear-b">对话 B</button></div>
    </aside>
  `;
  const measure = (selector: string, x: number, y: number, width: number, height: number) => {
    vi.spyOn(view.container.querySelector(selector)!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(x, y, width, height),
    );
  };
  measure('[data-tab-group-strip="left"]', 0, 0, 240, 40);
  measure('[data-panel-drag-root="chat-main"]', 240, 0, 480, 600);
  measure('[data-panel-drag-root="right-tabs"]', 720, 0, 280, 600);
  measure('[data-tab-group-strip="right"]', 720, 0, 280, 40);
  setTabGroup('tear-a', 'left');
  return { ...view, query: (selector: string) => view.container.querySelector(selector)! };
}

describe('页签拖拽的收尾不再依赖 pointerup', () => {
  const dragged = () => vi.mocked(moveTabToGroup);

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
      setTabGroup('tear-a', 'right');
    }
  });

  it('拖到一半窗口失焦也收尾,不卡抓手也不搬页签', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { clientX: 480, clientY: 300, buttons: 1 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent(window, new Event('blur'));
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(dragged()).not.toHaveBeenCalled();
      expect(getTabGroup('tear-a')).toBe('left');
      vi.advanceTimersByTime(100);
      expect(fireEvent.click(window)).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('页面被切到后台(visibilitychange hidden)也收尾', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { clientX: 480, clientY: 300, buttons: 1 });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      try {
        fireEvent(document, new Event('visibilitychange'));
      } finally {
        Object.defineProperty(document, 'visibilityState', {
          value: 'visible',
          configurable: true,
        });
      }
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(dragged()).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('移动时按钮已经松开(buttons 0)就按取消收尾,不提交搬页签', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { clientX: 480, clientY: 300, buttons: 1 });
      fireEvent.pointerMove(document, { clientX: 860, clientY: 300, buttons: 0 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(dragged()).not.toHaveBeenCalled();
      expect(getTabGroup('tear-a')).toBe('left');
    } finally {
      view.unmount();
    }
  });

  it('收尾只执行一次:松手之后再来 blur / pointercancel 不重复搬页签', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { clientX: 480, clientY: 300, buttons: 1 });
      fireEvent.pointerMove(document, { clientX: 860, clientY: 300, buttons: 1 });
      fireEvent.pointerUp(document, { clientX: 860, clientY: 300 });
      expect(getTabGroup('tear-a')).toBe('right');
      expect(dragged()).toHaveBeenCalledTimes(1);
      fireEvent(window, new Event('blur'));
      fireEvent(document, new Event('pointercancel'));
      fireEvent.pointerUp(document, { clientX: 860, clientY: 300 });
      expect(dragged()).toHaveBeenCalledTimes(1);
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(fireEvent.click(window)).toBe(false);
      expect(fireEvent.click(window)).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('页签拖拽期间其他 pointerId 的按下不会取消当前拖拽', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 9,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { pointerId: 9, clientX: 480, clientY: 300, buttons: 1 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-b"]'), {
        button: 0,
        pointerId: 1,
        clientX: 760,
        clientY: 20,
      });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { pointerId: 9, clientX: 860, clientY: 300, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 9, clientX: 860, clientY: 300 });
      expect(getTabGroup('tear-a')).toBe('right');
      expect(dragged()).toHaveBeenCalledTimes(1);
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    } finally {
      view.unmount();
    }
  });

  it('页签拖拽期间其他 pointerId 的悬停移动(buttons 0)不会误取消拖拽', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 9,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { pointerId: 9, clientX: 480, clientY: 300, buttons: 1 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { pointerId: 1, clientX: 500, clientY: 300, buttons: 0 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { pointerId: 9, clientX: 860, clientY: 300, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 9, clientX: 860, clientY: 300 });
      expect(getTabGroup('tear-a')).toBe('right');
      expect(dragged()).toHaveBeenCalledTimes(1);
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    } finally {
      view.unmount();
    }
  });

  it('按下页签后尚未离开标签栏就卸载，后续移动不再触发接管与锁屏', () => {
    const view = renderTabDrag();
    dragged().mockClear();
    fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
      button: 0,
      pointerId: 3,
      clientX: 100,
      clientY: 20,
    });
    view.unmount();
    fireEvent.pointerMove(document, { pointerId: 3, clientX: 480, clientY: 300, buttons: 1 });
    expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    expect(getDragSurfaceOwnerCount()).toBe(0);
    expect(dragged()).not.toHaveBeenCalled();
  });

  it('按下页签后尚未离开标签栏就禁用(enabled=false)，后续移动不再触发接管', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 4,
        clientX: 100,
        clientY: 20,
      });
      view.rerender(createElement(TabDragController, { enabled: false, sessionId: null }));
      fireEvent.pointerMove(document, { pointerId: 4, clientX: 480, clientY: 300, buttons: 1 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
      expect(dragged()).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('按下页签后尚未离开标签栏就失焦或切后台，后续移动不再误起拖', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 5,
        clientX: 100,
        clientY: 20,
      });
      fireEvent(window, new Event('blur'));
      fireEvent.pointerMove(document, { pointerId: 5, clientX: 480, clientY: 300, buttons: 0 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);

      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 6,
        clientX: 100,
        clientY: 20,
      });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      try {
        fireEvent(document, new Event('visibilitychange'));
      } finally {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      }
      fireEvent.pointerMove(document, { pointerId: 6, clientX: 480, clientY: 300, buttons: 1 });
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
      expect(getDragSurfaceOwnerCount()).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('拖拽因窗口失焦或卸载取消时，不拦截后续点击且卸载会清掉点击拦截监听', () => {
    const view = renderTabDrag();
    try {
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 7,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { pointerId: 7, clientX: 480, clientY: 300, buttons: 1 });
      fireEvent(window, new Event('blur'));
      expect(fireEvent.click(window)).toBe(true);

      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 8,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerMove(document, { pointerId: 8, clientX: 480, clientY: 300, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 8, clientX: 480, clientY: 300 });
    } finally {
      view.unmount();
    }
    expect(fireEvent.click(window)).toBe(true);
  });

  it('按下页签等待离栏期间其他 pointerId 松手不会误取消当前手势', () => {
    const view = renderTabDrag();
    try {
      dragged().mockClear();
      fireEvent.pointerDown(view.query('[data-tab-pill="tear-a"]'), {
        button: 0,
        pointerId: 9,
        clientX: 100,
        clientY: 20,
      });
      fireEvent.pointerUp(document, { pointerId: 1, clientX: 760, clientY: 20 });
      fireEvent.pointerMove(document, { pointerId: 9, clientX: 480, clientY: 300, buttons: 1 });
      expect(dragSurfaceState().pointerEvents).toBe('none');
      fireEvent.pointerMove(document, { pointerId: 9, clientX: 860, clientY: 300, buttons: 1 });
      fireEvent.pointerUp(document, { pointerId: 9, clientX: 860, clientY: 300 });
      expect(getTabGroup('tear-a')).toBe('right');
      expect(dragged()).toHaveBeenCalledTimes(1);
      expect(dragSurfaceState()).toEqual(IDLE_SURFACE);
    } finally {
      view.unmount();
    }
  });
});
