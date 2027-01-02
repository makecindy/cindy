// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('../SessionItem', () => ({
  SessionItem: ({ session }: { session: { id: string } }) => (
    <span data-testid={`session-${session.id}`}>{session.id}</span>
  ),
}));
vi.mock('../SessionCard', () => ({ SessionCard: () => null }));
vi.mock('../AutomationSessionGroupItem', () => ({ AutomationSessionGroupItem: () => null }));

import type { Session } from '@/lib/ccAgent.types';
import { SessionEntryList } from '../SessionEntryList';

type SortableEvent = {
  item: HTMLElement;
  from: HTMLElement;
  oldIndex: number;
  newIndex: number;
};

function callback<T extends (...args: never[]) => unknown>(
  options: Record<string, unknown>,
  name: string,
) {
  return options[name] as T;
}

function session(id: string, updatedAt: string): Session {
  return {
    id,
    userId: 'u',
    title: id,
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'm',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: updatedAt,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    createdAt: updatedAt,
    updatedAt,
  } as Session;
}

const sessions = [
  session('a', '2026-01-04T00:00:00.000Z'),
  session('b', '2026-01-03T00:00:00.000Z'),
  session('c', '2026-01-02T00:00:00.000Z'),
];

const sharedProps = {
  runningSessionIds: new Set<string>(),
  attachedSessionIds: new Set<string>(),
  notifications: new Set<string>(),
  scheduleSessionIndex: new Map(),
  onSessionClick: () => undefined,
  onAction: () => undefined,
  onRename: () => undefined,
  onTogglePin: () => undefined,
  onScheduleAction: () => undefined,
};

function renderList(manualReorder: (order: readonly string[], active: readonly string[]) => void) {
  return render(
    <SessionEntryList
      sessions={sessions}
      collapsible={false}
      manualReorder={manualReorder}
      {...sharedProps}
    />,
  );
}

afterEach(() => {
  cleanup();
  sortableMock.MockSortable.instances.length = 0;
  sortableMock.MockSortable.active = null;
});

describe('project session manual reorder', () => {
  it('sorts sessions through native drag and drop so native draggable rows still start a drag', () => {
    renderList(vi.fn());
    const instance = sortableMock.MockSortable.instances[0];
    expect(instance).toBeDefined();
    expect(instance.options.forceFallback).toBe(false);
    expect(instance.el.getAttribute('data-sortable-native-dnd')).toBe('true');
    expect(instance.el.getAttribute('data-sortable-id')).toBe('sortable-content');
  });

  it('reports the dragged visible session order together with the active session keys', () => {
    const onReorder = vi.fn();
    renderList(onReorder);
    const instance = sortableMock.MockSortable.instances[0];
    const list = instance.el;
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.append(moved);
    (list.children[0] as HTMLElement).dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 2 });

    expect(onReorder).toHaveBeenCalledWith([':b', ':c', ':a'], [':a', ':b', ':c']);
  });

  it('keeps sessions that are not in the list out of the reported order', () => {
    const onReorder = vi.fn();
    render(
      <SessionEntryList
        sessions={sessions.slice(0, 2)}
        collapsible={false}
        manualReorder={onReorder}
        {...sharedProps}
      />,
    );
    const instance = sortableMock.MockSortable.instances[0];
    const list = instance.el;
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[1] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.insertBefore(moved, list.children[0] ?? null);
    (list.children[0] as HTMLElement).dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 1, newIndex: 0 });

    expect(onReorder).toHaveBeenCalledWith([':b', ':a'], [':a', ':b']);
  });

  it('freezes the row baseline so a live reorder during the drag cannot move the wrong task', () => {
    const onReorder = vi.fn();
    const view = (order: Session[]) => (
      <SessionEntryList
        sessions={order}
        collapsible={false}
        manualReorder={onReorder}
        {...sharedProps}
      />
    );
    const { rerender } = render(view(sessions));
    const instance = sortableMock.MockSortable.instances[0];
    const list = instance.el;
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    rerender(view([sessions[1], sessions[0], sessions[2]] as Session[]));
    list.append(moved);
    (list.children[0] as HTMLElement).dispatchEvent(new Event('drop', { bubbles: true }));

    onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 2 });

    expect(onReorder).toHaveBeenCalledWith([':b', ':c', ':a'], [':b', ':a', ':c']);
  });

  it('releases the frozen baseline when a drag ends without a reorder', () => {
    const view = (order: Session[]) => (
      <SessionEntryList sessions={order} collapsible={false} manualReorder={vi.fn()} {...sharedProps} />
    );
    const { container, rerender } = render(view(sessions));
    const instance = sortableMock.MockSortable.instances[0];
    const list = instance.el;
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    act(() => onStart());
    rerender(view([...sessions, session('d', '2026-01-01T00:00:00.000Z')] as Session[]));
    act(() => onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 0 }));

    const ids = Array.from(container.querySelectorAll('[data-testid^="session-"]')).map((node) =>
      node.getAttribute('data-testid'),
    );
    expect(ids).toEqual(['session-a', 'session-b', 'session-c', 'session-d']);
  });

  it('saves the order when a touch drag ends through the fallback gesture without an HTML5 drop', () => {
    const onReorder = vi.fn();
    renderList(onReorder);
    const instance = sortableMock.MockSortable.instances[0];
    const list = instance.el;
    const onStart = callback<() => void>(instance.options, 'onStart');
    const onEnd = callback<(event: SortableEvent) => void>(instance.options, 'onEnd');
    const moved = list.children[0] as HTMLElement;

    sortableMock.MockSortable.active = instance;
    onStart();
    list.append(moved);
    onEnd({ item: moved, from: list, oldIndex: 0, newIndex: 2 });

    expect(onReorder).toHaveBeenCalledWith([':b', ':c', ':a'], [':a', ':b', ':c']);
  });

  it('renders plain rows without a sortable container when manual reordering is off', () => {
    const { container } = render(
      <SessionEntryList sessions={sessions} collapsible={false} {...sharedProps} />,
    );
    expect(sortableMock.MockSortable.instances).toHaveLength(0);
    expect(container.querySelector('[data-sortable-native-dnd]')).toBeNull();
    expect(container.querySelectorAll('[data-testid^="session-"]')).toHaveLength(3);
  });
});

describe('project session manual reorder rows', () => {
  it('keeps row content mounted inside the sortable container', () => {
    const { container } = renderList(vi.fn());
    const ids = Array.from(container.querySelectorAll('[data-testid^="session-"]')).map((node) =>
      node.getAttribute('data-testid'),
    );
    expect(ids).toEqual(['session-a', 'session-b', 'session-c']);
    expect(container.querySelector('[data-sortable-native-dnd] [data-testid="session-a"]')).not.toBeNull();
  });
});
