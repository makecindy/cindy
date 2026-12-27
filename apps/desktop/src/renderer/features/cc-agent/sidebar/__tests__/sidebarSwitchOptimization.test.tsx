// @vitest-environment jsdom
import { Profiler, memo, useCallback, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureSidebarScrollSnapshot,
  hasSidebarLayoutMutation,
  sidebarScrollCorrection,
} from '../../lib/sidebarScrollAnchor';
import {
  SidebarScrollAnchorProbe,
  useSidebarScrollAnchor,
} from '../SidebarScrollAnchor';
import {
  resolveSidebarSessionClickAction,
  type SidebarClickModifiers,
} from '@/lib/sidebarNewWindowActivation';

const sortable = vi.hoisted(() => ({ settling: false }));
vi.mock('@/components/sidebar/SortableList', () => ({
  isSortableSettling: () => sortable.settling,
}));

const ROW_HEIGHT = 36;
const VIEWPORT_HEIGHT = 360;

describe('sidebarScrollAnchor performance and layout mutation guard', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('classifies paint-only active/selection class toggles as non-layout mutations and structural changes as layout mutations', () => {
    const row = document.createElement('div');
    row.className =
      'group relative flex h-8 w-full items-center bg-sidebar-item-active [--task-tag-ring-bg:hsl(var(--sidebar-item-active))] text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)] ring-1 ring-inset ring-[var(--focus-ring-soft)]';
    const paintRecord = {
      type: 'attributes',
      target: row,
      attributeName: 'class',
      oldValue:
        'group relative flex h-8 w-full items-center text-foreground hover:bg-sidebar-item-hover opacity-90 saturate-[0.88]',
    } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([])).toBe(false);
    expect(hasSidebarLayoutMutation([paintRecord])).toBe(false);

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-[var(--sidebar-item-active-border)] !bg-sidebar-item-active [--task-tag-ring-bg:hsl(var(--sidebar-item-active))] text-sidebar-item-active-foreground text-[color-mix(in_srgb,currentColor_80%,transparent)] opacity-0 enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]';
    const cardPaintRecord = {
      type: 'attributes',
      target: card,
      attributeName: 'class',
      oldValue:
        'rounded-xl border border-sidebar-border [--task-tag-ring-bg:var(--surface-elevated)] hover:!bg-sidebar-item-hover text-[var(--text-secondary)] group-hover/card:opacity-0 group-hover/card:saturate-100 enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:hsl(var(--sidebar-item-hover))]',
    } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([cardPaintRecord])).toBe(false);

    const collapseDiv = document.createElement('div');
    collapseDiv.className = 'grid grid-rows-[0fr]';
    const collapseRecord = {
      type: 'attributes',
      target: collapseDiv,
      attributeName: 'class',
      oldValue: 'grid grid-rows-[1fr]',
    } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([collapseRecord])).toBe(true);

    const fontResizeDiv = document.createElement('div');
    fontResizeDiv.className = 'text-lg';
    const fontResizeRecord = {
      type: 'attributes',
      target: fontResizeDiv,
      attributeName: 'class',
      oldValue: 'text-sm',
    } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([fontResizeRecord])).toBe(true);

    const childListRecord = { type: 'childList', target: row } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([childListRecord])).toBe(true);

    const textRecord = { type: 'characterData', target: row } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([textRecord])).toBe(true);

    const styleRecord = {
      type: 'attributes',
      target: row,
      attributeName: 'style',
      oldValue: '',
    } as unknown as MutationRecord;
    expect(hasSidebarLayoutMutation([styleRecord])).toBe(true);
  });

  it('bounds getBoundingClientRect measurements on a 1,000-row list across top, middle, and bottom scroll positions', () => {
    const list = document.createElement('div');
    document.body.appendChild(list);
    const rows: HTMLDivElement[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const el = document.createElement('div');
      el.setAttribute('data-scroll-key', `t:row-${i}`);
      list.appendChild(el);
      rows.push(el);
    }
    let scrollTop = 0;
    Object.defineProperties(list, {
      scrollTop: { get: () => scrollTop, set: (v: number) => { scrollTop = v; }, configurable: true },
      clientHeight: { value: VIEWPORT_HEIGHT, configurable: true },
      scrollHeight: { value: rows.length * ROW_HEIGHT, configurable: true },
    });

    const rowIndex = new Map<Element, number>(rows.map((el, idx) => [el, idx]));
    let rectCalls = 0;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      rectCalls += 1;
      if (this === list) return new DOMRect(0, 0, 280, VIEWPORT_HEIGHT);
      const idx = rowIndex.get(this);
      if (idx === undefined) return new DOMRect(0, 0, 0, 0);
      return new DOMRect(0, idx * ROW_HEIGHT - scrollTop, 280, ROW_HEIGHT);
    });

    for (const targetRow of [5, 500, 980]) {
      scrollTop = targetRow * ROW_HEIGHT;
      rectCalls = 0;
      const preferred = rows[targetRow + 2] ?? rows[targetRow];
      const snapshot = captureSidebarScrollSnapshot(list, {
        pointerClientY: null,
        preferredElement: preferred,
      });
      expect(snapshot).not.toBeNull();
      expect(snapshot!.visibleRows.length).toBeGreaterThanOrEqual(8);
      expect(snapshot!.visibleRows.length).toBeLessThanOrEqual(11);
      expect(snapshot!.preferredKey).not.toBeNull();
      expect(rectCalls).toBeLessThan(120);

      rectCalls = 0;
      const sameShift = sidebarScrollCorrection(list, snapshot!);
      expect(sameShift).toBeNull();
      expect(rectCalls).toBe(2);

      rowIndex.set(preferred, (rowIndex.get(preferred) ?? targetRow) + 3);
      rectCalls = 0;
      const movedShift = sidebarScrollCorrection(list, snapshot!);
      expect(movedShift).toBe(scrollTop + 3 * ROW_HEIGHT);
      expect(rectCalls).toBe(2);
      rowIndex.set(preferred, targetRow + 2);
    }

    scrollTop = 500 * ROW_HEIGHT;
    const preferred = rows[502];
    const snapBeforeDetach = captureSidebarScrollSnapshot(list, {
      pointerClientY: null,
      preferredElement: preferred,
    })!;
    preferred.remove();
    for (let i = 500; i <= 512; i += 1) {
      if (i !== 502) rowIndex.set(rows[i], i + 2);
    }
    const fallbackNext = sidebarScrollCorrection(list, snapBeforeDetach);
    expect(fallbackNext).toBe(500 * ROW_HEIGHT + 2 * ROW_HEIGHT);
  });

  it('skips post-commit layout reads on pure active-row paint toggles while preserving scroll anchoring on real mutations', () => {
    let scrollTop = 40 * ROW_HEIGHT;
    let rectCalls = 0;
    let now = 50_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    function ListHarness({
      items,
      activeId,
      collapsed,
    }: {
      items: string[];
      activeId: string;
      collapsed?: boolean;
    }) {
      const listRef = useRef<HTMLDivElement>(null);
      const tracker = useSidebarScrollAnchor(listRef, { disabled: false });
      return (
        <div ref={listRef} data-testid="opt-sidebar-list">
          <SidebarScrollAnchorProbe tracker={tracker} />
          <div className={collapsed ? 'grid grid-rows-[0fr]' : 'grid grid-rows-[1fr]'}>
            {items.map((id) => (
              <div
                key={id}
                data-scroll-key={`t:${id}`}
                className={
                  id === activeId
                    ? 'flex h-8 items-center bg-sidebar-item-active text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]'
                    : 'flex h-8 items-center text-foreground hover:bg-sidebar-item-hover'
                }
              >
                {id}
              </div>
            ))}
          </div>
        </div>
      );
    }

    const baseItems = Array.from({ length: 120 }, (_, i) => `s-${i}`);
    const page = render(<ListHarness items={baseItems} activeId="s-42" />);
    const list = page.getByTestId('opt-sidebar-list');
    Object.defineProperties(list, {
      scrollTop: { get: () => scrollTop, set: (v: number) => { scrollTop = v; }, configurable: true },
      clientHeight: { value: VIEWPORT_HEIGHT, configurable: true },
      scrollHeight: {
        get: () => list.querySelectorAll('[data-scroll-key]').length * ROW_HEIGHT,
        configurable: true,
      },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      rectCalls += 1;
      if (this === list) return new DOMRect(0, 0, 280, VIEWPORT_HEIGHT);
      const all = Array.from(list.querySelectorAll('[data-scroll-key]'));
      const idx = all.indexOf(this);
      return idx < 0 ? new DOMRect(0, 0, 0, 0) : new DOMRect(0, idx * ROW_HEIGHT - scrollTop, 280, ROW_HEIGHT);
    });

    fireEvent.scroll(list);
    now += 200;

    const beforePaintOnlyCalls = rectCalls;
    page.rerender(<ListHarness items={baseItems} activeId="s-43" />);
    const paintOnlyCalls = rectCalls - beforePaintOnlyCalls;
    expect(scrollTop).toBe(40 * ROW_HEIGHT);
    expect(paintOnlyCalls).toBeGreaterThan(0);
    expect(paintOnlyCalls).toBeLessThan(40);

    const promoted = ['s-119', 's-118', ...baseItems.slice(0, 118)];
    page.rerender(<ListHarness items={promoted} activeId="s-43" />);
    expect(scrollTop).toBe(42 * ROW_HEIGHT);
  });
});

describe('CCAgentSidebarUpper ref-backed selectionAnchorSessionId and Profiler render isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('commits zero extra sidebar renders on ordinary clicks across 120 rows and preserves full multi-select state machine', () => {
    const rowCommits = new Map<string, number>();
    let shellCommits = 0;

    const MemoRow = memo(function MemoRow({
      id,
      active,
      selected,
      onClick,
    }: {
      id: string;
      active: boolean;
      selected: boolean;
      onClick: (id: string, modifiers?: SidebarClickModifiers) => void;
    }) {
      rowCommits.set(id, (rowCommits.get(id) ?? 0) + 1);
      return (
        <button
          type="button"
          data-session-id={id}
          data-sidebar-session-row="true"
          aria-current={active ? 'page' : undefined}
          aria-pressed={selected || undefined}
          onClick={(e) =>
            onClick(id, {
              shiftKey: e.shiftKey,
              metaKey: e.metaKey,
              ctrlKey: e.ctrlKey,
              altKey: e.altKey,
              button: e.button,
            })
          }
        >
          {id}
        </button>
      );
    });

    const navigated: string[] = [];
    const openedInNewWindow: string[] = [];

    function SidebarShell({ visibleIds, platform }: { visibleIds: string[]; platform: 'darwin' | 'win32' }) {
      const [activeId, setActiveId] = useState(visibleIds[0]);
      const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
      const selectedIdsRef = useRef(selectedIds);
      selectedIdsRef.current = selectedIds;
      const selectionAnchorSessionIdRef = useRef<string | null>(null);
      const setSelectionAnchorSessionId = useCallback(
        (next: string | null | ((prev: string | null) => string | null)) => {
          selectionAnchorSessionIdRef.current =
            typeof next === 'function' ? next(selectionAnchorSessionIdRef.current) : next;
        },
        [],
      );
      const visibleIdsRef = useRef(visibleIds);
      visibleIdsRef.current = visibleIds;

      const handleClick = useCallback(
        (id: string, modifiers?: SidebarClickModifiers) => {
          const action = resolveSidebarSessionClickAction({
            id,
            modifiers,
            selectedIds: selectedIdsRef.current,
            anchorId: selectionAnchorSessionIdRef.current,
            getVisibleIds: () => visibleIdsRef.current,
            platform,
          });
          if (action.kind === 'update-selection') {
            setSelectedIds(action.selectedIds);
            setSelectionAnchorSessionId(action.anchorId);
            return;
          }
          if (action.kind === 'open-new-window') {
            openedInNewWindow.push(id);
            return;
          }
          if (action.clearSelection) setSelectedIds(new Set());
          setSelectionAnchorSessionId(action.anchorId);
          navigated.push(id);
          setActiveId(id);
        },
        [platform, setSelectionAnchorSessionId],
      );

      return (
        <Profiler
          id="sidebar-shell"
          onRender={() => {
            shellCommits += 1;
          }}
        >
          <div
            onKeyDown={(e) => {
              if (e.key === 'Escape' && selectedIdsRef.current.size > 0) {
                setSelectedIds(new Set());
                setSelectionAnchorSessionId(null);
              }
            }}
          >
            {visibleIds.map((id) => (
              <MemoRow
                key={id}
                id={id}
                active={id === activeId}
                selected={selectedIds.has(id)}
                onClick={handleClick}
              />
            ))}
          </div>
        </Profiler>
      );
    }

    const allIds = Array.from({ length: 120 }, (_, i) => `task-${i}`);
    const view = render(<SidebarShell visibleIds={allIds} platform="win32" />);
    shellCommits = 0;
    rowCommits.clear();

    fireEvent.click(view.getByText('task-10'));
    expect(shellCommits).toBe(1);
    expect(navigated).toEqual(['task-10']);
    expect([...rowCommits.keys()].sort()).toEqual(['task-0', 'task-10']);

    shellCommits = 0;
    rowCommits.clear();
    fireEvent.click(view.getByText('task-13'), { shiftKey: true });
    expect(shellCommits).toBe(1);
    expect(view.getByText('task-10').getAttribute('aria-pressed')).toBe('true');
    expect(view.getByText('task-11').getAttribute('aria-pressed')).toBe('true');
    expect(view.getByText('task-12').getAttribute('aria-pressed')).toBe('true');
    expect(view.getByText('task-13').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(view.getByText('task-11'));
    expect(view.getByText('task-11').getAttribute('aria-pressed')).toBeNull();
    expect(view.getByText('task-12').getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(view.getByText('task-12'), { key: 'Escape' });
    expect(view.getByText('task-12').getAttribute('aria-pressed')).toBeNull();

    fireEvent.click(view.getByText('task-20'), { ctrlKey: true, button: 0 });
    expect(openedInNewWindow).toEqual(['task-20']);

    const filteredIds = allIds.filter((id) => id !== 'task-10');
    view.rerender(<SidebarShell visibleIds={filteredIds} platform="win32" />);
    act(() => {
      fireEvent.click(view.getByText('task-15'), { shiftKey: true });
    });
    expect(view.getByText('task-15').getAttribute('aria-pressed')).toBe('true');
  });
});
