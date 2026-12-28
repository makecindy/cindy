import { describe, expect, it } from 'vitest';

import { autoRunHoldUntil, INDEFINITE_SNOOZE_UNTIL, isTimedAutoRun, isHandledCompletedTask, taskInboxWakeAt, isTeammateOwnInboxTask, taskSnoozeUntil, LIVE_TASK_PRIORITY, liveTaskPriorityRank, taskInboxSection } from '../liveTaskPriority';

describe('liveTaskPriorityRank', () => {
  it('puts waiting (including error) ahead of unread, then running, then rest', () => {
    expect(liveTaskPriorityRank({ waiting: true, unread: true, running: false })).toBe(
      LIVE_TASK_PRIORITY.waiting,
    );
    expect(liveTaskPriorityRank({ waiting: false, unread: true, running: true })).toBe(
      LIVE_TASK_PRIORITY.running,
    );
    expect(liveTaskPriorityRank({ waiting: false, unread: true, running: false })).toBe(
      LIVE_TASK_PRIORITY.unread,
    );
    expect(liveTaskPriorityRank({ waiting: false, unread: false, running: true })).toBe(
      LIVE_TASK_PRIORITY.running,
    );
    expect(liveTaskPriorityRank({ waiting: false, unread: false, running: false })).toBe(
      LIVE_TASK_PRIORITY.rest,
    );
  });
});

describe('task inbox lifecycle', () => {
  it('lists a handled IM conversation under done until new activity, with no lifecycle change', () => {
    const row = { status: 'active', imInboxBound: true, lastActivityAt: new Date(1).toISOString(), inboxHandledAt: new Date(2).toISOString() };
    const signals = { running: false, waiting: false };
    expect(taskInboxSection(row, signals, 3)).toBe('archived');
    expect(taskInboxSection({ ...row, lastActivityAt: new Date(3).toISOString() }, signals, 3)).toBe('inbox');
    expect(taskInboxSection({ ...row, imInboxBound: undefined }, signals, 3)).toBe('inbox');
    expect(taskInboxSection({ ...row, inboxHandledAt: undefined }, signals, 3)).toBe('inbox');
    expect(taskInboxSection(row, { ...signals, waiting: true }, 3)).toBe('inbox');
    expect(taskInboxSection(row, { ...signals, running: true }, 3)).toBe('working');
  });
  const now = Date.parse('2026-11-12T08:00:00Z');
  const task = { status: 'active', snoozedAt: new Date(now).toISOString(), snoozedUntil: new Date(now + 3600000).toISOString() };
  const idle = { running: false, waiting: false };
  it('keeps idle/read tasks in inbox and running interactions out of working', () => {
    expect(taskInboxSection({}, idle, now)).toBe('inbox');
    expect(taskInboxSection({}, { running: true, waiting: false }, now)).toBe('working');
    expect(taskInboxSection({}, { running: true, waiting: true }, now)).toBe('inbox');
  });
  it('keeps indefinite deferrals out of expiry timers and wakes them on new input', () => {
    const indefinite = { ...task, snoozedUntil: INDEFINITE_SNOOZE_UNTIL };
    expect(taskSnoozeUntil(indefinite)).toBe(Infinity);
    expect(taskInboxSection(indefinite, idle, now + 2 * 365 * 86400000)).toBe('snoozed');
    expect(taskInboxSection({ ...indefinite, userSendAt: new Date(now + 1).toISOString() }, idle, now)).toBe('inbox');
  });
  it('defers until the deadline, with archive and new input taking precedence', () => {
    expect(taskInboxSection(task, idle, now)).toBe('snoozed');
    expect(taskInboxSection(task, idle, now + 3600000)).toBe('inbox');
    expect(taskInboxSection(task, { running: true, waiting: false }, now + 3600000)).toBe('working');
    expect(taskInboxSection({ ...task, status: 'archived' }, idle, now)).toBe('archived');
    expect(taskInboxSection({ ...task, userSendAt: new Date(now + 1).toISOString() }, idle, now)).toBe('inbox');
    expect(taskInboxSection({ ...task, snoozedUntil: null }, idle, now)).toBe('inbox');
    expect(taskInboxSection({ snoozedUntil: 'bad date' }, idle, now)).toBe('inbox');
  });
});

it('keeps a quiet follow-up in working; results, waiting, snooze and archive take precedence', () => {
  const now = Date.parse('2026-11-13T08:00:00Z');
  const signals = { running: false, waiting: false, following: true };
  expect(taskInboxSection({}, signals, now)).toBe('working');
  expect(taskInboxSection({}, { ...signals, following: false }, now)).toBe('inbox');
  expect(taskInboxSection({}, { ...signals, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({}, { ...signals, unread: true }, now)).toBe('inbox');
  expect(taskInboxSection({}, { ...signals, unread: true, running: true }, now)).toBe('working');
  expect(taskInboxSection({ snoozedUntil: new Date(now + 1000).toISOString() }, signals, now)).toBe('snoozed');
  expect(taskInboxSection({ status: 'archived' }, signals, now)).toBe('archived');
});

it('lists a teammate task only while it needs the user or runs', () => {
  const now = Date.parse('2026-11-18T08:00:00Z');
  const teammate = { running: false, waiting: false, teammate: true };
  expect(taskInboxSection({}, { ...teammate, unread: true }, now)).toBeNull();
  expect(taskInboxSection({}, teammate, now)).toBeNull();
  expect(taskInboxSection({}, { ...teammate, running: true }, now)).toBe('working');
  expect(taskInboxSection({}, { ...teammate, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({ snoozedUntil: new Date(now + 1000).toISOString() }, teammate, now)).toBe('snoozed');
  expect(taskInboxSection({ status: 'archived' }, teammate, now)).toBe('archived');
});

it('keeps background teammate work out of Pending without excluding ordinary tasks in that workspace', () => {
  const project = '/Users/me/Library/Application Support/Cindy/owners/o1/bots/bot_mia/workspace';
  expect(isTeammateOwnInboxTask({ source: 'bot', companion: { role: 'channel' } })).toBe(true);
  expect(isTeammateOwnInboxTask({ source: 'bot', companion: { role: 'group' } })).toBe(true);
  expect(isTeammateOwnInboxTask({ source: 'scheduler', workingDir: project })).toBe(true);
  expect(isTeammateOwnInboxTask({ source: 'desktop', projectDir: project, workingDir: '/tmp/elsewhere' })).toBe(false);
  expect(isTeammateOwnInboxTask({ source: 'desktop', workingDir: '/Users/me/code/app' })).toBe(false);
  expect(isTeammateOwnInboxTask({ source: 'desktop', workingDir: '/Users/me/code/app/.cindy-worktrees/calm-ada' })).toBe(false);
  const now = Date.now();
  expect(taskInboxSection({}, { running: false, waiting: false, unread: true,
    teammate: isTeammateOwnInboxTask({ source: 'desktop', workingDir: '/Users/me/code/app' }) }, now)).toBe('inbox');
});


it('keeps idle read pins out of Pending until they need attention again', () => {
  const pin = { status: 'active', pinnedAt: '2026-11-25T00:00:00Z' };
  const idle = { waiting: false, running: false, unread: false };
  expect(taskInboxSection(pin, idle, 0)).toBeNull();
  expect(taskInboxSection(pin, { ...idle, unread: true }, 0)).toBe('inbox');
  expect(taskInboxSection(pin, { ...idle, waiting: true }, 0)).toBe('inbox');
});

it('keeps read automation-bound and pinned tasks in Pending until Done covers their latest activity', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 5, 8, minute)).toISOString();
  const idle = { running: false, waiting: false };
  const followed = { ...idle, following: true };
  const pin = { pinnedAt: at(0) };
  const cases: Array<[string, object, object, string | null]> = [
    ['followed, never handled', { lastActivityAt: at(5), inboxHandledAt: null }, followed, 'inbox'],
    ['followed, Done after the latest activity', { lastActivityAt: at(5), inboxHandledAt: at(6) }, followed, 'working'],
    ['followed, a new visible round after Done', { lastActivityAt: at(7), inboxHandledAt: at(6) }, followed, 'inbox'],
    ['followed, only a user send since Done', { userSendAt: at(5), inboxHandledAt: at(5) }, followed, 'working'],
    ['followed on a host without the field', { lastActivityAt: at(5) }, followed, 'working'],
    ['unbound task during a silent run', { inboxHandledAt: null }, { ...idle, quietRun: true }, 'working'],
    ['followed, result still unread', { lastActivityAt: at(5), inboxHandledAt: at(6) }, { ...followed, unread: true }, 'inbox'],
    ['pinned, never handled', { ...pin, lastActivityAt: at(5), inboxHandledAt: null }, idle, 'inbox'],
    ['pinned, Done after the latest activity', { ...pin, lastActivityAt: at(5), inboxHandledAt: at(6) }, idle, null],
    ['pinned, new activity after Done', { ...pin, lastActivityAt: at(7), inboxHandledAt: at(6) }, idle, 'inbox'],
  ];
  for (const [name, task, signals, section] of cases) {
    expect(taskInboxSection(task, signals as Parameters<typeof taskInboxSection>[1], Date.parse(at(10))), name).toBe(section);
  }
});

it('keeps muted-project tasks out of Pending while preserving Working, Waiting, Snoozed, and Archived', () => {
  const now = Date.parse('2026-12-04T08:00:00Z');
  const muted = { running: false, waiting: false, projectMuted: true };
  expect(taskInboxSection({}, muted, now)).toBeNull();
  expect(taskInboxSection({}, { ...muted, unread: true }, now)).toBeNull();
  expect(taskInboxSection({}, { ...muted, unread: true, turnInboxPolicy: 'notify' }, now)).toBe('inbox');
  const silent = { running: false, waiting: false, turnInboxPolicy: 'silent' as const };
  expect(taskInboxSection({}, silent, now)).toBeNull();
  expect(taskInboxSection({}, { ...silent, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({}, { ...muted, running: true }, now)).toBe('working');
  expect(taskInboxSection({}, { ...muted, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({}, { ...muted, running: true, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({ snoozedUntil: new Date(now + 1000).toISOString() }, muted, now)).toBe('snoozed');
  expect(taskInboxSection({ status: 'archived' }, muted, now)).toBe('archived');
});

it('keeps a silently completed task out of Pending from its persisted last-turn policy once live activity is gone', () => {
  const now = Date.parse('2026-12-17T03:00:00Z');
  const idle = { running: false, waiting: false };
  expect(taskInboxSection({ lastTurnInboxPolicy: 'silent' }, idle, now)).toBeNull();
  expect(taskInboxSection({ lastTurnInboxPolicy: 'silent' }, { ...idle, unread: true }, now)).toBeNull();
  expect(taskInboxSection({ lastTurnInboxPolicy: 'silent' }, { ...idle, turnInboxPolicy: 'notify', unread: true }, now)).toBe('inbox');
  expect(taskInboxSection({ lastTurnInboxPolicy: 'silent' }, { ...idle, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({ lastTurnInboxPolicy: 'silent' }, { ...idle, running: true }, now)).toBe('working');
  expect(taskInboxSection({ lastTurnInboxPolicy: 'notify' }, { ...idle, projectMuted: true, unread: true }, now)).toBe('inbox');
  expect(taskInboxSection({ lastTurnInboxPolicy: null }, idle, now)).toBe('inbox');
  expect(taskInboxSection({ lastTurnInboxPolicy: 'bogus' as never }, idle, now)).toBe('inbox');
});

it('does not create a pending delivery on a first silent run or from a user send alone', () => {
  const sent = '2026-12-17T02:59:00Z';
  const now = Date.parse('2026-12-17T03:00:00Z');
  const idle = { running: false, waiting: false, following: true };
  const first = { status: 'active', inboxHandledAt: null, lastActivityAt: null };
  const silent = { ...first, lastTurnInboxPolicy: 'silent' as const };
  expect(taskInboxSection(first, { ...idle, turnInboxPolicy: 'silent' }, now)).toBeNull();
  expect(taskInboxSection(silent, { ...idle, projectMuted: true, unread: true }, now)).toBeNull();
  expect(taskInboxSection({ ...silent, userSendAt: sent }, idle, now)).toBeNull();
  expect(taskInboxSection({ ...silent, userSendAt: sent, lastActivityAt: sent }, idle, now)).toBeNull();
  expect(taskInboxSection({ ...silent, lastActivityAt: 'invalid' }, idle, now)).toBeNull();
  expect(taskInboxSection({ ...silent, lastActivityAt: sent, inboxHandledAt: undefined }, idle, now)).toBeNull();
});

it('preserves an unhandled non-silent delivery when a later silent round completes', () => {
  const now = Date.parse('2026-12-17T03:00:00Z');
  const task = {
    lastActivityAt: '2026-12-17T02:59:00Z',
    inboxHandledAt: null,
    lastTurnInboxPolicy: 'silent' as const,
  };
  const signals = {
    running: false,
    waiting: false,
    quietRun: true,
    projectMuted: true,
  };
  const previous = { ...task, lastTurnInboxPolicy: 'notify' as const, userSendAt: '2026-12-17T02:58:00Z' };
  for (const unread of [true, false]) {
    const idle = { running: false, waiting: false, unread };
    expect(taskInboxSection(previous, idle, now)).toBe('inbox');
    expect(taskInboxSection(previous, { ...idle, turnInboxPolicy: 'silent' }, now)).toBe('inbox');
    expect(taskInboxSection(task, { ...signals, unread }, now)).toBe('inbox');
  }
  expect(taskInboxSection({ ...task, inboxHandledAt: '2026-12-17T02:58:00Z' }, signals, now)).toBe('inbox');
  expect(taskInboxSection({ ...task, inboxHandledAt: task.lastActivityAt }, signals, now)).toBeNull();
  expect(taskInboxSection({ ...task, inboxHandledAt: '2026-12-17T03:00:00Z' }, signals, now)).toBeNull();
  expect(taskInboxSection(task, { ...signals, teammate: true }, now)).toBeNull();
});

describe('a result with another automatic run within ten minutes', () => {
  const minute = 60_000;
  const delivered = Date.parse('2026-12-23T03:00:00Z');
  const at = (offset: number) => new Date(delivered + offset).toISOString();
  const task = { status: 'active', lastActivityAt: at(0), inboxHandledAt: null };
  const next = (...offsets: Array<number | null>) =>
    offsets.map(offset => ({ nextFireAt: offset === null ? null : delivered + offset }));
  const result = { running: false, waiting: false, unread: true, following: true };
  const section = (
    signals: Partial<Parameters<typeof taskInboxSection>[1]>, elapsed: number, row: object = task,
  ) => taskInboxSection(row, { ...result, ...signals }, delivered + elapsed);

  it('stays in Working until that run is due, then reaches Pending if it never starts', () => {
    const autoRuns = next(5 * minute);
    expect(section({ autoRuns }, 0)).toBe('working');
    expect(section({ autoRuns, unread: false }, minute)).toBe('working');
    expect(section({ autoRuns, running: true }, 5 * minute)).toBe('working');
    expect(section({ autoRuns }, 6 * minute - 1)).toBe('working');
    expect(section({ autoRuns }, 6 * minute)).toBe('inbox');
    expect(section({ autoRuns, unread: false }, 6 * minute)).toBe('inbox');
  });

  it('counts the ten minutes from delivery, so later runs never pull a pending result back out', () => {
    expect(section({ autoRuns: next(10 * minute) }, 0)).toBe('working');
    expect(section({ autoRuns: next(10 * minute + 1) }, 0)).toBe('inbox');
    expect(section({ autoRuns: next(60 * minute) }, 55 * minute)).toBe('inbox');
    expect(section({ autoRuns: next(12 * minute) }, 8 * minute)).toBe('inbox');
    expect(section({ autoRuns: next(24 * 60 * minute, 5 * minute) }, 0)).toBe('working');
  });

  it('goes to Pending at once when it needs the user, failed, or explicitly notifies', () => {
    const autoRuns = next(minute);
    expect(section({ autoRuns, directWorkerUnread: true }, 0)).toBe('inbox');
    expect(section({ autoRuns, waiting: true }, 0)).toBe('inbox');
    expect(section({ autoRuns, waiting: true, running: true }, 0)).toBe('inbox');
    expect(section({ autoRuns, turnInboxPolicy: 'notify' }, 0)).toBe('inbox');
    expect(section({ autoRuns }, 0, { ...task, lastTurnInboxPolicy: 'notify' })).toBe('inbox');
  });

  it('waits briefly for the next time to arrive after a run and not when no automation is bound', () => {
    for (const autoRuns of [next(null), next(-3 * minute)]) {
      expect(section({ autoRuns }, 0)).toBe('working');
      expect(section({ autoRuns }, 30_000)).toBe('inbox');
    }
    expect(section({ autoRuns: [] }, 0)).toBe('inbox');
    expect(section({}, 0)).toBe('inbox');
    expect(section({ autoRuns: next(minute) }, 0, { status: 'active' })).toBe('inbox');
  });

  it('leaves archived, snoozed, silent, muted, teammate and handled IM tasks where they were', () => {
    const autoRuns = next(minute);
    expect(section({ autoRuns }, 0, { ...task, status: 'archived' })).toBe('archived');
    expect(section({ autoRuns }, 0, { ...task, snoozedUntil: at(60 * minute) })).toBe('snoozed');
    expect(section({ autoRuns, projectMuted: true }, 0)).toBeNull();
    expect(section({ autoRuns, teammate: true }, 0)).toBeNull();
    expect(section({ autoRuns, unread: false }, 0, { ...task, imInboxBound: true, inboxHandledAt: at(1) })).toBe('archived');
  });

  it('keeps an unhandled result held by the same rule after a later silent round, and hides a handled one', () => {
    const silent = { ...task, lastTurnInboxPolicy: 'silent' as const };
    const autoRuns = next(minute);
    expect(section({ autoRuns, turnInboxPolicy: 'silent' }, 0)).toBe('working');
    expect(section({ autoRuns, turnInboxPolicy: 'silent', unread: false }, 6 * minute)).toBe('inbox');
    expect(section({ turnInboxPolicy: 'silent' }, 0)).toBe('inbox');
    expect(section({ autoRuns }, 0, silent)).toBe('working');
    expect(section({ autoRuns, turnInboxPolicy: 'silent' }, 0, { ...task, inboxHandledAt: at(0) })).toBeNull();
    expect(section({ autoRuns, turnInboxPolicy: 'silent', waiting: true }, 0)).toBe('inbox');
  });

  it('reports when the section changes and ignores paused or manual automations', () => {
    const autoRuns = next(5 * minute);
    expect(autoRunHoldUntil(task, autoRuns)).toBe(delivered + 6 * minute);
    expect(taskInboxWakeAt(task, autoRuns, delivered)).toBe(delivered + 6 * minute);
    expect(taskInboxWakeAt({ ...task, snoozedUntil: at(minute) }, autoRuns, delivered)).toBe(delivered + minute);
    expect(taskInboxWakeAt(task, autoRuns, delivered + 6 * minute)).toBe(Infinity);
    expect(taskInboxWakeAt(task, undefined, delivered)).toBe(Infinity);
    expect([{ status: 'active' }, { status: 'active', manual: true }, { status: 'paused' }].map(isTimedAutoRun))
      .toEqual([true, false, false]);
  });
});

it('lists a handled worktree task under archived only when explicitly marked silent, without affecting legacy backfilled rows', () => {
  const now = Date.parse('2026-12-24T08:00:00Z');
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 7, minute)).toISOString();
  const idle = { running: false, waiting: false };
  const base = {
    status: 'active',
    worktreePath: '/repo/.cindy-worktrees/feat-a',
    lastActivityAt: at(10),
    inboxHandledAt: at(12),
  };
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: 'silent' }, idle, now)).toBe('archived');
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: null }, idle, now)).toBe('inbox');
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: 'silent', lastActivityAt: at(15) }, idle, now)).toBe('inbox');
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: null, lastActivityAt: at(15) }, idle, now)).toBe('inbox');
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: 'silent', inboxHandledAt: null }, idle, now)).toBe('inbox');
  const handled = { ...base, lastTurnInboxPolicy: 'silent' as const };
  expect(taskInboxSection({ ...handled, pinnedAt: at(1) }, idle, now)).toBe('archived');
  expect(taskInboxSection({ ...handled, pinnedAt: null }, idle, now)).toBe('archived');
  expect(taskInboxSection({ ...handled, pinnedAt: at(1), lastActivityAt: at(15) }, idle, now)).toBe('inbox');
  expect(isHandledCompletedTask(handled)).toBe(true);
  expect(isHandledCompletedTask({ ...handled, pinnedAt: at(1) })).toBe(true);
  expect(isHandledCompletedTask({ ...handled, pinnedAt: at(1), lastActivityAt: at(15) })).toBe(false);
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: 'silent' }, { ...idle, following: true }, now)).toBeNull();
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: 'silent' }, { ...idle, waiting: true }, now)).toBe('inbox');
  expect(taskInboxSection({ ...base, lastTurnInboxPolicy: 'silent' }, { ...idle, running: true }, now)).toBe('working');
});

describe('automatic runs on a task with an earlier result', () => {
  const minute = 60_000;
  const delivered = Date.parse('2026-12-24T03:00:00Z');
  const at = (ms: number) => new Date(delivered + ms).toISOString();
  const task = { status: 'active', createdAt: at(-60 * minute), userSendAt: at(-5 * minute), lastActivityAt: at(0), inboxHandledAt: null };
  const handled = { ...task, inboxHandledAt: at(minute) };
  const section = (
    running: boolean,
    row: Parameters<typeof taskInboxSection>[0] = task,
    signals: Partial<Parameters<typeof taskInboxSection>[1]> = {},
  ) => taskInboxSection(row, { running, waiting: false, following: true, ...signals }, delivered + 60 * minute);

  it('moves an unhandled result to Working for the run and back to Pending when it ends', () => {
    expect(section(false)).toBe('inbox');
    expect(section(true)).toBe('working');
    expect(section(true, task, { quietRun: true })).toBe('working');
    expect(section(true, task, { unread: true })).toBe('working');
    expect(section(false, { ...task, lastTurnInboxPolicy: 'silent' })).toBe('inbox');
    expect(section(false, task, { turnInboxPolicy: 'notify' })).toBe('inbox');
  });

  it('keeps a handled task in Working before, during and after a quiet run', () => {
    expect(section(false, handled)).toBe('working');
    expect(section(true, handled)).toBe('working');
    expect(section(false, handled)).toBe('working');
  });

  it('does not let a run hide a task that needs the user or bring back a snoozed or archived one', () => {
    expect(section(true, task, { waiting: true })).toBe('inbox');
    expect(section(true, handled, { waiting: true })).toBe('inbox');
    expect(section(true, { ...task, snoozedUntil: at(120 * minute), snoozedAt: at(minute) })).toBe('snoozed');
    expect(section(true, { ...task, status: 'archived' })).toBe('archived');
  });
});

it('only lifts dormant local tasks while a direct result remains unread', () => {
  const direct = { running: false, waiting: false, directWorkerUnread: true };
  const handled = { lastActivityAt: new Date(1).toISOString(), inboxHandledAt: new Date(2).toISOString() };
  for (const task of [
    { ...handled, pinnedAt: new Date(1).toISOString() },
    { ...handled, imInboxBound: true },
    { ...handled, lastTurnInboxPolicy: 'silent' },
    { ...handled, lastTurnInboxPolicy: 'silent', worktreePath: '/repo/.cindy-worktrees/a' },
    handled,
  ] as const) {
    const signals = { ...direct, following: task === handled };
    expect(taskInboxSection(task, signals, 3)).toBe('inbox');
    expect(taskInboxSection(task, { ...signals, directWorkerUnread: false }, 3))
      .toBe(taskInboxSection(task, { running: false, waiting: false, following: signals.following }, 3));
  }
  expect(taskInboxSection({ status: 'archived' }, direct, 3)).toBe('archived');
  expect(taskInboxSection({ snoozedUntil: new Date(7).toISOString() }, direct, 3)).toBe('snoozed');
  expect(taskInboxSection(handled, { ...direct, teammate: true }, 3)).toBeNull();
  expect(taskInboxSection(handled, { ...direct, projectMuted: true }, 3)).toBeNull();
  expect(taskInboxSection(handled, { ...direct, running: true }, 3)).toBe('working');
  expect(taskInboxSection(handled, { ...direct, running: true, waiting: true }, 3)).toBe('inbox');
});
