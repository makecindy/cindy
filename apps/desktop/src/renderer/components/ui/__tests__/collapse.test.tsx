// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collapse } from '../collapse';

const motion = vi.hoisted(() => ({ reduced: false }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => motion.reduced }));

let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
function paintFrame() {
  const pending = [...frames.values()];
  frames.clear();
  act(() => { for (const callback of pending) callback(0); });
}
beforeEach(() => {
  vi.useFakeTimers();
  frames = new Map();
  nextFrame = 0;
  motion.reduced = false;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

// 生产Collapse入口：评价区首个可见帧直接撑满，单RAF没有留下收起态绘制机会。
// 既有测试不覆盖首次展开/取消调度。最小输入：closed→open；unit，无真实等待。
describe('Collapse mount choreography', () => {
  it('reveals ordinary content on the next frame', () => {
    const view = render(<Collapse open={false}><button>Retry</button></Collapse>);
    view.rerender(<Collapse open><button>Retry</button></Collapse>);
    paintFrame();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('leaves a collapsed paint before revealing newly mounted content', () => {
    const view = render(<Collapse open={false} openAfterPaint><button>Editor</button></Collapse>);
    expect(screen.queryByText('Editor')).toBeNull();
    view.rerender(<Collapse open openAfterPaint><button>Editor</button></Collapse>);
    expect(screen.queryByRole('button', { name: 'Editor' })).toBeNull();
    paintFrame();
    expect(screen.queryByRole('button', { name: 'Editor' })).toBeNull();
    paintFrame();
    expect(screen.getByRole('button', { name: 'Editor' })).toBeTruthy();
  });

  it('cancels a pending reveal when closed and preserves children until exit ends', () => {
    const view = render(<Collapse open={false} openAfterPaint><button>Original</button></Collapse>);
    view.rerender(<Collapse open openAfterPaint><button>Original</button></Collapse>);
    paintFrame();
    view.rerender(<Collapse open={false} openAfterPaint><button>Replacement</button></Collapse>);
    paintFrame();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Original')).toBeTruthy();
    expect(screen.queryByText('Replacement')).toBeNull();
    act(() => { vi.runAllTimers(); });
    expect(screen.queryByText('Original')).toBeNull();
    expect(frames.size).toBe(0);
  });

  it('ignores a late closing transition after reopening and releases scheduled work on unmount', () => {
    const view = render(<Collapse open><button>Editor</button></Collapse>);
    view.rerender(<Collapse open={false}><button>Editor</button></Collapse>);
    view.rerender(<Collapse open><button>Editor</button></Collapse>);
    const end = new Event('transitionend', { bubbles: true });
    Object.defineProperty(end, 'propertyName', { value: 'grid-template-rows' });
    fireEvent(view.container.firstElementChild!, end);
    paintFrame(); paintFrame();
    expect(screen.getByRole('button', { name: 'Editor' })).toBeTruthy();
    view.rerender(<Collapse open={false}><button>Editor</button></Collapse>);
    view.rerender(<Collapse open><button>Editor</button></Collapse>);
    view.unmount();
    expect(frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps initially open content immediate and respects reduced motion on later toggles', () => {
    motion.reduced = true;
    const view = render(<Collapse open><button>Editor</button></Collapse>);
    expect(screen.getByRole('button', { name: 'Editor' })).toBeTruthy();
    view.rerender(<Collapse open={false}><button>Editor</button></Collapse>);
    expect(screen.queryByText('Editor')).toBeNull();
    view.rerender(<Collapse open><button>Editor</button></Collapse>);
    expect(screen.getByRole('button', { name: 'Editor' })).toBeTruthy();
    expect(frames.size).toBe(0);
  });
});
