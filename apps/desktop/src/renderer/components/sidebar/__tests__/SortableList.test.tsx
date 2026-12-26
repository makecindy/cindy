// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

const sortableMock = vi.hoisted(() => {
  class MockSortable {
    static active: MockSortable | null = null;
    static instances: MockSortable[] = [];

    readonly el: HTMLElement;
    readonly options: Record<string, unknown>;

    constructor(el: HTMLElement, options: Record<string, unknown>) {
      this.el = el;
      this.options = options;
    }

    static create(el: HTMLElement, options: Record<string, unknown>) {
      const instance = new MockSortable(el, options);
      MockSortable.instances.push(instance);
      return instance;
    }

    option(name: string, value: unknown) {
      this.options[name] = value;
    }

    destroy() {}
  }

  return { MockSortable };
});

vi.mock('sortablejs', () => ({ default: sortableMock.MockSortable }));

import { cancelActiveSortable, SortableList } from '../SortableList';

type SortableEvent = {
  item: HTMLElement;
  from: HTMLElement;
  oldIndex: number;
  newIndex: number;
};

function callback<T extends (...args: never[]) => unknown>(options: Record<string, unknown>, name: string) {
  return options[name] as T;
}

function rowIds(container: HTMLElement): string[] {
  return Array.from(container.children).map((row) => row.getAttribute('data-sortable-id') ?? '');
}

afterEach(() => {
  cleanup();
  sortableMock.MockSortable.instances.length = 0;
  sortableMock.MockSortable.active = null;
});

describe('SortableList spill cancellation', () => {
  it.each(['blur', 'external'])('supplies a drop point when cancelled by %s', (cause) => {
    const onReorder = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b']}
        getId={(id) => id}
        onReorder={onReorder}
        renderItem={(id) => <span>{id}</span>}
        revertOnSpill
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    const instance = sortableMock.MockSortable.instances[0];
    sortableMock.MockSortable.active = instance;
    const moved = list.children[0] as HTMLElement;
    list.append(moved);
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const onCancel = vi.fn(() => onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 1 }));
    document.addEventListener('pointercancel', onCancel, { once: true });
    if (cause === 'blur') window.dispatchEvent(new Event('blur'));
    else cancelActiveSortable();

    expect(onCancel).toHaveBeenCalledWith(
      expect.objectContaining({ clientX: expect.any(Number), clientY: expect.any(Number) }),
    );
    expect(rowIds(list)).toEqual(['a', 'b']);
    expect(onReorder).not.toHaveBeenCalled();
  });
});

describe('SortableList native drop disposition', () => {
  it.each([
    ['unpin', ['a', 'b', 'c', 'd'], false],
    ['remove dragged row', ['a', 'b', 'x', 'c'], true],
    ['add', ['a', 'b', 'x', 'c', 'd', 'e'], false],
    ['replace', ['a', 'b', 'y', 'c', 'd'], true],
  ] as const)('discards the frozen order after a membership change: %s', (_, live, useMove) => {
    const onReorder = vi.fn();
    const onReorderMove = vi.fn();
    const view = (items: readonly string[]) => (
      <SortableList
        items={items}
        getId={(id) => id}
        onReorder={onReorder}
        onReorderMove={useMove ? onReorderMove : undefined}
        renderItem={(id) => <span>{id}</span>}
        forceFallback={false}
      />
    );
    const initial = ['a', 'b', 'x', 'c', 'd'];
    const { rerender } = render(view(initial));
    const instance = sortableMock.MockSortable.instances[0];
    const list = instance.el;
    const moved = list.children[4] as HTMLElement;
    sortableMock.MockSortable.active = instance;
    act(() => callback<() => void>(instance.options, 'onStart')());
    rerender(view(live));
    expect(rowIds(list)).toEqual(initial);
    list.prepend(moved);
    moved.dispatchEvent(new Event('drop', { bubbles: true }));
    const end = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    act(() => end({ item: moved, from: list, oldIndex: 4, newIndex: 0 }));
    expect(onReorder).not.toHaveBeenCalled();
    expect(onReorderMove).not.toHaveBeenCalled();
    expect(rowIds(list)).toEqual(live);
  });

  it('restores the DOM and skips reorder when the final drop is external', () => {
    const onReorder = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b']}
        getId={(id) => id}
        onReorder={onReorder}
        renderItem={(id) => <span>{id}</span>}
        forceFallback={false}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    const instance = sortableMock.MockSortable.instances[0];
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.append(moved);

    const external = document.createElement('div');
    document.body.append(external);
    external.dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 1 });

    expect(rowIds(list)).toEqual(['a', 'b']);
    expect(onReorder).not.toHaveBeenCalled();
    external.remove();
  });

  it('restores an upward transient move when the final drop is external', () => {
    const onReorder = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b', 'c']}
        getId={(id) => id}
        onReorder={onReorder}
        renderItem={(id) => <span>{id}</span>}
        forceFallback={false}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    const instance = sortableMock.MockSortable.instances[0];
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[2] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.insertBefore(moved, list.children[0] ?? null);

    const external = document.createElement('div');
    document.body.append(external);
    external.dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 2, newIndex: 0 });

    expect(rowIds(list)).toEqual(['a', 'b', 'c']);
    expect(onReorder).not.toHaveBeenCalled();
    external.remove();
  });

  it('discards a native drag cancelled without drop before accepting a touch fallback', () => {
    const onReorder = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b']}
        getId={(id) => id}
        onReorder={onReorder}
        renderItem={(id) => <span>{id}</span>}
        forceFallback={false}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    const instance = sortableMock.MockSortable.instances[0];
    const onStart = callback<(event: { originalEvent: Event }) => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;
    const finishWithoutDrop = (originalEvent: Event) => {
      moved.dispatchEvent(originalEvent);
      sortableMock.MockSortable.active = instance;
      onStart({ originalEvent });
      list.append(moved);
      onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 1 });
      sortableMock.MockSortable.active = null;
      expect(rowIds(list)).toEqual(['a', 'b']);
    };

    finishWithoutDrop(new Event('dragstart', { bubbles: true }));
    expect(onReorder).not.toHaveBeenCalled();
    finishWithoutDrop(new Event('pointermove', { bubbles: true }));
    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(['b', 'a']);
  });

  it('persists reorder when the final drop is inside the sortable container', () => {
    const onReorder = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b']}
        getId={(id) => id}
        onReorder={onReorder}
        renderItem={(id) => <span>{id}</span>}
        forceFallback={false}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    const instance = sortableMock.MockSortable.instances[0];
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.append(moved);
    (list.children[0] as HTMLElement).dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 1 });

    expect(rowIds(list)).toEqual(['a', 'b']);
    expect(onReorder).toHaveBeenCalledWith(['b', 'a']);
  });

  it('reports movedId and indices through onReorderMove without double-calling onReorder', () => {
    const onReorder = vi.fn();
    const onReorderMove = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b', 'c']}
        getId={(id) => id}
        onReorder={onReorder}
        onReorderMove={onReorderMove}
        renderItem={(id) => <span>{id}</span>}
        forceFallback={false}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    const instance = sortableMock.MockSortable.instances[0];
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[2] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.insertBefore(moved, list.children[0] ?? null);
    (list.children[0] as HTMLElement).dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 2, newIndex: 0 });

    expect(rowIds(list)).toEqual(['a', 'b', 'c']);
    expect(onReorder).not.toHaveBeenCalled();
    expect(onReorderMove).toHaveBeenCalledWith({
      movedId: 'c',
      oldIndex: 2,
      newIndex: 0,
      newOrderIds: ['c', 'a', 'b'],
    });
  });
  it('renders direct children without row wrappers and reports the reordered ids', () => {
    const onReorder = vi.fn();
    const { container } = render(
      <SortableList
        items={['a', 'b']}
        getId={(id) => id}
        onReorder={onReorder}
        renderChildren={(items) => (
          <>
            {items.map((id) => (
              <span key={id} data-session-id={id}>
                {id}
              </span>
            ))}
          </>
        )}
        forceFallback={false}
      />,
    );
    const list = container.firstElementChild as HTMLElement;
    expect(list.getAttribute('data-sortable-id')).toBe('sortable-content');
    expect(Array.from(list.children).map((child) => child.getAttribute('data-session-id'))).toEqual([
      'a',
      'b',
    ]);

    const instance = sortableMock.MockSortable.instances[0];
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.append(moved);
    (list.children[0] as HTMLElement).dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 1 });

    expect(Array.from(list.children).map((child) => child.getAttribute('data-session-id'))).toEqual([
      'a',
      'b',
    ]);
    expect(onReorder).toHaveBeenCalledWith(['b', 'a']);
  });
});
