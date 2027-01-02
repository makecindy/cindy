import { afterEach, expect, it, vi } from 'vitest';
import type { AgentIslandSessionSnapshot } from '../../../shared/agentIsland.js';
import type { SessionInboxFacts } from '../../localDb/sessionInboxFacts.js';
import { createStartupInterruptedActivityReader, createTaskActivityPublisher, keepInboxCountedTasks, projectHostTaskActivity, type StartupInterruptedActivity, type StartupInterruptedTask } from '../taskActivity';

afterEach(() => vi.useRealTimers());
const row = (sessionId: string, phase: AgentIslandSessionSnapshot['phase'], attention = false) =>
  ({ sessionId, title: sessionId, phase, attention }) as AgentIslandSessionSnapshot;
it('counts all owned inventory and prioritizes waiting, unread, running without private content', () => {
  const unread = Array.from({ length: 240 }, (_, i) => row(`result-${i}`, 'completed', true));
  const result = projectHostTaskActivity([
    row('run', 'running'),
    ...unread,
    row('read', 'completed'),
    {
      ...row('wait', 'needs-interaction'),
      activityLines: [{ text: 'secret tool arguments' }],
    } as AgentIslandSessionSnapshot,
  ]);
  expect(result).toEqual({
    schemaVersion: 1,
    waitingCount: 1,
    unreadCount: 240,
    runningCount: 1,
    selected: { sessionId: 'wait', title: 'wait', status: 'attention' },
  });
  const unreadAndRunning = projectHostTaskActivity([row('run', 'running'), ...unread]);
  expect(unreadAndRunning.selected?.status).toBe('completed');
  expect(unreadAndRunning.ongoingSelected).toEqual({
    sessionId: 'run',
    title: 'run',
    status: 'running',
  });
  expect(projectHostTaskActivity([row('read', 'completed')]).selected).toBeNull();
});
it('adds the waiting companion only to the device-link snapshot', () => {
  const companion = { name: 'Lizi', hue: 'teal', glyph: 'L', glyphIsInitial: true, imageJpeg: 'AAAA' } as const;
  const waiting = { ...row('wait', 'needs-interaction'), companion } as AgentIslandSessionSnapshot;
  expect(projectHostTaskActivity([waiting]).selected).toEqual({ sessionId: 'wait', title: 'wait', status: 'attention' });
  expect(projectHostTaskActivity([waiting], { includeCompanion: true }).selected?.companion).toEqual({
    hue: 'teal', glyph: 'L', glyphIsInitial: true, imageJpeg: 'AAAA',
  });
  const running = { ...row('run', 'running'), companion } as AgentIslandSessionSnapshot;
  expect(projectHostTaskActivity([running], { includeCompanion: true }).selected).not.toHaveProperty('companion');
  const large = { ...waiting, companion: { ...companion, imageJpeg: 'A'.repeat(2052) } } as AgentIslandSessionSnapshot;
  expect(projectHostTaskActivity([large], { includeCompanion: true }).selected?.companion).toEqual({
    hue: 'teal', glyph: 'L', glyphIsInitial: true,
  });
});
it.each<[string, AgentIslandSessionSnapshot['phase'], boolean, Partial<SessionInboxFacts> | null, boolean]>([
  ['facts not loaded yet', 'completed', true, null, true],
  ['ordinary unread result', 'completed', true, {}, true],
  ['snoozed unread result', 'completed', true, { snoozedUntil: '2026-01-02T00:00:00.000Z', snoozedAt: '2026-01-01T00:00:00.000Z' }, false],
  ['snoozed but woken by a later send', 'completed', true, { snoozedUntil: '2026-01-02T00:00:00.000Z', snoozedAt: '2026-01-01T00:00:00.000Z', userSendAt: '2026-01-01T06:00:00.000Z' }, true],
  ['snooze already over', 'completed', true, { snoozedUntil: '2026-01-01T06:00:00.000Z', snoozedAt: '2026-01-01T00:00:00.000Z' }, true],
  ['teammate own task, result only', 'completed', true, { kind: 'teammate-task' }, false],
  ['teammate own task, error', 'error', true, { kind: 'teammate-task' }, true],
  ['teammate own task, waiting', 'needs-interaction', true, { kind: 'teammate-task' }, true],
  ['teammate own task, running', 'running', false, { kind: 'teammate-task' }, true],
  ['archived', 'completed', true, { status: 'archived' }, false],
  ['result with a run due in minutes', 'completed', true, { lastActivityAt: '2026-01-01T11:59:00.000Z', autoRuns: [{ nextFireAt: Date.parse('2026-01-01T12:04:00.000Z') }] }, false],
  ['result whose next run is tomorrow', 'completed', true, { lastActivityAt: '2026-01-01T11:59:00.000Z', autoRuns: [{ nextFireAt: Date.parse('2026-01-02T12:00:00.000Z') }] }, true],
  ['failure with a run due in minutes', 'error', true, { lastActivityAt: '2026-01-01T11:59:00.000Z', autoRuns: [{ nextFireAt: Date.parse('2026-01-01T12:04:00.000Z') }] }, true],
  ['teammate main conversation, unread', 'completed', true, { kind: 'canonical' }, true],
  ['teammate main conversation, read', 'completed', false, { kind: 'canonical' }, false],
  ['teammate main conversation, snoozed by an old client', 'completed', true, { kind: 'canonical', snoozedUntil: '2026-01-02T00:00:00.000Z', snoozedAt: '2026-01-01T00:00:00.000Z' }, true],
])('phone share keeps inbox tasks only: %s', (_name, phase, attention, facts, counted) => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const full = facts && ({ status: 'active', kind: 'task', ...facts } as SessionInboxFacts);
  expect(keepInboxCountedTasks([row('t', phase, attention)], () => full, now)).toHaveLength(counted ? 1 : 0);
});
it('forwards live turnInboxPolicy when filtering counted inbox tasks', () => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const silentRow = { ...row('s', 'completed', true), turnInboxPolicy: 'silent' as const };
  const notifyRow = { ...row('n', 'completed', true), turnInboxPolicy: 'notify' as const };
  const facts: Record<string, SessionInboxFacts> = {
    s: { status: 'active', kind: 'task', lastActivityAt: null, inboxHandledAt: null },
    n: { status: 'active', kind: 'task', lastTurnInboxPolicy: 'silent', lastActivityAt: null, inboxHandledAt: null },
  };
  expect(keepInboxCountedTasks([silentRow, notifyRow], (id) => facts[id], now).map((r) => r.sessionId)).toEqual(['n']);
});
it('publishes a short task result after the push throttle window without waiting for the next heartbeat', async () => {
  vi.useFakeTimers();
  let lastUploadAt: number | undefined;
  let latest = row('quick', 'running');
  const uploads: string[] = [];
  const publisher = createTaskActivityPublisher(async () => {
    uploads.push(projectHostTaskActivity([latest]).selected?.status ?? 'empty');
    lastUploadAt = Date.now();
  }, () => lastUploadAt);
  try {
    publisher.setOnline(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(uploads).toEqual(['running']);
    latest = row('quick', 'needs-interaction');
    publisher.changed();
    await vi.advanceTimersByTimeAsync(500);
    latest = row('quick', 'completed', true);
    publisher.changed();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(uploads).toEqual(['running']);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(uploads).toEqual(['running', 'completed']);
    publisher.changed();
    publisher.setOnline(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(uploads).toEqual(['running', 'completed']);
  } finally { publisher.dispose(); }
});
it('coalesces bursts, uploads the latest state and aborts the previous connection', async () => {
  vi.useFakeTimers();
  let resolve!: () => void;
  const send = vi.fn(
    (_signal: AbortSignal) =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  const publisher = createTaskActivityPublisher(send);
  publisher.setOnline(true);
  for (let i = 0; i < 50; i++) publisher.changed();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledTimes(1);
  publisher.changed();
  publisher.changed();
  resolve();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledTimes(2);
  const old = send.mock.calls[1][0];
  publisher.setOnline(false);
  expect(old.aborted).toBe(true);
  resolve();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(send).toHaveBeenCalledTimes(2);
  publisher.dispose();
});

it('projects startup interruptions as waiting without counting a Lead twice', () => {
  const interrupted: StartupInterruptedTask[] = [{
    sessionId: 'lead', title: 'My task', startedAt: 1, direct: true, interruptions: [['lead', 1], ['worker', 2]],
  }];
  expect(projectHostTaskActivity([row('lead', 'error', true)], { interrupted })).toMatchObject({
    waitingCount: 1,
    unreadCount: 0,
    selected: { sessionId: 'lead', title: 'My task', status: 'attention' },
  });
  expect(projectHostTaskActivity([row('lead', 'needs-interaction')], { interrupted }).waitingCount).toBe(1);
  expect(projectHostTaskActivity([row('lead', 'needs-interaction')]).waitingCount).toBe(1);
  expect(projectHostTaskActivity([])).toMatchObject({ waitingCount: 0, unreadCount: 0, selected: null });
});

const startupActivity = (sessionId: string): StartupInterruptedActivity => ({
  waiting: false,
  unresolved: [sessionId],
  tasks: [{ sessionId, title: sessionId, startedAt: 1, direct: true, interruptions: [[sessionId, 1]] }],
});

it('keeps the ordinary auto-run hold when adding startup interruptions to the phone count', () => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const inventory = [row('runs-soon', 'completed', true), row('completed', 'completed', true), row('running', 'running')];
  const counted = keepInboxCountedTasks(inventory, id => ({
    status: 'active',
    kind: 'task',
    lastActivityAt: new Date(now - 60_000).toISOString(),
    autoRuns: id === 'runs-soon' ? [{ nextFireAt: now + 240_000 }] : [],
  }), now);

  expect(counted.map(task => task.sessionId)).toEqual(['completed', 'running']);
  expect(projectHostTaskActivity(counted, { interrupted: startupActivity('interrupted').tasks })).toMatchObject({
    waitingCount: 1,
    unreadCount: 1,
    runningCount: 1,
  });
});

it('keeps a startup interruption in Pending even when an automatic run is due soon', () => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const counted = keepInboxCountedTasks([row('interrupted', 'error', true)], () => ({
    status: 'active',
    kind: 'task',
    lastActivityAt: new Date(now - 60_000).toISOString(),
    autoRuns: [{ nextFireAt: now + 240_000 }],
  }), now);

  expect(counted.map(task => task.sessionId)).toEqual(['interrupted']);
  expect(projectHostTaskActivity(counted, { interrupted: startupActivity('interrupted').tasks })).toMatchObject({
    waitingCount: 1,
    unreadCount: 0,
    runningCount: 0,
    selected: { sessionId: 'interrupted', status: 'attention' },
  });
});

it.each(['rejected', 'hung', 'superseded'] as const)(
  'uploads ordinary activity without waiting for a %s startup read',
  async failure => {
    vi.useFakeTimers();
    let finishOld!: (activity: StartupInterruptedActivity) => void;
    const stalled = new Promise<StartupInterruptedActivity>(resolve => { finishOld = resolve; });
    const load = vi.fn<() => Promise<StartupInterruptedActivity>>()
      .mockResolvedValueOnce(startupActivity('kept'))
      .mockImplementationOnce(() => failure === 'rejected' ? Promise.reject(new Error('db')) : stalled)
      .mockResolvedValue(startupActivity('replacement'));
    const changed = vi.fn();
    const cache = createStartupInterruptedActivityReader(() => 'account:db', load, changed);
    await cache.refresh();
    const uploads: ReturnType<typeof projectHostTaskActivity>[] = [];
    let lastUpload: number | undefined;
    let ordinary = row('regular', 'running');
    const publisher = createTaskActivityPublisher(async () => {
      void cache.refresh().catch(() => undefined);
      uploads.push(projectHostTaskActivity([ordinary], { interrupted: cache.cached()?.tasks }));
      lastUpload = Date.now();
    }, () => lastUpload);
    publisher.setOnline(true);
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(uploads).toEqual([expect.objectContaining({ runningCount: 1, waitingCount: 1 })]);
      expect(changed).toHaveBeenCalledTimes(1);
      if (failure === 'superseded') {
        await cache.refresh(true);
        finishOld(startupActivity('obsolete'));
        await Promise.resolve();
      }
      ordinary = row('regular', 'completed', true);
      publisher.changed();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(uploads[1]).toMatchObject({ runningCount: 0, unreadCount: 1, waitingCount: 1 });
      expect(uploads[1].selected?.sessionId).toBe(failure === 'superseded' ? 'replacement' : 'kept');
      expect(changed.mock.calls.flat().some(activity => activity.tasks[0]?.sessionId === 'obsolete')).toBe(false);
    } finally {
      publisher.dispose();
    }
  },
);

it('skips all later reads for a settled empty database and starts fresh after replacement', async () => {
  let key = 'account-a:db-1';
  const load = vi.fn<() => Promise<StartupInterruptedActivity>>()
    .mockResolvedValueOnce({ waiting: true, unresolved: null, tasks: [] })
    .mockResolvedValueOnce({ waiting: false, unresolved: [], tasks: [], exhausted: true })
    .mockResolvedValue(startupActivity('new'));
  const reader = createStartupInterruptedActivityReader(() => key, load, vi.fn());
  await reader.refresh();
  await reader.refresh();
  await reader.refresh();
  await reader.refresh(true);
  expect(load).toHaveBeenCalledTimes(2);
  key = 'account-a:db-2';
  expect(reader.cached()).toBeUndefined();
  await reader.refresh();
  expect(load).toHaveBeenCalledTimes(3);
  key = 'account-b:db-1';
  expect(reader.cached()).toBeUndefined();
  await reader.refresh();
  expect(load).toHaveBeenCalledTimes(4);
});

it('preserves a completed unread Lead when the interruption comes from its Worker', () => {
  const interrupted: StartupInterruptedTask[] = [{
    sessionId: 'lead', title: 'My task', startedAt: 1, direct: false, interruptions: [['worker', 1]],
  }];
  expect(projectHostTaskActivity([row('lead', 'completed', true)], { interrupted })).toMatchObject({
    waitingCount: 1, unreadCount: 1, selected: { sessionId: 'lead', status: 'attention' },
  });
});

it('reads again when durable interruptions were temporarily filtered out', async () => {
  const load = vi.fn<() => Promise<StartupInterruptedActivity>>()
    .mockResolvedValueOnce({ waiting: false, unresolved: [], tasks: [] })
    .mockResolvedValueOnce(startupActivity('visible-again'));
  const reader = createStartupInterruptedActivityReader(() => 'account:db', load, vi.fn());
  await reader.refresh();
  await reader.refresh();
  expect(load).toHaveBeenCalledTimes(2);
  expect(reader.cached()?.tasks[0].sessionId).toBe('visible-again');
});

const awaiting = (sessionId: string, ...sources: string[]): StartupInterruptedTask => ({
  sessionId, title: `${sessionId} question`, startedAt: 1, direct: true,
  interruptions: (sources.length ? sources : [sessionId]).map((id): [string, number] => [id, 1]),
});

it('counts a task stopped on a startup question as waiting and selects it for attention', () => {
  expect(projectHostTaskActivity([], { awaitingAnswer: [awaiting('asked')] })).toMatchObject({
    waitingCount: 1, unreadCount: 0, selected: { sessionId: 'asked', title: 'asked question', status: 'attention' },
  });
});

it('counts a startup question and a separate interruption once each', () => {
  expect(projectHostTaskActivity([], {
    interrupted: [startupActivity('broken').tasks[0]], awaitingAnswer: [awaiting('asked')],
  }).waitingCount).toBe(2);
});

it('counts a startup question once when the same task is waiting live or also interrupted', () => {
  expect(projectHostTaskActivity([row('asked', 'needs-interaction')], { awaitingAnswer: [awaiting('asked')] })
    .waitingCount).toBe(1);
  expect(projectHostTaskActivity([], {
    interrupted: [startupActivity('asked').tasks[0]], awaitingAnswer: [awaiting('asked')],
  }).waitingCount).toBe(1);
});

it('counts a Worker question under its Lead without hiding the Lead unread result', () => {
  const summary = projectHostTaskActivity(
    [row('lead', 'completed', true), row('worker', 'completed', true)],
    { awaitingAnswer: [awaiting('lead', 'worker')] },
  );
  expect(summary).toMatchObject({ waitingCount: 1, unreadCount: 1, selected: { sessionId: 'lead', status: 'attention' } });
  expect(projectHostTaskActivity([row('lead', 'completed')], { awaitingAnswer: [awaiting('lead', 'worker')] }))
    .toMatchObject({ waitingCount: 1, unreadCount: 0 });
});

it('counts a restored async question once beside an unread result, a startup question and an interruption', () => {
  const restored: StartupInterruptedTask = { sessionId: 'asked', title: '', startedAt: 0, direct: true, interruptions: [['asked', 0]] };
  expect(projectHostTaskActivity([row('asked', 'completed', true)], {
    interrupted: [startupActivity('asked').tasks[0]], awaitingAnswer: [awaiting('asked'), restored],
  })).toMatchObject({ waitingCount: 1, unreadCount: 0 });
});

it('counts a running task that also waits on a startup question or interruption only as waiting', () => {
  expect(projectHostTaskActivity([row('lead', 'running')], { awaitingAnswer: [awaiting('lead')] }))
    .toMatchObject({ waitingCount: 1, runningCount: 0, selected: { sessionId: 'lead', status: 'attention' } });
  expect(projectHostTaskActivity([row('lead', 'running')], { interrupted: [startupActivity('lead').tasks[0]] }))
    .toMatchObject({ waitingCount: 1, runningCount: 0 });
  expect(projectHostTaskActivity([row('lead', 'running'), row('other', 'running')], { awaitingAnswer: [awaiting('lead', 'worker')] }))
    .toMatchObject({ waitingCount: 1, runningCount: 1 });
});
