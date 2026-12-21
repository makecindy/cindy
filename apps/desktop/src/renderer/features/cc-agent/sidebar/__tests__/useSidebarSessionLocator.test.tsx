// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { StrictMode, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { ProjectNode } from '../../lib/projectGrouping';
import {
  findSidebarSessionLocation,
  SidebarSessionLocationContext,
  useExpandLocatedGroup,
  useSidebarSessionLocator,
} from '../useSidebarSessionLocator';

const local = { id: 'task' } as Session;
const remote = { id: 'task', deviceLinkDeviceId: 'phone' } as Session;
const project = { projectKey: 'device:phone:/code', sessions: [remote] } as ProjectNode;
const target = { rowKey: 'phone:task', pinned: false, projectKey: project.projectKey };

function Group({ session, children }: { session: Session; children: React.ReactNode }) {
  const [collapsed, setCollapsed] = useState(true);
  useExpandLocatedGroup(collapsed, [session], () => setCollapsed((value) => !value));
  return collapsed ? null : children;
}

function List({ current = target }: { current?: typeof target | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const { locating, onLocateSession } = useSidebarSessionLocator(current, ref, () => {});
  return (
    <div ref={ref} data-testid="list">
      <button type="button" onClick={onLocateSession}>locate</button>
      <SidebarSessionLocationContext.Provider value={locating}>
        <div data-sidebar-session-row="true" data-sidebar-session-key=":task" aria-current="page" />
        <Group session={local}>other device group</Group>
        <Group session={remote}>
          <Group session={remote}>
            <div data-sidebar-session-row="true" data-sidebar-session-key="phone:task" aria-current="page" />
          </Group>
        </Group>
      </SidebarSessionLocationContext.Provider>
    </div>
  );
}

describe('locating the current sidebar task', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('uses displayed pinned rows, project aliases and the device identity without clearing filters', () => {
    const lists = { pinned: [], projects: [project], dialogues: [local], unclassified: [] };
    expect(findSidebarSessionLocation('task', 'phone', lists)).toEqual(target);
    expect(findSidebarSessionLocation('task', undefined, lists)).toEqual({ rowKey: ':task', pinned: false });
    expect(findSidebarSessionLocation('task', 'other', lists)).toBeNull();
    expect(findSidebarSessionLocation('task', 'phone', {
      ...lists,
      projects: [],
      pinned: [{ kind: 'project', id: 'pin', project, displaySessions: [] }],
    })).toBeNull();
    expect(findSidebarSessionLocation('task', 'phone', {
      ...lists,
      projects: [],
      pinned: [{ kind: 'project', id: 'pin', project, displaySessions: [remote] }],
    })).toEqual({ ...target, pinned: true });
  });

  it('opens only matching groups, centers in the sidebar and can locate the same row again', () => {
    const view = render(<StrictMode><List /></StrictMode>);
    const list = view.getByTestId('list');
    list.scrollTo = vi.fn();
    list.scrollTop = 50;
    list.getBoundingClientRect = () => new DOMRect(0, 100, 250, 400);
    const locate = view.getByRole('button');
    fireEvent.click(locate);
    const row = list.querySelector<HTMLElement>('[data-sidebar-session-key="phone:task"]')!;
    expect(view.queryByText('other device group')).toBeNull();
    row.getBoundingClientRect = () => new DOMRect(0, 672, 240, 40);
    act(() => vi.advanceTimersByTime(32));
    expect(list.scrollTo).toHaveBeenCalledWith({ top: 430, behavior: 'smooth' });
    expect(row.hasAttribute('data-sidebar-located')).toBe(true);
    act(() => vi.advanceTimersByTime(1000));
    fireEvent(list, new Event('scrollend'));
    act(() => vi.advanceTimersByTime(550));
    expect(row.hasAttribute('data-sidebar-located')).toBe(true);
    fireEvent.click(locate);
    act(() => vi.advanceTimersByTime(300));
    expect(list.scrollTo).toHaveBeenCalledTimes(2);
    expect(row.hasAttribute('data-sidebar-located')).toBe(true);
    act(() => vi.advanceTimersByTime(1000));
    expect(row.hasAttribute('data-sidebar-located')).toBe(false);
  });

  it('cancels a pending scroll when the user leaves the task', () => {
    const view = render(<List />);
    const list = view.getByTestId('list');
    list.scrollTo = vi.fn();
    fireEvent.click(view.getByRole('button'));
    view.rerender(<List current={null} />);
    act(() => vi.advanceTimersByTime(32));
    expect(list.scrollTo).not.toHaveBeenCalled();
    expect(list.querySelector('[data-sidebar-located]')).toBeNull();
  });
});
