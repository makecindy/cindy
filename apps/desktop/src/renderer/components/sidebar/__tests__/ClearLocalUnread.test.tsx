// @vitest-environment jsdom

import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getToastSnapshot, subscribeToastStore, toast } from '@/lib/toast';
import { Toast } from '@/components/ui/toast/Toast';
import { useTeammateMarks } from '@/features/bots/sidebarUnread';
import { useTaskMarks, useVisibleTaskKind } from '@/features/cc-agent/sidebar/localTaskMarks';
import type { BotProfile } from '@/features/bots/botStore';
import type { BotGroupSummary } from '../../../../shared/botGroupChat';
import type { Session } from '@/lib/ccAgent.types';
import type { AutomationScheduleSessionInfo } from '@/features/cc-agent/lib/automationSidebarGrouping';
import { ClearLocalUnread } from '../ClearLocalUnread';
import { clearLocalUnread, useLocalUnreadSource } from '../localUnread';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: { cleared: number; skipped: number }) =>
      args ? [args.cleared, args.skipped].join('/') : key,
  }),
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  useSessionAttentionKinds: () => new Map([['project', 'done'], ['background', 'done'], ['approval', 'awaiting']]),
}));

function Fixture({ version = 1, read = false }: { version?: number; read?: boolean }) {
  const messages = useSyncExternalStore(subscribeToastStore, getToastSnapshot);
  const bot = {
    id: 'mate', canonicalSessionId: 'main', lastMessageAt: version,
    sessions: [{ role: 'thread', id: 'thread', lastMessageAt: 1, unreadCount: read ? 0 : 1 }],
  } as BotProfile;
  const group = {
    id: 'chat', serverUnread: { count: 1, mentioned: false },
    lastMessage: { messageId: String(version), createdAt: 1 },
  } as BotGroupSummary;
  const { unread, isGroupUnread } = useTeammateMarks([bot], { mate: 1 }, [group], [], '');
  const sessions = ['project', 'background', 'approval', 'auto'].map(id => ({
    id, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  } as Session));
  const info = { hasUnreadRun: true, unreadRunIds: [String(version)] } as AutomationScheduleSessionInfo;
  const { notifications, schedules } = useTaskMarks(sessions, new Set(['project', 'background', 'approval']),
    new Map([['auto', info]]), []);
  const kind = useVisibleTaskKind('project', 'done');
  return (
    <>
      <ClearLocalUnread />
      <output data-testid="badges">
        {[unread.mate, Number(isGroupUnread(group)), notifications.size, Number(schedules.get('auto')?.hasUnreadRun), kind].join('|')}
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
  expect(screen.getByText('6/1')).toBeTruthy();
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

function Source({ version }: { version: string | null }) {
  const hidden = useLocalUnreadSource(new Map([['test', version]]));
  return <output>{hidden.has('test') ? 'hidden' : 'visible'}</output>;
}

it('deduplicates repeated sources, rejects ambiguous versions and isolates batches and owners', () => {
  const view = render(<><Source version="v1" /><Source version="v2" /></>);
  expect(clearLocalUnread()).toMatchObject({ cleared: 0, skipped: 1 });
  view.rerender(<><Source version="v1" /><Source version="v1" /></>);
  let first!: ReturnType<typeof clearLocalUnread>;
  act(() => { first = clearLocalUnread(); });
  expect(first.cleared).toBe(1);
  expect(clearLocalUnread().cleared).toBe(0);
  view.rerender(<Source version="v2" />);
  act(() => { clearLocalUnread(); first.undo(); });
  expect(screen.getByText('hidden')).toBeTruthy();
  act(() => setDataOwnerGeneration('b'));
  expect(screen.getByText('visible')).toBeTruthy();
  act(() => { clearLocalUnread(); first.undo(); });
  expect(screen.getByText('hidden')).toBeTruthy();
});

it('retires the previous batch when a late snapshot replaces a new version', () => {
  const view = render(<Source version="one" />);
  act(() => { clearLocalUnread(); });
  view.rerender(<Source version="two" />);
  view.rerender(<Source version="one" />);
  expect(screen.getByText('visible')).toBeTruthy();
});

it('leaves unsupported sources visible without an undo action', () => {
  render(<><ClearLocalUnread /><Source version={null} /></>);
  clear();
  expect(screen.getByText('visible')).toBeTruthy();
  const result = getToastSnapshot().find(item => !item.exiting);
  expect(result?.message).toBe('0/1');
  expect(result?.action).toBeUndefined();
});
