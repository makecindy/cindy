// @vitest-environment jsdom

import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import Sortable from 'sortablejs';
import { DraggableCardColumns } from '@/features/cc-agent/sidebar/DraggableCardColumns';
import { SortableList } from '../SortableList';

type Part = 'listA' | 'listB' | 'cards';

const SCROLLER_HEIGHT = 100;
const GHOST_SELECTOR = '.sortable-fallback';

function rect(height: number): DOMRect {
  return { top: 0, bottom: height, left: 0, right: 200, width: 200, height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
}

function pointer(type: string, clientX: number, clientY: number): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX,
    clientY,
    pointerType: 'mouse',
    isPrimary: true,
  });
}

function Board({ hidden, onListADragActive }: { hidden: Part | null; onListADragActive: (active: boolean) => void }) {
  return (
    <div data-testid="scroller" style={{ overflowY: 'auto' }}>
      {hidden === 'listA' ? null : (
        <SortableList
          items={['a1', 'a2', 'a3']}
          getId={(id) => id}
          onReorder={() => {}}
          onDragActiveChange={onListADragActive}
          renderItem={(id) => <span>{id}</span>}
        />
      )}
      {hidden === 'cards' ? null : (
        <DraggableCardColumns
          items={['c1', 'c2', 'c3', 'c4', 'c5', 'c6']}
          columns={3}
          getId={(id) => id}
          onReorder={() => {}}
          reducedMotion
          renderItem={(id) => <span>{id}</span>}
        />
      )}
      {hidden === 'listB' ? null : (
        <SortableList
          items={['b1', 'b2']}
          getId={(id) => id}
          onReorder={() => {}}
          renderItem={(id) => <span>{id}</span>}
        />
      )}
    </div>
  );
}

let pointedAt: Element | null = null;

function installScrollGeometry(scroller: HTMLElement) {
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rect(this === scroller ? SCROLLER_HEIGHT : 20);
  });
}

function startEdgeAutoScroll(row: HTMLElement) {
  pointedAt = row;
  row.dispatchEvent(pointer('pointerdown', 10, 10));
  document.dispatchEvent(pointer('pointermove', 10, 30));
  vi.advanceTimersByTime(1);
  document.dispatchEvent(pointer('pointermove', 10, SCROLLER_HEIGHT - 5));
  vi.advanceTimersByTime(60);
}

function rowFor(container: HTMLElement, id: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-sortable-id="${id}"], [data-card-id="${id}"]`);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
}

beforeEach(() => {
  vi.useFakeTimers();
  pointedAt = null;
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => pointedAt,
  });
});

afterEach(() => {
  document.dispatchEvent(pointer('pointerup', 10, 10));
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'elementFromPoint');
  document.querySelectorAll(GHOST_SELECTOR).forEach((ghost) => ghost.remove());
  document.body.className = '';
});

describe('sortable teardown while another list is dragging', () => {
  it.each([
    { dragged: 'a1', victim: 'listB' as const },
    { dragged: 'c2', victim: 'listB' as const },
    { dragged: 'a1', victim: 'cards' as const },
  ])('keeps the $dragged drag and its edge auto-scroll alive when $victim unmounts', ({ dragged, victim }) => {
    const onListADragActive = vi.fn();
    const { container, getByTestId, rerender } = render(
      <Board hidden={null} onListADragActive={onListADragActive} />,
    );
    const scroller = getByTestId('scroller');
    installScrollGeometry(scroller);
    const row = rowFor(container, dragged);
    const owner = row.parentElement;

    startEdgeAutoScroll(row);
    expect(Sortable.active?.el).toBe(owner);
    const scrolledBeforeTeardown = scroller.scrollTop;
    expect(scrolledBeforeTeardown).toBeGreaterThan(0);

    rerender(<Board hidden={victim} onListADragActive={onListADragActive} />);
    document.dispatchEvent(pointer('pointermove', 10, SCROLLER_HEIGHT - 4));

    expect(() => vi.advanceTimersByTime(120)).not.toThrow();
    expect(Sortable.active?.el).toBe(owner);
    expect(scroller.scrollTop).toBeGreaterThan(scrolledBeforeTeardown);
    expect(document.body.classList.contains('xdt-sorting')).toBe(true);
    expect(document.querySelectorAll(GHOST_SELECTOR)).toHaveLength(1);

    document.dispatchEvent(pointer('pointerup', 10, SCROLLER_HEIGHT - 4));

    expect(Sortable.active).toBeNull();
    expect(document.querySelectorAll(GHOST_SELECTOR)).toHaveLength(0);
    expect(document.body.classList.contains('xdt-sorting')).toBe(false);
    if (dragged === 'a1') expect(onListADragActive).toHaveBeenLastCalledWith(false);
    const settledScroll = scroller.scrollTop;
    vi.advanceTimersByTime(200);
    expect(scroller.scrollTop).toBe(settledScroll);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { dragged: 'a1', owner: 'listA' as const },
    { dragged: 'c2', owner: 'cards' as const },
  ])('ends the $dragged drag without leaving its ghost or timers when $owner itself unmounts', ({ dragged, owner }) => {
    const { container, getByTestId, rerender } = render(<Board hidden={null} onListADragActive={() => {}} />);
    const scroller = getByTestId('scroller');
    installScrollGeometry(scroller);

    startEdgeAutoScroll(rowFor(container, dragged));
    expect(document.querySelectorAll(GHOST_SELECTOR)).toHaveLength(1);

    rerender(<Board hidden={owner} onListADragActive={() => {}} />);
    document.dispatchEvent(pointer('pointermove', 10, SCROLLER_HEIGHT - 4));

    expect(() => vi.advanceTimersByTime(120)).not.toThrow();
    expect(Sortable.active).toBeNull();
    expect(document.querySelectorAll(GHOST_SELECTOR)).toHaveLength(0);
    expect(document.body.classList.contains('xdt-sorting')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('sortablejs bundled module entry', () => {
  it('keeps the owner drag when a sibling instance is destroyed', async () => {
    const require = createRequire(import.meta.url);
    const { module: moduleEntry } = require('sortablejs/package.json') as { module: string };
    const { default: BundledSortable } = (await import(/* @vite-ignore */ `sortablejs/${moduleEntry}`)) as {
      default: typeof Sortable;
    };

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    const listA = document.createElement('div');
    const listB = document.createElement('div');
    for (const [list, ids] of [[listA, ['a1', 'a2']], [listB, ['b1']]] as const) {
      for (const id of ids) {
        const row = document.createElement('div');
        row.dataset.sortableId = id;
        list.append(row);
      }
      scroller.append(list);
    }
    document.body.append(scroller);
    installScrollGeometry(scroller);
    const options = { forceFallback: true, fallbackOnBody: true, fallbackTolerance: 4 };
    const owner = BundledSortable.create(listA, options);
    const sibling = BundledSortable.create(listB, options);
    const live = new Set([owner, sibling]);
    const destroy = (instance: Sortable) => {
      live.delete(instance);
      instance.destroy();
    };

    try {
      startEdgeAutoScroll(rowFor(listA, 'a1'));
      expect(BundledSortable.active).toBe(owner);

      destroy(sibling);
      document.dispatchEvent(pointer('pointermove', 10, SCROLLER_HEIGHT - 4));

      expect(() => vi.advanceTimersByTime(120)).not.toThrow();
      expect(BundledSortable.active).toBe(owner);

      destroy(owner);

      expect(BundledSortable.active).toBeNull();
      expect(document.querySelectorAll(GHOST_SELECTOR)).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      live.forEach((instance) => instance.destroy());
      scroller.remove();
    }
  });
});
