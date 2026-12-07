import { describe, expect, it } from 'vitest';

import {
  parseAgentIslandRemoteSessions,
  type AgentIslandRemoteSessionInput,
} from '../../../shared/agentIsland.js';
import {
  acknowledgeAgentIslandSessionRead,
  applyAgentIslandEvent,
  applyAgentIslandInteractionRequest,
  AGENT_ISLAND_COMPLETED_RETENTION_MS,
  buildAgentIslandDisplayState,
  buildAllSessionActivitySnapshots,
  createAgentIslandState,
  isAgentIslandDeviceSession,
  markAgentIslandSessionAttention,
  pruneAgentIslandSessions,
  setAgentIslandAppFocused,
  setAgentIslandVisibleSession,
  syncAgentIslandDeviceSessions,
} from '../state.js';

function remote(
  phase: AgentIslandRemoteSessionInput['phase'],
  overrides: Partial<AgentIslandRemoteSessionInput> = {},
): AgentIslandRemoteSessionInput {
  return {
    sessionId: 'remote-1',
    deviceId: 'device-a',
    deviceName: 'Studio Mac',
    title: 'Fix login',
    workingDir: '/Users/me/code/cindy',
    workspaceKind: 'project',
    agentKind: 'codex',
    phase,
    detail: '',
    ...overrides,
  };
}

describe('Agent Island device sessions', () => {
  // Unit, review #8848: local-only coverage misses remote transitions that do
  // not replace the card identity. Equal-clock reminders must follow arrival order.
  it.each(['completed', 'error'] as const)('shows remote input after a local %s reminder in the same millisecond', (phase) => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    syncAgentIslandDeviceSessions(state, [remote('running')], 900);
    applyAgentIslandEvent(state, { sessionId: 'local' }, phase === 'completed'
      ? { type: 'done', data: {} }
      : { type: 'error', data: { message: 'Failed' } }, 1_000);
    expect(buildAgentIslandDisplayState(state, 1_000).compactReminder?.phase).toBe(phase);

    syncAgentIslandDeviceSessions(state, [remote('needs-interaction', { interactionKind: 'permission' })], 1_000);
    // Rendering may happen after ingestion; requeuing the old terminal hint must
    // not give it a later start clock and let it overtake the newer interaction.
    for (const now of [1_001, 3_999]) {
      expect(buildAgentIslandDisplayState(state, now).compactReminder)
        .toEqual({ phase: 'needs-interaction', until: 4_000 });
    }
    const settled = buildAgentIslandDisplayState(state, 4_000);
    expect(settled.compactReminder).toBeUndefined();
    expect(settled.pillSnapshot.attentionCount).toBe(2);
  });

  it.each(['completed', 'error'] as const)('shows remote %s after local input in the same millisecond', (phase) => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    syncAgentIslandDeviceSessions(state, [remote('running')], 900);
    applyAgentIslandInteractionRequest(state, { sessionId: 'local' }, {
      kind: 'ask_user_question', requestId: 'question', questions: [],
    }, 1_000);
    expect(buildAgentIslandDisplayState(state, 1_000).compactReminder?.phase).toBe('needs-interaction');

    syncAgentIslandDeviceSessions(state, [remote(phase)], 1_000);
    for (const now of [1_000, 3_999]) {
      expect(buildAgentIslandDisplayState(state, now).compactReminder).toEqual({ phase, until: 4_000 });
    }
    expect(buildAgentIslandDisplayState(state, 4_000).compactReminder).toBeUndefined();
  });

  it.each(['teammate', undefined] as const)('resolves pending remote completion once without changing task state (%s)', completionNotification => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    const pending = syncAgentIslandDeviceSessions(state, [remote('completed', { completionNotification: 'pending', detail: 'Result' })], 2_000);
    expect(pending.events).toEqual([]);
    expect(state.sessions.get('remote-1')).toMatchObject({ phase: 'completed', unread: true });
    const result = syncAgentIslandDeviceSessions(state, [remote('completed', { completionNotification, detail: 'Result' })], 3_000);
    expect(result.events.map(event => event.kind)).toEqual(completionNotification ? [] : ['done']);
    expect(syncAgentIslandDeviceSessions(state, [remote('completed', { completionNotification })], 4_000).events).toEqual([]);
    syncAgentIslandDeviceSessions(state, [remote('running')], 5_000);
    expect(syncAgentIslandDeviceSessions(state, [remote('completed')], 6_000).events.map(event => event.kind)).toEqual(['done']);
  });

  it('does not notify a first-seen pending completion and preserves action/error events', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('completed', { completionNotification: 'pending' })], 1_000);
    expect(syncAgentIslandDeviceSessions(state, [remote('completed')], 2_000).events).toEqual([]);
    syncAgentIslandDeviceSessions(state, [remote('running')], 3_000);
    expect(syncAgentIslandDeviceSessions(state, [remote('needs-interaction', { completionNotification: 'teammate', interactionKind: 'permission' })], 4_000).events.map(event => event.kind)).toEqual(['needs-reply']);
    expect(syncAgentIslandDeviceSessions(state, [remote('error', { completionNotification: 'teammate' })], 5_000).events.map(event => event.kind)).toEqual(['error']);
  });

  it('shows a first-seen remote task without revealing it or emitting an event', () => {
    const state = createAgentIslandState();
    const result = syncAgentIslandDeviceSessions(state, [remote('completed')], 1_000);

    expect(result.baselineSessionIds).toEqual(['remote-1']);
    expect(result.events).toEqual([]);
    const display = buildAgentIslandDisplayState(state, 1_000);
    expect(display.mode).toBe('compact');
    expect(display.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'remote-1',
        title: 'Fix login',
        projectName: 'cindy · Studio Mac',
        agentKind: 'codex',
        phase: 'completed',
        attention: true,
      }),
    ]);
  });

  it('preserves remote plugin-engine agentKind instead of coercing acp to claude-code', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running', { agentKind: 'acp' })], 1_000);
    const display = buildAgentIslandDisplayState(state, 1_000);
    expect(display.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'remote-1',
        agentKind: 'acp',
        phase: 'running',
      }),
    ]);
    expect(display.sessions[0]?.vendorIcon).toBeUndefined();
  });

  // Agent Island ACP icon regression (unit): remote Antigravity tasks must carry vendorIcon,
  // providerId changes must mark state dirty, and unknown/empty agentKind must not coerce to Claude.
  it('propagates remote Antigravity vendorIcon and keeps unknown or empty agentKind out of claude-code', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(
      state,
      [
        remote('running', {
          sessionId: 'remote-agy',
          agentKind: 'acp',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        }),
        remote('running', { sessionId: 'remote-unknown', agentKind: 'future-engine' }),
        remote('running', { sessionId: 'remote-empty', agentKind: null }),
      ],
      1_000,
    );
    const initial = buildAgentIslandDisplayState(state, 1_000).sessions;
    expect(initial.find((s) => s.sessionId === 'remote-agy')).toMatchObject({
      agentKind: 'acp',
      vendorIcon: 'antigravity',
    });
    expect(initial.find((s) => s.sessionId === 'remote-unknown')?.agentKind).toBe('future-engine');
    expect(initial.find((s) => s.sessionId === 'remote-empty')?.agentKind).toBe('agent');

    // Switching the remote task to another ACP plugin marks dirty and removes Antigravity vendorIcon.
    const switched = syncAgentIslandDeviceSessions(
      state,
      [
        remote('running', {
          sessionId: 'remote-agy',
          agentKind: 'acp',
          providerId: 'acp-plugin:other:harness',
        }),
      ],
      1_100,
    );
    expect(switched.changed).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_100).sessions[0]?.vendorIcon).toBeUndefined();
  });

  it('lists a first-seen waiting remote task without expanding its card', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(
      state,
      [remote('needs-interaction', { interactionKind: 'ask_user_question' })],
      1_000,
    );

    const display = buildAgentIslandDisplayState(state, 1_000);
    expect(display.mode).toBe('compact');
    expect(display.sessions).toEqual([
      expect.objectContaining({ sessionId: 'remote-1', phase: 'needs-interaction', attention: true }),
    ]);
  });

  it('reveals and reports observed transitions', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running', { detail: 'Reading files' })], 1_000);

    const waiting = syncAgentIslandDeviceSessions(
      state,
      [remote('needs-interaction', { interactionKind: 'permission' })],
      2_000,
    );
    expect(waiting.events).toEqual([
      { sessionId: 'remote-1', deviceId: 'device-a', title: 'Fix login', deviceName: 'Studio Mac', kind: 'needs-reply' },
    ]);
    const waitingDisplay = buildAgentIslandDisplayState(state, 2_000);
    expect(waitingDisplay.mode).toBe('expanded');
    expect(waitingDisplay.displayPolicy).toBe('blocking');
    // 远程审批不在本机执行,不给允许 / 拒绝按钮。
    expect(waitingDisplay.sessions[0]?.permissionAction).toBeNull();

    syncAgentIslandDeviceSessions(state, [remote('running')], 3_000);
    const done = syncAgentIslandDeviceSessions(state, [remote('completed')], 4_000);
    expect(done.events.map((event) => event.kind)).toEqual(['done']);
    expect(buildAgentIslandDisplayState(state, 4_000)).toEqual(
      expect.objectContaining({ mode: 'expanded', displayPolicy: 'transient' }),
    );

    syncAgentIslandDeviceSessions(state, [remote('running')], 5_000);
    const failed = syncAgentIslandDeviceSessions(
      state,
      [remote('error', { detail: 'Quota exceeded' })],
      6_000,
    );
    expect(failed.events.map((event) => event.kind)).toEqual(['error']);
    expect(buildAgentIslandDisplayState(state, 6_000).sessions[0]).toEqual(
      expect.objectContaining({ phase: 'error', detail: 'Quota exceeded', attention: true }),
    );
  });

  it('shows the synced summary on a remote completion instead of the done placeholder', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    syncAgentIslandDeviceSessions(
      state,
      [remote('completed', { detail: 'Login is fixed and tests pass.' })],
      2_000,
    );

    const session = buildAgentIslandDisplayState(state, 2_000).sessions[0];
    expect(session?.compactDetail).toBe('Login is fixed and tests pass.');
    // 摘要不带消息角色,不能冒充助手回复。
    expect(session?.activityLines.map((line) => [line.kind, line.text])).toEqual([
      ['status', 'Login is fixed and tests pass.'],
    ]);

    const updated = syncAgentIslandDeviceSessions(
      state,
      [remote('completed', { detail: 'Login is fixed; PR opened.' })],
      3_000,
    );
    expect(updated).toEqual(expect.objectContaining({ changed: true, events: [] }));
    expect(
      buildAgentIslandDisplayState(state, 3_000).sessions[0]?.activityLines.map((line) => line.text),
    ).toEqual(['Login is fixed; PR opened.']);
  });

  it('falls back to the done placeholder instead of the previous turn summary', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    syncAgentIslandDeviceSessions(state, [remote('completed', { detail: 'First turn done.' })], 2_000);
    syncAgentIslandDeviceSessions(state, [remote('running')], 3_000);
    syncAgentIslandDeviceSessions(state, [remote('completed')], 4_000);

    const session = buildAgentIslandDisplayState(state, 4_000).sessions[0];
    expect(session?.activityLines.map((line) => [line.kind, line.text])).toEqual([
      ['status', 'Done'],
    ]);
  });

  // Screenshot regression: a remote host had already flattened and shortened
  // the rich fence. Exercise IPC parsing and native display projection together.
  it('hides flattened remote component operations during output and completion', () => {
    const state = createAgentIslandState();
    const detail = '```cindy-ui {"version":1,"seq":1,"op":"create","id":"device-preview-link","kind":"markdown","props":...';
    const sync = (phase: 'running' | 'completed', text: string, now: number) =>
      syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions([remote(phase, { detail: text })])!, now);
    sync('running', detail, 1_000);
    const running = buildAgentIslandDisplayState(state, 1_000).sessions[0];
    expect(running?.detail).toBe('');
    expect(running?.compactDetail).not.toContain('cindy-ui');
    sync('completed', detail, 2_000);
    expect(buildAgentIslandDisplayState(state, 2_000).sessions[0]?.activityLines)
      .toEqual([expect.objectContaining({ kind: 'status', text: 'Done' })]);
    sync('completed', '**预览已完成**', 3_000);
    expect(buildAgentIslandDisplayState(state, 3_000).sessions[0]?.compactDetail).toBe('预览已完成');
    sync('completed', detail, 4_000);
    expect(buildAgentIslandDisplayState(state, 4_000).sessions[0]?.compactDetail).toBe('Done');
    sync('completed', '更新完成 ' + detail, 5_000);
    expect(buildAgentIslandDisplayState(state, 5_000).sessions[0]?.compactDetail).toBe('更新完成');
  });

  it('does not repeat events for an unchanged phase', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    syncAgentIslandDeviceSessions(state, [remote('completed')], 2_000);

    const repeated = syncAgentIslandDeviceSessions(state, [remote('completed')], 3_000);
    expect(repeated.events).toEqual([]);
    expect(repeated.changed).toBe(false);
  });

  it('keeps remote tasks out of this machine’s activity snapshots', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(
      state,
      [remote('running'), remote('completed', { sessionId: 'remote-2' })],
      1_000,
    );

    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
    expect(state.remoteUnreadTerminals.size).toBe(0);
  });

  it('removes tasks that leave the synced list, including when they move devices', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(
      state,
      [remote('running'), remote('running', { sessionId: 'remote-2' })],
      1_000,
    );

    const result = syncAgentIslandDeviceSessions(
      state,
      [remote('running', { deviceId: 'device-b' })],
      2_000,
    );

    expect(result.changed).toBe(true);
    expect(state.sessions.has('remote-2')).toBe(false);
    // 换设备 = 新条目,不沿用旧设备的状态。
    expect(result.baselineSessionIds).toEqual(['remote-1']);
    expect(
      buildAgentIslandDisplayState(state, 2_000).sessions.map((session) => session.sessionId),
    ).toEqual(['remote-1']);
  });

  it('suppresses the reveal when the user is viewing that remote task', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    setAgentIslandAppFocused(state, true, 1_000);
    setAgentIslandVisibleSession(state, 'remote-1', 1_000);

    syncAgentIslandDeviceSessions(state, [remote('completed')], 2_000);

    const display = buildAgentIslandDisplayState(state, 2_000);
    expect(display.mode).toBe('compact');
    expect(display.sessions[0]?.attention).toBe(false);
  });

  it('keeps a read remote task hidden instead of re-adding it as unread', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    syncAgentIslandDeviceSessions(state, [remote('completed')], 2_000);

    expect(acknowledgeAgentIslandSessionRead(state, 'remote-1', 20_000)).toBe('cleared');
    expect(isAgentIslandDeviceSession(state, 'remote-1')).toBe(true);

    const result = syncAgentIslandDeviceSessions(state, [remote('completed')], 21_000);
    expect(result.baselineSessionIds).toEqual([]);
    expect(buildAgentIslandDisplayState(state, 21_000).sessions).toEqual([]);
  });

  it('does not prune expired remote tasks or mirror local app-badge attention onto them', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('completed')], 1_000);
    const later = 1_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 1;

    pruneAgentIslandSessions(state, later);
    expect(state.sessions.has('remote-1')).toBe(true);
    expect(buildAgentIslandDisplayState(state, later).sessions).toEqual([]);

    syncAgentIslandDeviceSessions(state, [remote('running')], later);
    expect(markAgentIslandSessionAttention(state, 'remote-1')).toBe(false);
  });

  it('never overrides a local task with the same id', () => {
    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, [remote('running')], 1_000);
    const local = state.sessions.get('remote-1');
    if (!local) throw new Error('missing session');
    local.sourceDeviceId = null;

    const result = syncAgentIslandDeviceSessions(state, [remote('completed')], 2_000);
    expect(result.events).toEqual([]);
    expect(state.sessions.get('remote-1')?.phase).toBe('running');
  });
});

describe('parseAgentIslandRemoteSessions', () => {
  it('drops invalid entries and duplicate ids', () => {
    expect(
      parseAgentIslandRemoteSessions([
        remote('running'),
        remote('completed'),
        { ...remote('running', { sessionId: 'remote-2' }), phase: 'paused' },
        { ...remote('running', { sessionId: 'remote-3' }), deviceId: '' },
        { ...remote('needs-interaction', { sessionId: 'remote-4' }), interactionKind: 'unknown' },
        null,
      ]),
    ).toEqual([remote('running'), { ...remote('needs-interaction', { sessionId: 'remote-4' }) }]);
  });

  it('rejects non-array and oversized payloads', () => {
    expect(parseAgentIslandRemoteSessions({})).toBeNull();
    expect(
      parseAgentIslandRemoteSessions(Array.from({ length: 501 }, () => remote('running'))),
    ).toBeNull();
  });

  it('preserves bounded providerId and drops empty or non-string values', () => {
    expect(
      parseAgentIslandRemoteSessions([
        remote('running', {
          sessionId: 'remote-agy',
          agentKind: 'acp',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        }),
        remote('running', { sessionId: 'remote-blank', agentKind: 'acp', providerId: '   ' }),
      ]),
    ).toEqual([
      remote('running', {
        sessionId: 'remote-agy',
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      }),
      remote('running', { sessionId: 'remote-blank', agentKind: 'acp' }),
    ]);
  });
});
