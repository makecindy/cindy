import { describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import {
  collectAppAttentionStatuses,
  countAppAttention,
  type AppAttentionCountInput,
} from '../features/cc-agent/lib/appAttentionCount';
import {
  createSidebarVisibilityMatcher,
  type SidebarVisibilityContext,
} from '../features/cc-agent/lib/sidebarTaskFilters';

function session(id: string, extra: Partial<Session> = {}): Session {
  return { id, status: 'active', ...extra } as Session;
}

function input(overrides: Partial<AppAttentionCountInput> = {}): AppAttentionCountInput {
  return {
    sessions: [session('a'), session('b'), session('c')],
    attentionKinds: new Map(),
    runningSessionIds: new Set(),
    localActivities: new Map(),
    localSchedules: new Map(),
    ...overrides,
  };
}

describe('app attention total', () => {
  it.each(['done', 'awaiting', 'error'] as const)('excludes both Make sources with %s attention', (kind) => {
    expect(countAppAttention(input({
      sessions: [
        session('ordinary'),
        session('make', { source: 'cindy-make' }),
        session('make-merge', { source: 'cindy-make-merge' }),
      ],
      attentionKinds: new Map([['ordinary', kind], ['make', kind], ['make-merge', kind]]),
    }))).toBe(1);
  });

  it('counts three unread tasks and drops only the task read', () => {
    const attentionKinds = new Map<'a' | 'b' | 'c', 'done'>([
      ['a', 'done'],
      ['b', 'done'],
      ['c', 'done'],
    ]);
    expect(countAppAttention(input({ attentionKinds }))).toBe(3);
    attentionKinds.delete('a');
    expect(countAppAttention(input({ attentionKinds }))).toBe(2);
  });

  it('excludes local scheduled unread results from the system badge', () => {
    const unread = { hasUnreadRun: true, hasUnreadFailedRun: false };
    expect(
      countAppAttention(
        input({
          localSchedules: new Map([
            ['a', unread],
            ['b', unread],
          ]),
        }),
      ),
    ).toBe(0);
  });

  it('excludes remote and automated sessions from the system badge', () => {
    expect(
      countAppAttention(
        input({
          sessions: [
            session('local'),
            session('remote', { deviceLinkDeviceId: 'device-a' }),
            session('scheduler', { source: 'scheduler' }),
            session('legacy', { title: '[Schedule] nightly', source: 'desktop' }),
          ],
          attentionKinds: new Map([
            ['local', 'done'],
            ['remote', 'done'],
            ['scheduler', 'error'],
            ['legacy', 'done'],
          ]),
          localSchedules: new Map([
            ['remote', { hasUnreadRun: true, hasUnreadFailedRun: true }],
            ['scheduler', { hasUnreadRun: true, hasUnreadFailedRun: true }],
          ]),
        }),
      ),
    ).toBe(1);
  });

  it('counts a local learn session that is awaiting review', () => {
    expect(
      countAppAttention(
        input({
          sessions: [session('learn', { source: 'learn' })],
          attentionKinds: new Map([['learn', 'awaiting']]),
        }),
      ),
    ).toBe(1);
  });

  it('still counts user-driven attention on ordinary tasks bound by a heartbeat schedule', () => {
    expect(
      countAppAttention(
        input({
          sessions: [
            session('bound-read'),
            session('bound-unread'),
            session('bound-paused'),
            session('scheduler', { source: 'scheduler' }),
          ],
          attentionKinds: new Map([
            ['bound-read', 'done'],
            ['bound-unread', 'awaiting'],
            ['bound-paused', 'error'],
            ['scheduler', 'done'],
          ]),
          localSchedules: new Map([
            ['bound-read', { hasUnreadRun: false, hasUnreadFailedRun: false }],
            ['bound-unread', { hasUnreadRun: true, hasUnreadFailedRun: false }],
            ['bound-paused', { hasUnreadRun: false, hasUnreadFailedRun: false }],
            ['scheduler', { hasUnreadRun: true, hasUnreadFailedRun: true }],
          ]),
        }),
      ),
    ).toBe(3);
  });

  it('excludes heartbeat-generated done on a bound ordinary task without dropping later user attention', () => {
    const sessions = [session('bound')];
    const localSchedules = new Map([['bound', { hasUnreadRun: true, hasUnreadFailedRun: false }]]);
    expect(
      countAppAttention(
        input({
          sessions,
          attentionKinds: new Map([['bound', 'done']]),
          localSchedules,
        }),
      ),
    ).toBe(0);
    expect(
      countAppAttention(
        input({
          sessions,
          attentionKinds: new Map([['bound', 'awaiting']]),
          localSchedules,
        }),
      ),
    ).toBe(1);
    expect(
      countAppAttention(
        input({
          sessions,
          attentionKinds: new Map([['bound', 'error']]),
          localSchedules: new Map([['bound', { hasUnreadRun: false, hasUnreadFailedRun: false }]]),
        }),
      ),
    ).toBe(1);
  });

  it('deduplicates the same local task across activity and notifications', () => {
    expect(
      countAppAttention(
        input({
          sessions: [session('a'), session('a')],
          attentionKinds: new Map([['a', 'error']]),
          localActivities: new Map([['a', { phase: 'error', attention: true }]]),
        }),
      ),
    ).toBe(1);
  });

  it('counts waiting and errors but excludes a running task with an old unread result', () => {
    expect(
      countAppAttention(
        input({
          attentionKinds: new Map([
            ['a', 'done'],
            ['b', 'awaiting'],
            ['c', 'error'],
          ]),
          runningSessionIds: new Set(['a', 'b', 'c']),
        }),
      ),
    ).toBe(2);
  });

  it('does not promote local activity without an attention signal', () => {
    expect(
      countAppAttention(
        input({
          localActivities: new Map([['a', { phase: 'running' }]]),
        }),
      ),
    ).toBe(0);
  });

  it('excludes archived, deleted, worker and missing task records', () => {
    expect(
      countAppAttention(
        input({
          sessions: [
            session('a', { status: 'archived' }),
            session('b', { status: 'deleted' }),
            session('c', { orcaRole: 'worker' }),
            session('bot-chat', { source: 'bot' }),
          ],
          attentionKinds: new Map([
            ['a', 'done'],
            ['b', 'error'],
            ['c', 'awaiting'],
            ['missing', 'done'],
            ['bot-chat', 'done'],
          ]),
        }),
      ),
    ).toBe(0);
  });

  it('counts an Orca Lead once for its workers\' error / awaiting, matching the Lead row', () => {
    const sessions = [
      session('lead', { orcaRole: 'lead' }),
      session('w1', { orcaRole: 'worker' }),
      session('w2', { orcaRole: 'worker' }),
    ];
    const attentionKinds = new Map<string, 'done' | 'awaiting' | 'error'>([
      ['w1', 'error'],
      ['w2', 'awaiting'],
    ]);
    expect(
      countAppAttention(input({
        sessions,
        attentionKinds,
        orcaLeadWorkerAttention: new Map([['lead', 'error']]),
      })),
    ).toBe(1);
    expect(
      countAppAttention(input({
        sessions,
        attentionKinds,
        runningSessionIds: new Set(['lead']),
        localActivities: new Map([['lead', { phase: 'running', currentTurnActive: true }]]),
        orcaLeadWorkerAttention: new Map([['lead', 'awaiting']]),
      })),
    ).toBe(1);
    expect(countAppAttention(input({ sessions, attentionKinds }))).toBe(0);
  });

  it('excludes sidebar-hidden task-created done tasks while keeping awaiting, error, and pinned ones', () => {
    const childOrigin = { kind: 'session' as const, sessionId: 'parent', title: 'Parent' };
    const sessions = [
      session('ordinary', { workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project' }),
      session('child-done', {
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
        createdBySession: childOrigin,
      }),
      session('child-pinned-done', {
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
        createdBySession: childOrigin,
        pinnedAt: '2026-12-09T09:00:00.000Z',
      }),
      session('child-awaiting', {
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
        createdBySession: childOrigin,
      }),
      session('child-error', {
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
        createdBySession: childOrigin,
      }),
      session('im-feishu', {
        source: 'feishu',
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
      }),
      session('teammate-task', {
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
        createdBySession: { kind: 'session', sessionId: 'bot-main', botId: 'bot-1', title: 'Cindy' },
      }),
      session('snoozed-inbox', {
        workingDir: '/repo',
        projectDir: '/repo',
        workspaceKind: 'project',
        snoozedUntil: '2026-12-09T12:00:00.000Z',
      }),
    ];
    const attentionKinds = new Map<string, 'done' | 'awaiting' | 'error'>([
      ['ordinary', 'done'],
      ['child-done', 'done'],
      ['child-pinned-done', 'done'],
      ['child-awaiting', 'awaiting'],
      ['child-error', 'error'],
      ['im-feishu', 'done'],
      ['teammate-task', 'done'],
      ['snoozed-inbox', 'done'],
    ]);
    const context: SidebarVisibilityContext = {
      rules: {
        mode: 'inbox',
        hideAutomations: false,
        hideIm: true,
        hideTaskCreated: true,
        creators: 'none',
        projects: 'all',
        vendor: 'all',
        lastActivity: 'all',
      },
      hiddenProjectKeys: new Set(),
      pinnedProjectKeys: new Set(),
      taskCreatorIndex: new Map(),
      localPlatform: 'darwin',
      now: Date.parse('2026-12-09T10:00:00.000Z'),
      attention: {
        attentionKinds: new Map([
          ['child-awaiting', 'awaiting'],
          ['child-error', 'error'],
        ]),
      },
    };
    const isSessionHidden = createSidebarVisibilityMatcher(context);
    const statuses = collectAppAttentionStatuses(input({ sessions, attentionKinds, isSessionHidden }));
    expect([...statuses.entries()]).toEqual([
      ['ordinary', 'done'],
      ['child-pinned-done', 'done'],
      ['child-awaiting', 'awaiting'],
      ['child-error', 'error'],
    ]);
    expect(countAppAttention(input({ sessions, attentionKinds, isSessionHidden }))).toBe(4);

    const tasksModeHidden = createSidebarVisibilityMatcher({
      ...context,
      rules: { ...context.rules, mode: 'tasks', hideIm: false, hideTaskCreated: false, creators: 'all' },
    });
    expect(countAppAttention(input({ sessions, attentionKinds, isSessionHidden: tasksModeHidden }))).toBe(8);
  });
});

describe('app attention auto-run hold', () => {
  const activityAt = '2026-12-09T10:00:00.000Z';
  const deliveredAt = Date.parse(activityAt);
  const nowMs = deliveredAt + 1_000;
  const boundSession = () => session('bound', { lastActivityAt: activityAt });
  const holdInput = (overrides: Partial<AppAttentionCountInput> = {}) =>
    input({
      sessions: [boundSession()],
      attentionKinds: new Map([['bound', 'done']]),
      now: nowMs,
      ...overrides,
    });

  it('holds a done task whose bound schedule fires again within ten minutes', () => {
    const autoRunsFor = () => [{ nextFireAt: deliveredAt + 5 * 60_000 }];
    expect(countAppAttention(holdInput())).toBe(1);
    expect(countAppAttention(holdInput({ autoRunsFor }))).toBe(0);
  });

  it('counts the task again once the hold window has passed', () => {
    const autoRunsFor = () => [{ nextFireAt: deliveredAt + 5 * 60_000 }];
    expect(countAppAttention(holdInput({ autoRunsFor, now: deliveredAt + 7 * 60_000 }))).toBe(1);
  });

  it('keeps counting when the next run is further than ten minutes away', () => {
    const autoRunsFor = () => [{ nextFireAt: deliveredAt + 30 * 60_000 }];
    expect(countAppAttention(holdInput({ autoRunsFor }))).toBe(1);
  });

  it('keeps counting awaiting and error tasks and tasks whose turn policy is notify', () => {
    const autoRunsFor = () => [{ nextFireAt: deliveredAt + 5 * 60_000 }];
    expect(countAppAttention(holdInput({ autoRunsFor, attentionKinds: new Map([['bound', 'awaiting']]) }))).toBe(1);
    expect(countAppAttention(holdInput({ autoRunsFor, attentionKinds: new Map([['bound', 'error']]) }))).toBe(1);
    expect(
      countAppAttention(holdInput({ autoRunsFor, turnInboxPolicies: new Map([['bound', 'notify']]) })),
    ).toBe(1);
  });
});
