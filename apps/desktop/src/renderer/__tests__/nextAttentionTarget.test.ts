import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { localOrcaWorkerSessionIds } from '../features/cc-agent/lib/orcaWorkerTaskAttention';
import type { CompanionTarget } from '../features/bots/companionAttentionTargets';
import {
  currentAttentionKey,
  localTaskAttentionSignals,
  nextAttentionTarget,
  taskAttentionTargets,
  unpromotedLocalWorkerAttentionIds,
  type TaskAttentionInput,
} from '../features/cc-agent/lib/nextAttentionTarget';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteSessionActivity,
} from '../features/device-link/remoteSessionActivityStore';
import { sessionRowKey } from '../features/cc-agent/sidebar/sessionRowKey';
import { getSessionDeviceId, remoteProjectsStore } from '../features/device-link/remoteProjectsStore';
import {
  clearStickySessionOrigin,
  getStickySessionDeviceId,
  peekStickySessionDeviceId,
} from '../features/device-link/stickySessionOrigin';

function session(id: string, extra: Partial<Session> = {}): Session {
  return { id, title: id, status: 'active', source: 'desktop', ...extra } as Session;
}

function input(extra: Partial<TaskAttentionInput> = {}): TaskAttentionInput {
  return {
    sessions: [],
    visibleSessionIds: [],
    localUrgentSessionIds: new Set(),
    localUnreadSessionIds: new Set(),
    remoteWaitingRows: new Set(),
    remoteUnreadScheduleRows: new Set(),
    remotePhaseByRow: new Map(),
    sessionDeviceIdById: new Map(),
    stickyDeviceBySessionId: new Map(),
    attachedAttentionSessionIds: new Set(),
    ...extra,
  };
}

function localTarget(id: string): CompanionTarget {
  return {
    kind: 'local-bot',
    key: 'local:' + id,
    to: '/bots/' + id,
    canonicalSessionId: id + '-main',
    activityAt: 1,
    pinned: false,
    localPinnedAt: 0,
    pinTieKey: id,
  } as CompanionTarget;
}

function remoteTarget(id: string): CompanionTarget {
  return {
    kind: 'remote-bot',
    key: 'remote:mac:' + id,
    to: '/bots/remote/mac/' + id,
    bot: { id, deviceId: 'mac', sessionId: id + '-remote' },
    activityAt: 1,
    pinned: false,
    localPinnedAt: 0,
    pinTieKey: id,
  } as CompanionTarget;
}

afterEach(() => {
  clearRemoteSessionActivity();
  vi.useRealTimers();
});

describe('task attention targets', () => {
  it.each([
    ['needs-interaction', true, true],
    ['completed', true, true],
    ['error', true, true],
    ['running', true, false],
    ['completed', false, false],
    ['error', false, false],
  ] as const)(
    'reads remote %s attention=%s through its production store',
    (phase, attention, expected) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
      const target = session('remote', { deviceLinkDeviceId: 'mac' });
      applyRemoteSessionActivity('mac', {
        sessionId: target.id,
        phase,
        attention,
        compactDetail: '',
        lastActivityAtMs: Date.now(),
      });
      const current = getRemoteSessionActivity(target.id, 'mac');
      const result = taskAttentionTargets(
        input({
          sessions: [target],
          remotePhaseByRow: new Map(current ? [[sessionRowKey(target), current.phase]] : []),
        }),
      );
      expect(result.map((candidate) => candidate.key)).toEqual(expected ? ['task:mac:remote'] : []);
    },
  );

  it('drops expired remote errors before resolving the next target', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
    const target = session('expired', { deviceLinkDeviceId: 'mac' });
    applyRemoteSessionActivity('mac', {
      sessionId: target.id,
      phase: 'error',
      attention: true,
      compactDetail: '',
      lastActivityAtMs: Date.now(),
    });
    expect(getRemoteSessionActivity(target.id, 'mac')?.phase).toBe('error');
    vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    const current = getRemoteSessionActivity(target.id, 'mac');
    expect(
      taskAttentionTargets(
        input({
          sessions: [target],
          remotePhaseByRow: new Map(current ? [[sessionRowKey(target), current.phase]] : []),
        }),
      ),
    ).toEqual([]);
  });

  it('excludes every origin when attention rows share an id across devices', () => {
    const sessions = [
      session('same'),
      session('same', { deviceLinkDeviceId: 'mac' }),
      session('same', { deviceLinkDeviceId: 'phone' }),
    ];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          visibleSessionIds: ['same'],
          localUrgentSessionIds: new Set(['same']),
          remoteWaitingRows: new Set(['mac:same', 'phone:same']),
        }),
      ).map((target) => target.key),
    ).toEqual([]);
  });

  it('keeps local signals scoped to this computer and schedule signals scoped to their remote rows', () => {
    const sessions = [
      session('unread', { deviceLinkDeviceId: 'mac' }),
      session('failed', { deviceLinkDeviceId: 'mac' }),
      session('local'),
      session('local-wait'),
      session('local', { deviceLinkDeviceId: 'phone' }),
    ];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          localUnreadSessionIds: new Set(['local']),
          localUrgentSessionIds: new Set(['local-wait']),
          remoteUnreadScheduleRows: new Set(['mac:unread']),
          remoteWaitingRows: new Set(['mac:failed']),
        }),
      ).map((target) => target.key),
    ).toEqual(['task:mac:unread', 'task:mac:failed', 'task::local-wait']);
  });

  it('filters deleted, active workers and non-task bot chats before deduplicating', () => {
    const sessions = [
      session('ok'),
      session('ok'),
      session('deleted', { status: 'deleted' }),
      session('worker', { orcaRole: 'worker' }),
      session('bot', { source: 'bot', companion: { id: 'bot', role: 'canonical' } }),
      session('review', { source: 'review' }),
      session('side', { source: 'side-chat' }),
    ];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          visibleSessionIds: sessions.map((target) => target.id),
          localUrgentSessionIds: new Set(sessions.map((target) => target.id)),
          remoteWaitingRows: new Set(sessions.map(sessionRowKey)),
        }),
      ).map((target) => target.key),
    ).toEqual(['task::ok']);
  });

  it('keeps teammate routines that the task sidebar actually displays', () => {
    const routine = session('routine', {
      source: 'bot',
      companion: { id: 'bot', role: 'routine' },
    });
    expect(
      taskAttentionTargets(
        input({ sessions: [routine], localUnreadSessionIds: new Set(['routine']) }),
      ).map((target) => target.key),
    ).toEqual(['task::routine']);
  });
});

describe('next attention navigation', () => {
  const mixed = () => ({
    ...input({
      sessions: [session('folded'), session('visible-b'), session('visible-a')],
      visibleSessionIds: ['visible-a', 'visible-b', 'visible-a'],
      localUnreadSessionIds: new Set(['folded', 'visible-a', 'visible-b']),
    }),
    companions: [localTarget('alice'), remoteTarget('cindy')],
    pathname: '/cc-agent/new',
    activeSessionId: null as string | null,
  });

  it('cycles companions before all visible tasks, followed by collapsed project tasks', () => {
    const options = mixed();
    const visited: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const result = nextAttentionTarget(options)!;
      visited.push(result.target.key);
      if (result.target.kind === 'task') {
        options.pathname = '/cc-agent/' + result.target.session.id;
        options.activeSessionId = result.target.session.id;
      } else {
        options.pathname = result.target.to;
        options.activeSessionId = null;
      }
    }
    expect(visited).toEqual([
      'local:alice',
      'remote:mac:cindy',
      'task::visible-a',
      'task::visible-b',
      'task::folded',
      'local:alice',
    ]);
  });

  it('starts from the first remaining item after opening clears the previous unread', () => {
    const options = mixed();
    expect(nextAttentionTarget(options)?.target.key).toBe('local:alice');
    options.pathname = '/bots/alice/session/alice-main';
    options.companions = [remoteTarget('cindy')];
    expect(nextAttentionTarget(options)?.target.key).toBe('remote:mac:cindy');
    options.pathname = '/bots/remote/mac/cindy/session/cindy-remote';
    options.companions = [];
    expect(nextAttentionTarget(options)?.target.key).toBe('task::visible-a');
  });

  it('keeps a single current awaiting companion or task without reloading', () => {
    expect(
      nextAttentionTarget({
        ...input(),
        companions: [localTarget('alice')],
        pathname: '/bots/alice',
        activeSessionId: null,
      }),
    ).toMatchObject({ target: { key: 'local:alice' }, alreadyCurrent: true });
    expect(
      nextAttentionTarget({
        ...input({ sessions: [session('waiting')], localUrgentSessionIds: new Set(['waiting']) }),
        companions: [],
        pathname: '/cc-agent/waiting',
        activeSessionId: 'waiting',
      }),
    ).toMatchObject({ target: { key: 'task::waiting' }, alreadyCurrent: true });
    expect(
      nextAttentionTarget({
        ...input(),
        companions: [],
        pathname: '/bots/alice',
        activeSessionId: null,
      }),
    ).toBeNull();
  });

  it.each([
    ['/bots/groups/group%20one', 'group:group one'],
    ['/bots/remote/mac/cindy', 'remote:mac:cindy'],
    ['/bots/remote/mac/cindy/session/cindy-remote', 'remote:mac:cindy'],
    ['/bots/alice', 'local:alice'],
    ['/bots/alice/session/main', 'local:alice'],

    ['/cc-agent/visible-a', 'task::visible-a'],
  ])('recognizes current route %s', (pathname, expected) => {
    const options = mixed();
    expect(
      currentAttentionKey(pathname, 'visible-a', options.companions, taskAttentionTargets(options)),
    ).toBe(expected);
  });

  it('handles malformed route encoding and keeps group/remote namespaces separate', () => {
    expect(currentAttentionKey('/bots/%bad', null, [], [])).toBe('local:%bad');
    expect(currentAttentionKey('/bots/groups/alice', null, [localTarget('alice')], [])).toBe(
      'group:alice',
    );
  });
});

describe('attention navigation review regressions', () => {
  it('uses attached remote notifications only for an unambiguous indexed device', () => {
    const base = input({
      sessions: [session('same', { deviceLinkDeviceId: 'mac' })],
      attachedAttentionSessionIds: new Set(['same']),
      sessionDeviceIdById: new Map([['same', 'mac']]),
    });
    expect(taskAttentionTargets(base).map((target) => target.key)).toEqual(['task:mac:same']);
    expect(
      taskAttentionTargets({ ...base, sessionDeviceIdById: new Map([['same', 'missing']]) }),
    ).toEqual([]);
    expect(taskAttentionTargets({ ...base, sessionDeviceIdById: new Map() })).toEqual([]);
    expect(
      taskAttentionTargets({ ...base, remoteWaitingRows: new Set(['phone:same']) }).map(
        (target) => target.key,
      ),
    ).toEqual(['task:mac:same']);
  });
  it.each(['row', 'attached'] as const)(
    'includes joined shared tasks with %s attention',
    (signal) => {
      const peer = sharedTaskHostPeer('task', 'mac');
      const target = session('joined', { deviceLinkDeviceId: peer, source: 'shared' });
      expect(
        taskAttentionTargets(
          input({
            sessions: [target],
            remoteWaitingRows: new Set(signal === 'row' ? [sessionRowKey(target)] : []),
            attachedAttentionSessionIds: new Set(signal === 'attached' ? [target.id] : []),
            sessionDeviceIdById: new Map([[target.id, peer]]),
          }),
        ).map((candidate) => candidate.key),
      ).toEqual(['task:' + sessionRowKey(target)]);
    },
  );

  it('allows attention in visible archive rows while excluding hidden archives and deleted rows', () => {
    const sessions = [
      session('visible', { status: 'archived' }),
      session('hidden', { status: 'archived' }),
      session('deleted', { status: 'deleted' }),
      session('remote-visible', { status: 'archived', deviceLinkDeviceId: 'mac' }),
      session('remote-hidden', { status: 'archived', deviceLinkDeviceId: 'mac' }),
    ];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          visibleSessionIds: ['visible', 'deleted', 'remote-visible'],
          localUnreadSessionIds: new Set(['visible', 'hidden', 'deleted']),
          remoteWaitingRows: new Set(['mac:remote-visible', 'mac:remote-hidden']),
        }),
      ).map((target) => target.key),
    ).toEqual(['task::visible', 'task:mac:remote-visible']);
    expect(
      taskAttentionTargets(input({ sessions, visibleSessionIds: ['visible', 'remote-visible'] })),
    ).toEqual([]);
  });

  it('does not fall back to another device when an explicit remote origin is absent from candidates', () => {
    const options = {
      ...input({
        sessions: [session('first'), session('same', { deviceLinkDeviceId: 'phone' })],
        localUnreadSessionIds: new Set(['first']),
        remoteWaitingRows: new Set(['phone:same']),
      }),
      companions: [],
      pathname: '/cc-agent/same',
      activeSessionId: 'same',
    };
    const tasks = taskAttentionTargets(options);
    expect(currentAttentionKey(options.pathname, 'same', [], tasks, 'mac')).toBeNull();
    expect(currentAttentionKey(options.pathname, 'same', [], tasks, 'phone')).toBe(
      'task:phone:same',
    );
    expect(currentAttentionKey(options.pathname, 'same', [], tasks, null)).toBe('task:phone:same');
    expect(nextAttentionTarget({ ...options, currentDeviceId: 'mac' })).toMatchObject({
      target: { key: 'task::first' },
      alreadyCurrent: false,
    });
  });

  it('normalizes the explicit local origin to its local task row', () => {
    const tasks = taskAttentionTargets(
      input({ sessions: [session('same')], localUnreadSessionIds: new Set(['same']) }),
    );
    expect(currentAttentionKey('/cc-agent/same', 'same', [], tasks, 'local')).toBe('task::same');
    expect(currentAttentionKey('/cc-agent/same', 'same', [], tasks)).toBe('task::same');
    expect(currentAttentionKey('/cc-agent/same', 'same', [], tasks, 'mac')).toBeNull();
    const remote = taskAttentionTargets(
      input({
        sessions: [session('same', { deviceLinkDeviceId: 'phone' })],
        remoteWaitingRows: new Set(['phone:same']),
      }),
    );
    expect(currentAttentionKey('/cc-agent/same', 'same', [], remote, 'local')).toBeNull();
  });
  it.each(['direct/thread', 'history/old'])(
    'returns from the local %s page to the only unread main chat',
    (suffix) => {
      const options = {
        ...input(),
        companions: [localTarget('alice')],
        pathname: '/bots/alice/' + suffix,
        activeSessionId: 'alice-main',
      };
      expect(
        currentAttentionKey(options.pathname, options.activeSessionId, options.companions, []),
      ).toBeNull();
      expect(nextAttentionTarget(options)).toMatchObject({
        target: { key: 'local:alice', to: '/bots/alice' },
        alreadyCurrent: false,
      });
    },
  );

  it.each(['groups', 'remote', 'list', 'roster', 'market'])(
    'does not recognize reserved /bots/%s as a local companion',
    (reserved) => {
      expect(
        currentAttentionKey('/bots/' + reserved, 'alice-main', [localTarget('alice')], []),
      ).toBeNull();
    },
  );

  it('continues from the task being viewed in files instead of restarting from the first task', () => {
    expect(
      nextAttentionTarget({
        ...input({
          sessions: [session('first'), session('files'), session('last')],
          localUnreadSessionIds: new Set(['first', 'files', 'last']),
        }),
        companions: [],
        pathname: '/cc-agent/files/files',
        activeSessionId: 'files',
      }),
    ).toMatchObject({ target: { key: 'task::last' }, alreadyCurrent: false });
  });
});

describe('attention source and origin isolation', () => {
  it.each(['notification', 'schedule-success', 'schedule-failed'] as const)(
    'skips both origins for local %s attention when a remote namesake exists',
    (signal) => {
      const local = session('s');
      const remote = session('s', { deviceLinkDeviceId: 'mac' });
      const signals = localTaskAttentionSignals({
        sessions: [local, remote],
        scheduleSessionIndex: new Map(
          signal === 'notification'
            ? []
            : [['s', { hasUnreadRun: true, hasUnreadFailedRun: signal === 'schedule-failed' }]],
        ),
        notifications: new Set(signal === 'notification' ? ['s'] : []),
        orcaLeadWorkerAttention: new Map(),
        islandActivity: new Map(),
      });
      const options = input({
        ...signals,
        sessions: [local, remote],
        sessionDeviceIdById: new Map([['s', 'mac']]),
        stickyDeviceBySessionId: new Map([['s', 'mac']]),
        attachedAttentionSessionIds: new Set(signal === 'notification' ? ['s'] : []),
        remoteWaitingRows: new Set(['mac:s']),
      });
      expect(taskAttentionTargets(options)).toEqual([]);
      expect(
        nextAttentionTarget({
          ...options,
          companions: [],
          pathname: '/cc-agent/new',
          activeSessionId: null,
        }),
      ).toBeNull();
    },
  );

  it('skips a task reattached to a different device', ({ onTestFinished }) => {
    onTestFinished(() => {
      remoteProjectsStore.clear();
      clearStickySessionOrigin('s');
    });
    remoteProjectsStore.setDeviceSessions('mac', 'Mac', [session('s')]);
    expect(getStickySessionDeviceId('s')).toBe('mac');
    remoteProjectsStore.removeDevice('mac');
    remoteProjectsStore.setDeviceSessions('phone', 'Phone', [session('s')]);
    expect(getSessionDeviceId('s')).toBe('phone');
    expect(peekStickySessionDeviceId('s')).toBe('mac');
    const options = input({
      sessions: remoteProjectsStore.getDeviceSessions('phone'),
      attachedAttentionSessionIds: new Set(['s']),
      stickyDeviceBySessionId: new Map([['s', peekStickySessionDeviceId('s')]]),
      sessionDeviceIdById: new Map([['s', getSessionDeviceId('s')]]),
    });
    expect(taskAttentionTargets(options)).toEqual([]);
  });

  it('excludes both remote origins even when sticky points to one of the attentive devices', () => {
    const mac = session('s', { deviceLinkDeviceId: 'mac' });
    const phone = session('s', { deviceLinkDeviceId: 'phone' });
    const options = input({
      sessions: [mac, phone],
      stickyDeviceBySessionId: new Map([['s', 'phone']]),
      sessionDeviceIdById: new Map([['s', 'phone']]),
      attachedAttentionSessionIds: new Set(['s']),
      remotePhaseByRow: new Map([
        ['mac:s', 'error'],
        ['phone:s', 'needs-interaction'],
      ]),
    });
    expect(taskAttentionTargets(options)).toEqual([]);
  });

  it('does not turn remote-only unread schedule or waiting signals into local task attention', () => {
    const local = session('s');
    const remote = session('s', { deviceLinkDeviceId: 'mac' });
    expect(
      taskAttentionTargets(
        input({
          sessions: [local, remote],
          remoteUnreadScheduleRows: new Set(['mac:s']),
          remoteWaitingRows: new Set(['mac:s']),
          remotePhaseByRow: new Map([['mac:s', 'error']]),
        }),
      ),
    ).toEqual([]);
  });

  it('does not turn local schedule or unread signals into a remote-only task', () => {
    expect(
      taskAttentionTargets(
        input({
          sessions: [session('s', { deviceLinkDeviceId: 'mac' })],
          localUrgentSessionIds: new Set(['s']),
          localUnreadSessionIds: new Set(['s']),
          sessionDeviceIdById: new Map([['s', 'mac']]),
        }),
      ),
    ).toEqual([]);
  });

  it('collects only local routine, plugin and worker attention alongside local schedule and notifications', () => {
    const signals = localTaskAttentionSignals({
      sessions: [
        session('lead'),
        session('remote-lead', { deviceLinkDeviceId: 'mac' }),
        session('page', { source: 'plugin-page' }),
        session('remote-page', { source: 'plugin-page', deviceLinkDeviceId: 'mac' }),
      ],
      scheduleSessionIndex: new Map([
        ['schedule', { hasUnreadRun: true, hasUnreadFailedRun: false }],
        ['failed', { hasUnreadRun: true, hasUnreadFailedRun: true }],
        ['read', { hasUnreadRun: false, hasUnreadFailedRun: false }],
      ]),
      notifications: new Set(['notification']),
      orcaLeadWorkerAttention: new Map([
        ['lead', 'awaiting'],
        ['remote-lead', 'awaiting'],
      ]),
      islandActivity: new Map([
        ['page', { attention: true }],
        ['remote-page', { attention: true }],
      ]),
    });
    expect([...signals.localUrgentSessionIds]).toEqual(['failed']);
    expect([...signals.localUnreadSessionIds]).toEqual([
      'notification',
      'schedule',
      'failed',
      'lead',
      'page',
    ]);
  });

  it('retains local origin conflicts even when the local namesake is outside task candidates', () => {
    expect(
      taskAttentionTargets(
        input({
          sessions: [
            session('s', { status: 'archived' }),
            session('s', { deviceLinkDeviceId: 'mac' }),
          ],
          remoteWaitingRows: new Set(['mac:s']),
        }),
      ),
    ).toEqual([]);
  });
});

describe('companion view navigation', () => {
  it.each([
    ['/bots/alice', '?settings=1', '/bots/alice/session/alice-main'],
    ['/bots/alice', '?add=1', '/bots/alice/session/alice-main'],
    ['/bots/remote/mac/alice', '?settings=1', '/bots/remote/mac/alice'],
    ['/bots/groups/team', '?groupSettings=1', '/bots/groups/team'],
  ] as const)('does not treat an obscured companion page as current (%s%s)', (pathname, search, to) => {
    const target = (to.startsWith('/bots/remote/')
      ? remoteTarget('alice')
      : to.startsWith('/bots/groups/')
        ? { kind: 'group', key: 'group:team', to, activityAt: 1, localPinnedAt: 0, pinned: false, pinTieKey: 'team', group: {} }
        : localTarget('alice')) as CompanionTarget;
    target.to = to;
    expect(nextAttentionTarget({ ...input(), companions: [target], pathname, search, activeSessionId: null })).toMatchObject({
      target,
      alreadyCurrent: false,
    });
  });

  it('only marks an exact canonical companion route as current', () => {
    const target = localTarget('alice');
    target.to = '/bots/alice/session/alice-main';
    expect(nextAttentionTarget({ ...input(), companions: [target], pathname: target.to, search: '', activeSessionId: null })).toMatchObject({ alreadyCurrent: true });
    expect(nextAttentionTarget({ ...input(), companions: [target], pathname: '/bots/alice', search: '', activeSessionId: null })).toMatchObject({ alreadyCurrent: false });
  });
});
describe('ambiguous bare session ids', () => {
  it.each([
    {
      label: 'local and remote rows',
      origins: [undefined, 'mac'],
      sticky: undefined,
      attached: undefined,
    },
    { label: 'two remote rows', origins: ['mac', 'phone'], sticky: undefined, attached: undefined },
    {
      label: 'local row with sticky remote origin',
      origins: [undefined],
      sticky: 'mac',
      attached: undefined,
    },
    {
      label: 'local row with attached remote origin',
      origins: [undefined],
      sticky: undefined,
      attached: 'mac',
    },
    {
      label: 'remote row with different sticky origin',
      origins: ['mac'],
      sticky: 'phone',
      attached: undefined,
    },
    {
      label: 'remote row with different attached origin',
      origins: ['mac'],
      sticky: undefined,
      attached: 'phone',
    },
    {
      label: 'different sticky and attached origins',
      origins: ['mac'],
      sticky: 'mac',
      attached: 'phone',
    },
  ])('skips all candidates for $label', ({ origins, sticky, attached }) => {
    const options = input({
      sessions: origins.map((deviceLinkDeviceId) => session('s', { deviceLinkDeviceId })),
      localUrgentSessionIds: new Set(['s']),
      localUnreadSessionIds: new Set(['s']),
      attachedAttentionSessionIds: new Set(['s']),
      stickyDeviceBySessionId: new Map([['s', sticky]]),
      sessionDeviceIdById: new Map([['s', attached]]),
      remoteWaitingRows: new Set(['mac:s', 'phone:s']),
      remoteUnreadScheduleRows: new Set(['mac:s', 'phone:s']),
      remotePhaseByRow: new Map([
        ['mac:s', 'error'],
        ['phone:s', 'needs-interaction'],
      ]),
    });
    expect(taskAttentionTargets(options)).toEqual([]);
    expect(
      nextAttentionTarget({
        ...options,
        companions: [],
        pathname: '/cc-agent/new',
        activeSessionId: null,
      }),
    ).toBeNull();
  });

  it.each([undefined, 'mac'])(
    'keeps a unique task with consistent device origin %s',
    (deviceLinkDeviceId) => {
      const target = session('s', { deviceLinkDeviceId });
      const options = input({
        sessions: [target, target],
        localUnreadSessionIds: new Set(['s']),
        attachedAttentionSessionIds: new Set(['s']),
        stickyDeviceBySessionId: new Map([['s', deviceLinkDeviceId]]),
        sessionDeviceIdById: new Map([['s', deviceLinkDeviceId]]),
        remoteWaitingRows: new Set(['mac:s']),
      });
      const expected = { kind: 'task', key: 'task:' + sessionRowKey(target), session: target };
      expect(taskAttentionTargets(options)).toEqual([expected]);
      expect(
        nextAttentionTarget({
          ...options,
          companions: [],
          pathname: '/cc-agent/new',
          activeSessionId: null,
        })?.target,
      ).toEqual(expected);
    },
  );
});

describe('remote worker attention', () => {
  const lead = session('lead', { deviceLinkDeviceId: 'mac', orcaRole: 'lead' });
  const worker = session('worker', {
    deviceLinkDeviceId: 'mac',
    orcaRole: 'worker',
    orcaLeadSessionId: lead.id,
  });
  const attached = {
    attachedAttentionSessionIds: new Set([worker.id]),
    sessionDeviceIdById: new Map([[worker.id, 'mac']]),
  };

  it.each(['error', 'needs-interaction', 'waiting', 'attached'] as const)(
    'routes %s on a remote worker to its idle lead',
    (signal) => {
      const options = input({
        sessions: [lead, worker],
        remotePhaseByRow: new Map(
          signal === 'error' || signal === 'needs-interaction' ? [['mac:worker', signal]] : [],
        ),
        remoteWaitingRows: new Set(signal === 'waiting' ? ['mac:worker'] : []),
        ...(signal === 'attached' ? attached : {}),
      });
      const target = {
        kind: 'task',
        key: 'task:mac:lead',
        session: lead,
        workerSessionId: worker.id,
      };
      expect(taskAttentionTargets(options)).toEqual([target]);
      expect(
        nextAttentionTarget({
          ...options,
          companions: [],
          pathname: '/cc-agent/new',
          activeSessionId: null,
        })?.target,
      ).toEqual(target);
    },
  );

  it.each([
    [worker, { ...lead, deviceLinkDeviceId: undefined }],
    [worker, { ...lead, deviceLinkDeviceId: 'phone' }],
    [worker, lead, session('lead')],
    [worker, lead, session('worker', { deviceLinkDeviceId: 'phone' })],
    [worker, { ...lead, status: 'archived' as const }],
    [worker, { ...lead, status: 'deleted' as const }],
    [{ ...worker, status: 'archived' as const }, lead],
    [{ ...worker, status: 'deleted' as const }, lead],
  ])('skips unavailable or ambiguous worker and lead pairs %#', (...sessions) => {
    expect(taskAttentionTargets(input({ sessions, ...attached }))).toEqual([]);
  });

  it('does not promote a visible archived worker or surface it as a task target', () => {
    const archived = { ...worker, status: 'archived' as const };
    expect(
      taskAttentionTargets(
        input({ sessions: [archived, lead], visibleSessionIds: [worker.id], ...attached }),
      ),
    ).toEqual([]);
  });

  it('ignores unindexed notifications and waiting rows from another device', () => {
    expect(
      taskAttentionTargets(
        input({
          sessions: [worker, lead],
          attachedAttentionSessionIds: attached.attachedAttentionSessionIds,
          remoteWaitingRows: new Set(['phone:worker']),
          remotePhaseByRow: new Map([['mac:worker', 'completed']]),
        }),
      ),
    ).toEqual([]);
  });
});

describe('unpromoted local worker attention', () => {
  function status(extra: Partial<SessionStatusInfo> = {}): SessionStatusInfo {
    return {
      isRunning: false,
      hasError: false,
      hasPendingAskUser: false,
      hasPendingPermission: false,
      hasPendingPlanReview: false,
      hasPendingPluginSetup: false,
      ...extra,
    };
  }

  function workers(
    sessions: Session[],
    kind: AttentionKind | undefined,
    extra: { retained?: ReadonlySet<string>; status?: SessionStatusInfo } = {},
  ) {
    return unpromotedLocalWorkerAttentionIds({
      sessions,
      retainedLocalWorkerSessionIds: extra.retained ?? new Set(),
      attentionKinds: new Map(kind ? [['worker', kind]] : []),
      statuses: new Map(extra.status ? [['worker', extra.status]] : []),
    });
  }

  it.each(['error', 'awaiting'] as const)(
    'excludes an orphan local worker with %s attention under the archive filter',
    (kind) => {
      const worker = session('worker', { orcaRole: 'worker' });
      const archived = session('archive', { status: 'archived' });
      const ids = workers([worker, archived], kind);
      expect([...ids]).toEqual(['worker']);
      expect(
        taskAttentionTargets(
          input({
            sessions: [archived, worker],
            visibleSessionIds: ['archive'],
            unpromotedWorkerAttentionIds: ids,
          }),
        ),
      ).toEqual([]);
    },
  );

  it.each(['error', 'awaiting'] as const)(
    'promotes unretained worker %s attention to one lead under the archive filter',
    (kind) => {
      const lead = session('lead', { orcaRole: 'lead', orcaHasPendingQuestion: true });
      const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
      const archived = session('archive', { status: 'archived' });
      const sessions = [archived, worker, lead];
      const projectedSignals = localTaskAttentionSignals({
        sessions,
        scheduleSessionIndex: new Map(),
        notifications: new Set(['worker']),
        orcaLeadWorkerAttention: new Map([['lead', 'awaiting']]),
        islandActivity: new Map(),
      });
      for (const [localUnreadSessionIds, expectedTarget] of [
        [new Set<string>(), { kind: 'task', key: 'task::lead', session: lead, workerSessionId: worker.id }],
        [projectedSignals.localUnreadSessionIds, { kind: 'task', key: 'task::lead', session: lead }],
      ] as const) {
        expect(
          taskAttentionTargets(
            input({
              sessions,
              visibleSessionIds: ['archive'],
              localUnreadSessionIds,
              unpromotedWorkerAttentionIds: workers(sessions, kind),
            }),
          ),
        ).toEqual([expectedTarget]);
      }
    },
  );

  it.each([
    undefined,
    { status: 'deleted' as const },
    { status: 'archived' as const },
    { deviceLinkDeviceId: 'mac' },
    { source: 'bot' as const, companion: { id: 'bot', role: 'canonical' as const } },
  ])('excludes workers whose lead is unavailable: %j', (metadata) => {
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: 'lead' });
    const sessions = [
      worker,
      ...(metadata ? [session('lead', { orcaRole: 'lead', ...metadata })] : []),
    ];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          localUnreadSessionIds: new Set(['worker']),
          unpromotedWorkerAttentionIds: workers(sessions, 'error'),
        }),
      ),
    ).toEqual([]);
  });

  it('promotes attention to an explicitly visible archived lead', () => {
    const lead = session('lead', { orcaRole: 'lead', status: 'archived' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const sessions = [lead, worker];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          visibleSessionIds: ['lead'],
          unpromotedWorkerAttentionIds: workers(sessions, 'awaiting'),
        }),
      ),
    ).toEqual([{ kind: 'task', key: 'task::lead', session: lead, workerSessionId: worker.id }]);
  });

  it('does not promote a worker with conflicting device origins', () => {
    const lead = session('lead', { orcaRole: 'lead' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const sessions = [lead, worker, session('worker', { deviceLinkDeviceId: 'mac' })];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          unpromotedWorkerAttentionIds: workers(sessions, 'error'),
        }),
      ),
    ).toEqual([]);
  });

  it('does not bypass a lead with conflicting device origins through its worker', () => {
    const lead = session('lead', { orcaRole: 'lead' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const sessions = [lead, worker, session('lead', { deviceLinkDeviceId: 'mac' })];
    expect(
      taskAttentionTargets(
        input({
          sessions,
          unpromotedWorkerAttentionIds: workers(sessions, 'awaiting'),
        }),
      ),
    ).toEqual([]);
  });

  it('deduplicates multiple unretained workers under one lead', () => {
    const lead = session('lead', { orcaRole: 'lead' });
    const first = session('first-worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const second = session('second-worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    expect(
      taskAttentionTargets(
        input({
          sessions: [first, lead, second],
          localUnreadSessionIds: new Set(['lead', 'first-worker', 'second-worker']),
          unpromotedWorkerAttentionIds: unpromotedLocalWorkerAttentionIds({
            sessions: [first, lead, second],
            retainedLocalWorkerSessionIds: new Set(),
            attentionKinds: new Map([
              ['first-worker', 'error'],
              ['second-worker', 'awaiting'],
            ]),
            statuses: new Map(),
          }),
        }),
      ),
    ).toEqual([{ kind: 'task', key: 'task::lead', session: lead }]);
  });

  it('keeps retained local workers represented by their lead without duplicate candidates', () => {
    const lead = session('lead', { orcaRole: 'lead' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: 'lead' });
    const retained = new Set(localOrcaWorkerSessionIds([{ sessionId: 'worker' }], lead.id));
    const ids = workers([lead, worker], 'error', { retained });
    expect([...ids]).toEqual([]);
    expect(
      taskAttentionTargets(
        input({
          sessions: [lead, worker],
          localUnreadSessionIds: new Set(['lead', 'worker']),
          unpromotedWorkerAttentionIds: ids,
        }),
      ),
    ).toEqual([{ kind: 'task', key: 'task::lead', session: lead }]);
  });

  it.each(['done', undefined] as const)(
    'excludes a worker with %s attention even when it has an unread notification',
    (kind) => {
      const lead = session('lead', { orcaRole: 'lead' });
      const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
      const ids = workers([lead, worker], kind, { status: status({ hasError: true }) });
      expect([...ids]).toEqual([]);
      expect(
        taskAttentionTargets(
          input({
            sessions: [lead, worker],
            localUnreadSessionIds: new Set(['worker']),
            unpromotedWorkerAttentionIds: ids,
          }),
        ),
      ).toEqual([]);
    },
  );

  it.each([
    'hasPendingAskUser',
    'hasPendingPermission',
    'hasPendingPlanReview',
    'hasPendingPluginSetup',
    'hasPendingInputHandoff',
  ] as const)('preserves canonical pending interaction attention from %s', (pending) => {
    const lead = session('lead', { orcaRole: 'lead' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const ids = workers([lead, worker], 'done', { status: status({ [pending]: true }) });
    expect([...ids]).toEqual(['worker']);
    expect(
      taskAttentionTargets(
        input({ sessions: [lead, worker], unpromotedWorkerAttentionIds: ids }),
      ).map((target) => target.key),
    ).toEqual(['task::lead']);
  });

  it.each([
    { status: 'archived' as const },
    { status: 'deleted' as const },
    { deviceLinkDeviceId: 'mac' },
    { orcaRole: 'lead' as const },
  ])('does not promote workers with excluded session metadata %j', (metadata) => {
    const target = session('worker', { orcaRole: 'worker', ...metadata });
    const ids = workers([target], 'error');
    expect([...ids]).toEqual([]);
    expect(
      taskAttentionTargets(input({ sessions: [target], unpromotedWorkerAttentionIds: ids })),
    ).toEqual([]);
  });

  it.each(['sticky', 'attached'] as const)(
    'does not bypass a lead with %s remote origin',
    (origin) => {
      const lead = session('lead', { orcaRole: 'lead' });
      const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
      const sessions = [lead, worker];
      expect(
        taskAttentionTargets(
          input({
            sessions,
            localUnreadSessionIds: new Set(['lead', 'worker']),
            unpromotedWorkerAttentionIds: workers(sessions, 'error'),
            stickyDeviceBySessionId: new Map(origin === 'sticky' ? [['lead', 'mac']] : []),
            sessionDeviceIdById: new Map(origin === 'attached' ? [['lead', 'mac']] : []),
          }),
        ),
      ).toEqual([]);
    },
  );

  it('preserves origin and source protections when promoting a worker to its lead', () => {
    const lead = session('lead', { orcaRole: 'lead' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const ids = workers([lead, worker], 'awaiting');
    expect(
      taskAttentionTargets(
        input({
          sessions: [lead, worker],
          unpromotedWorkerAttentionIds: ids,
          stickyDeviceBySessionId: new Map([['worker', 'mac']]),
        }),
      ),
    ).toEqual([]);
    const botWorker = session('worker', {
      orcaRole: 'worker',
      orcaLeadSessionId: lead.id,
      source: 'bot',
      companion: { id: 'bot', role: 'canonical' },
    });
    expect(
      taskAttentionTargets(
        input({
          sessions: [lead, botWorker],
          unpromotedWorkerAttentionIds: workers([lead, botWorker], 'error'),
        }),
      ),
    ).toEqual([]);
  });

  it('cycles through the promoted lead after the worker query has been consumed', () => {
    const lead = session('lead', { orcaRole: 'lead' });
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: lead.id });
    const next = session('next');
    const sessions = [lead, worker, next];
    const options = {
      ...input({
        sessions,
        unpromotedWorkerAttentionIds: workers(sessions, 'error'),
        localUnreadSessionIds: new Set(['lead', 'next']),
      }),
      companions: [],
      pathname: '/cc-agent/lead',
      activeSessionId: 'lead',
    };
    expect(taskAttentionTargets(options).map((target) => target.key)).toEqual([
      'task::lead',
      'task::next',
    ]);
    expect(currentAttentionKey(options.pathname, 'lead', [], taskAttentionTargets(options))).toBe(
      'task::lead',
    );
    expect(nextAttentionTarget(options)?.target.key).toBe('task::next');
    const visited: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const result = nextAttentionTarget(options)!;
      visited.push(result.target.key);
      if (result.target.kind !== 'task') throw new Error('Expected a task');
      options.activeSessionId = result.target.session.id;
      options.pathname = '/cc-agent/' + options.activeSessionId;
    }
    expect(visited).toEqual(['task::next', 'task::lead', 'task::next', 'task::lead']);
  });

  it('skips an orphan worker and continues to the next ordinary task', () => {
    const worker = session('worker', { orcaRole: 'worker', orcaLeadSessionId: 'missing-lead' });
    const next = session('next');
    const sessions = [worker, next];
    const options = {
      ...input({
        sessions,
        unpromotedWorkerAttentionIds: workers(sessions, 'awaiting'),
        localUnreadSessionIds: new Set(['worker', 'next']),
      }),
      companions: [],
      pathname: '/cc-agent/missing-lead',
      activeSessionId: 'missing-lead',
    };
    expect(taskAttentionTargets(options)).toEqual([
      { kind: 'task', key: 'task::next', session: next },
    ]);
    expect(
      currentAttentionKey(
        options.pathname,
        options.activeSessionId,
        [],
        taskAttentionTargets(options),
      ),
    ).toBeNull();
    expect(nextAttentionTarget(options)?.target).toEqual({
      kind: 'task',
      key: 'task::next',
      session: next,
    });
  });
});
