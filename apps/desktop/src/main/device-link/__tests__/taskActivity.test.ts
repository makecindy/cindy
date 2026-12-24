import { afterEach, expect, it, vi } from 'vitest';
import type { AgentIslandSessionSnapshot } from '../../../shared/agentIsland.js';
import type { SessionInboxFacts } from '../../localDb/sessionInboxFacts.js';
import { createTaskActivityPublisher, keepInboxCountedTasks, projectHostTaskActivity } from '../taskActivity';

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
  ['teammate main conversation, unread', 'completed', true, { kind: 'canonical' }, true],
  ['teammate main conversation, read', 'completed', false, { kind: 'canonical' }, false],
  ['teammate main conversation, snoozed by an old client', 'completed', true, { kind: 'canonical', snoozedUntil: '2026-01-02T00:00:00.000Z', snoozedAt: '2026-01-01T00:00:00.000Z' }, true],
])('phone share keeps inbox tasks only: %s', (_name, phase, attention, facts, counted) => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const full = facts && ({ status: 'active', kind: 'task', ...facts } as SessionInboxFacts);
  expect(keepInboxCountedTasks([row('t', phase, attention)], () => full, now)).toHaveLength(counted ? 1 : 0);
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
  const interrupted = [{
    sessionId: 'lead', title: 'My task', startedAt: 1, direct: true, interruptions: ['lead:1', 'worker:2'],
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
