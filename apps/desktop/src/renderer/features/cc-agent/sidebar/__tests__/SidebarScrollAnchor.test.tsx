// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteSidebarProgrammaticScroll } from '../../lib/sidebarScrollAnchor';
import {
  SidebarScrollAnchorProbe,
  SidebarScrollAnchorProvider,
  useSidebarScrollAnchor,
  type SidebarScrollAnchorTracker,
} from '../SidebarScrollAnchor';

const sortable = vi.hoisted(() => ({ settling: false }));
vi.mock('@/components/sidebar/SortableList', () => ({
  isSortableSettling: () => sortable.settling,
}));

const ROW_HEIGHT = 40;
const VIEWPORT_HEIGHT = 120;

interface Group {
  key: string;
  tasks: string[];
}

const initialGroups: Group[] = [
  { key: 'alpha', tasks: ['a1'] },
  { key: 'beta', tasks: ['b1', 'b2'] },
  { key: 'gamma', tasks: ['g1', 'g2'] },
  { key: 'delta', tasks: ['d1', 'd2'] },
];

function promote(groups: Group[], key: string): Group[] {
  const target = groups.find((group) => group.key === key)!;
  return [target, ...groups.filter((group) => group !== target)];
}

interface SectionHandle {
  setGroups: (groups: Group[]) => void;
}

const ProjectList = forwardRef<
  SectionHandle,
  { groups: Group[]; tracker: SidebarScrollAnchorTracker; renamingTask?: string; sharedTask?: string }
>(function ProjectList({ groups: suppliedGroups, tracker, renamingTask, sharedTask }, ref) {
  const [ownGroups, setGroups] = useState<Group[] | null>(null);
  const groups = ownGroups ?? suppliedGroups;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set(['epsilon']));
  useImperativeHandle(ref, () => ({ setGroups }), []);
  const toggle = (key: string) =>
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div>
      <SidebarScrollAnchorProbe tracker={tracker} />
      {sharedTask ? <div data-scroll-key={`t:${sharedTask}`}>{sharedTask}</div> : null}
      {groups.map((group) => (
        <div key={group.key}>
          <div data-scroll-key={`g:${group.key}`}>
            <button
              type="button"
              onClick={() => toggle(group.key)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                toggle(group.key);
              }}
            >
              {group.key}
            </button>
          </div>
          {collapsed.has(group.key)
            ? null
            : group.tasks.map((task) => (
                <div key={task} data-scroll-key={`t:${task}`}>
                  {task === renamingTask ? <input aria-label={`rename ${task}`} defaultValue={task} /> : task}
                </div>
              ))}
        </div>
      ))}
    </div>
  );
});

function Sidebar({
  groups,
  searchActive = false,
  sectionRef,
  renamingTask,
  sharedTask,
}: {
  groups: Group[];
  searchActive?: boolean;
  sectionRef?: React.Ref<SectionHandle>;
  renamingTask?: string;
  sharedTask?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const tracker = useSidebarScrollAnchor(listRef, { disabled: searchActive });
  return (
    <div ref={listRef} data-testid="sidebar-list">
      <SidebarScrollAnchorProbe tracker={tracker} />
      <ProjectList
        ref={sectionRef}
        groups={groups}
        tracker={tracker}
        renamingTask={renamingTask}
        sharedTask={sharedTask}
      />
    </div>
  );
}

describe('sidebar scroll anchoring', () => {
  let scrollTop = 0;
  let now = 50_000;

  let frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    scrollTop = 0;
    now += 10_000;
    frames = [];
    sortable.settling = false;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
      const list = document.querySelector<HTMLElement>('[data-testid="sidebar-list"]');
      const box = (top: number, height: number, width = 300) =>
        ({ top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
      if (this === list) return box(0, VIEWPORT_HEIGHT);
      const keyed = this.closest('[data-scroll-key]');
      if (!list || !keyed || !list.contains(keyed)) return box(0, 0, 0);
      const rows = [...list.querySelectorAll('[data-scroll-key]')];
      return box(rows.indexOf(keyed) * ROW_HEIGHT - scrollTop, ROW_HEIGHT);
    });
  });

  afterEach(() => {
    document.body.removeAttribute('aria-hidden');
    cleanup();
    vi.restoreAllMocks();
  });

  function listElement(): HTMLElement {
    const list = document.querySelector<HTMLElement>('[data-testid="sidebar-list"]')!;
    if (!Object.getOwnPropertyDescriptor(list, 'scrollTop')) {
      Object.defineProperties(list, {
        scrollTop: { get: () => scrollTop, set: (value: number) => void (scrollTop = value), configurable: true },
        clientHeight: { get: () => VIEWPORT_HEIGHT, configurable: true },
        scrollHeight: {
          get: () => list.querySelectorAll('[data-scroll-key]').length * ROW_HEIGHT,
          configurable: true,
        },
      });
    }
    return list;
  }

  function visibleKeys(): string[] {
    return [...listElement().querySelectorAll<HTMLElement>('[data-scroll-key]')]
      .filter((row) => {
        const { top } = row.getBoundingClientRect();
        return top >= 0 && top < VIEWPORT_HEIGHT;
      })
      .map((row) => row.dataset.scrollKey!);
  }

  it('keeps the rows in view still when a project below the viewport moves above it', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} />);

    expect(listElement().scrollTop).toBe(6 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);
  });

  it('keeps reading the rows that stayed when a visible project moves to the top', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;

    page.rerender(<Sidebar groups={promote(initialGroups, 'gamma')} />);

    expect(listElement().scrollTop).toBe(6 * ROW_HEIGHT);
    expect(visibleKeys().slice(0, 2)).toEqual(['t:b1', 't:b2']);
  });

  it('corrects a reorder that only re-renders the section that owns it', () => {
    const sectionRef = { current: null as SectionHandle | null };
    render(<Sidebar groups={initialGroups} sectionRef={sectionRef} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;

    act(() => sectionRef.current!.setGroups(promote(initialGroups, 'delta')));

    expect(listElement().scrollTop).toBe(6 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);
  });

  it('lets new activity appear at the top when the list is not scrolled', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 0;

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} />);

    expect(listElement().scrollTop).toBe(0);
    expect(visibleKeys()).toEqual(['g:delta', 't:d1', 't:d2']);
  });

  it('leaves the position alone while the user is scrolling and resumes once scrolling settles', () => {
    const sectionRef = { current: null as SectionHandle | null };
    render(<Sidebar groups={initialGroups} sectionRef={sectionRef} />);
    const list = listElement();
    list.scrollTop = 3 * ROW_HEIGHT;
    fireEvent.wheel(list);

    now += 149;
    act(() => sectionRef.current!.setGroups(promote(initialGroups, 'delta')));
    expect(list.scrollTop).toBe(3 * ROW_HEIGHT);

    now += 151;
    act(() => sectionRef.current!.setGroups(promote(promote(initialGroups, 'delta'), 'gamma')));
    expect(list.scrollTop).toBe(3 * ROW_HEIGHT + 3 * ROW_HEIGHT);
  });

  it('does not mistake its own correction for the user scrolling', () => {
    const sectionRef = { current: null as SectionHandle | null };
    render(<Sidebar groups={initialGroups} sectionRef={sectionRef} />);
    const list = listElement();
    list.scrollTop = 3 * ROW_HEIGHT;

    act(() => sectionRef.current!.setGroups(promote(initialGroups, 'delta')));
    expect(list.scrollTop).toBe(6 * ROW_HEIGHT);
    fireEvent.scroll(list);

    act(() => sectionRef.current!.setGroups(initialGroups));
    expect(list.scrollTop).toBe(3 * ROW_HEIGHT);
  });

  it('keeps the header the user clicked in place when its project expands', () => {
    render(<Sidebar groups={initialGroups} />);
    fireEvent.click(document.querySelector('[data-scroll-key="g:beta"] button')!);
    const list = listElement();
    list.scrollTop = 2 * ROW_HEIGHT;
    expect(visibleKeys()).toEqual(['g:beta', 'g:gamma', 't:g1']);

    now += 1_000;
    fireEvent.click(document.querySelector('[data-scroll-key="g:beta"] button')!);

    expect(list.scrollTop).toBe(2 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['g:beta', 't:b1', 't:b2']);
  });

  it('keeps the header the user collapsed in place', () => {
    render(<Sidebar groups={initialGroups} />);
    const list = listElement();
    list.scrollTop = 2 * ROW_HEIGHT;
    expect(visibleKeys()).toEqual(['g:beta', 't:b1', 't:b2']);

    fireEvent.click(document.querySelector('[data-scroll-key="g:beta"] button')!);

    expect(list.scrollTop).toBe(2 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['g:beta', 'g:gamma', 't:g1']);
  });

  it('keeps the row being renamed in place even when most visible rows move elsewhere', () => {
    const page = render(<Sidebar groups={initialGroups} renamingTask="b2" />);
    const list = listElement();
    list.scrollTop = 4 * ROW_HEIGHT;
    expect(visibleKeys()).toEqual(['t:b2', 'g:gamma', 't:g1']);
    act(() => document.querySelector<HTMLInputElement>('input[aria-label="rename b2"]')!.focus());

    page.rerender(<Sidebar groups={promote(initialGroups, 'gamma')} renamingTask="b2" />);

    expect(list.scrollTop).toBe(7 * ROW_HEIGHT);
    expect(visibleKeys()[0]).toBe('t:b2');
  });

  it('stays out of the way while conversation search replaces the list', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} searchActive />);

    expect(listElement().scrollTop).toBe(3 * ROW_HEIGHT);
  });
  it('keeps the header in place when the user expands its project from the keyboard', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    const header = () => document.querySelector('[data-scroll-key="g:beta"] button')!;
    fireEvent.click(header());
    page.rerender(<Sidebar groups={initialGroups} />);
    const list = listElement();
    list.scrollTop = 2 * ROW_HEIGHT;
    now += 1_000;

    fireEvent.keyDown(header(), { key: 'Enter' });

    expect(list.scrollTop).toBe(2 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['g:beta', 't:b1', 't:b2']);
  });

  it('does not anchor at the top even when a row has keyboard focus', () => {
    const page = render(<Sidebar groups={initialGroups} renamingTask="a1" />);
    const list = listElement();
    act(() => document.querySelector<HTMLInputElement>('input[aria-label="rename a1"]')!.focus());

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} renamingTask="a1" />);

    expect(list.scrollTop).toBe(0);
    expect(visibleKeys()).toEqual(['g:delta', 't:d1', 't:d2']);
  });

  it('measures the same copy of a task that is listed twice', () => {
    const page = render(<Sidebar groups={initialGroups} sharedTask="b1" />);
    const list = listElement();
    list.scrollTop = 4 * ROW_HEIGHT;
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);
    fireEvent.click(document.querySelectorAll('[data-scroll-key="t:b1"]')[1]);

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} sharedTask="b1" />);

    expect(list.scrollTop).toBe(7 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);
  });

  it('ignores a detached project row even when the same task is still listed elsewhere', () => {
    const page = render(<Sidebar groups={initialGroups} sharedTask="b1" />);
    const list = listElement();
    list.scrollTop = 4 * ROW_HEIGHT;
    const projectCopy = list.querySelectorAll('[data-scroll-key="t:b1"]')[1];
    fireEvent.click(projectCopy);

    page.rerender(<Sidebar groups={initialGroups.map((group) => group.key === 'beta'
      ? { ...group, tasks: ['replacement', 'b2'] }
      : group)} sharedTask="b1" />);

    expect(projectCopy.isConnected).toBe(false);
    expect(list.scrollTop).toBe(4 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['t:replacement', 't:b2', 'g:gamma']);
  });

  it('does not count a correction as user scrolling during a following reorder', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    const list = listElement();
    list.scrollTop = 3 * ROW_HEIGHT;
    Object.defineProperty(list, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        list.dispatchEvent(new Event('scroll'));
      },
    });

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} />);
    expect(list.scrollTop).toBe(6 * ROW_HEIGHT);
    page.rerender(<Sidebar groups={initialGroups} />);

    expect(list.scrollTop).toBe(3 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);
  });

  it('leaves a drag-and-drop reorder where the user dropped it', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;
    sortable.settling = true;

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} />);

    expect(listElement().scrollTop).toBe(3 * ROW_HEIGHT);
  });

  it('does not interrupt a scroll the sidebar just started on its own', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;
    noteSidebarProgrammaticScroll();

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} />);
    expect(listElement().scrollTop).toBe(3 * ROW_HEIGHT);

    now += 150;
    page.rerender(<Sidebar groups={initialGroups} />);
    expect(listElement().scrollTop).toBe(0);
  });

  it('keeps anchoring while a dialog hides the rest of the app from assistive tech', () => {
    const page = render(<Sidebar groups={initialGroups} />);
    listElement().scrollTop = 3 * ROW_HEIGHT;
    document.body.setAttribute('aria-hidden', 'true');

    page.rerender(<Sidebar groups={promote(initialGroups, 'delta')} />);

    expect(listElement().scrollTop).toBe(6 * ROW_HEIGHT);
  });

  it('keeps the visible rows still while a project above them animates open', () => {
    render(<Sidebar groups={initialGroups} />);
    const list = listElement();
    list.scrollTop = 3 * ROW_HEIGHT;
    const collapse = document.querySelector('[data-scroll-key="g:alpha"]')!.parentElement!;
    const transition = (type: string) =>
      collapse.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { propertyName: 'grid-template-rows' }));

    transition('transitionrun');
    const grown = document.createElement('div');
    grown.setAttribute('data-scroll-key', 't:a0');
    collapse.insertBefore(grown, collapse.children[1]);
    frames.shift()!(now);

    expect(list.scrollTop).toBe(4 * ROW_HEIGHT);
    expect(visibleKeys()).toEqual(['t:b1', 't:b2', 'g:gamma']);

    transition('transitionend');
    frames.shift()!(now);
    expect(frames).toHaveLength(0);
    grown.remove();
  });

  it.each(['wheel input', 'programmatic scroll', 'scrollbar movement'])('discards an animation snapshot after %s', (input) => {
    render(<Sidebar groups={initialGroups} />);
    const list = listElement();
    list.scrollTop = 3 * ROW_HEIGHT;
    const collapse = list.querySelector('[data-scroll-key="g:alpha"]')!.parentElement!;
    collapse.dispatchEvent(Object.assign(new Event('transitionrun', { bubbles: true }), { propertyName: 'grid-template-rows' }));
    const grown = document.createElement('div');
    grown.setAttribute('data-scroll-key', 't:a0');
    collapse.insertBefore(grown, collapse.children[1]);
    const targetTop = input === 'scrollbar movement' ? 3 * ROW_HEIGHT + 16 : 3 * ROW_HEIGHT;
    if (input === 'wheel input') fireEvent.wheel(list, { deltaY: 16 });
    if (input === 'programmatic scroll') noteSidebarProgrammaticScroll();
    list.scrollTop = targetTop;

    frames.shift()!(now);

    expect(list.scrollTop).toBe(targetTop);
  });

  it('keeps reading visible rows when expanding content is still clipped above them', () => {
    render(<Sidebar groups={initialGroups} />);
    const list = listElement();
    const initialScroll = 3 * ROW_HEIGHT;
    list.scrollTop = initialScroll;
    const collapse = list.querySelector('[data-scroll-key="g:alpha"]')!.parentElement!;
    const clip = document.createElement('div');
    clip.setAttribute('data-sidebar-section-clip', '');
    let heightShift = 0;
    const rect = (top: number, height = ROW_HEIGHT) => new DOMRect(0, top + initialScroll - scrollTop, 300, height);
    vi.spyOn(clip, 'getBoundingClientRect').mockImplementation(() => rect(-2 * ROW_HEIGHT, ROW_HEIGHT + heightShift));
    const readingRows = [...list.querySelectorAll<HTMLElement>('[data-scroll-key^="t:b"], [data-scroll-key="g:gamma"]')];
    for (const row of readingRows) {
      const firstTop = row.getBoundingClientRect().top;
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(firstTop + heightShift));
    }
    collapse.appendChild(clip);
    for (const [index, key] of ['a0', 'a2', 'a3'].entries()) {
      const row = document.createElement('div');
      row.setAttribute('data-scroll-key', key);
      clip.appendChild(row);
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(index * ROW_HEIGHT));
    }
    fireEvent.pointerMove(list, { clientY: 12 });
    clip.dispatchEvent(Object.assign(new Event('transitionrun', { bubbles: true }), { propertyName: 'grid-template-rows' }));
    heightShift = 16;

    frames.shift()!(now);

    expect(list.scrollTop).toBe(initialScroll + 16);
    expect(readingRows[0].getBoundingClientRect().top).toBe(0);
  });

  it('skips layout measurement when layoutKey is unchanged and resumes when layoutKey changes', () => {
    function KeyedSidebar({ groups, activeTask }: { groups: Group[]; activeTask: string }) {
      const listRef = useRef<HTMLDivElement>(null);
      const tracker = useSidebarScrollAnchor(listRef, { disabled: false });
      const layoutKey = groups.map((group) => `${group.key}:${group.tasks.join(',')}`).join('|');
      return (
        <div ref={listRef} data-testid="sidebar-list" data-active={activeTask}>
          <SidebarScrollAnchorProbe tracker={tracker} layoutKey={layoutKey} />
          {groups.map((group) => (
            <div key={group.key}>
              <div data-scroll-key={`g:${group.key}`}>{group.key}</div>
              {group.tasks.map((task) => (
                <div key={task} data-scroll-key={`t:${task}`} data-selected={task === activeTask ? 'true' : undefined}>
                  {task}
                </div>
              ))}
            </div>
          ))}
        </div>
      );
    }

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const page = render(<KeyedSidebar groups={initialGroups} activeTask="b1" />);
    listElement().scrollTop = 3 * ROW_HEIGHT;
    rectSpy.mockClear();

    page.rerender(<KeyedSidebar groups={initialGroups} activeTask="b2" />);

    expect(rectSpy).not.toHaveBeenCalled();
    expect(listElement().scrollTop).toBe(3 * ROW_HEIGHT);

    page.rerender(<KeyedSidebar groups={promote(initialGroups, 'delta')} activeTask="b2" />);

    expect(rectSpy).toHaveBeenCalled();
    expect(listElement().scrollTop).toBe(6 * ROW_HEIGHT);
  });

  it('anchors via SidebarScrollAnchorProvider when a nested list reveals a hidden row without changing parent order', () => {
    function CollapsibleChildList({ tasks, revealed }: { tasks: string[]; revealed: boolean }) {
      const visible = revealed ? tasks : tasks.slice(0, 1);
      return (
        <>
          <SidebarScrollAnchorProbe layoutKey={visible.join(',')} />
          {visible.map((task) => (
            <div key={task} data-scroll-key={`t:${task}`}>
              {task}
            </div>
          ))}
        </>
      );
    }

    function ProviderSidebar({ revealed, activeTask }: { revealed: boolean; activeTask: string }) {
      const listRef = useRef<HTMLDivElement>(null);
      const tracker = useSidebarScrollAnchor(listRef, { disabled: false });
      return (
        <div ref={listRef} data-testid="sidebar-list" data-active={activeTask}>
          <SidebarScrollAnchorProvider tracker={tracker}>
            <SidebarScrollAnchorProbe tracker={tracker} layoutKey="static-parent" />
            <div data-scroll-key="g:alpha">alpha</div>
            <CollapsibleChildList tasks={['a1', 'a2']} revealed={revealed} />
            <div data-scroll-key="g:beta">beta</div>
            <div data-scroll-key="t:b1">b1</div>
            <div data-scroll-key="t:b2">b2</div>
            <div data-scroll-key="g:gamma">gamma</div>
          </SidebarScrollAnchorProvider>
        </div>
      );
    }

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const page = render(<ProviderSidebar revealed={false} activeTask="b1" />);
    listElement().scrollTop = 2 * ROW_HEIGHT;
    rectSpy.mockClear();

    page.rerender(<ProviderSidebar revealed={false} activeTask="b2" />);
    expect(rectSpy).not.toHaveBeenCalled();
    expect(listElement().scrollTop).toBe(2 * ROW_HEIGHT);

    page.rerender(<ProviderSidebar revealed={true} activeTask="b2" />);
    expect(rectSpy).toHaveBeenCalled();
    expect(listElement().scrollTop).toBe(3 * ROW_HEIGHT);
  });
});
