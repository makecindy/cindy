import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  consumeSidebarSessionAttention,
  dispatchNextAttentionTarget,
  mergeAttentionSessionRows,
  openSidebarSession,
  type SidebarSessionNavigationActions,
} from '../features/cc-agent/lib/attentionNavigation';
import {
  nextAttentionTarget,
  type TaskAttentionInput,
} from '../features/cc-agent/lib/nextAttentionTarget';
import type { CompanionTarget } from '../features/bots/companionAttentionTargets';

function session(deviceId?: string, extra: Partial<Session> = {}): Session {
  return {
    id: 'same',
    title: 'task',
    status: 'active',
    source: 'desktop',
    deviceLinkDeviceId: deviceId,
    ...extra,
  } as Session;
}

function actions(extra: Partial<SidebarSessionNavigationActions> = {}) {
  return Object.assign(
    {
      activeSessionId: null as string | null | undefined,
      pendingWorkerQuestion: vi.fn<SidebarSessionNavigationActions['pendingWorkerQuestion']>(
        () => undefined,
      ),
      expandQuestion: vi.fn(),
      hasPendingQuestion: vi.fn<SidebarSessionNavigationActions['hasPendingQuestion']>(() => false),
      resolveRoute: vi.fn(resolveSessionRoute),
      navigate: vi.fn<SidebarSessionNavigationActions['navigate']>(),
    },
    extra,
  );
}

function attentionInput(extra: Partial<TaskAttentionInput> = {}): TaskAttentionInput {
  return {
    sessions: [],
    visibleSessionIds: [],
    localUrgentSessionIds: new Set(),
    localUnreadSessionIds: new Set(),
    attachedAttentionSessionIds: new Set(),
    sessionDeviceIdById: new Map(),
    stickyDeviceBySessionId: new Map(),
    remoteWaitingRows: new Set(),
    remoteUnreadScheduleRows: new Set(),
    remotePhaseByRow: new Map(),
    ...extra,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('attention task navigation', () => {
  it('merges all three session catalogs by device row and retains the newest object for each row', () => {
    const local = session();
    const mac = session('mac');
    const phone = session('phone');
    const refreshedLocal = { ...local, title: 'updated' };
    const refreshedMac = { ...mac, title: 'remote update' };
    const rows = mergeAttentionSessionRows([local, mac], [refreshedLocal], [phone, refreshedMac]);
    expect(rows).toEqual([refreshedLocal, refreshedMac, phone]);
    expect(rows[0]).toBe(refreshedLocal);
    expect(rows[1]).toBe(refreshedMac);
    expect(rows[2]).toBe(phone);
  });

  it('carries an unambiguous remote origin through holding, clearing and the ordinary sidebar route', async () => {
    const mac = session('mac', { id: 'other-remote' });
    const phone = session('phone');
    const result = nextAttentionTarget({
      ...attentionInput({
        sessions: mergeAttentionSessionRows([mac], [], [phone]),
        stickyDeviceBySessionId: new Map([['same', 'phone']]),
        remoteWaitingRows: new Set(['mac:same', 'phone:same']),
      }),
      companions: [],
      pathname: '/cc-agent/other',
      activeSessionId: 'other',
    })!;
    const navigation = actions({ activeSessionId: 'other' });
    const held: Array<Session | undefined> = [];
    const cleared: Session[] = [];
    let pendingOpen: Promise<void> | undefined;
    const openTask = vi.fn((selected: Session) => {
      consumeSidebarSessionAttention(selected, {
        hold: (target) => held.push(target),
        clear: (target) => cleared.push(target),
      });
      pendingOpen = openSidebarSession(selected.id, selected, navigation);
    });
    dispatchNextAttentionTarget(result, { openTask, openCompanion: vi.fn() });
    await pendingOpen;
    expect(openTask).toHaveBeenCalledExactlyOnceWith(phone);
    expect(held).toEqual([phone]);
    expect(cleared).toEqual([phone]);
    expect(held[0]).toBe(phone);
    expect(cleared[0]).toBe(phone);
    expect(navigation.resolveRoute).toHaveBeenCalledExactlyOnceWith('same', phone);
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/same?device=phone');
  });

  it.each([
    {
      label: 'local and remote namesakes',
      origins: [undefined, 'mac'],
      sticky: 'mac',
      attached: 'mac',
    },
    {
      label: 'two remote namesakes',
      origins: ['mac', 'phone'],
      sticky: 'phone',
      attached: 'phone',
    },
    {
      label: 'local row with remote attachment only',
      origins: [undefined],
      sticky: undefined,
      attached: 'mac',
    },
  ])(
    'skips $label without consuming their notifications or sending read receipts',
    ({ origins, sticky, attached }) => {
      const safe = session(undefined, { id: 'safe' });
      const result = nextAttentionTarget({
        ...attentionInput({
          sessions: [...origins.map((device) => session(device)), safe],
          localUnreadSessionIds: new Set(['same', 'safe']),
          attachedAttentionSessionIds: new Set(['same']),
          sessionDeviceIdById: new Map([['same', attached]]),
          stickyDeviceBySessionId: new Map([['same', sticky]]),
          remoteWaitingRows: new Set(['mac:same', 'phone:same']),
        }),
        companions: [],
        pathname: '/cc-agent/other',
        activeSessionId: 'other',
      })!;
      const hold = vi.fn();
      const clearNotification = vi.fn();
      const clearSystemSessionAttention = vi.fn();
      const openTask = vi.fn((target: Session) =>
        consumeSidebarSessionAttention(target, {
          hold,
          clear: (selected) => {
            clearNotification(selected.id);
            clearSystemSessionAttention(selected.id);
          },
        }),
      );
      dispatchNextAttentionTarget(result, { openTask, openCompanion: vi.fn() });
      expect(result.target).toEqual({ kind: 'task', key: 'task::safe', session: safe });
      expect(openTask).toHaveBeenCalledExactlyOnceWith(safe);
      expect(hold).toHaveBeenCalledExactlyOnceWith(safe);
      expect(clearNotification).toHaveBeenCalledExactlyOnceWith('safe');
      expect(clearSystemSessionAttention).toHaveBeenCalledExactlyOnceWith('safe');
    },
  );
  it('dispatches the only current Orca lead and reveals its pending worker question', async () => {
    const lead = session('mac', { orcaRole: 'lead' });
    const result = nextAttentionTarget({
      ...attentionInput({ sessions: [lead], remoteWaitingRows: new Set(['mac:same']) }),
      companions: [],
      pathname: '/cc-agent/same',
      activeSessionId: 'same',
      currentDeviceId: 'mac',
    })!;
    expect(result.alreadyCurrent).toBe(true);
    const navigation = actions({
      activeSessionId: 'same',
      pendingWorkerQuestion: vi.fn(() => ({
        workerSessionId: 'worker',
        chatSessionId: 'worker-chat',
      })),
    });
    let pendingOpen: Promise<void> | undefined;
    dispatchNextAttentionTarget(result, {
      openTask: (selected) => {
        pendingOpen = openSidebarSession(selected.id, selected, navigation);
      },
      openCompanion: vi.fn(),
    });
    await pendingOpen;
    expect(navigation.pendingWorkerQuestion).toHaveBeenCalledExactlyOnceWith(lead);
    expect(navigation.expandQuestion).toHaveBeenCalledExactlyOnceWith('worker-chat');
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith(
      '/cc-agent/same?device=mac&worker=worker',
    );
    expect(navigation.resolveRoute).not.toHaveBeenCalled();
  });

  it('expands the current lead own question before its ordinary current-session early return', async () => {
    const navigation = actions({ activeSessionId: 'same', hasPendingQuestion: vi.fn(() => true) });
    await openSidebarSession('same', session(undefined, { orcaRole: 'lead' }), navigation);
    expect(navigation.expandQuestion).toHaveBeenCalledExactlyOnceWith('same');
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(navigation.resolveRoute).not.toHaveBeenCalled();
  });

  it.each([undefined, 'mac'])(
    'does not reload the current task on device %s when its page has no device query',
    async (device) => {
      const navigation = actions({ activeSessionId: 'same' });
      await openSidebarSession('same', session(device), navigation);
      expect(navigation.navigate).not.toHaveBeenCalled();
      expect(navigation.resolveRoute).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['local', 'mac', '/cc-agent/same?device=mac'],
    ['mac', undefined, '/cc-agent/same'],
    ['mac', 'phone', '/cc-agent/same?device=phone'],
  ] as const)('opens the same id from %s on %s', async (currentDeviceId, device, route) => {
    const navigation = actions({ activeSessionId: 'same', currentDeviceId });
    await openSidebarSession('same', session(device), navigation);
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith(route);
  });

  it.each(['local', 'mac'])(
    'keeps the explicitly selected %s origin on the current page',
    async (device) => {
      const navigation = actions({ activeSessionId: 'same', currentDeviceId: device });
      await openSidebarSession(
        'same',
        session(device === 'local' ? undefined : device),
        navigation,
      );
      expect(navigation.navigate).not.toHaveBeenCalled();
    },
  );

  it('keeps singleton companions on their current page while still dispatching current tasks', () => {
    const openTask = vi.fn();
    const openCompanion = vi.fn();
    const companion = {
      kind: 'local-bot',
      key: 'local:alice',
      to: '/bots/alice',
    } as CompanionTarget;
    dispatchNextAttentionTarget(
      { target: companion, alreadyCurrent: true },
      { openTask, openCompanion },
    );
    expect(openTask).not.toHaveBeenCalled();
    expect(openCompanion).not.toHaveBeenCalled();
    dispatchNextAttentionTarget(
      { target: companion, alreadyCurrent: false },
      { openTask, openCompanion },
    );
    expect(openCompanion).toHaveBeenCalledExactlyOnceWith(companion);
    const current = session();
    dispatchNextAttentionTarget(
      { target: { kind: 'task', key: 'task::same', session: current }, alreadyCurrent: true },
      { openTask, openCompanion },
    );
    expect(openTask).toHaveBeenCalledExactlyOnceWith(current);
  });

  it('dispatches a companion attention target while its settings page is open', () => {
    const target = {
      kind: 'local-bot',
      key: 'local:alice',
      to: '/bots/alice/session/alice-main',
    } as CompanionTarget;
    const result = nextAttentionTarget({
      ...attentionInput(),
      companions: [target],
      pathname: '/bots/alice',
      search: '?settings=1',
      activeSessionId: null,
    });
    const openCompanion = vi.fn();
    dispatchNextAttentionTarget(result!, { openTask: vi.fn(), openCompanion });
    expect(openCompanion).toHaveBeenCalledExactlyOnceWith(target);
  });
  it('does not clear plugin-page attention while retaining its exact selected row for holding', () => {
    const target = session('mac', { source: 'plugin-page' });
    const hold = vi.fn();
    const clear = vi.fn();
    consumeSidebarSessionAttention(target, { hold, clear });
    expect(hold).toHaveBeenCalledExactlyOnceWith(target);
    expect(clear).not.toHaveBeenCalled();
  });

  it('opens a joined shared task through the ordinary route without an origin query', async () => {
    const peer = sharedTaskHostPeer('task', 'mac');
    const navigation = actions();
    const target = session(peer, { source: 'shared' });
    await openSidebarSession('same', target, navigation);
    expect(navigation.resolveRoute).toHaveBeenCalledExactlyOnceWith('same', target);
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/same');
  });

  it.each([
    ['/cc-agent/same?worker=worker#message', '/cc-agent/same?worker=worker&device=mac#message'],
    ['/cc-agent/same?device=mac&worker=worker#message', '/cc-agent/same?device=mac&worker=worker#message'],
  ])('qualifies a remote worker route once and preserves its hash (%s)', async (route, expected) => {
    const navigation = actions({ resolveRoute: vi.fn(async () => route) });
    await openSidebarSession('same', session('mac'), navigation);
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith(expected);
  });
});

describe('promoted worker attention navigation', () => {
  it('opens the promoted lead question and advances after the worker query is consumed', async () => {
    const lead = session(undefined, { id: 'lead', orcaRole: 'lead', orcaHasPendingQuestion: true });
    const worker = session(undefined, {
      id: 'worker',
      orcaRole: 'worker',
      orcaLeadSessionId: lead.id,
    });
    const other = session(undefined, { id: 'other' });
    const options = {
      ...attentionInput({
        sessions: [lead, worker, other],
        unpromotedWorkerAttentionIds: new Set(['worker']),
        localUnreadSessionIds: new Set(['lead', 'worker', 'other']),
      }),
      companions: [],
      pathname: '/cc-agent/archive',
      activeSessionId: 'archive',
    };
    const selected = nextAttentionTarget(options)!;
    expect(selected.target).toEqual({ kind: 'task', key: 'task::lead', session: lead });
    const navigation = actions({ activeSessionId: 'archive' });
    navigation.pendingWorkerQuestion.mockReturnValue({
      workerSessionId: 'worker',
      chatSessionId: 'worker-chat',
    });
    await openSidebarSession(lead.id, lead, navigation);
    expect(navigation.expandQuestion).toHaveBeenCalledExactlyOnceWith('worker-chat');
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/lead?worker=worker');
    expect(navigation.resolveRoute).not.toHaveBeenCalled();
    const next = nextAttentionTarget({
      ...options,
      pathname: '/cc-agent/lead',
      activeSessionId: 'lead',
    })!;
    expect(next.target).toEqual({ kind: 'task', key: 'task::other', session: other });
    const nextNavigation = actions({ activeSessionId: 'lead' });
    await openSidebarSession(other.id, other, nextNavigation);
    expect(nextNavigation.resolveRoute).toHaveBeenCalledExactlyOnceWith('other', other);
    expect(nextNavigation.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/other');
  });

  it('enters the errored local worker under its lead from an unrelated chat under the archived filter', async () => {
    const unrelated = session(undefined, { id: 'unrelated' });
    const archived = session(undefined, { id: 'archived', status: 'archived' });
    const lead = session(undefined, { id: 'lead', orcaRole: 'lead' });
    const worker = session(undefined, {
      id: 'worker',
      orcaRole: 'worker',
      orcaLeadSessionId: lead.id,
    });
    const selected = nextAttentionTarget({
      ...attentionInput({
        sessions: [unrelated, archived, lead, worker],
        visibleSessionIds: [archived.id],
        unpromotedWorkerAttentionIds: new Set([worker.id]),
        localUnreadSessionIds: new Set([worker.id]),
      }),
      companions: [],
      pathname: '/cc-agent/unrelated',
      activeSessionId: unrelated.id,
    })!;
    expect(selected.target).toEqual({
      kind: 'task',
      key: 'task::lead',
      session: lead,
      workerSessionId: worker.id,
    });
    const navigation = actions({ activeSessionId: unrelated.id });
    let opened: Promise<void> | undefined;
    dispatchNextAttentionTarget(selected, {
      openTask: (target, workerSessionId) => {
        opened = openSidebarSession(target.id, target, { ...navigation, workerSessionId });
      },
      openCompanion: vi.fn(),
    });
    await opened;
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/lead?worker=worker');
    expect(navigation.resolveRoute).not.toHaveBeenCalled();
  });

  it('enters an errored remote worker under its device-qualified lead route', async () => {
    const lead = session('mac', { id: 'lead', orcaRole: 'lead' });
    const worker = session('mac', {
      id: 'worker',
      orcaRole: 'worker',
      orcaLeadSessionId: lead.id,
    });
    const selected = nextAttentionTarget({
      ...attentionInput({
        sessions: [lead, worker],
        remotePhaseByRow: new Map([['mac:worker', 'error']]),
      }),
      companions: [],
      pathname: '/cc-agent/other',
      activeSessionId: 'other',
    })!;
    expect(selected.target).toEqual({
      kind: 'task',
      key: 'task:mac:lead',
      session: lead,
      workerSessionId: worker.id,
    });
    const navigation = actions({ activeSessionId: 'other' });
    let opened: Promise<void> | undefined;
    dispatchNextAttentionTarget(selected, {
      openTask: (target, workerSessionId) => {
        opened = openSidebarSession(target.id, target, { ...navigation, workerSessionId });
      },
      openCompanion: vi.fn(),
    });
    await opened;
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith(
      '/cc-agent/lead?device=mac&worker=worker',
    );
    expect(navigation.resolveRoute).not.toHaveBeenCalled();
  });
});
