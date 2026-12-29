// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ reduced: false }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => mocks.reduced }));

import { useSlideFollowingRows } from '../useSlideFollowingRows';

const animate = vi.fn();

function Slot({ visible }: { visible: boolean }) {
  const slot = useRef<HTMLDivElement | null>(null);
  useSlideFollowingRows(slot, visible);
  return <div ref={slot} />;
}
const tree = (visible: boolean) => (
  <div>
    <div style={{ overflowY: 'auto' }}>
      <div data-row="own"><Slot visible={visible} /><div data-row="tasks" /></div>
      <div data-row="next" />
    </div>
    <div data-row="outside" />
  </div>
);

beforeEach(() => {
  mocks.reduced = false;
  animate.mockReset();
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(28);
  HTMLElement.prototype.animate = function run(this: HTMLElement, frames: Keyframe[]) {
    animate(this.dataset.row, frames[0]?.transform);
    return {} as Animation;
  } as unknown as typeof HTMLElement.prototype.animate;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
});

it('moves only the rows below the line, by its height, and not on first paint', () => {
  const view = render(tree(true));
  expect(animate).not.toHaveBeenCalled();
  view.rerender(tree(false));
  expect(animate.mock.calls).toEqual([['tasks', 'translateY(28px)'], ['next', 'translateY(28px)']]);
  animate.mockReset();
  view.rerender(tree(true));
  expect(animate.mock.calls).toEqual([['tasks', 'translateY(-28px)'], ['next', 'translateY(-28px)']]);
});

it('switches directly with reduced motion', () => {
  mocks.reduced = true;
  render(tree(false)).rerender(tree(true));
  expect(animate).not.toHaveBeenCalled();
});
