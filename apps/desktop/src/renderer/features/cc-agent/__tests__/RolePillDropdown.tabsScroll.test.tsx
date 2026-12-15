// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import Sortable, { type SortableEvent } from 'sortablejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing as ownerState, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as sessionOrigin from '@/features/device-link/stickySessionOrigin';

import type { WorkerInfo } from '../hooks/useWorkers';
import { WorkerListToolbar, workerTabsScrollStep } from '../RolePillDropdown';
import { __resetWorkerAttentionStoreForTest, hasWorkerAttention, markWorkerAttention } from '../lib/workerAttentionStore';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => '',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    workerId: 'worker-a',
    sessionId: 'session-a',
    role: 'developer',
    agent: 'codex',
    model: 'gpt-5.4',
    effort: null,
    label: null,
    status: 'idle',
    focused: true,
    idleSince: null,
    ...overrides,
  };
}

function manyWorkers(count: number): WorkerInfo[] {
  return Array.from({ length: count }, (_, index) =>
    worker({
      workerId: `worker-${index}`,
      sessionId: `session-${index}`,
      focused: index === 0,
      label: `w${index}`,
      createdAt: new Date(index * 1000).toISOString(),
    }),
  );
}

function renderOverflowToolbar(workers = manyWorkers(6)) {
  return render(
    <WorkerListToolbar
      worker={workers[0]}
      workers={workers}
      selectedWorkerId={workers[0].workerId}
      activeWorkerCount={workers.length}
      softLimit={5}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onOpenSettings={vi.fn()}
      onArchiveWorker={vi.fn()}
    />,
  );
}

function mockScrollerOverflow(scroller: HTMLElement, { scrollLeft = 0, clientWidth = 200, scrollWidth = 800 } = {}) {
  Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: clientWidth });
  Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(scroller, 'scrollLeft', {
    configurable: true,
    get: () => scrollLeft,
    set: (value: number) => {
      scrollLeft = value;
    },
  });
}

function setReducedMotion(reduced: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: reduced,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('WorkerTabsList overflow scrolling', () => {
  beforeEach(() => {
    localStorage.clear();
    ownerState.reset();
    __resetWorkerAttentionStoreForTest();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retains hidden selected-worker attention and clears only the visible live worker', () => {
    const live = worker();
    const done = worker({ workerId: 'worker-done', sessionId: 'session-done', status: 'done', focused: false });
    markWorkerAttention(live.workerId);
    markWorkerAttention(done.workerId);
    const props = { worker: live, workers: [live, done], selectedWorkerId: live.workerId,
      activeWorkerCount: 1, softLimit: 5, hardLimit: 8, onSwitchFocus: vi.fn(),
      onOpenCreate: vi.fn(), onArchiveWorker: vi.fn() };
    const view = render(<WorkerListToolbar {...props} clearAttentionWhenVisible={false} />);
    expect(hasWorkerAttention(live.workerId)).toBe(true);
    view.rerender(<WorkerListToolbar {...props} clearAttentionWhenVisible />);
    expect(hasWorkerAttention(live.workerId)).toBe(false);
    expect(hasWorkerAttention(done.workerId)).toBe(true);
    view.rerender(<WorkerListToolbar {...props} selectedWorkerId={done.workerId} clearAttentionWhenVisible />);
    expect(hasWorkerAttention(done.workerId)).toBe(true);
  });

  it('remembers manual order per Lead while appending new Workers and preserving focus', () => {
    const workers = manyWorkers(3);
    const onSwitchFocus = vi.fn();
    const props = { leadSessionId: 'lead-a', worker: workers[0], workers,
      selectedWorkerId: workers[0].workerId, activeWorkerCount: 3, softLimit: 5, hardLimit: 8,
      onSwitchFocus, onOpenCreate: vi.fn(), onArchiveWorker: vi.fn() };
    const order = () => Array.from(screen.getByTestId('worker-tabs-scroller')
      .querySelectorAll('[data-sortable-id]')).map((el) => el.getAttribute('data-sortable-id'));
    const view = render(<WorkerListToolbar {...props} />);
    fireEvent.keyDown(screen.getByTestId('worker-tabs-scroller').querySelector('[data-worker-tab]')!, { key: 'ArrowRight', altKey: true });
    expect(order()).toEqual(['worker-1', 'worker-0', 'worker-2']);
    expect(onSwitchFocus).not.toHaveBeenCalled();
    view.unmount();
    const newcomers = manyWorkers(5).slice(3);
    const reopened = render(<WorkerListToolbar {...props} workers={[newcomers[0], ...workers]} />);
    expect(order()).toEqual(['worker-1', 'worker-0', 'worker-2', 'worker-3']);
    reopened.rerender(<WorkerListToolbar {...props} workers={[newcomers[1], newcomers[0], ...workers]} />);
    expect(order()).toEqual(['worker-1', 'worker-0', 'worker-2', 'worker-3', 'worker-4']);
    reopened.rerender(<WorkerListToolbar {...props} workers={[]} />);
    reopened.rerender(<WorkerListToolbar {...props} workers={[newcomers[1], newcomers[0], ...workers]} />);
    expect(order()).toEqual(['worker-1', 'worker-0', 'worker-2', 'worker-3', 'worker-4']);
    reopened.rerender(<WorkerListToolbar {...props} workers={[workers[0], workers[2]]} />);
    expect(order()).toEqual(['worker-0', 'worker-2']);
    reopened.rerender(<WorkerListToolbar {...props} leadSessionId="lead-b" />);
    expect(order()).toEqual(['worker-0', 'worker-1', 'worker-2']);
    reopened.rerender(<WorkerListToolbar {...props} />);
    expect(order()).toEqual(['worker-1', 'worker-0', 'worker-2']);
  });

  it.each([
    { scenario: 'different dates', firstDate: '2026-12-15T00:00:00Z', secondDate: '2026-12-15T00:00:01Z', tail: ['worker-z', 'worker-c'] },
    { scenario: 'equal dates', firstDate: '2026-12-15T00:00:00Z', secondDate: '2026-12-15T00:00:00Z', tail: ['worker-c', 'worker-z'] },
    { scenario: 'one missing date', firstDate: undefined, secondDate: '2026-12-15T00:00:00Z', tail: ['worker-c', 'worker-z'] },
    { scenario: 'two missing dates', firstDate: undefined, secondDate: undefined, tail: ['worker-c', 'worker-z'] },
  ])('keeps the unsaved tail stable during refresh and remount with $scenario', ({ firstDate, secondDate, tail }) => {
    const workers = manyWorkers(2);
    const props = {
      leadSessionId: 'lead-remount',
      worker: workers[0],
      workers,
      selectedWorkerId: workers[0].workerId,
      activeWorkerCount: 2,
      softLimit: 5,
      hardLimit: 8,
      onSwitchFocus: vi.fn(),
      onOpenCreate: vi.fn(),
      onArchiveWorker: vi.fn(),
    };
    const order = () => [...screen.getByTestId('worker-tabs-scroller').querySelectorAll<HTMLElement>('[data-sortable-id]')]
      .map((row) => row.dataset.sortableId);
    const view = render(<WorkerListToolbar {...props} />);
    fireEvent.keyDown(screen.getByTestId('worker-tabs-scroller').querySelector('[data-worker-tab]')!, { key: 'ArrowRight', altKey: true });
    const prefix = ['worker-1', 'worker-0'];
    expect(order()).toEqual(prefix);

    const write = vi.spyOn(Storage.prototype, 'setItem');
    const first = worker({ workerId: 'worker-z', sessionId: 'session-z', createdAt: firstDate, focused: false });
    const second = worker({ workerId: 'worker-c', sessionId: 'session-c', createdAt: secondDate, focused: false });
    view.rerender(<WorkerListToolbar {...props} workers={[first, ...workers]} />);
    expect(order()).toEqual([...prefix, 'worker-z']);
    view.rerender(<WorkerListToolbar {...props} workers={[second, first, ...workers]} />);
    const expected = [...prefix, ...tail];
    expect(order()).toEqual(expected);

    const shuffled = [first, workers[1], second, workers[0]];
    view.rerender(<WorkerListToolbar {...props} workers={shuffled} />);
    expect(order()).toEqual(expected);
    view.unmount();
    render(<WorkerListToolbar {...props} workers={shuffled} />);
    expect(order()).toEqual(expected);
    expect(write).not.toHaveBeenCalled();
  });

  it('shares a dropdown drop with the tabs without selecting or archiving a Worker', () => {
    const workers = manyWorkers(4);
    const props = {
      leadSessionId: 'lead-dropdown',
      worker: workers[0],
      workers: workers.slice(0, 3),
      selectedWorkerId: workers[0].workerId,
      activeWorkerCount: 3,
      softLimit: 5,
      hardLimit: 8,
      onSwitchFocus: vi.fn(),
      onOpenCreate: vi.fn(),
      onArchiveWorker: vi.fn(),
    };
    const createSortable = vi.spyOn(Sortable, 'create');
    const view = render(<WorkerListToolbar {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.layoutMenuLabel' }));
    const list = view.container.querySelector<HTMLElement>('[data-sortable-scope^="orca-worker-menu-"]')!;
    const tabStrip = screen.getByTestId('worker-tabs-scroller');
    const ids = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLElement>('[data-sortable-id]')].map((row) => row.dataset.sortableId);
    const options = createSortable.mock.calls.find(([container]) => container === list)?.[1];
    const handle = list.querySelector<HTMLButtonElement>(options!.handle!)!;
    expect(handle.getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowUp Alt+ArrowDown');
    expect(handle.closest('button[aria-current]')).toBeNull();
    act(() => options!.onEnd!.call(Sortable.get(list)!, {
      from: list,
      item: handle.closest('[data-sortable-id]'),
      oldIndex: 0,
      newIndex: 2,
    } as SortableEvent));
    expect(ids(list)).toEqual(['worker-1', 'worker-2', 'worker-0']);
    expect(ids(tabStrip)).toEqual(ids(list));

    view.rerender(<WorkerListToolbar {...props} workers={[workers[3], ...props.workers]} />);
    expect(ids(list)).toEqual(['worker-1', 'worker-2', 'worker-0', 'worker-3']);
    view.rerender(<WorkerListToolbar {...props} workers={[workers[3], workers[2], workers[0]]} />);
    expect(ids(list)).toEqual(['worker-2', 'worker-0', 'worker-3']);

    fireEvent.keyDown(list.querySelectorAll('[data-worker-order-handle]')[2], { key: 'ArrowUp', altKey: true });
    expect(ids(tabStrip)).toEqual(['worker-2', 'worker-3', 'worker-0']);
    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.layoutDropdown' }));
    fireEvent.click(screen.getByRole('button', { name: /#w0$/ }));
    expect(ids(view.container.querySelector<HTMLElement>('[data-sortable-scope^="orca-worker-menu-"]')!))
      .toEqual(['worker-2', 'worker-3', 'worker-0']);
    expect(props.onSwitchFocus).not.toHaveBeenCalled();
    expect(props.onArchiveWorker).not.toHaveBeenCalled();
  });

  it('follows the host roster before any manual sort, including after remount', () => {
    const workers = manyWorkers(4);
    const props = { leadSessionId: 'lead-arrivals', worker: workers[0], workers: [workers[1], workers[0]],
      selectedWorkerId: workers[0].workerId, activeWorkerCount: 4, softLimit: 5, hardLimit: 8,
      onSwitchFocus: vi.fn(), onOpenCreate: vi.fn(), onArchiveWorker: vi.fn() };
    const order = () => [...screen.getByTestId('worker-tabs-scroller').querySelectorAll<HTMLElement>('[data-sortable-id]')]
      .map((row) => row.dataset.sortableId);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = render(<WorkerListToolbar {...props} />);
    expect(order()).toEqual(['worker-1', 'worker-0']);
    view.rerender(<WorkerListToolbar {...props} workers={[workers[2], ...props.workers]} />);
    expect(order()).toEqual(['worker-2', 'worker-1', 'worker-0']);
    const newestFirst = [workers[3], workers[2], ...props.workers];
    view.rerender(<WorkerListToolbar {...props} workers={newestFirst} />);
    const expected = newestFirst.map((item) => item.workerId);
    expect(order()).toEqual(expected);
    view.unmount();
    render(<WorkerListToolbar {...props} workers={newestFirst} />);
    expect(order()).toEqual(expected);
    expect(write).not.toHaveBeenCalled();
    expect(props.onSwitchFocus).not.toHaveBeenCalled();
  });

  it('isolates saved order by account and Lead host and recovers malformed storage', () => {
    const origin = vi.spyOn(sessionOrigin, 'getStickySessionDeviceId').mockReturnValue('host-a');
    setDataOwnerGeneration('owner-a');
    const workers = manyWorkers(2);
    const props = { leadSessionId: 'lead', worker: workers[0], workers,
      selectedWorkerId: workers[0].workerId, activeWorkerCount: 2, softLimit: 5, hardLimit: 8,
      onSwitchFocus: vi.fn(), onOpenCreate: vi.fn(), onArchiveWorker: vi.fn() };
    const order = () => Array.from(screen.getByTestId('worker-tabs-scroller')
      .querySelectorAll('[data-sortable-id]')).map((el) => el.getAttribute('data-sortable-id'));
    const view = render(<WorkerListToolbar {...props} />);
    fireEvent.keyDown(screen.getByTestId('worker-tabs-scroller').querySelector('[data-worker-tab]')!, { key: 'ArrowRight', altKey: true });
    const savedKey = Object.keys(localStorage).find((key) => key.startsWith('orca-worker-tab-order-v1:'))!;
    setDataOwnerGeneration('owner-b');
    view.rerender(<WorkerListToolbar {...props} />);
    expect(order()).toEqual(['worker-0', 'worker-1']);
    setDataOwnerGeneration('owner-a');
    origin.mockReturnValue('host-b');
    view.rerender(<WorkerListToolbar {...props} />);
    expect(order()).toEqual(['worker-0', 'worker-1']);
    origin.mockReturnValue('host-a');
    view.rerender(<WorkerListToolbar {...props} />);
    expect(order()).toEqual(['worker-1', 'worker-0']);
    view.unmount();
    localStorage.setItem(savedKey, '{broken');
    const reopened = render(<WorkerListToolbar {...props} />);
    expect(order()).toEqual(['worker-0', 'worker-1']);
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    fireEvent.keyDown(screen.getByTestId('worker-tabs-scroller').querySelector('[data-worker-tab]')!, { key: 'ArrowRight', altKey: true });
    expect(order()).toEqual(['worker-1', 'worker-0']);
    write.mockRestore();
    reopened.unmount();
  });

  it('uses a bounded step that fits the visible tab strip', () => {
    expect(workerTabsScrollStep(200)).toBe(140);
    expect(workerTabsScrollStep(40)).toBe(80);
  });

  it('keeps edge scroll buttons mounted but disabled', () => {
    renderOverflowToolbar(manyWorkers(2));
    const scroller = screen.getByTestId('worker-tabs-scroller');
    mockScrollerOverflow(scroller, { clientWidth: 400, scrollWidth: 200 });
    fireEvent.scroll(scroller);
    const left = screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersLeftEdge' });
    const right = screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersRightEdge' });
    expect(left.getAttribute('aria-disabled')).toBe('true');
    expect(right.getAttribute('aria-disabled')).toBe('true');
    expect(left.getAttribute('tabindex')).toBe('-1');
    expect(right.getAttribute('tabindex')).toBe('-1');
  });

  it('shows a right arrow when tabs overflow and scrolls one step', () => {
    renderOverflowToolbar();
    const scroller = screen.getByTestId('worker-tabs-scroller');
    const scrollBy = vi.fn();
    mockScrollerOverflow(scroller, { scrollLeft: 0, clientWidth: 200, scrollWidth: 800 });
    scroller.scrollBy = scrollBy;
    fireEvent.scroll(scroller);

    const left = screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersLeftEdge' });
    const right = screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersRight' });
    expect(left.getAttribute('aria-disabled')).toBe('true');
    expect(right.getAttribute('aria-disabled')).toBeNull();
    expect(left.getAttribute('tabindex')).toBe('-1');
    expect(right.getAttribute('tabindex')).toBe('0');
    expect(left.className).toContain('focus-visible:ring-[var(--focus-ring)]');
    expect(right.className).toContain('focus-visible:ring-[var(--focus-ring)]');
    fireEvent.click(right);
    expect(scrollBy).toHaveBeenCalledWith({ left: workerTabsScrollStep(200), behavior: 'smooth' });
  });

  it('shows a left arrow after scrolling and can scroll back', () => {
    renderOverflowToolbar();
    const scroller = screen.getByTestId('worker-tabs-scroller');
    const scrollBy = vi.fn();
    mockScrollerOverflow(scroller, { scrollLeft: 240, clientWidth: 200, scrollWidth: 800 });
    scroller.scrollBy = scrollBy;
    fireEvent.scroll(scroller);

    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersLeft' }));
    expect(scrollBy).toHaveBeenCalledWith({ left: -workerTabsScrollStep(200), behavior: 'smooth' });
  });

  it('keeps keyboard focus on an arrow that reaches the edge', async () => {
    vi.useFakeTimers();
    renderOverflowToolbar();
    const scroller = screen.getByTestId('worker-tabs-scroller');
    mockScrollerOverflow(scroller, { scrollLeft: 0, clientWidth: 200, scrollWidth: 800 });
    fireEvent.scroll(scroller);

    const right = screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersRight' });
    await act(async () => {
      right.focus();
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    mockScrollerOverflow(scroller, { scrollLeft: 600, clientWidth: 200, scrollWidth: 800 });
    fireEvent.scroll(scroller);

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(right.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(right);
    expect(right.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersRightEdge' })).toBe(right);
    expect(right.className).toContain('focus-visible:ring-[var(--focus-ring)]');
  });

  it('keeps keyboard focus on the left arrow after it reaches the start', async () => {
    vi.useFakeTimers();
    renderOverflowToolbar();
    const scroller = screen.getByTestId('worker-tabs-scroller');
    mockScrollerOverflow(scroller, { scrollLeft: 240, clientWidth: 200, scrollWidth: 800 });
    fireEvent.scroll(scroller);

    const left = screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersLeft' });
    await act(async () => {
      left.focus();
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    mockScrollerOverflow(scroller, { scrollLeft: 0, clientWidth: 200, scrollWidth: 800 });
    fireEvent.scroll(scroller);

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(left.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(left);
    expect(left.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersLeftEdge' })).toBe(left);
  });

  it('scrolls instantly for reduced motion users', () => {
    setReducedMotion(true);
    renderOverflowToolbar();
    const scroller = screen.getByTestId('worker-tabs-scroller');
    const scrollBy = vi.fn();
    mockScrollerOverflow(scroller, { scrollLeft: 0, clientWidth: 200, scrollWidth: 800 });
    scroller.scrollBy = scrollBy;
    fireEvent.scroll(scroller);

    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersRight' }));
    expect(scrollBy).toHaveBeenCalledWith({ left: workerTabsScrollStep(200), behavior: 'auto' });

    mockScrollerOverflow(scroller, { scrollLeft: 240, clientWidth: 200, scrollWidth: 800 });
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.scrollWorkersLeft' }));
    expect(scrollBy).toHaveBeenCalledWith({ left: -workerTabsScrollStep(200), behavior: 'auto' });
  });
});
