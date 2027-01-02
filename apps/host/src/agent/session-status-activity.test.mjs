import test from 'node:test';
import assert from 'node:assert/strict';
import { listRunningSessions } from '../sessions.mjs';
import { createHostSessionActivityTracker } from './session-status-activity.ts';
import { setSilencedRunProbe } from '../../../desktop/src/main/scheduler-host/silent-output.ts';
import { SILENCED_RELAY_HOLD_MAX_MS } from '../../../desktop/src/main/agent-island/silencedRelayHold.ts';

test('Host keeps the unread completion without a runtime in v2 until it is read', async t => {
  let now = 1_000;
  const tracker = createHostSessionActivityTracker({ emit: () => {}, now: () => now });
  t.after(() => tracker.dispose());
  const options = { summary: true, snapshotVersion: 2 };
  const snapshot = (live = [], opts = options, provisioning = []) => listRunningSessions(
    { listActiveSessions: () => live }, opts, tracker.getSessionActivityMap, () => provisioning, tracker.getPublishableActivityMap,
  );
  const runtime = { id: 'a', agentKind: 'codex', isTurnRunning: () => false };
  tracker.handleEvent({ sessionId: 'a', event: { type: 'status', data: { isRunning: true } } });
  tracker.handleEvent({ sessionId: 'a', event: { type: 'done', data: {} } });
  const token = tracker.getSessionActivity('a')?.completionToken;
  assert.ok(token);
  now += 31 * 60_000;
  assert.equal(snapshot([runtime]).sessions.length, 1);
  assert.deepEqual(snapshot([], { summary: true }), []);
  const failed = snapshot([], options, [{ sessionId: 'a', status: 'failed', startedAt: now }]);
  assert.deepEqual(failed.sessions.map(row => row.activityPhase), ['error']);
  const rows = snapshot().sessions;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessionId, 'a');
  assert.equal(rows[0].isTurnRunning, false);
  assert.equal(rows[0].activityAttention, true);
  assert.equal(rows[0].activityPhase, 'completed');
  assert.equal(rows[0].activityCompletionToken, token);
  await tracker.acknowledgeRead('a', 'explicit', token);
  assert.deepEqual(snapshot().sessions, []);
});

test('Host retains unread completions without runtimes after a day and excludes archived tasks', t => {
  let now = 1_000;
  const tracker = createHostSessionActivityTracker({
    emit: () => {}, now: () => now, isSessionMuted: id => id === 'muted',
  });
  t.after(() => tracker.dispose());
  for (const sessionId of ['muted', 'archived', 'ordinary']) {
    tracker.handleEvent({ sessionId, event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId, event: { type: 'done', data: {} } });
  }
  tracker.handleEvent({ type: 'session_changed', sessionId: 'archived', patch: { status: 'archived' } });
  const snapshot = () => listRunningSessions({ listActiveSessions: () => [] },
    { summary: true, snapshotVersion: 2 }, tracker.getSessionActivityMap, undefined, tracker.getPublishableActivityMap);
  const checkUnread = () => {
    const replayed = [];
    tracker.replay(activity => replayed.push(activity));
    const unread = replayed.filter(row => row.phase === 'completed' && row.attention);
    assert.deepEqual(unread.map(row => row.sessionId).sort(), ['muted', 'ordinary']);
    assert.deepEqual(
      new Map(snapshot().sessions.map(row => [row.sessionId, row.activityCompletionToken])),
      new Map(unread.map(row => [row.sessionId, row.completionToken])),
    );
  };
  checkUnread();
  now += 24 * 60 * 60_000;
  checkUnread();
});

test('Host session activity tracker emits running, interaction, completed, and read-clear transitions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emitted = [];
  let now = 1_000;
  let fgChanges = 0;
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    onForegroundActivityChanged: () => { fgChanges += 1; },
    sessionExists: async id => id === 'existing-cold',
    minIntervalMs: 0,
    now: () => now,
  });

  try {
    tracker.handleEvent({ type: 'session_changed', sessionId: 's1', patch: { title: 'Build feature', workingDir: '/repo', agentKind: 'cc' } });
    tracker.handleEvent({ sessionId: 's1', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(emitted.at(-1)?.sessionId, 's1');
    assert.equal(emitted.at(-1)?.phase, 'running');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 100;
    tracker.handleEvent({
      type: 'interaction_request',
      sessionId: 's1',
      request: { kind: 'permission', requestId: 'req-1', toolName: 'Bash', input: { command: 'ls' } },
    });
    assert.equal(emitted.at(-1)?.phase, 'needs-interaction');
    assert.equal(emitted.at(-1)?.interactionKind, 'permission');
    assert.equal(emitted.at(-1)?.attention, true);

    const waitingFg = tracker.getForegroundTaskActivity();
    assert.equal(waitingFg.waitingCount, 1);
    assert.equal(waitingFg.selected?.sessionId, 's1');
    assert.equal(waitingFg.selected?.status, 'attention');
    assert.notEqual(tracker.getForegroundTaskActivity(true), null);
    assert.equal(tracker.getForegroundTaskActivity(true), null);

    now += 100;
    tracker.handleEvent({ type: 'interaction_dismissed', sessionId: 's1', requestId: 'req-1', reason: 'resolved' });
    assert.equal(emitted.at(-1)?.phase, 'running');

    now += 100;
    tracker.handleEvent({ sessionId: 's1', event: { type: 'done', data: {} } });
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, true);

    const replayed = [];
    tracker.replay(payload => replayed.push(payload));
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].sessionId, 's1');
    assert.equal(replayed[0].phase, 'completed');
    assert.equal(replayed[0].attention, true);

    await tracker.acknowledgeRead('s1', 'explicit');
    assert.equal(emitted.at(-1)?.sessionId, 's1');
    assert.equal(emitted.at(-1)?.attention, false);

    const beforeCold = emitted.length;
    await tracker.acknowledgeRead('missing-cold', 'explicit');
    assert.equal(emitted.length, beforeCold);
    await tracker.acknowledgeRead('existing-cold', 'explicit');
    assert.equal(emitted.at(-1)?.sessionId, 'existing-cold');
    assert.equal(emitted.at(-1)?.attention, false);

    t.mock.timers.tick(100);
    assert.ok(fgChanges >= 1);
  } finally {
    tracker.dispose();
  }
});

test('Host session activity tracker clears interrupted runs without unread completion and removes deleted sessions', async () => {
  const emitted = [];
  let now = 2_000;
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    minIntervalMs: 0,
    now: () => now,
  });

  try {
    tracker.handleEvent({ sessionId: 's-stop', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(emitted.at(-1)?.phase, 'running');

    now += 50;
    tracker.handleEvent({ type: 'input_receipt', sessionId: 's-stop', status: 'interrupted' });
    assert.equal(emitted.at(-1)?.sessionId, 's-stop');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, false);

    const countAfterStop = emitted.length;
    tracker.handleEvent({ sessionId: 's-stop', event: { type: 'done', data: {} } });
    assert.equal(emitted.length, countAfterStop);

    now += 50;
    tracker.handleEvent({ sessionId: 's-stop', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(emitted.at(-1)?.phase, 'running');

    now += 50;
    tracker.handleEvent({ sessionId: 's-stop', event: { type: 'error', data: { message: 'boom', isTerminal: true } } });
    assert.equal(emitted.at(-1)?.phase, 'error');
    assert.equal(emitted.at(-1)?.attention, true);

    const countAfterError = emitted.length;
    await tracker.acknowledgeRead('s-stop', 'passive');
    assert.equal(emitted.length, countAfterError);

    await tracker.acknowledgeRead('s-stop', 'explicit');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 50;
    tracker.handleEvent({ sessionId: 's-del', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(emitted.at(-1)?.phase, 'running');
    tracker.handleEvent({ type: 'session_changed', sessionId: 's-del', action: 'delete', status: 'deleted' });
    assert.equal(emitted.at(-1)?.sessionId, 's-del');
    assert.equal(emitted.at(-1)?.attention, false);
    const replayAfterDelete = [];
    tracker.replay(payload => replayAfterDelete.push(payload), 's-del');
    assert.equal(replayAfterDelete.every(p => p.attention === false), true);
  } finally {
    tracker.dispose();
  }
});

test('Host session activity tracker keeps silent-stop continuation open, suppresses muted/worker summaries, and prunes expired entries', () => {
  const emitted = [];
  let now = 10_000;
  let fgChanges = 0;
  const timers = new Map();
  let nextTimerId = 1;
  const muted = new Set(['s-muted']);
  const workers = new Set(['s-worker']);
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    onForegroundActivityChanged: () => { fgChanges += 1; },
    isSessionMuted: id => muted.has(id),
    isOrcaWorker: id => workers.has(id),
    minIntervalMs: 0,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: id => { timers.delete(id); },
  });

  try {
    tracker.handleEvent({ sessionId: 's-cont', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-cont', event: { type: 'done', data: { silentStop: true } } });
    tracker.handleEvent({ sessionId: 's-cont', event: { type: 'error', data: { message: 'exhausted', isTerminal: true } } });
    assert.equal(emitted.at(-1)?.sessionId, 's-cont');
    assert.equal(emitted.at(-1)?.phase, 'error');
    assert.equal(emitted.at(-1)?.attention, true);

    tracker.handleEvent({ sessionId: 's-muted', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(emitted.at(-1)?.sessionId, 's-muted');
    assert.equal(emitted.at(-1)?.phase, 'running');

    const beforeWorker = emitted.length;
    tracker.handleEvent({ sessionId: 's-worker', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(emitted.length, beforeWorker + 1);
    assert.deepEqual(emitted.at(-1), { sessionId: 's-worker', phase: 'running', compactDetail: '', attention: false });
    const replay = [];
    tracker.replay(payload => replay.push(payload));
    assert.deepEqual(replay.find(payload => payload.sessionId === 's-worker'), emitted.at(-1));

    const fg = tracker.getForegroundTaskActivity();
    assert.equal(fg.runningCount, 0);
    assert.equal(fg.unreadCount, 1);
    assert.equal(fg.selected?.sessionId, 's-cont');

    now += 25 * 60 * 60 * 1_000;
    const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [id, entry] of due) {
      if (entry.at <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
    const fgAfterPrune = tracker.getForegroundTaskActivity();
    assert.equal(fgAfterPrune.unreadCount, 0);
    assert.equal(fgAfterPrune.selected, null);
    assert.ok(fgChanges >= 1);
  } finally {
    tracker.dispose();
  }
});

test('Host session activity tracker leaves hidden tasks out, and hiding a running task clears it', () => {
  const emitted = [];
  const hidden = new Set(['s-hidden']);
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    isSessionHidden: id => hidden.has(id),
    minIntervalMs: 0,
    streamCoalesceMs: 0,
  });
  const turn = (sessionId, event) => tracker.handleEvent({ sessionId, event });
  const listed = () => tracker.getSessionActivitySnapshots().map(item => [item.sessionId, item.phase, item.attention]);
  try {
    turn('s-hidden', { type: 'status', data: { isRunning: true } });
    tracker.handleEvent({ type: 'interaction_request', sessionId: 's-hidden', request: { kind: 'ask_user', requestId: 'r1' } });
    turn('s-hidden', { type: 'done', data: { status: 'completed' } });
    turn('s-hidden', { type: 'error', data: { message: 'boom', isTerminal: true } });
    assert.deepEqual([emitted, listed(), tracker.getForegroundTaskActivity().unreadCount], [[], [], 0]);

    turn('s-shown', { type: 'status', data: { isRunning: true } });
    assert.equal(emitted.at(-1)?.phase, 'running');
    hidden.add('s-shown');
    turn('s-shown', { type: 'done', data: { status: 'completed' } });
    assert.equal(emitted.at(-1)?.sessionId, 's-shown');
    assert.notEqual(emitted.at(-1)?.phase, 'running');
    assert.equal(emitted.at(-1)?.attention, false);

    hidden.delete('s-hidden');
    turn('s-hidden', { type: 'status', data: { isRunning: true } });
    assert.deepEqual([emitted.at(-1)?.sessionId, emitted.at(-1)?.phase], ['s-hidden', 'running']);
  } finally {
    tracker.dispose();
  }
});

test('Host Worker completion stays quiet and archive clears a Worker with no live activity', () => {
  const emitted = [];
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    isOrcaWorker: id => id.startsWith('worker-'),
    minIntervalMs: 0,
  });
  try {
    const sessionId = 'worker-active';
    tracker.handleEvent({ sessionId, event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId, event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivitySnapshots().find(item => item.sessionId === sessionId)?.attention, false);
    const archivedId = 'worker-archived';
    tracker.handleEvent({ type: 'session_changed', sessionId: archivedId, patch: { status: 'archived' } });
    assert.deepEqual(emitted.at(-1), { sessionId: archivedId, phase: 'completed', compactDetail: '', attention: false });
  } finally {
    tracker.dispose();
  }
});

test('Host session activity tracker handles silent-stop pending, turn_stopped, post-TTL archive, hydration, and stream coalescing', async () => {
  const emitted = [];
  let now = 20_000;
  const timers = new Map();
  let nextTimerId = 1;
  const runTimers = (maxAt = Infinity) => {
    while (true) {
      const due = [...timers.entries()].filter(([, entry]) => entry.at <= maxAt).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, entry] = due[0];
      timers.delete(id);
      entry.fn();
    }
  };
  let resolveMeta;
  const metaReads = [];
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    readSessionMeta: id => {
      metaReads.push(id);
      return new Promise(resolve => { resolveMeta = resolve; });
    },
    minIntervalMs: 0,
    streamCoalesceMs: 250,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: id => { timers.delete(id); },
  });

  try {
    tracker.handleEvent({ sessionId: 's-ss', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(tracker.getSessionActivity('s-ss')?.phase, 'running');
    assert.deepEqual(metaReads, ['s-ss']);
    resolveMeta({ title: 'Hydrated Title', workingDir: '/repo', agentKind: 'cc' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tracker.getForegroundTaskActivity().selected?.title, 'Hydrated Title');

    tracker.handleEvent({ sessionId: 's-ss', event: { type: 'status', data: { isRunning: false, status: 'Done' } } });
    assert.equal(tracker.getSessionActivity('s-ss')?.phase, 'running');
    tracker.handleEvent({ sessionId: 's-ss', silentStopPending: true, event: { type: 'done', data: { silentStop: true } } });
    assert.equal(tracker.getSessionActivity('s-ss')?.phase, 'running');

    tracker.handleEvent({ type: 'input_receipt', sessionId: 's-ss', status: 'recorded' });
    assert.equal(tracker.getSessionActivity('s-ss')?.phase, 'completed');
    assert.equal(tracker.getSessionActivity('s-ss')?.attention, true);

    now += 25 * 60 * 60 * 1_000;
    runTimers(now);
    assert.equal(tracker.getSessionActivity('s-ss')?.attention, true);
    tracker.handleEvent({ type: 'session_changed', sessionId: 's-ss', patch: { status: 'archived' } });
    assert.equal(tracker.getSessionActivity('s-ss'), null);
    const replayedArchived = [];
    tracker.replay(payload => replayedArchived.push(payload), 's-ss');
    assert.equal(replayedArchived.every(item => item.attention === false), true);

    tracker.handleEvent({ sessionId: 's-abort', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ type: 'turn_stopped', sessionId: 's-abort' });
    const countAfterAbort = emitted.length;
    tracker.handleEvent({ sessionId: 's-abort', event: { type: 'status', data: { isRunning: false, status: 'Done' } } });
    tracker.handleEvent({ sessionId: 's-abort', event: { type: 'done', data: {} } });
    assert.equal(emitted.length, countAfterAbort);
    assert.equal(tracker.getSessionActivity('s-abort'), null);

    tracker.handleEvent({ sessionId: 's-cancel', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-cancel', event: { type: 'done', data: { status: 'cancelled' } } });
    assert.equal(tracker.getSessionActivity('s-cancel'), null);

    tracker.handleEvent({ sessionId: 's-stream', event: { type: 'status', data: { isRunning: true } } });
    const countBeforeChunks = emitted.length;
    tracker.handleEvent({ sessionId: 's-stream', event: { type: 'text', data: { text: 'hello ' } } });
    tracker.handleEvent({ sessionId: 's-stream', event: { type: 'text', data: { text: 'world' } } });
    assert.equal(emitted.length, countBeforeChunks);
    now += 250;
    runTimers(now);
    assert.ok(emitted.length > countBeforeChunks);
  } finally {
    tracker.dispose();
  }
});

test('Host session activity tracker suppresses autoResumePending errors, retains failed aborts, cleans standalone approvals, and defers queued completions', () => {
  const emitted = [];
  let now = 50_000;
  let queued = false;
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    hasPendingQueuedWork: id => id === 's-queue' && queued,
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
  });

  try {
    tracker.handleEvent({ sessionId: 's-ar', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-ar', autoResumePending: { reason: 'rate_limit' }, event: { type: 'error', data: { message: 'retry', isTerminal: true } } });
    assert.equal(tracker.getSessionActivity('s-ar')?.phase, 'running');
    assert.equal(tracker.getSessionActivity('s-ar')?.attention, false);
    tracker.handleEvent({ sessionId: 's-ar', event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivity('s-ar')?.phase, 'completed');

    tracker.handleEvent({ sessionId: 's-fa', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ type: 'turn_stop_requested', sessionId: 's-fa' });
    assert.equal(tracker.getSessionActivity('s-fa')?.phase, 'running');
    tracker.handleEvent({ type: 'turn_stop_failed', sessionId: 's-fa' });
    assert.equal(tracker.getSessionActivity('s-fa')?.phase, 'running');
    tracker.handleEvent({ sessionId: 's-fa', event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivity('s-fa')?.phase, 'completed');
    assert.equal(tracker.getSessionActivity('s-fa')?.attention, true);

    tracker.handleEvent({
      type: 'interaction_request',
      sessionId: 's-mcp',
      request: { kind: 'permission', requestId: 'mcp-1', toolName: 'Bash', input: {} },
    });
    assert.equal(tracker.getSessionActivity('s-mcp')?.phase, 'needs-interaction');
    tracker.handleEvent({ type: 'interaction_dismissed', sessionId: 's-mcp', requestId: 'mcp-1', reason: 'denied' });
    assert.equal(tracker.getSessionActivity('s-mcp'), null);
    assert.equal(tracker.getForegroundTaskActivity().runningCount, 0);

    queued = true;
    tracker.handleEvent({ sessionId: 's-queue', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-queue', event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivity('s-queue')?.phase, 'running');
    tracker.handleEvent({ sessionId: 's-queue', event: { type: 'status', data: { isRunning: true } } });
    queued = false;
    tracker.handleEvent({ type: 'queue_emptied', sessionId: 's-queue' });
    assert.equal(tracker.getSessionActivity('s-queue')?.phase, 'running');

    queued = true;
    tracker.handleEvent({ sessionId: 's-queue', event: { type: 'done', data: {} } });
    queued = false;
    tracker.handleEvent({ type: 'input_projection', sessionId: 's-queue', projection: { sessionId: 's-queue', turnInProgress: true, pendingQueue: [] } });
    assert.equal(tracker.getSessionActivity('s-queue')?.phase, 'running');
    tracker.handleEvent({ type: 'queue_emptied', sessionId: 's-queue' });
    assert.equal(tracker.getSessionActivity('s-queue')?.phase, 'completed');
    assert.equal(tracker.getSessionActivity('s-queue')?.attention, true);

    tracker.handleEvent({ sessionId: 's-bg', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-bg', event: { type: 'done', turnScope: 'background', data: {} } });
    tracker.handleEvent({ sessionId: 's-bg', event: { type: 'error', turnScope: 'background', data: { message: 'bg fail', isTerminal: true } } });
    assert.equal(tracker.getSessionActivity('s-bg')?.phase, 'running');

    tracker.handleEvent({ sessionId: 's-ar-fail', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-ar-fail', autoResumePending: { reason: 'rate_limit' }, event: { type: 'error', data: { message: 'rate limited', isTerminal: true } } });
    tracker.handleEvent({ type: 'auto_resume_error_surfaced', sessionId: 's-ar-fail', detail: { message: 'rate limited' } });
    tracker.handleEvent({ type: 'input_receipt', sessionId: 's-ar-fail', status: 'interrupted', autoResumeErrorSurfaced: true });
    assert.equal(tracker.getSessionActivity('s-ar-fail')?.phase, 'error');
    assert.equal(tracker.getSessionActivity('s-ar-fail')?.attention, true);

    const map = tracker.getSessionActivityMap();
    assert.equal(map.get('s-queue')?.phase, 'completed');
    assert.equal(map.get('s-ar-fail')?.phase, 'error');
    assert.equal(map.get('s-mcp'), undefined);
  } finally {
    tracker.dispose();
  }
});

test('Host session activity tracker suppresses silenced completions and holds relay running until archive or scheduler terminal', () => {
  const emitted = [];
  let now = 80_000;
  const timers = new Map();
  let nextTimerId = 1;
  const runTimers = (maxAt = Infinity) => {
    while (true) {
      const due = [...timers.entries()].filter(([, entry]) => entry.at <= maxAt).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, entry] = due[0];
      timers.delete(id);
      entry.fn();
    }
  };
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: id => { timers.delete(id); },
  });

  try {
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'session-bound', scheduleId: 'sched-1', runId: 'run-1', sessionId: 's-quiet' } });
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'silenced', scheduleId: 'sched-1', runId: 'run-1', sessionId: 's-quiet' } });
    tracker.handleEvent({ type: 'session_changed', action: 'create', sessionId: 's-quiet' });
    assert.equal(emitted.at(-1)?.sessionId, 's-quiet');
    assert.equal(emitted.at(-1)?.phase, 'running');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 50;
    tracker.handleEvent({ sessionId: 's-quiet', event: { type: 'status', data: { isRunning: true } } });
    const countBeforeDone = emitted.length;
    now += 50;
    tracker.handleEvent({ sessionId: 's-quiet', event: { type: 'done', data: { result: 'quiet' } } });
    assert.equal(tracker.getForegroundTaskActivity().runningCount, 0);
    assert.equal(tracker.getForegroundTaskActivity().unreadCount, 0);
    assert.equal(emitted.slice(countBeforeDone).some(p => p.sessionId === 's-quiet' && p.attention === true), false);
    assert.equal(emitted.slice(countBeforeDone).some(p => p.sessionId === 's-quiet' && p.phase === 'completed'), false);
    const replayDuringSettle = [];
    tracker.replay(payload => replayDuringSettle.push(payload), 's-quiet');
    assert.equal(replayDuringSettle.at(-1)?.phase, 'running');

    now += 50;
    tracker.handleEvent({ type: 'session_changed', sessionId: 's-quiet', patch: { status: 'archived' } });
    assert.equal(emitted.at(-1)?.sessionId, 's-quiet');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, false);
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'completed', scheduleId: 'sched-1', runId: 'run-1', sessionId: 's-quiet', silenced: true } });

    now += 50;
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'silenced', scheduleId: 'sched-2', runId: 'run-2', sessionId: 's-kept' } });
    tracker.handleEvent({ sessionId: 's-kept', event: { type: 'status', data: { isRunning: true } } });
    const countBeforeKeptDone = emitted.length;
    tracker.handleEvent({ sessionId: 's-kept', event: { type: 'done', data: {} } });
    assert.equal(emitted.slice(countBeforeKeptDone).some(p => p.sessionId === 's-kept' && p.phase === 'completed'), false);
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'completed', scheduleId: 'sched-2', runId: 'run-2', sessionId: 's-kept', silenced: true } });
    assert.equal(emitted.at(-1)?.sessionId, 's-kept');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 50;
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'silenced', scheduleId: 'sched-3', runId: 'run-3', sessionId: 's-lost' } });
    tracker.handleEvent({ sessionId: 's-lost', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-lost', event: { type: 'done', data: {} } });
    now += SILENCED_RELAY_HOLD_MAX_MS;
    runTimers(now);
    assert.equal(emitted.at(-1)?.sessionId, 's-lost');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 50;
    tracker.handleEvent({ sessionId: 's-prior', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-prior', event: { type: 'done', data: {} } });
    assert.equal(emitted.at(-1)?.attention, true);
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'silenced', scheduleId: 'sched-4', runId: 'run-4', sessionId: 's-prior' } });
    tracker.handleEvent({ sessionId: 's-prior', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-prior', event: { type: 'done', data: {} } });
    assert.equal(emitted.at(-1)?.sessionId, 's-prior');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, true);
    assert.equal(emitted.at(-1)?.completionNotification, 'silent');

    setSilencedRunProbe(runId => runId === 'run-probe');
    now += 50;
    tracker.handleEvent({ sessionId: 's-probe', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({
      sessionId: 's-probe',
      silentStopPending: true,
      event: { type: 'done', data: { silentStop: true }, turnOrigin: { kind: 'scheduler', scheduleId: 'sched-p', runId: 'run-probe' } },
    });
    const beforeRecorded = emitted.length;
    tracker.handleEvent({ type: 'input_receipt', sessionId: 's-probe', status: 'recorded' });
    assert.equal(emitted.slice(beforeRecorded).some(p => p.sessionId === 's-probe' && p.attention === true), false);
    tracker.handleEvent({ type: 'session_changed', sessionId: 's-probe', patch: { status: 'archived' } });
    assert.equal(emitted.at(-1)?.sessionId, 's-probe');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 50;
    tracker.handleEvent({ sessionId: 's-internal', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-internal', event: { type: 'done', data: {}, agentMeta: { botPrivateReply: true } } });
    assert.equal(emitted.at(-1)?.sessionId, 's-internal');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, false);

    now += 50;
    tracker.handleEvent({ sessionId: 's-turn-silent', event: { type: 'status', data: { isRunning: true } } });
    const countBeforeTurnSilentDone = emitted.length;
    tracker.handleEvent({
      sessionId: 's-turn-silent',
      event: { type: 'done', data: {}, agentMeta: { silentCompletion: true, quietArchivePending: true } },
    });
    assert.equal(emitted.slice(countBeforeTurnSilentDone).some(p => p.sessionId === 's-turn-silent' && p.attention === true), false);
    assert.equal(emitted.slice(countBeforeTurnSilentDone).some(p => p.sessionId === 's-turn-silent' && p.phase === 'completed'), false);
    tracker.releaseSilentTurnHold('s-turn-silent');
    assert.equal(emitted.at(-1)?.sessionId, 's-turn-silent');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, false);
  } finally {
    setSilencedRunProbe(null);
    tracker.dispose();
  }
});

test('Host session activity tracker projects post-turn background work as running and settles silently', () => {
  const emitted = [];
  let now = 80_000;
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
  });

  try {
    tracker.handleEvent({ sessionId: 's-bg-work', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-bg-work', event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivity('s-bg-work')?.phase, 'completed');
    assert.equal(tracker.getSessionActivity('s-bg-work')?.attention, true);

    now += 100;
    tracker.handleEvent({ type: 'session_background_work', sessionId: 's-bg-work', active: true, turnStarting: false });
    assert.equal(tracker.getSessionActivity('s-bg-work')?.phase, 'running');
    assert.equal(emitted.at(-1)?.phase, 'running');

    now += 5_000;
    tracker.handleEvent({ type: 'session_background_work', sessionId: 's-bg-work', active: false, turnStarting: false });
    assert.equal(tracker.getSessionActivity('s-bg-work')?.phase, 'completed');
    assert.equal(tracker.getSessionActivity('s-bg-work')?.attention, true);
    assert.equal(emitted.at(-1)?.completionNotification, 'silent');

    now += 100;
    tracker.handleEvent({ sessionId: 's-bg-defer', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ type: 'session_background_work', sessionId: 's-bg-defer', active: true, turnStarting: false });
    tracker.handleEvent({ sessionId: 's-bg-defer', event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivity('s-bg-defer')?.phase, 'running');
    assert.equal(emitted.at(-1)?.phase, 'running');

    tracker.handleEvent({ type: 'session_background_work', sessionId: 's-bg-defer', active: false, turnStarting: true });
    tracker.handleEvent({ sessionId: 's-bg-defer', event: { type: 'status', data: { isRunning: true } } });
    assert.equal(tracker.getSessionActivity('s-bg-defer')?.phase, 'running');
  } finally {
    tracker.dispose();
  }
});

test('Host session activity stays absent after archive until the task is restored', () => {
  const emitted = [];
  const tracker = createHostSessionActivityTracker({ emit: payload => emitted.push(payload), minIntervalMs: 0, streamCoalesceMs: 0 });
  const sessionId = 's-archived-work';
  const running = { sessionId, event: { type: 'status', data: { isRunning: true } } };
  const backgroundWork = { type: 'session_background_work', sessionId, active: true };

  try {
    tracker.handleEvent(running);
    tracker.handleEvent({ type: 'session_changed', sessionId, patch: { status: 'archived' } });
    assert.equal(tracker.getSessionActivity(sessionId), null);
    const afterArchive = emitted.length;

    for (const lateEvent of [
      backgroundWork,
      running,
      { sessionId, event: { type: 'tool_use', data: { toolUseId: 'tool-1', name: 'Bash' } } },
      { type: 'session_changed', action: 'create', sessionId, includeArchived: true },
    ]) {
      tracker.handleEvent(lateEvent);
      tracker.handleEvent(backgroundWork);
      assert.equal(tracker.getSessionActivity(sessionId), null, lateEvent.event?.type ?? lateEvent.type);
    }
    assert.deepEqual(emitted.slice(afterArchive).filter(payload => payload.sessionId === sessionId), []);

    tracker.handleEvent({ type: 'session_changed', sessionId, patch: { status: 'active' } });
    tracker.handleEvent(backgroundWork);
    assert.equal(tracker.getSessionActivity(sessionId)?.phase, 'running');
    assert.equal(emitted.at(-1)?.phase, 'running');
  } finally {
    tracker.dispose();
  }
});

test('Host session activity expires unread error attention after 4 hours and broadcasts terminal clear', async () => {
  const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
  const emitted = [];
  let now = 1_000_000;
  let scheduled = null;
  const tracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
    setTimer: (fn, ms) => {
      scheduled = { fn, at: now + ms };
      return scheduled;
    },
    clearTimer: (timer) => {
      if (scheduled === timer) scheduled = null;
    },
  });

  try {
    tracker.handleEvent({ sessionId: 's-host-err', event: { type: 'status', data: { isRunning: true } } });
    now += 100;
    const failedAt = now;
    tracker.handleEvent({ sessionId: 's-host-err', event: { type: 'error', data: { message: 'boom' } } });
    assert.deepEqual(tracker.getSessionActivity('s-host-err'), {
      phase: 'error',
      attention: true,
      currentActionSummary: '运行出错',
      lastActivityAtMs: now,
    });
    assert.equal(emitted.at(-1)?.phase, 'error');
    assert.equal(emitted.at(-1)?.attention, true);
    assert.equal(emitted.at(-1)?.lastActivityAtMs, now);
    const released = () => listRunningSessions({ listActiveSessions: () => [] },
      { summary: true, snapshotVersion: 2 }, tracker.getSessionActivityMap, undefined, tracker.getPublishableActivityMap).sessions;
    assert.equal(released()[0]?.activityLastActivityAtMs, failedAt);
    now += SESSION_ERROR_ATTENTION_TTL_MS - 1;
    tracker.handleEvent({ sessionId: 's-host-err', event: {
      type: 'tool_result',
      turnScope: 'background',
      data: { toolUseId: 'late-tool' },
    } });
    assert.deepEqual(tracker.getSessionActivity('s-host-err'), {
      phase: 'error',
      attention: true,
      currentActionSummary: '运行出错',
      lastActivityAtMs: failedAt,
    });
    const replayed = [];
    tracker.replay(payload => replayed.push(payload));
    assert.equal(replayed.at(-1)?.lastActivityAtMs, failedAt);
    assert.equal(released()[0]?.activityLastActivityAtMs, failedAt);

    now += 1;
    assert.equal(tracker.getSessionActivity('s-host-err'), null);
    assert.deepEqual(released(), []);
    assert.ok(scheduled);
    scheduled.fn();

    assert.equal(tracker.getSessionActivity('s-host-err'), null);
    assert.equal(emitted.at(-1)?.sessionId, 's-host-err');
    assert.equal(emitted.at(-1)?.attention, false);
  } finally {
    tracker.dispose();
  }
});

test('Host manual unread persists across restart, guards higher priority states, and rejects stale read tokens', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-manual-unread-'));
  const ownerId = 'owner-sync-1';
  const rows = new Map([
    ['s-cold', { status: 'active', archivedAt: null, source: null }],
    ['s-archived', { status: 'archived', archivedAt: 1000, source: null }],
    ['s-plugin', { status: 'active', archivedAt: null, source: 'plugin-page' }],
    ['s-busy', { status: 'active', archivedAt: null, source: null }],
    ['s-err', { status: 'active', archivedAt: null, source: null }],
  ]);
  const emitted = [];
  let now = 2_000_000;
  const makeTracker = () => createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
    manualUnreadStorageScope: () => ({ userDataDir, ownerId }),
    readSessionForManualUnread: async id => rows.get(id) ?? null,
    sessionExists: async id => rows.has(id),
  });

  const first = makeTracker();
  try {
    first.handleEvent({ sessionId: 's-busy', event: { type: 'status', data: { isRunning: true } } });
    first.handleEvent({ sessionId: 's-err', event: { type: 'status', data: { isRunning: true } } });
    first.handleEvent({ sessionId: 's-err', event: { type: 'error', data: { message: 'boom' } } });

    assert.equal((await first.markManualUnread('s-busy')).marked, false);
    assert.equal((await first.markManualUnread('s-err')).marked, false);
    assert.equal((await first.markManualUnread('s-archived')).marked, false);
    assert.equal((await first.markManualUnread('s-plugin')).marked, false);
    assert.equal((await first.markManualUnread('s-missing')).marked, false);
    assert.equal(first.getSessionActivity('s-err')?.phase, 'error');

    const marked = await first.markManualUnread('s-cold');
    assert.equal(marked.marked, true);
    assert.ok(marked.completionToken?.startsWith('manual:'));
    assert.equal(emitted.at(-1)?.sessionId, 's-cold');
    assert.equal(emitted.at(-1)?.phase, 'completed');
    assert.equal(emitted.at(-1)?.attention, true);
    assert.equal(emitted.at(-1)?.completionToken, marked.completionToken);
    assert.equal(emitted.at(-1)?.completionNotification, 'silent');

    await first.acknowledgeRead('s-cold', 'explicit', 'older-token-before-mark');
    assert.equal(first.getSessionActivity('s-cold')?.attention, true);
    assert.deepEqual(first.listManualUnreadSessionIds(), ['s-cold']);
  } finally {
    first.dispose();
  }

  const restarted = makeTracker();
  try {
    const replayed = [];
    restarted.replay(payload => replayed.push(payload));
    const replayedCold = replayed.find(item => item.sessionId === 's-cold');
    assert.ok(replayedCold);
    assert.equal(replayedCold.phase, 'completed');
    assert.equal(replayedCold.attention, true);
    assert.equal(replayedCold.completionNotification, 'silent');
    assert.ok(replayedCold.completionToken?.startsWith('manual:'));
    assert.deepEqual(restarted.listManualUnreadSessionIds(), ['s-cold']);

    await restarted.acknowledgeRead('s-cold', 'explicit', replayedCold.completionToken);
    assert.equal(restarted.getSessionActivity('s-cold'), null);
    assert.deepEqual(restarted.listManualUnreadSessionIds(), []);
  } finally {
    restarted.dispose();
  }

  const third = makeTracker();
  try {
    assert.equal(third.getSessionActivity('s-cold'), null);
    assert.deepEqual(third.listManualUnreadSessionIds(), []);
  } finally {
    third.dispose();
  }

  const lookups = new Map();
  const raceTracker = createHostSessionActivityTracker({
    emit: payload => emitted.push(payload),
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
    manualUnreadStorageScope: () => ({ userDataDir, ownerId }),
    readSessionForManualUnread: (id) => {
      let resolveLookup;
      const promise = new Promise(resolve => { resolveLookup = resolve; });
      lookups.set(id, resolveLookup);
      return promise;
    },
    sessionExists: async () => true,
  });
  try {
    const pendingLocalCancel = raceTracker.markManualUnread('s-race-local');
    await raceTracker.acknowledgeRead('s-race-local', 'explicit', undefined, {
      allowUnversionedManualUnread: true,
    });
    lookups.get('s-race-local')({ status: 'active', archivedAt: null, source: null });
    assert.deepEqual(await pendingLocalCancel, { marked: false });
    assert.equal(raceTracker.getSessionActivity('s-race-local'), null);
    assert.equal(raceTracker.listManualUnreadSessionIds().includes('s-race-local'), false);

    const pendingRemoteOldToken = raceTracker.markManualUnread('s-race-remote-old');
    await raceTracker.acknowledgeRead('s-race-remote-old', 'explicit', 'turn-old-1', {
      fromRemote: true,
    });
    lookups.get('s-race-remote-old')({ status: 'active', archivedAt: null, source: null });
    const markedOld = await pendingRemoteOldToken;
    assert.equal(markedOld.marked, true);
    assert.equal(raceTracker.getSessionActivity('s-race-remote-old')?.attention, true);
    assert.equal(raceTracker.listManualUnreadSessionIds().includes('s-race-remote-old'), true);

    const pendingRemoteTokenless = raceTracker.markManualUnread('s-race-remote-tokenless');
    await raceTracker.acknowledgeRead('s-race-remote-tokenless', 'explicit');
    lookups.get('s-race-remote-tokenless')({ status: 'active', archivedAt: null, source: null });
    const markedTokenless = await pendingRemoteTokenless;
    assert.equal(markedTokenless.marked, true);
    assert.equal(raceTracker.getSessionActivity('s-race-remote-tokenless')?.attention, true);
    assert.equal(raceTracker.listManualUnreadSessionIds().includes('s-race-remote-tokenless'), true);
  } finally {
    raceTracker.dispose();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('Host getPublishableActivityMap stays aligned with replay while legacy getSessionActivityMap preserves pre-hold state', async () => {
  let now = 100_000;
  let hidden = false;
  const tracker = createHostSessionActivityTracker({
    emit: () => {},
    minIntervalMs: 0,
    streamCoalesceMs: 0,
    now: () => now,
    isOrcaWorker: (id) => id === 'w-done',
    isSessionHidden: (id) => hidden && id === 's-hidden',
    readSessionForManualUnread: async () => ({ status: 'active', archivedAt: null, source: null }),
  });
  try {
    tracker.handleEvent({ type: 'schedule_event', event: { type: 'silenced', scheduleId: 'sched-1', runId: 'run-1', sessionId: 's-held' } });
    tracker.handleEvent({ sessionId: 's-held', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-held', event: { type: 'done', data: {} } });
    assert.equal(tracker.getSessionActivityMap().get('s-held'), undefined);
    assert.equal(tracker.getPublishableActivityMap().get('s-held')?.phase, 'running');
    assert.equal(tracker.getPublishableActivityMap().get('s-held')?.attention, false);
    tracker.handleEvent({ type: 'session_closed', sessionId: 's-held', reason: 'process-closed' });

    tracker.handleEvent({ type: 'session_changed', sessionId: 's-old-unread', session: { agentKind: 'codex' } });
    tracker.handleEvent({ sessionId: 's-old-unread', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-old-unread', event: { type: 'done', data: {} } });
    tracker.handleEvent({ type: 'session_closed', sessionId: 's-old-unread', reason: 'process-closed' });

    tracker.handleEvent({ sessionId: 's-hidden', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-hidden', event: { type: 'done', data: {} } });
    tracker.handleEvent({ type: 'session_closed', sessionId: 's-hidden', reason: 'process-closed' });
    hidden = true;

    const marked = await tracker.markManualUnread('s-manual');
    assert.equal(marked.marked, true);

    tracker.handleEvent({ sessionId: 'w-done', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 'w-done', event: { type: 'done', data: {} } });

    tracker.handleEvent({ sessionId: 's-archived', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-archived', event: { type: 'done', data: {} } });
    tracker.handleEvent({ type: 'session_changed', sessionId: 's-archived', patch: { status: 'archived' } });

    const mapNow = tracker.getPublishableActivityMap();
    assert.equal(mapNow.get('s-held')?.phase, 'running');
    assert.equal(mapNow.get('s-held')?.attention, false);
    assert.equal(mapNow.get('s-old-unread')?.phase, 'completed');
    assert.equal(mapNow.get('s-old-unread')?.attention, true);
    assert.equal(mapNow.get('s-old-unread')?.agentKind, 'codex');
    assert.equal(mapNow.get('s-manual')?.phase, 'completed');
    assert.equal(mapNow.get('s-manual')?.attention, true);
    assert.equal(mapNow.get('s-manual')?.completionToken, marked.completionToken);
    assert.equal(mapNow.get('s-manual')?.currentActionSummary, undefined);
    assert.equal(mapNow.has('s-hidden'), false);
    assert.equal(mapNow.has('w-done'), false);
    assert.equal(mapNow.has('s-archived'), false);

    tracker.handleEvent({ sessionId: 's-err', event: { type: 'status', data: { isRunning: true } } });
    tracker.handleEvent({ sessionId: 's-err', event: { type: 'error', data: { message: 'boom', isTerminal: true } } });
    now += 25 * 60 * 60 * 1_000;
    const mapAfterDay = tracker.getPublishableActivityMap();
    assert.equal(mapAfterDay.get('s-old-unread')?.phase, 'completed');
    assert.equal(mapAfterDay.get('s-old-unread')?.attention, true);
    assert.equal(mapAfterDay.has('s-err'), false);
  } finally {
    tracker.dispose();
  }
});
