// @vitest-environment jsdom
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { cleanup, render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { PendingPermission } from '@/lib/makerChatStore';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'menu-owner', isAuthenticated: true }),
}));

vi.mock('@/contexts/PrRefsContext', () => {
  const EMPTY: unknown[] = [];
  const ACTIONS = { registerPrConsumer: vi.fn(() => () => undefined) };
  return {
    usePrRefsForSession: () => EMPTY,
    usePrStatuses: () => ({ statuses: new Map(), fetchStatusesForSession: vi.fn() }),
    usePrActions: () => ACTIONS,
  };
});

vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => {
  const EMPTY: unknown[] = [];
  return {
    useSessionBoundSchedules: () => EMPTY,
    useActiveFollowUpSessions: () => new Set(),
    scheduleFocusPath: (id: string) => `/cc-agent/scheduled?focus=${id}`,
  };
});

vi.mock('@/features/scheduler/lib/scheduleSidebarIndexRuns', () => ({
  loadScheduleSidebarIndexRuns: async () => [],
  findLatestSidebarIndexRunForSession: () => undefined,
}));

vi.mock('@/components/sidebar/WorktreeBadge', () => ({
  WorktreeBadge: () => null,
}));

vi.mock('@/contexts/WorktreeContext', () => {
  const reportLiveness = vi.fn();
  const refreshObserved = vi.fn();
  return {
    useWorktreeForSession: () => null,
    useReportWorktreeLiveness: () => reportLiveness,
    useObservedWorktreeForSession: () => null,
    useRefreshObservedWorktree: () => refreshObserved,
  };
});

vi.mock('@/lib/toast', () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    ensureInitialMessages: vi.fn(),
    hasPausedQueue: () => false,
    hasPendingIssueConfirm: () => false,
    hasQueuedInput: () => false,
    subscribeAll: () => () => {},
    getRunningSnapshot: () => new Map(),
  },
}));

import { AutomationSessionGroupItem } from '../AutomationSessionGroupItem';
import { SessionAttentionUrgencyProvider } from '../../contexts/SessionAttentionUrgencyContext';
import { nextAttentionTarget } from '../nextAttentionTarget';
import { getVisibleSidebarSessionIds } from '../../lib/sessionRemovalNavigation';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { TaskInbox } from '../TaskInbox';
import { ClearLocalUnread } from '@/components/sidebar/ClearLocalUnread';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { addSessionAttention, useSessionAttentionSnapshot } from '@/lib/sessionAttentionStore';
import { useTaskMarks, useVisibleNotifications } from '../localTaskMarks';
import { toast } from '@/lib/toast';

import { SessionItem, hasSessionSelectionModifier } from '../SessionItem';
import { SessionCard } from '../SessionCard';
import { SessionEntryList } from '../SessionEntryList';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';

afterEach(cleanup);
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
const noop = () => {};
const sessions = ['A', 'B'].map(
  (id) =>
    ({
      id,
      title: `Task ${id}`,
      status: 'active',
      agent: 'claude-code',
      createdAt: '2026-10-15T00:00:00Z',
      updatedAt: '2026-10-15T00:00:00Z',
      workingDir: '/synthetic',
      pinnedAt: null,
      _count: { messages: 1 },
    }) as unknown as Session,
);
const permission = (id: string): PendingPermission => ({
  requestId: `request-${id}`,
  toolName: 'Bash',
  input: { command: 'echo synthetic' },
  suggestions: [
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'echo:*' }],
      behavior: 'allow',
      destination: 'session',
    },
  ],
});
let Component: typeof SessionItem | typeof SessionCard = SessionItem;
function setup({
  deferred = false,
  initiallyPending = true,
  mountedOrder,
  fromFiles = false,
}: {
  deferred?: boolean;
  initiallyPending?: boolean;
  mountedOrder?: string[];
  fromFiles?: boolean;
} = {}) {
  const respond = vi.fn();
  const select = vi.fn();
  const rename = vi.fn();
  let finishNavigation = noop;
  let showPermission = noop;
  function Fixture() {
    const [active, setActive] = useState('A');
    const [routeReady, setRouteReady] = useState(!fromFiles);
    const onClick = (id: string, modifiers: Parameters<typeof hasSessionSelectionModifier>[0]) => {
      select(id, modifiers);
      if (hasSessionSelectionModifier(modifiers)) return;
      const navigate = () => {
        setActive(id);
        setRouteReady(true);
      };
      if (deferred) finishNavigation = navigate;
      else navigate();
    };
    const [pending, setPending] = useState(initiallyPending);
    showPermission = () => setPending(true);
    return (
      <>
        {fromFiles ? createPortal(
          <SessionEntryList
            sessions={sessions}
            activeSessionId={active}
            navigationActiveSessionId={routeReady ? active : null}
            sessionVariant={Component === SessionCard ? 'list' : 'text'}
            runningSessionIds={new Set()}
            attachedSessionIds={new Set()}
            notifications={new Set()}
            scheduleSessionIndex={new Map()}
            onSessionClick={onClick}
            onAction={noop}
            onRename={rename}
            onTogglePin={noop}
            onScheduleAction={noop}
          />, document.body,
        ) : sessions.map((session) => (
          <Component
            key={session.id}
            session={session}
            isActive={active === session.id}
            isRunning={false}
            hasAttentionNotification={false}
            onClick={onClick}
            onAction={noop}
            onTogglePin={noop}
            onRename={rename}
          />
        ))}
        <main data-testid="chat">
          {pending && (mountedOrder ?? [active]).map((id) => (
            <PermissionPrompt
              key={mountedOrder ? id : 'current'}
              keyboardShortcutsEnabled={active === id}
              permission={permission(id)}
              onRespond={(decision) => respond(id, `request-${id}`, decision)}
            />
          ))}
        </main>
      </>
    );
  }
  const view = render(<Fixture />);
  const row = (id: string) =>
    (fromFiles ? document : view.container).querySelector(`[data-session-id="${id}"]`)! as HTMLElement;
  return {
    ...view,
    respond,
    select,
    rename,
    row,
    finish: () => act(() => finishNavigation()),
    show: () => act(() => showPermission()),
  };
}

describe.each([
  ['row', SessionItem],
  ['card', SessionCard],
] as const)(
  '%s mouse navigation hands permission shortcuts to the displayed task',
  (_name, component) => {
    beforeEach(() => {
      Component = component;
    });
    it.each([
      ['{Enter}', 'allow', undefined],
      ['{Control>}{Enter}{/Control}', 'allow', 'user_permanent'],
      ['{Escape}', 'deny', 'user_reject'],
    ])('%s responds only to B after clicking its row', async (key, behavior, classification) => {
      const user = userEvent.setup();
      const f = setup();
      await user.click(f.row('B'));
      await user.keyboard(key);
      expect(f.respond.mock.calls).toEqual([
        [
          'B',
          'request-B',
          expect.objectContaining({
            behavior,
            ...(classification ? { decisionClassification: classification } : {}),
          }),
        ],
      ]);
    });

    describe.each([['A', 'B'], ['B', 'A']])('mounted order %s then %s', (first, second) => {
      it.each([
        ['{Enter}', 'allow', undefined],
        ['{Control>}{Enter}{/Control}', 'allow', 'user_permanent'],
        ['{Escape}', 'deny', 'user_reject'],
      ])('%s belongs only to the active request with both cards mounted', async (key, behavior, classification) => {
        const user = userEvent.setup();
        const f = setup({ mountedOrder: [first, second] });
        for (const id of ['B', 'A', 'B']) {
          await user.click(f.row(id));
          expect(document.activeElement).toBe(document.body);
          await user.keyboard(key);
          expect(f.respond.mock.calls).toEqual([
            [id, `request-${id}`, expect.objectContaining({
              behavior,
              ...(classification ? { decisionClassification: classification } : {}),
            })],
          ]);
          f.respond.mockClear();
        }
      });
    });

    it.each(['{Enter}', '{Control>}{Enter}{/Control}', '{Escape}'])(
      'hands %s over after files returns to the same visually active portal row', async (key) => {
        const user = userEvent.setup();
        const f = setup({ fromFiles: true });
        const row = f.row('A');
        expect(row.getAttribute('aria-current')).toBe('page');
        await user.click(row);
        expect(f.row('A')).toBe(row);
        expect(row.getAttribute('aria-current')).toBe('page');
        await user.keyboard(key);
        expect(f.respond).toHaveBeenCalledExactlyOnceWith('A', 'request-A',
          expect.objectContaining({ behavior: key === '{Escape}' ? 'deny' : 'allow' }));
      },
    );

    it('keeps a visually active files row focused until the real navigation completes', async () => {
      const user = userEvent.setup();
      const f = setup({ fromFiles: true, deferred: true });
      await user.click(f.row('A'));
      expect(document.activeElement).toBe(f.row('A'));
      await user.keyboard('{Escape}');
      expect(f.respond).not.toHaveBeenCalled();
      f.finish();
      await user.keyboard('{Enter}');
      expect(f.respond).toHaveBeenCalledExactlyOnceWith('A', 'request-A', { behavior: 'allow' });
    });

    it.each(['keyboard', 'focus'])('cancels files return handoff after %s ownership changes', async (kind) => {
      const user = userEvent.setup();
      const f = setup({ fromFiles: true, deferred: true });
      await user.click(f.row('A'));
      if (kind === 'keyboard') await user.keyboard('{Enter}');
      else await user.tab();
      const focus = document.activeElement;
      f.finish();
      expect(document.activeElement).toBe(focus);
      expect(f.respond).not.toHaveBeenCalled();
    });

    it('retains the row while navigation is pending, so A cannot receive B’s key', async () => {
      const user = userEvent.setup();
      const f = setup({ deferred: true });
      await user.click(f.row('B'));
      expect(document.activeElement).toBe(f.row('B'));
      await user.keyboard('{Escape}');
      expect(f.respond).not.toHaveBeenCalled();
      f.finish();
      await user.keyboard('{Enter}');
      expect(f.respond).toHaveBeenCalledExactlyOnceWith('B', 'request-B', { behavior: 'allow' });
    });

    it('keeps keyboard row activation focused and never authorizes a request', async () => {
      const user = userEvent.setup();
      const f = setup();
      f.row('B').focus();
      await user.keyboard('{Enter}{Escape}');
      expect(document.activeElement).toBe(f.row('B'));
      expect(f.respond).not.toHaveBeenCalled();
    });

    it.each(['Control', 'Meta', 'Shift'])('keeps %s multi-selection focused', async (modifier) => {
      const user = userEvent.setup();
      const f = setup();
      await user.keyboard(`{${modifier}>}`);
      await user.click(f.row('B'));
      await user.keyboard(`{/${modifier}}{Escape}`);
      expect(document.activeElement).toBe(f.row('B'));
      expect(f.respond).not.toHaveBeenCalled();
    });

    it('does not steal focus chosen while navigation is pending', async () => {
      const user = userEvent.setup();
      const f = setup({ deferred: true });
      await user.click(f.row('B'));
      const deny = screen.getByRole('button', { name: /agentIsland.native.deny/ });
      deny.focus();
      f.finish();
      expect(document.activeElement).toBe(deny);
      await user.keyboard('{Enter}');
      expect(f.respond).toHaveBeenCalledExactlyOnceWith(
        'B',
        'request-B',
        expect.objectContaining({ behavior: 'deny' }),
      );
    });

    it('leaves in-place permission arrival working', async () => {
      const user = userEvent.setup();
      const f = setup({ initiallyPending: false });
      f.show();
      await user.keyboard('{Enter}');
      expect(f.respond).toHaveBeenCalledExactlyOnceWith('A', 'request-A', { behavior: 'allow' });
    });

    it('cancels the pointer handoff when the user activates the row by keyboard while waiting', async () => {
      const user = userEvent.setup();
      const f = setup({ deferred: true });
      await user.click(f.row('B'));
      await user.keyboard('{Enter}');
      f.finish();
      expect(document.activeElement).toBe(f.row('B'));
      await user.keyboard('{Escape}');
      expect(f.respond).not.toHaveBeenCalled();
    });

    it('binds a second navigation back to A to its own request', async () => {
      const user = userEvent.setup();
      const f = setup();
      await user.click(f.row('B'));
      await user.keyboard('{Enter}');
      await user.click(f.row('A'));
      await user.keyboard('{Escape}');
      expect(f.respond.mock.calls).toEqual([
        ['B', 'request-B', { behavior: 'allow' }],
        ['A', 'request-A', expect.objectContaining({ behavior: 'deny' })],
      ]);
    });

    it('preserves double-click rename and Escape cancellation', async () => {
      const user = userEvent.setup();
      const f = setup();
      await user.dblClick(f.row('B'));
      const input = screen.getByRole('textbox');
      expect(document.activeElement).toBe(input);
      await user.keyboard('draft{Escape}');
      expect(f.rename).not.toHaveBeenCalled();
      expect(f.respond).not.toHaveBeenCalled();
    });
  },
);

it('clears and undoes the real inbox row without changing its priority', async () => {
  const prior = getDataOwnerGeneration();
  setDataOwnerGeneration('inbox-test');
  addSessionAttention('A', 'done', undefined, { eventId: 'turn-1' });
  const empty = new Map();
  function Inbox() {
    useTaskMarks(empty, empty, []);
    const raw = useSessionAttentionSnapshot();
    const visible = useVisibleNotifications(raw, empty, empty, [], empty);
    const priorityContext = { runningSessionIds: new Set<string>(), attentionSessionIds: raw };
    return <><ClearLocalUnread /><TaskInbox sessions={[sessions[0]]} priorityContext={priorityContext}
      runningSessionIds={new Set()} attachedSessionIds={new Set()} notifications={visible}
      onSessionClick={noop} onAction={noop} onRename={noop} onTogglePin={noop} onScheduleAction={noop} /></>;
  }
  try {
    const view = render(<Inbox />);
    const dot = () => view.container.querySelector('[data-sidebar-right-status="done"]');
    expect(dot()).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'localUnread.clear' }));
    expect(dot()).toBeNull();
    const options = vi.mocked(toast.info).mock.calls.at(-1)?.[1];
    act(() => { options?.action?.onClick(); });
    expect(dot()).toBeTruthy();
    view.unmount();
  } finally {
    setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
  }
});

const scheduleInfo = {
  scheduleId: 'job', scheduleName: 'Report', hasUnreadRun: true,
  unreadRunIds: ['R'], unreadFailedRunIds: [], hasUnreadFailedRun: false,
};
const groupActions = { onSessionClick: noop, onAction: noop, onRename: noop, onTogglePin: noop, onScheduleAction: noop };
const rowProps = { isActive: false, isRunning: false, hasAttentionNotification: false,
  onClick: noop, onAction: noop, onRename: noop, onTogglePin: noop };

it.each(['membership', 'menu'])('keeps collapsed automation %s after hiding the only unread success', async check => {
  const prior = getDataOwnerGeneration();
  setDataOwnerGeneration('automation-test');
  const header = { ...sessions[0], id: 'H', updatedAt: '2026-10-16T00:00:00Z' };
  const group = { id: 'group', title: 'Report', scheduleId: 'job',
    sessions: [header, sessions[0]], attentionSessionIds: ['A'] };
  const index = new Map([['A', scheduleInfo]]);
  const raw = new Set(['A', 'B']);
  const all = new Map([...group.sessions, sessions[1]].map(session => [session.id, session]));
  const empty = new Map();
  const onScheduleAction = vi.fn();
  function Rows() {
    useTaskMarks(index, empty, []);
    const dots = useVisibleNotifications(raw, index, empty, [], empty);
    return <><ClearLocalUnread />
      <AutomationSessionGroupItem {...groupActions} group={group} collapsed notifications={dots}
        runningSessionIds={new Set()} attachedSessionIds={new Set()} onScheduleAction={onScheduleAction} />
      <SessionItem {...rowProps} session={sessions[1]} hasAttentionNotification />
    </>;
  }
  const view = render(<Rows />);
  const ids = () => getVisibleSidebarSessionIds(view.container);
  const target = () => nextAttentionTarget(all, ids(), 'H', new Set(), raw, new Set());
  try {
    const before = ids();
    expect(before).toContain('A');
    expect(target()).toBe('A');
    await userEvent.click(screen.getByRole('button', { name: 'localUnread.clear' }));
    if (check === 'membership') {
      expect(target()).toBe('A');
      expect(ids()).toEqual(before);
      expect(view.container.querySelector('[data-session-id="A"] [data-sidebar-right-status="done"]')).toBeNull();
    } else {
      await userEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.automationGroup.menu.more' }));
      await userEvent.click(await screen.findByText('ccAgent.sidebar.automationGroup.menu.markAllAsRead'));
      expect(onScheduleAction).toHaveBeenCalledWith(group, 'mark-read');
    }
  } finally {
    view.unmount();
    setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
  }
});

it.each(['remote-failed', 'local-failed', 'local-card', 'remote-card', 'read-remote-card'])('isolates same-ID cards and groups: %s', scenario => {
  const device = 'other-device';
  const local = sessions[0];
  const remote = { ...local, deviceLinkDeviceId: device };
  const failed = scenario !== 'local-failed' && scenario !== 'read-remote-card';
  remoteProjectsStore.setDeviceSessions(device, device, [remote]);
  const read = remoteProjectsStore.beginDeviceScheduleIndexRead(device);
  try {
    expect(read.commit(new Map([[local.id, { ...scheduleInfo, hasUnreadRun: failed, hasUnreadFailedRun: failed,
      unreadRunIds: failed ? ['R'] : [], unreadFailedRunIds: failed ? ['R'] : [] }]]))).toBe(true);
    const view = render(<SessionAttentionUrgencyProvider urgentSessionIds={new Set(failed ? [] : [local.id])}>
      {scenario.endsWith('-card') ? <SessionCard {...rowProps} session={scenario === 'local-card' ? local : remote} variant="list" /> :
        <AutomationSessionGroupItem {...groupActions} collapsed notifications={new Set()}
          runningSessionIds={new Set()} attachedSessionIds={new Set()}
          group={{ id: 'group', title: 'Report', deviceLinkDeviceId: device, scheduleId: 'job',
            sessions: [remote], attentionSessionIds: [] }} />}
    </SessionAttentionUrgencyProvider>);
    if (scenario.endsWith('-card')) {
      expect(view.container.querySelector('[data-sidebar-right-status]')?.getAttribute('data-sidebar-right-status'))
        .toBe(scenario === 'remote-card' ? 'error' : undefined);
    }
    else expect(!!view.container.querySelector('[aria-label^="Failed"]')).toBe(failed);
    view.unmount();
  } finally {
    read.release();
    remoteProjectsStore.removeDevice(device);
  }
});

it.each([true, false])('isolates successful runs on same-ID cards (remote unread=%s)', remoteUnread => {
  const device = 'other-device';
  const local = sessions[0];
  const remote = { ...local, deviceLinkDeviceId: device };
  remoteProjectsStore.setDeviceSessions(device, device, [remote]);
  const read = remoteProjectsStore.beginDeviceScheduleIndexRead(device);
  try {
    expect(read.commit(new Map([[local.id, { ...scheduleInfo, hasUnreadRun: remoteUnread,
      unreadRunIds: remoteUnread ? ['R'] : [] }]]))).toBe(true);
    const view = render(<SessionAttentionUrgencyProvider urgentSessionIds={new Set()}>
      <SessionCard {...rowProps} session={local} variant="list" hasAttentionNotification={!remoteUnread} />
      <SessionCard {...rowProps} session={remote} variant="list" />
    </SessionAttentionUrgencyProvider>);
    const cards = view.container.querySelectorAll('[data-session-id="A"]');
    expect(Array.from(cards, card => !!card.querySelector('[data-sidebar-right-status="done"]')))
      .toEqual([!remoteUnread, remoteUnread]);
    view.unmount();
  } finally {
    read.release();
    remoteProjectsStore.removeDevice(device);
  }
});
