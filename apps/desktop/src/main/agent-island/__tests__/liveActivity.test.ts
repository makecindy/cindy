import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentIslandLiveActivityState } from '../liveActivity.js';
import { createEmptyAgentIslandPillSnapshot } from '../../../shared/agentIsland.js';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/nonexistent' } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

const { AgentIslandLiveActivity, agentIslandLiveActivityStateFromPill } = await import('../liveActivity.js');

const strings = {
  needsInput: 'Needs input', running: 'Running', completed: 'Completed', error: 'Error',
  runningCount: (n: number) => `${n} running`,
  alsoRunningCount: (n: number) => `${n} more tasks running`,
  waitingCount: (n: number) => `${n} waiting`,
};

function state(
  runningCount: number,
  status: AgentIslandLiveActivityState['status'] = 'running',
  attentionCount = 0,
): AgentIslandLiveActivityState {
  return { status, runningCount, attentionCount, attentionTotal: attentionCount, title: 'Task', detail: status, summary: '', completedCount: status === 'completed' ? 1 : 0, completedLabel: 'Completed', mascot: 'cindy' };
}

function fakeAddon(replies: Array<Record<string, unknown>> = [], system = { allowed: true }) {
  type Call = { action: string; state?: AgentIslandLiveActivityState; alert?: { title: string; body: string } };
  const calls: Call[] = [];
  return {
    calls,
    addon: {
      apply(command: string) {
        const parsed = JSON.parse(command) as Call;
        calls.push(parsed);
        if (parsed.action === 'sync') return JSON.stringify(replies.shift() ?? { ok: true, result: 'updated' });
        if (parsed.action === 'status') return JSON.stringify({ ok: true, enabled: system.allowed, active: false });
        return JSON.stringify({ ok: true, result: 'ended' });
      },
    },
  };
}

function controller(addon: { apply(command: string): string }, darwinRelease = '27.3.0', hasVisibleWindow = () => true) {
  return new AgentIslandLiveActivity({
    platform: 'darwin',
    darwinRelease,
    load: () => addon,
    now: () => Date.now(),
    appName: 'Cindy',
    hasVisibleWindow,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AgentIslandLiveActivity', () => {
  it.each(['completed', 'error'] as const)('keeps the surfaced %s result visible while other tasks run', (phase) => {
    const pill = {
      ...createEmptyAgentIslandPillSnapshot(),
      priorityId: 'finished', priorityStatus: phase, priorityCompactTitle: 'Finished task',
      sessionCount: 6, runningSessionCount: 5, unreadCompletedCount: 1, attentionCount: 1,
    };
    const companion = { name: 'Lizi', hue: 'pink' as const, glyph: 'L', glyphIsInitial: true };
    expect(agentIslandLiveActivityStateFromPill(pill, 'cindy', strings, companion, 'cindy://session/finished'))
      .toMatchObject({
        status: 'completed', runningCount: 5, attentionCount: 0, attentionTotal: 1,
        completedCount: 1, detail: phase === 'error' ? 'Error' : 'Completed',
        summary: '5 more tasks running', companion: { glyph: 'L' }, taskUrl: 'cindy://session/finished',
      });
  });

  it.each([
    { phase: 'needs-interaction', pending: 1, completed: 1, total: 2, status: 'attention' },
    { phase: 'completed', pending: 0, completed: 1, total: 1, status: 'completed' },
    { phase: 'running', pending: 0, completed: 0, total: 1, status: 'running' },
  ] as const)('preserves the $phase badge with no other running tasks, then ends once read', ({ phase, pending, completed, total, status }) => {
    const pill = {
      ...createEmptyAgentIslandPillSnapshot(), priorityStatus: phase, sessionCount: total,
      pendingInteractionCount: pending, unreadCompletedCount: completed, attentionCount: total,
    };
    expect(agentIslandLiveActivityStateFromPill(pill, 'cindy', strings))
      .toMatchObject({ status, runningCount: 0, attentionCount: pending, attentionTotal: total, completedCount: completed });
    expect(agentIslandLiveActivityStateFromPill(createEmptyAgentIslandPillSnapshot(), 'cindy', strings)).toBeNull();
  });

  it('publishes expanded count meanings and updates them when only the language changes', async () => {
    const labels = { attention: '待查看', inProgress: '进行中', pending: '等你处理', unread: '未读结果' };
    const pill = { ...createEmptyAgentIslandPillSnapshot(), priorityStatus: 'needs-interaction' as const,
      attentionCount: 3, pendingInteractionCount: 1, unreadCompletedCount: 2, runningSessionCount: 5 };
    const projected = agentIslandLiveActivityStateFromPill(pill, 'cindy', { ...strings, countLabels: labels });
    expect(projected).toMatchObject({ attentionTotal: 3, attentionCount: 1, runningCount: 5, countLabels: labels });
    const fake = fakeAddon();
    const live = controller(fake.addon);
    live.sync(projected);
    await vi.advanceTimersByTimeAsync(0);
    live.sync({ ...projected!, countLabels: { ...labels, attention: 'To review' } });
    await vi.advanceTimersByTimeAsync(1000);
    const updates = fake.calls.filter((call) => call.action === 'sync');
    expect(updates).toHaveLength(2);
    expect(updates[1].state?.countLabels?.attention).toBe('To review');
    expect(updates[1].alert).toBeUndefined();
  });

  it('updates unread badges independently without treating them as new questions', async () => {
    const fake = fakeAddon();
    const live = controller(fake.addon);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(0);
    live.sync({ ...state(1), attentionTotal: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(1000);
    const updates = fake.calls.filter((call) => call.action === 'sync');
    expect(updates.map((call) => call.state?.attentionTotal)).toEqual([0, 1, 0]);
    expect(updates.every((call) => call.alert === undefined)).toBe(true);
  });

  it('does not alert again when the pill surfaces an already-unread result', async () => {
    const fake = fakeAddon();
    const live = controller(fake.addon);
    live.sync({ ...state(1), completedCount: 2, attentionTotal: 2 });
    await vi.advanceTimersByTimeAsync(0);
    live.sync({ ...state(1, 'completed'), completedCount: 1, attentionTotal: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.at(-1)).toMatchObject({ action: 'sync', state: { status: 'completed', attentionTotal: 1 } });
    expect(fake.calls.at(-1)?.alert).toBeUndefined();
  });

  it('clears stale activities once, then sends only the latest of rapid island updates', async () => {
    const fake = fakeAddon([{ ok: true, result: 'started' }]);
    const live = controller(fake.addon);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(0);
    live.sync(state(2));
    live.sync(state(3));
    live.sync(state(3));
    await vi.advanceTimersByTimeAsync(1000);

    expect(fake.calls.map((call) => [call.action, call.state?.runningCount])).toEqual([
      ['end', undefined],
      ['sync', 1],
      ['sync', 3],
    ]);
  });

  it('updates the click destination even when two tasks have the same title and counts', async () => {
    const fake = fakeAddon();
    const live = controller(fake.addon);
    live.sync({ ...state(0, 'attention', 1), taskUrl: 'cindy://session/first' });
    await vi.advanceTimersByTimeAsync(0);
    live.sync({ ...state(0, 'attention', 1), taskUrl: 'cindy://session/second?device=remote' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.filter((call) => call.action === 'sync').map((call) => call.state?.taskUrl))
      .toEqual(['cindy://session/first', 'cindy://session/second?device=remote']);
  });

  it('retries a start ActivityKit refused for visibility once a window is visible', async () => {
    const fake = fakeAddon([{ ok: false, error: 'visibility' }, { ok: true, result: 'started' }]);
    const live = controller(fake.addon);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.calls.filter((call) => call.action === 'sync')).toHaveLength(1);

    live.notifyWindowVisible();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls.filter((call) => call.action === 'sync')).toHaveLength(2);

    live.sync(state(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.at(-1)).toMatchObject({ action: 'sync', state: { runningCount: 2 } });
  });

  it('ends the activity when nothing needs it or the user turns it off', async () => {
    const fake = fakeAddon([{ ok: true, result: 'started' }, { ok: true, result: 'started' }]);
    const live = controller(fake.addon);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(0);
    live.sync(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.at(-1)?.action).toBe('end');

    live.sync(state(1, 'attention'));
    await vi.advanceTimersByTimeAsync(1000);
    live.setEnabled(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.map((call) => call.action)).toEqual(['end', 'sync', 'end', 'sync', 'end']);

    live.sync(state(4));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls).toHaveLength(5);
  });

  it('alerts only when a task newly needs the user or work finishes', async () => {
    const fake = fakeAddon([{ ok: true, result: 'started' }]);
    const live = controller(fake.addon);
    live.sync(state(1, 'attention', 1));
    await vi.advanceTimersByTimeAsync(0);
    for (const next of [state(2, 'attention', 1), state(1, 'attention', 2), state(1), state(0, 'completed')]) {
      live.sync(next);
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(fake.calls.filter((call) => call.action === 'sync').map((call) => call.alert?.body)).toEqual([
      undefined,
      undefined,
      'attention',
      undefined,
      'completed',
    ]);
  });

  it('alerts for each newly finished task even while others still run', async () => {
    const fake = fakeAddon([{ ok: true, result: 'started' }]);
    const live = controller(fake.addon);
    live.sync(state(2));
    await vi.advanceTimersByTimeAsync(0);
    live.sync({ ...state(1), completedCount: 1, completedLabel: 'Completed' });
    await vi.advanceTimersByTimeAsync(1000);
    live.sync({ ...state(1), completedCount: 2, completedLabel: 'Completed' });
    await vi.advanceTimersByTimeAsync(1000);
    live.sync({ ...state(1), completedCount: 1, completedLabel: 'Completed' });

    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.filter((call) => call.action === 'sync').map((call) => call.alert?.body))
      .toEqual([undefined, 'Completed', 'Completed', undefined]);
  });

  it('ends the activity when the account state is cleared', async () => {
    const fake = fakeAddon([{ ok: true, result: 'started' }]);
    const live = controller(fake.addon);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(0);
    live.sync(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.at(-1)?.action).toBe('end');
  });

  it('shows the surfaced companion only once it needs the user or replied, without oversized artwork', () => {
    const strings = {
      needsInput: 'Needs input', running: 'Running', completed: 'Replied', error: 'Error',
      runningCount: (n: number) => `${n} running`,
      alsoRunningCount: (n: number) => `${n} more`,
      waitingCount: (n: number) => `${n} waiting`,
    };
    const pill = (running: number, pending: number) => ({
      priorityId: 's1', priorityStatus: pending > 0 ? 'needs-interaction' as const : 'running' as const, priorityMicroTitle: 'Lizi', priorityCompactTitle: 'Lizi',
      sessionCount: 1, runningSessionCount: running, pendingInteractionCount: pending,
      unreadCompletedCount: 0, deferredRevealCount: 0, attentionCount: pending,
    });
    const companion = { name: 'Lizi', hue: 'pink' as const, glyph: 'L', glyphIsInitial: true, imageJpeg: 'a'.repeat(2049) };

    expect(agentIslandLiveActivityStateFromPill(pill(1, 0), 'cindy', strings, companion)?.companion).toBeUndefined();
    expect(agentIslandLiveActivityStateFromPill(pill(0, 1), 'cindy', strings, companion)?.companion)
      .toEqual({ hue: 'pink', glyph: 'L', glyphIsInitial: true });
  });

  it('stands in for OS notifications only while allowed and able to show', async () => {
    const system = { allowed: false };
    let windowVisible = false;
    const fake = fakeAddon([{ ok: false, error: 'unsupportedTarget' }, { ok: true, result: 'started' }], system);
    const live = controller(fake.addon, '27.3.0', () => windowVisible);
    expect(live.ownsAlerts()).toBe(false);

    system.allowed = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(live.ownsAlerts()).toBe(false);
    windowVisible = true;
    expect(live.ownsAlerts()).toBe(true);

    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.ownsAlerts()).toBe(false);

    live.notifyWindowVisible();
    await vi.advanceTimersByTimeAsync(15_000);
    windowVisible = false;
    expect(live.ownsAlerts()).toBe(true);
    live.setEnabled(false);
    expect(live.ownsAlerts()).toBe(false);
  });

  it('never loads the addon before macOS 27.3', () => {
    const load = vi.fn();
    const live = new AgentIslandLiveActivity({ platform: 'darwin', darwinRelease: '27.2.0', load, appName: 'Cindy' });
    live.sync(state(1));

    expect(live.isSupported()).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it('ends immediately and stays silent while suppressed by a privacy screen, then resumes', async () => {
    const fake = fakeAddon([
      { ok: true, result: 'started' },
      { ok: true, result: 'started' },
    ]);
    const live = controller(fake.addon);
    live.sync(state(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.ownsAlerts()).toBe(true);
    expect(fake.calls.map((call) => call.action)).toEqual(['end', 'sync', 'status']);

    live.setSuppressed(true);
    expect(live.ownsAlerts()).toBe(false);
    expect(fake.calls.map((call) => call.action)).toEqual(['end', 'sync', 'status', 'end']);

    live.sync(state(1, 'attention', 1));
    live.notifyWindowVisible();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.calls.map((call) => call.action)).toEqual(['end', 'sync', 'status', 'end']);

    live.setSuppressed(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.calls.at(-1)).toMatchObject({
      action: 'sync',
      state: expect.objectContaining({ status: 'attention', attentionCount: 1 }),
    });
    expect(fake.calls.at(-1)?.alert).toBeUndefined();
    expect(live.ownsAlerts()).toBe(true);
  });

  it('sanitizes lone surrogates before passing JSON commands to the native addon', async () => {
    const rawCommands: string[] = [];
    const addon = {
      apply(command: string) {
        rawCommands.push(command);
        const parsed = JSON.parse(command) as { action: string };
        if (parsed.action === 'sync') return JSON.stringify({ ok: true, result: 'started' });
        return JSON.stringify({ ok: true, result: 'ended' });
      },
    };
    const live = controller(addon);
    live.sync({ ...state(1), title: 'Broken \ud83d live title', detail: 'Broken \ude00 detail' });
    await vi.advanceTimersByTimeAsync(0);
    const syncCommand = rawCommands.find((line) => line.includes('"sync"'));
    expect(syncCommand).toBeDefined();
    expect(syncCommand).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(syncCommand!)).toMatchObject({
      action: 'sync',
      state: { title: 'Broken \ufffd live title', detail: 'Broken \ufffd detail' },
    });
  });
});
