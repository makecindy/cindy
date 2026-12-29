import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceLinkError, type DeviceView } from '@cindy/device-link';
import { projectDiagnostic } from '@/debug/diagnosticEvents';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import * as foreground from '@/widgets/foregroundTaskActivity';
import {
  receiveHostTaskActivity,
  startForegroundTaskActivity,
  type ForegroundActivitySource,
} from '@/widgets/foregroundTaskActivity';

const forgetForegroundTaskActivity = () =>
  (foreground as { forgetForegroundTaskActivity?: () => void }).forgetForegroundTaskActivity?.();
import type { AgentActivityState } from '@/widgets/agentActivity';

type Counts = { waiting?: number; unread?: number; running?: number };

const report = (device: string, revision: number, { waiting = 0, unread = 0, running = 0 }: Counts) => ({
  schemaVersion: 1, revision, waitingCount: waiting, unreadCount: unread, runningCount: running,
  selected: waiting || unread || running
    ? { sessionId: `${device}-task`, title: device, status: waiting ? 'attention' : unread ? 'completed' : 'running' }
    : null,
});

const device = (deviceId: string, patch: Partial<DeviceView> = {}): DeviceView => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: null, lastSeenAt: null,
  online: true, busy: false, remoteControlEnabled: true, isSelf: false, ...patch,
});

function harness(devices: DeviceView[], options: { ongoingOnly?: boolean; memoryKey?: string } = {}) {
  const identity = new Map<string, number>();
  const presence = new Map<string, boolean>();
  const reads = new Map<string, () => Promise<unknown>>();
  let active = true;
  const writes: { state: AgentActivityState | null; observedAt: number }[] = [];
  const invoke = vi.fn(async (id: string) => (reads.get(id) ?? (() => new Promise(() => {})))());
  const source: ForegroundActivitySource = {
    readDeviceList: async () => ({ devices }),
    subscribe: vi.fn(async (_owner: string, id: string) => { if (!identity.has(id)) identity.set(id, 1); }),
    unsubscribe: vi.fn(async () => {}),
    invoke,
    getPresenceAvailability: id => presence.get(id) ?? true,
    getSubscriptionIdentity: id => identity.get(id) ?? null,
  };
  const session = startForegroundTaskActivity(source, {
    active: () => active,
    labels: { attention: 'Waiting', running: 'Working', completed: 'Done', error: 'Error' },
    staleDetail: 'Outdated',
    url: (id, session) => `cindy://${id}/${session}`,
    ongoingOnly: options.ongoingOnly,
    memoryKey: options.memoryKey,
    write: (state, observedAt) => writes.push({ state, observedAt }),
  });
  const last = () => writes.at(-1)?.state ?? null;
  return {
    session, invoke, writes, last, identity, presence,
    answer: (id: string, value: unknown) => reads.set(id, async () => value),
    fail: (id: string) => reads.set(id, async () => { throw new Error('offline'); }),
    hang: (id: string) => reads.set(id, () => new Promise(() => {})),
    reject: (id: string, error: unknown) => reads.set(id, async () => { throw error; }),
    background: () => { active = false; },
    readsOf: (id: string) => invoke.mock.calls.filter(([target]) => target === id).length,
  };
}

const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };
const diagnostics: unknown[][] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-26T10:00:00.000Z'));
  diagnostics.length = 0;
  forgetForegroundTaskActivity();
  setMobileDebugSink((_level, scope, args) => { if (scope === 'device-link') diagnostics.push(args); });
});

afterEach(() => {
  setMobileDebugSink(undefined);
  vi.useRealTimers();
});

async function twoHealthy(options: { ongoingOnly?: boolean; memoryKey?: string } = {}, a: Counts = { waiting: 1 }, b: Counts = { running: 1 }) {
  const h = harness([device('a'), device('b')], options);
  h.answer('a', report('a', 1, a));
  h.answer('b', report('b', 1, b));
  await settle();
  return h;
}

it('matches the current behaviour while every computer is healthy, including the write coalescing', async () => {
  const h = await twoHealthy();
  expect(h.writes).toHaveLength(1);
  expect(h.last()).toMatchObject({ status: 'attention', count: 2, attentionCount: 1, runningCount: 1 });
  vi.setSystemTime(Date.now() + 1_000);
  receiveHostTaskActivity('b', report('b', 2, { running: 2 }));
  expect(h.writes.at(-1)).toEqual({ state: expect.objectContaining({ runningCount: 2 }), observedAt: Date.now() });
  receiveHostTaskActivity('a', report('a', 2, { running: 1 }));
  receiveHostTaskActivity('a', report('a', 3, { running: 2 }));
  const before = h.writes.length;
  receiveHostTaskActivity('b', report('b', 3, { running: 3 }));
  expect(h.writes).toHaveLength(before);
  await settle(2_500);
  expect(h.last()).toMatchObject({ status: 'running', runningCount: 5 });
  h.session.dispose();
});

it('updates from one computer at once while another one is slow to confirm again', async () => {
  const h = await twoHealthy();
  h.identity.set('b', 2);
  h.hang('b');
  receiveHostTaskActivity('a', report('a', 2, { waiting: 1, running: 2 }));
  expect(h.last()).toMatchObject({ status: 'attention', count: 4, attentionCount: 1, runningCount: 3 });
  h.session.dispose();
});

it('stops reusing the old number of a slow computer after 150 seconds and holds the island instead', async () => {
  const h = await twoHealthy();
  h.identity.set('b', 2);
  h.hang('b');
  receiveHostTaskActivity('a', report('a', 2, { waiting: 1, running: 1 }));
  expect(h.last()).toMatchObject({ runningCount: 2 });
  await settle(149_000);
  receiveHostTaskActivity('a', report('a', 3, { waiting: 1, running: 2 }));
  expect(h.last()).toMatchObject({ runningCount: 3 });
  await settle(2_000);
  const before = h.writes.length;
  receiveHostTaskActivity('a', report('a', 4, { waiting: 1, running: 4 }));
  expect(h.writes).toHaveLength(before);
  expect(diagnostics).toContainEqual(['foreground activity held', { reason: 'unverified', count: 1 }]);
  h.session.dispose();
});

it('never counts a computer that has not answered yet as zero, and retries it quickly only in the foreground', async () => {
  const h = harness([device('a'), device('b')]);
  h.answer('a', report('a', 1, { running: 1 }));
  h.fail('b');
  await settle();
  expect(h.writes).toEqual([]);
  expect(diagnostics).toContainEqual(['foreground activity read failed', { reason: 'request', count: 0 }]);
  await settle(2_000);
  expect(h.readsOf('b')).toBe(2);
  await settle(5_000);
  expect(h.readsOf('b')).toBe(3);
  await settle(15_000);
  expect(h.readsOf('b')).toBe(4);
  expect(h.writes).toEqual([]);
  h.background();
  await settle(60_000);
  expect(h.readsOf('b')).toBe(4);
  h.session.dispose();
});

it('picks up a computer once a retry succeeds', async () => {
  const h = harness([device('a'), device('b')]);
  h.answer('a', report('a', 1, { running: 1 }));
  h.fail('b');
  await settle();
  h.answer('b', report('b', 1, { waiting: 1 }));
  await settle(2_000);
  expect(h.last()).toMatchObject({ status: 'attention', count: 2 });
  h.session.dispose();
});

it('leaves out a computer whose remote control is off', async () => {
  const h = harness([device('a'), device('b', { remoteControlEnabled: false })]);
  h.answer('a', report('a', 1, { waiting: 1 }));
  await settle();
  expect(h.last()).toMatchObject({ status: 'attention', count: 1 });
  expect(h.readsOf('b')).toBe(0);
  receiveHostTaskActivity('a', report('a', 2, {}));
  expect(h.writes.at(-1)?.state).toBeNull();
  h.session.dispose();
});

it('still keeps the island when everything is answered but a computer with remote control on is offline', async () => {
  const h = harness([device('a'), device('b', { online: false })]);
  h.answer('a', report('a', 1, { waiting: 1 }));
  await settle();
  receiveHostTaskActivity('a', report('a', 2, {}));
  expect(h.writes.map(({ state }) => state?.status ?? null)).toEqual(['attention']);
  h.session.dispose();
});

it('drops the number of a computer as soon as it goes offline, and starts each foreground round without old numbers', async () => {
  const h = await twoHealthy({}, { running: 1 }, { running: 2 });
  h.presence.set('b', false);
  receiveHostTaskActivity('a', report('a', 2, { running: 4 }));
  await settle(2_500);
  expect(h.last()).toMatchObject({ runningCount: 4, count: 4 });
  h.session.dispose();

  const next = harness([device('a'), device('b')]);
  next.answer('a', report('a', 1, { running: 1 }));
  next.hang('b');
  await settle();
  expect(next.writes).toEqual([]);
  next.session.dispose();
});

it('clears the blue dot as soon as the answering computer reports, without covering a newer question from a slow one', async () => {
  const h = await twoHealthy({}, { waiting: 1 }, { waiting: 1 });
  const bObservedAt = Date.now();
  expect(h.last()).toMatchObject({ attentionCount: 2 });
  vi.setSystemTime(Date.now() + 5_000);
  h.identity.set('b', 2);
  h.hang('b');
  const bNewQuestionAt = Date.now() + 5_000;
  vi.setSystemTime(Date.now() + 15_000);
  receiveHostTaskActivity('a', report('a', 2, { waiting: 0, running: 1 }));
  const written = h.writes.at(-1)!;
  expect(written.state).toMatchObject({ attentionCount: 1, runningCount: 1 });
  expect(written.observedAt).toBe(bObservedAt);
  expect(written.observedAt).toBeLessThan(bNewQuestionAt);
  h.session.dispose();
});

it('measures the 150 seconds from the moment a computer stops being confirmed, not from the last update', async () => {
  const h = await twoHealthy();
  await settle(200_000);
  h.identity.set('b', 2);
  h.hang('b');
  receiveHostTaskActivity('a', report('a', 2, { waiting: 1, running: 2 }));
  expect(h.last()).toMatchObject({ count: 4, runningCount: 3 });
  h.session.dispose();
});

it('starts the 150 seconds when a conflict recheck marks the computers unconfirmed', async () => {
  const h = await twoHealthy();
  await settle(200_000);
  h.hang('b');
  h.answer('a', report('a', 2, { waiting: 1, running: 2 }));
  void h.session.recheck();
  await settle();
  expect(h.last()).toMatchObject({ count: 4, runningCount: 3 });
  await settle(151_000);
  const before = h.writes.length;
  receiveHostTaskActivity('a', report('a', 3, { waiting: 1, running: 5 }));
  expect(h.writes).toHaveLength(before);
  h.session.dispose();
});

it('keeps retrying every minute in the foreground after the quick retries', async () => {
  const h = harness([device('a'), device('b')]);
  h.answer('a', report('a', 1, { running: 1 }));
  h.fail('b');
  await settle(22_000);
  expect(h.readsOf('b')).toBe(4);
  await settle(60_000);
  expect(h.readsOf('b')).toBe(5);
  await settle(60_000);
  expect(h.readsOf('b')).toBe(6);
  h.background();
  await settle(180_000);
  expect(h.readsOf('b')).toBe(6);
  h.session.dispose();
});

it('keeps confirmed numbers across a rebuild in the same foreground and account only', async () => {
  const first = await twoHealthy({ memoryKey: 'account-a' }, { waiting: 1 }, { running: 2 });
  const observedAt = first.writes.at(-1)!.observedAt;
  await settle(30_000);
  first.session.dispose();

  const rebuilt = harness([device('a'), device('b')], { memoryKey: 'account-a' });
  rebuilt.answer('a', report('a', 2, { running: 1 }));
  rebuilt.hang('b');
  await settle();
  expect(rebuilt.writes.at(-1)).toEqual({ state: expect.objectContaining({ count: 3, runningCount: 3 }), observedAt });
  await settle(151_000);
  receiveHostTaskActivity('a', report('a', 3, { running: 4 }));
  expect(rebuilt.writes).toHaveLength(1);
  rebuilt.session.dispose();

  for (const next of [
    () => { forgetForegroundTaskActivity(); return harness([device('a'), device('b')], { memoryKey: 'account-a' }); },
    () => harness([device('a'), device('b')], { memoryKey: 'account-b' }),
  ]) {
    const seeded = await twoHealthy({ memoryKey: 'account-a' });
    seeded.session.dispose();
    const h = next();
    h.answer('a', report('a', 2, { running: 1 }));
    h.hang('b');
    await settle();
    expect(h.writes).toEqual([]);
    h.session.dispose();
  }

  const seeded = await twoHealthy({ memoryKey: 'account-a' });
  seeded.session.dispose();
  const withoutB = harness([device('a'), device('b', { online: false })], { memoryKey: 'account-a' });
  withoutB.answer('a', report('a', 2, { running: 1 }));
  await settle();
  expect(withoutB.last()).toMatchObject({ count: 1 });
  withoutB.session.dispose();
});

it('keeps the same rules for the ongoing-only island on Android', async () => {
  const h = await twoHealthy({ ongoingOnly: true }, { waiting: 1 }, { running: 1, unread: 3 });
  expect(h.last()).toMatchObject({ status: 'attention', count: 2, attentionCount: 1, runningCount: 1 });
  h.identity.set('b', 2);
  h.hang('b');
  receiveHostTaskActivity('a', report('a', 2, { waiting: 1, running: 1 }));
  expect(h.last()).toMatchObject({ count: 3, runningCount: 2 });
  receiveHostTaskActivity('a', report('a', 3, { running: 1 }));
  expect(h.last()).toMatchObject({ status: 'running', count: 2, attentionCount: 0, runningCount: 2 });
  h.session.dispose();
});

const oldHost = () => new Error("[NOT_FOUND] no local IPC handler for channel 'agent-island:task-activity'");

it('leaves out a computer that clearly cannot report, clears the blue dot at once and only asks it again every minute', async () => {
  const h = harness([device('a'), device('b')]);
  h.reject('a', oldHost());
  h.answer('b', report('b', 1, { waiting: 1 }));
  await settle();
  expect(h.last()).toMatchObject({ status: 'attention', count: 1, attentionCount: 1 });
  receiveHostTaskActivity('b', report('b', 2, {}));
  expect(h.writes.at(-1)?.state).toBeNull();
  await settle(59_000);
  expect(h.readsOf('a')).toBe(1);
  expect(diagnostics.filter(([, fields]) => (fields as { reason?: string }).reason === 'unsupported')).toEqual([
    ['foreground activity read failed', { reason: 'unsupported', count: 1 }],
  ]);
  await settle(1_000);
  expect(h.readsOf('a')).toBe(2);
  const writes = h.writes.length;
  receiveHostTaskActivity('b', report('b', 3, { running: 1 }));
  expect(h.last()).toMatchObject({ status: 'running', count: 1 });
  expect(h.writes).toHaveLength(writes + 1);
  h.background();
  await settle(180_000);
  expect(h.readsOf('a')).toBe(2);
  h.session.dispose();
});

it('treats a refused channel as unsupported but keeps holding for timeouts, disconnects and other failures', async () => {
  const refused = harness([device('a'), device('b')]);
  refused.reject('a', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'An account-owned link is required'));
  refused.answer('b', report('b', 1, { running: 1 }));
  await settle();
  expect(refused.last()).toMatchObject({ status: 'running', count: 1 });
  refused.session.dispose();

  for (const error of [
    new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'),
    new DeviceLinkError('NOT_CONNECTED', 'link changed'),
    new DeviceLinkError('ACCESS_REVOKED', 'revoked'),
    new Error('[PERMISSION_DENIED] not now'),
    new Error('no local IPC handler for channel'),
  ]) {
    const h = harness([device('a'), device('b')]);
    h.reject('a', error);
    h.answer('b', report('b', 1, { running: 1 }));
    await settle(2_000);
    expect(h.writes).toEqual([]);
    expect(h.readsOf('a')).toBe(2);
    h.session.dispose();
  }
});

it('asks an unsupported computer again after it reconnects and counts it once it answers', async () => {
  const h = harness([device('a'), device('b')]);
  h.reject('a', oldHost());
  h.answer('b', report('b', 1, { running: 1 }));
  await settle();
  expect(h.last()).toMatchObject({ count: 1 });
  h.identity.set('a', 2);
  h.answer('a', report('a', 1, { waiting: 1 }));
  receiveHostTaskActivity('b', report('b', 2, { running: 2 }));
  await settle(2_000);
  expect(h.readsOf('a')).toBe(2);
  expect(h.last()).toMatchObject({ status: 'attention', count: 3, attentionCount: 1, runningCount: 2 });
  h.session.dispose();
});

it('writes nothing when no computer can report', async () => {
  const h = harness([device('a'), device('b')]);
  h.reject('a', oldHost());
  h.reject('b', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'An account-owned link is required'));
  await settle(59_000);
  expect(h.readsOf('a')).toBe(1);
  expect(h.readsOf('b')).toBe(1);
  await settle(120_000);
  expect(h.writes).toEqual([]);
  h.session.dispose();
});

it('keeps the blue dot of a computer that has reported before when it briefly answers not found', async () => {
  const h = await twoHealthy({}, { running: 1 }, { waiting: 1 });
  h.answer('a', report('a', 2, { running: 1 }));
  h.reject('b', new Error('[NOT_FOUND] Host account changed'));
  void h.session.recheck();
  await settle();
  expect(h.last()).toMatchObject({ status: 'attention', attentionCount: 1, count: 2 });
  h.answer('b', report('b', 2, { waiting: 1, running: 1 }));
  await settle(2_000);
  expect(h.last()).toMatchObject({ status: 'attention', attentionCount: 1, runningCount: 2, count: 3 });
  h.session.dispose();
});

it('counts a left-out computer again once it can answer on the minute retry', async () => {
  const h = harness([device('a'), device('b')]);
  h.reject('a', oldHost());
  h.answer('b', report('b', 1, { running: 1 }));
  await settle();
  expect(h.last()).toMatchObject({ status: 'running', count: 1 });
  h.answer('a', report('a', 1, { waiting: 1 }));
  await settle(60_000);
  expect(h.last()).toMatchObject({ status: 'attention', count: 2, attentionCount: 1, runningCount: 1 });
  h.session.dispose();
});

it('records foreground diagnostics with controlled reasons and counts only', () => {
  expect(projectDiagnostic(['foreground activity read failed', { reason: 'unsupported', count: 1 }], 1))
    .toEqual({ at: 1, event: 'foreground activity read failed', fields: { reason: 'unsupported', count: 1 } });
  expect(projectDiagnostic(['foreground activity held', { reason: 'unverified', count: 2, title: 'private' }], 1))
    .toEqual({ at: 1, event: 'foreground activity held', fields: { reason: 'unverified', count: 2 } });
  expect(projectDiagnostic(['foreground activity held', { reason: 'attention', count: 2 }], 1))
    .toEqual({ at: 1, event: 'foreground activity held', fields: { count: 2 } });
  expect(projectDiagnostic(['foreground activity read failed', { reason: 'my laptop', count: 1 }], 1))
    .toEqual({ at: 1, event: 'foreground activity read failed', fields: { count: 1 } });
});

async function leaveAndReturn(awayMs: number, b: (h: ReturnType<typeof harness>) => void) {
  const first = harness([device('a'), device('b'), device('d')], { memoryKey: 'account-a:1' });
  first.answer('a', report('a', 1, { waiting: 1 }));
  first.answer('b', report('b', 1, { waiting: 1 }));
  first.reject('d', oldHost());
  await settle();
  const leftAt = Date.now();
  expect(first.last()).toMatchObject({ attentionCount: 2 });
  first.background();
  first.session.dispose();
  await settle(awayMs);
  const back = harness([device('a'), device('b'), device('d')], { memoryKey: 'account-a:1' });
  back.answer('a', report('a', 2, { running: 1 }));
  back.reject('d', oldHost());
  b(back);
  await settle();
  return { back, leftAt };
}

it('keeps the blue dot of a silent computer after a short trip to the background and clears the answered one at once', async () => {
  const { back } = await leaveAndReturn(10_000, h => h.hang('b'));
  expect(back.last()).toMatchObject({ status: 'attention', attentionCount: 1, runningCount: 1, count: 2 });
  expect(back.readsOf('d')).toBe(1);
  back.session.dispose();
});

it('holds the island instead of counting zero when a silent computer has been away for more than 150 seconds', async () => {
  const { back } = await leaveAndReturn(151_000, h => h.reject('b', new Error('[NOT_FOUND] Host account changed')));
  expect(back.writes).toEqual([]);
  await settle(2_000);
  expect(back.readsOf('b')).toBe(2);
  expect(back.writes).toEqual([]);
  back.session.dispose();
});

it('keeps the blue dot when a computer that reported before the background answers not found once', async () => {
  const { back } = await leaveAndReturn(10_000, h => h.reject('b', new Error('[NOT_FOUND] Host account changed')));
  expect(back.last()).toMatchObject({ status: 'attention', attentionCount: 1, runningCount: 1 });
  back.answer('b', report('b', 2, { waiting: 1, running: 1 }));
  await settle(2_000);
  expect(back.last()).toMatchObject({ status: 'attention', attentionCount: 1, runningCount: 2, count: 3 });
  back.session.dispose();
});

it('writes an older time than a question pushed while the phone was in the background', async () => {
  const { back, leftAt } = await leaveAndReturn(10_000, h => h.hang('b'));
  const pushedAt = leftAt + 5_000;
  expect(back.writes.at(-1)!.observedAt).toBeLessThanOrEqual(leftAt);
  expect(back.writes.at(-1)!.observedAt).toBeLessThan(pushedAt);
  back.session.dispose();
});

it('does not carry numbers over to another account or sign-in', async () => {
  const first = await twoHealthy({ memoryKey: 'account-a:1' });
  first.background();
  first.session.dispose();
  for (const key of ['account-a:2', 'account-b:2']) {
    const h = harness([device('a'), device('b')], { memoryKey: key });
    h.answer('a', report('a', 2, { running: 1 }));
    h.hang('b');
    await settle();
    expect(h.writes).toEqual([]);
    h.session.dispose();
  }
});

it('resends the same content with a fresh time once every computer is confirmed again after a write with an old time', async () => {
  const h = await twoHealthy({}, { running: 1 }, { waiting: 1 });
  await settle(10_000);
  h.answer('a', report('a', 2, { running: 1 }));
  h.hang('b');
  void h.session.recheck();
  await settle();
  expect(h.writes).toHaveLength(2);
  const oldTimeWrite = h.writes[1];
  expect(oldTimeWrite.observedAt).toBe(h.writes[0].observedAt);
  receiveHostTaskActivity('a', report('a', 3, { running: 1 }));
  receiveHostTaskActivity('a', report('a', 4, { running: 1 }));
  await settle(2_500);
  expect(h.writes).toHaveLength(2);
  const answeredAt = Date.now();
  receiveHostTaskActivity('b', report('b', 2, { waiting: 1 }));
  expect(h.writes).toHaveLength(3);
  expect(h.writes[2]).toEqual({ state: oldTimeWrite.state, observedAt: answeredAt });
  receiveHostTaskActivity('b', report('b', 3, { waiting: 1 }));
  await settle(2_500);
  expect(h.writes).toHaveLength(3);
  h.session.dispose();
});
