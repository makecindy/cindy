// @vitest-environment jsdom

import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getToastSnapshot, subscribeToastStore, toast } from '@/lib/toast';
import { Toast } from '@/components/ui/toast/Toast';
import { useTeammateMarks } from '@/features/bots/sidebarUnread';
import { useTaskMarks, useVisibleTaskKind, useVisibleNotifications } from '@/features/cc-agent/sidebar/localTaskMarks';
import type { BotProfile } from '@/features/bots/botStore';
import type { BotGroupSummary } from '../../../../shared/botGroupChat';
import { BotDmThreadIndexRows } from '@/features/bots/BotDmThreadIndexRows';
import { useThreadMarks } from '@/features/bots/sidebarUnread';
import type { AutomationScheduleSessionInfo } from '@/features/cc-agent/lib/automationSidebarGrouping';
import { ClearLocalUnread } from '../ClearLocalUnread';
import { clearLocalUnread, unreadSnapshot, useLocalUnreadSource } from '../localUnread';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: { cleared: number; skipped: number }) =>
      args ? String(args.cleared ?? args.skipped) : key,
  }),
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  sessionDoneEvent: (id: string) => id,
  useSessionAttentionKinds: () => new Map([['project', 'done'], ['background', 'done'], ['approval', 'awaiting']]),
}));

function Fixture({ version = 1, read = false }: { version?: number; read?: boolean }) {
  const messages = useSyncExternalStore(subscribeToastStore, getToastSnapshot);
  const bot = {
    id: 'mate', canonicalSessionId: 'main', lastMessageAt: 1, unreadMessageIds: [String(version)],
    sessions: [{ role: 'thread', id: 'thread', lastMessageAt: 1, unreadCount: read ? 0 : 1, unreadMessageIds: ['a'] }],
  } as BotProfile;
  const group = {
    id: 'chat', serverUnread: { count: 1, mentioned: false },
    unreadEvents: [{ root: '', id: String(version), mentioned: false, listed: true }],
  } as BotGroupSummary;
  const { unread, groupUnread } = useTeammateMarks([bot], { mate: 1 }, [group], [], '');
  const info: AutomationScheduleSessionInfo = {
    scheduleId: 'schedule', scheduleName: 'Report', hasUnreadRun: true,
    unreadRunIds: [String(version)], unreadFailedRunIds: [], hasUnreadFailedRun: false,
  };
  const schedules = new Map([['auto', info]]);
  useTaskMarks(schedules, new Map(), []);
  const notifications = useVisibleNotifications(new Set(['project', 'background', 'approval', 'auto']),
    schedules, new Map(), [], new Map());
  const kind = useVisibleTaskKind('project', 'done');
  return (
    <>
      <ClearLocalUnread />
      <output data-testid="badges">
        {[unread.mate, groupUnread(group).count, notifications.size - Number(notifications.has('auto')), Number(notifications.has('auto')), kind].join('|')}
      </output>
      {messages.filter(item => !item.exiting).map(item => <Toast key={item.id} item={item} />)}
    </>
  );
}

beforeEach(() => setDataOwnerGeneration('a'));
afterEach(() => {
  cleanup();
  toast.dismissAll();
  setDataOwnerGeneration(null);
});

const clear = () => fireEvent.click(screen.getByRole('button', { name: 'localUnread.clear' }));
const undo = () => fireEvent.click(screen.getByRole('button', { name: 'shortcuts.toast.undo' }));
const badges = () => screen.getByTestId('badges').textContent;

it('counts independent marks, keeps approvals, and restores the original sidebar', () => {
  render(<Fixture />);
  expect(badges()).toBe('2|1|3|1|done');
  clear();
  expect(screen.getByText('6 · 1')).toBeTruthy();
  expect(badges()).toBe('0|0|1|0|');
  undo();
  expect(badges()).toBe('2|1|3|1|done');
});

it('exposes equal-count replacements and never restores an actively read topic', () => {
  const view = render(<Fixture />);
  clear();
  view.rerender(<Fixture version={2} read />);
  expect(badges()).toBe('1|1|1|1|');
  undo();
  expect(badges()).toBe('1|1|3|1|done');
});

function Source({ data, source = 'fixture', read = false }: { data: string[]; source?: string; read?: boolean }) {
  const hidden = useLocalUnreadSource(new Map(data.map(id => [id, id || null])), source, unreadSnapshot(data), {
    positions: new Map([['a', { scope: 'chat', through: 1n }]]),
    watermarks: new Map(read ? [['chat', 1n]] : []),
  });
  return <output>{data.filter(id => !hidden.has(id)).join(',') || 'empty'}</output>;
}

function hide() {
  let result!: ReturnType<typeof clearLocalUnread>;
  act(() => { result = clearLocalUnread(); });
  return result;
}

it('retires a read event before a late response and does not undo it', () => {
  const first = ['a', 'b'];
  const view = render(<Source data={first} />);
  const batch = hide();
  expect(batch.cleared).toBe(2);
  expect(hide().cleared).toBe(0);
  view.rerender(<Source data={['b']} read />);
  view.rerender(<Source data={first} />);
  act(() => batch.undo());
  expect(screen.getByText('b')).toBeTruthy();
  view.rerender(<Source data={['a', 'b', 'c']} />);
  expect(screen.getByText('b,c')).toBeTruthy();
});

it('preserves hidden events across unmount, rejects old owner props and isolates undo batches', () => {
  const data = ['id'];
  const view = render(<Source data={data} />);
  const first = hide();
  view.rerender(<Source source="other" data={['other']} />);
  view.rerender(<Source data={data} />);
  expect(screen.getByText('empty')).toBeTruthy();
  act(() => setDataOwnerGeneration('b'));
  expect(hide().cleared).toBe(0);
  view.rerender(<Source data={['id']} />);
  const second = hide();
  expect(second.cleared).toBe(1);
  act(() => first.undo());
  expect(screen.getByText('empty')).toBeTruthy();
  act(() => second.undo());
  expect(screen.getByText('id')).toBeTruthy();
});

it('leaves unsupported sources visible without an undo action', () => {
  render(<><ClearLocalUnread /><Source data={['']} /></>);
  clear();
  const result = getToastSnapshot().find(item => !item.exiting);
  expect(result?.message).toBe('0 · 1');
  expect(result?.action).toBeUndefined();
});

function Topics({ main, ids }: { main: boolean; ids: string[] }) {
  const events = ids.map(id => ({ id, seq: id === 'a' ? '1' : id === 'b' ? '2' : '3', mentioned: false }));
  const group = {
    id: 'g', serverUnread: { count: Number(main), mentioned: false },
    unreadEvents: [
      ...(main ? [{ id: 'main', root: '', listed: true, mentioned: false }] : []),
      ...events.map(event => ({ ...event, root: 'r', listed: false })),
    ],
  } as BotGroupSummary;
  const { groupUnread } = useTeammateMarks([], {}, [group], [], '');
  const topic = useThreadMarks('g', 'r', { count: ids.length, events, mentioned: false });
  return <output>{groupUnread(group).count}/{topic.count}</output>;
}

it.each([false, true])('deduplicates topic IDs with the list and recomputes partial unread, main=%s', main => {
  const view = render(<Topics main={main} ids={['a', 'b']} />);
  const batch = hide();
  expect(batch.cleared).toBe(2 + Number(main));
  expect(screen.getByText('0/0')).toBeTruthy();
  view.rerender(<Topics main={main} ids={['b', 'new']} />);
  expect(screen.getByText('0/1')).toBeTruthy();
  act(() => batch.undo());
  expect(screen.getByText(Number(main) + '/2')).toBeTruthy();
});

it('keeps the DM topic row and parent count in sync', () => {
  const view = render(<><Fixture /><BotDmThreadIndexRows pins={new Map([['pinned', '2026-01-01T00:00:00Z']])} topics={[{
    sessionId: 'recent', title: 'Recent', updatedAt: 2, unreadCount: 0,
  }, {
    sessionId: 'pinned', title: 'Pinned', updatedAt: 0, unreadCount: 0,
  }, {
    sessionId: 'thread', title: 'Reply', updatedAt: 1, unreadCount: 1, unreadMessageIds: ['a'],
  }]} onOpen={vi.fn()} /></>);
  const order = () => Array.from(view.container.querySelectorAll('[data-topic-session]'), row => row.getAttribute('data-topic-session'));
  expect(view.container.querySelector('[data-topic-unread]')).toBeTruthy();
  expect(order()).toEqual(['pinned', 'thread', 'recent']);
  const batch = hide();
  expect(view.container.querySelector('[data-topic-unread]')).toBeNull();
  expect(order()).toEqual(['pinned', 'thread', 'recent']);
  act(() => batch.undo());
  expect(view.container.querySelector('[data-topic-unread]')).toBeTruthy();
  expect(order()).toEqual(['pinned', 'thread', 'recent']);
});

function TaskFixture({ failed }: { failed: boolean }) {
  const info: AutomationScheduleSessionInfo = {
    scheduleId: 'schedule', scheduleName: 'Report', hasUnreadRun: true, unreadRunIds: ['1', '2'],
    hasUnreadFailedRun: failed, unreadFailedRunIds: failed ? ['2'] : [],
  };
  const schedules = new Map([['project', info]]);
  useTaskMarks(schedules, new Map([['device1', info], ['device2', info]]), []);
  const visible = useVisibleNotifications(new Set(['project']), schedules, new Map(), [], new Map());
  return <output>{visible.size}</output>;
}

it.each([false, true])('counts successful runs apart from done and preserves failed runs, mixed=%s', failed => {
  render(<TaskFixture failed={failed} />);
  expect(hide()).toMatchObject({ cleared: failed ? 3 : 4, skipped: failed ? 6 : 5 });
  expect(screen.getByText(failed ? '1' : '0')).toBeTruthy();
});

it.each([2, 4097])('keeps undo across late partial snapshots of %i active IDs', size => {
  const ids = Array.from({ length: size }, (_, i) => String(i));
  const view = render(<Source data={ids} />);
  const batch = hide();
  view.rerender(<Source data={['0']} />);
  view.rerender(<Source data={[...ids]} />);
  expect(screen.getByText('empty')).toBeTruthy();
  act(() => batch.undo());
  expect(screen.getByRole('status').textContent?.split(',')).toHaveLength(size);
});

it('does not retire marks when just one source loses coverage', () => {
  const renderBoth = (data: string[]) => <><Source data={data} /><Source source="second" data={['a']} /></>;
  const view = render(renderBoth(['a']));
  const batch = hide();
  view.rerender(renderBoth([]));
  act(() => batch.undo());
  expect(screen.getByText('a')).toBeTruthy();
});

function GroupList({ size }: { size: number }) {
  const group = {
    id: 'group', serverUnread: { count: 0, mentioned: false },
    ...(size >= 100 ? { unreadEventsTruncated: true } : {
      unreadEvents: Array.from({ length: size }, (_, i) => ({
        root: 'root', id: String(i), mentioned: false, listed: false,
      })),
    }),
  } as BotGroupSummary;
  useTeammateMarks([], {}, [group], [], '');
  return null;
}

it('reports a truncated unmounted thread and keeps undo through the cap', () => {
  const view = render(<GroupList size={1} />);
  const batch = hide();
  view.rerender(<GroupList size={100} />);
  expect(hide().skipped).toBe(1);
  view.rerender(<GroupList size={99} />);
  act(() => batch.undo());
  expect(hide().cleared).toBe(99);
});

it('counts missing canonical sessions separately', () => {
  function Missing() {
    useTeammateMarks(['x', 'y'].map(id => ({ id, sessions: [] } as unknown as BotProfile)), { x: 1, y: 1 }, [], [], '');
    return null;
  }
  render(<Missing />);
  expect(hide().skipped).toBe(2);
});

it('retires only the root covered by an authoritative group read position', () => {
  function Groups({ read }: { read: boolean }) {
    const group = {
      id: 'g', serverUnread: { count: 0, mentioned: false },
      unreadReadPositions: read ? [{ root: 'a', seq: '5' }] : [],
      unreadEvents: (read ? ['b'] : ['a', 'b']).map(root => ({
        id: root, root, seq: '5', listed: false, mentioned: false,
      })),
    } as BotGroupSummary;
    useTeammateMarks([], {}, [group], [], '');
    return null;
  }
  const view = render(<Groups read={false} />);
  const batch = hide();
  view.rerender(<Groups read />);
  view.rerender(<Groups read={false} />);
  act(() => batch.undo());
  expect(hide().cleared).toBe(1);
});

it('rejects a response stamped at request time before its first render on a different account', () => {
  const owner = getDataOwnerGeneration();
  setDataOwnerGeneration('new');
  const old = ['first-seen-late'];
  unreadSnapshot(old, owner);
  const view = render(<Source data={old} />);
  expect(hide().cleared).toBe(0);
  view.rerender(<Source data={['first-seen-late']} />);
  expect(hide().cleared).toBe(1);
});

it('never evicts another source’s retired read while 4097 IDs are still hidden', () => {
  const ids = Array.from({ length: 4097 }, (_, i) => String(i));
  const peers = (read: boolean, extra: string[]) => <>
    <Source data={['a']} read={read} /><Source source="extra" data={extra} />
  </>;
  const view = render(peers(false, ids));
  const batch = hide();
  view.rerender(peers(true, ids));
  view.rerender(peers(false, []));
  view.rerender(peers(false, ids));
  expect(screen.getAllByText('empty')).toHaveLength(2);
  act(() => batch.undo());
  expect(screen.getByText('empty')).toBeTruthy();
  expect(hide().cleared).toBe(4097);
});

it.each([true, false])('checks confirmed reads on replay after group truncation (confirmed=%s)', confirmed => {
  function Standalone({ read = false, next = false }: { read?: boolean; next?: boolean }) {
    const events = read ? [] : [{ id: 'A', seq: '5', mentioned: false }];
    if (next) events.push({ id: 'B', seq: '6', mentioned: false });
    const unread = { count: events.length, events, mentioned: false, readSequence: read && confirmed ? '5' : '0' };
    const marks = useThreadMarks('group', 'root', unread);
    return <><GroupList size={100} /><output>{marks.count}</output></>;
  }
  const view = render(<Standalone />);
  const batch = hide();
  expect(batch.cleared).toBe(1);
  view.rerender(<Standalone read />);
  view.rerender(<Standalone next />);
  act(() => batch.undo());
  expect(screen.getByRole('status').textContent).toBe(confirmed ? '1' : '2');
});

it('retains an independent thread without a sequence', () => {
  function Partial() {
    const unread = { count: 1, mentioned: false, events: [{ id: 'old', mentioned: false }] };
    const { count } = useThreadMarks('g', 'root', unread);
    return <output>{count}</output>;
  }
  render(<Partial />);
  expect(hide()).toMatchObject({ cleared: 0, skipped: 1 });
  expect(screen.getByRole('status').textContent).toBe('1');
});

it('attaches a later verified position before a partial read and replay', () => {
  function Revision({ phase }: { phase: number }) {
    const items = new Map([['A', 'A'], ['B', 'B']]);
    if (phase === 2) items.delete('A');
    const positions = new Map(phase === 1 ? [['A', { scope: 'g', through: 2n }]] as const : []);
    const hidden = useLocalUnreadSource(items, 'revision', unreadSnapshot(items), {
      positions, watermarks: new Map(phase === 2 ? [['g', 2n]] : []),
    });
    return <output>{[...items.keys()].filter(id => !hidden.has(id)).join(',')}</output>;
  }
  const view = render(<Revision phase={0} />);
  const batch = hide();
  for (const phase of [1, 2, 3]) view.rerender(<Revision phase={phase} />);
  act(() => batch.undo());
  expect(screen.getByRole('status').textContent).toBe('B');
});

it.each(['4', '5'])('retains a confirmed watermark %s across unmount until the reply position arrives', seq => {
  function Thread({ read }: { read: boolean }) {
    const unread = read
      ? { count: 0, mentioned: false, readSequence: seq }
      : { count: 1, mentioned: false, events: [{ id: '0', seq: '5', mentioned: false }] };
    const marks = useThreadMarks('group', 'root', unread);
    return <output>{marks.count}</output>;
  }
  const list = render(<GroupList size={1} />);
  const batch = hide();
  expect(batch.cleared).toBe(1);
  list.unmount();
  render(<Thread read />).unmount();
  render(<Thread read={false} />);
  act(() => batch.undo());
  expect(screen.getByRole('status').textContent).toBe(seq === '5' ? '0' : '1');
});
