// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useVisibleMemo } from '@/utils/useVisibleMemo';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
const container = document.createElement('div');
beforeEach(() => { root = createRoot(container); });
afterEach(() => act(() => root.unmount()));

const build = vi.fn((tasks: string) => `list of ${tasks}`);
function List({ visible, tasks }: { visible: boolean; tasks: string }) {
  return useVisibleMemo(visible, () => build(tasks), [tasks]);
}
const show = (visible: boolean, tasks: string) => act(() => root.render(<List visible={visible} tasks={tasks} />));

it('waits while hidden and is already up to date in the frame that shows it again', () => {
  build.mockClear();
  show(false, 'a');
  expect(container.textContent).toBe('list of a');
  show(true, 'a');
  expect(build).toHaveBeenCalledTimes(1);
  show(false, 'b');
  show(false, 'c');
  expect(container.textContent).toBe('list of a');
  expect(build).toHaveBeenCalledTimes(1);
  show(true, 'c');
  expect(container.textContent).toBe('list of c');
  expect(build).toHaveBeenCalledTimes(2);
  show(false, 'c');
  show(true, 'c');
  expect(build).toHaveBeenCalledTimes(2);
});
