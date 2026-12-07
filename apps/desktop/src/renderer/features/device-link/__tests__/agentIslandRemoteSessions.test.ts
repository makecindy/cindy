import { describe, expect, it } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { remoteLampOf } from '@/features/cc-agent/lib/sessionLampAggregation';

import type { Session } from '@/lib/ccAgent.types';
import { createSidebarVisibilityMatcher, type SidebarVisibilityContext } from '@/features/cc-agent/lib/sidebarTaskFilters';
import {
  buildAgentIslandRemoteSessionInputs,
  buildAgentIslandSidebarVisibilityInput,
} from '../agentIslandRemoteSessions';
import { acknowledgeSharedTaskCompletion, applyRemoteSessionActivity, clearRemoteSessionActivity, getRemoteSessionActivity, type RemoteSessionActivity } from '../remoteSessionActivityStore';
import { parseAgentIslandRemoteSessions } from '../../../../shared/agentIsland';
import { agentIslandCompletionToken, buildAgentIslandDisplayState, createAgentIslandState, syncAgentIslandDeviceSessions } from '../../../../main/agent-island/state';
import { normalizeActivityText } from '../../../../main/agent-island/activityTextStream';
import { SessionActivityRelay } from '../../../../main/agent-island/sessionActivityRelay';
import { MACHINE_ALL, MACHINE_LOCAL } from '../selectedMachineStore';
import { remoteProjectsStore } from '../remoteProjectsStore';

function remoteSession(id: string, deviceId: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    title: `Task ${id}`,
    workingDir: '/Users/me/code/cindy',
    workspaceKind: 'project',
    agentKind: 'cc',
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: `Mac ${deviceId}`,
    deviceLinkConnectionStatus: 'connected',
    ...overrides,
  } as Session;
}

const activities = new Map<string, RemoteSessionActivity>([
  [
    'a-1',
    {
      sessionId: 'a-1',
      phase: 'running',
      compactDetail: 'Reading files',
      workingPhase: 'reading-file',
      attention: false,
    },
  ],
  [
    'b-1',
    {
      sessionId: 'b-1',
      phase: 'needs-interaction',
      compactDetail: '',
      interactionKind: 'permission',
      attention: true,
    },
  ],
  ['b-2', { sessionId: 'b-2', phase: 'completed', compactDetail: '', attention: true }],
]);
const readActivity = (sessionId: string): RemoteSessionActivity | undefined =>
  activities.get(sessionId);

describe('buildAgentIslandRemoteSessionInputs', () => {
  // PR #11120 regression (unit): the former receipt test checked only attention,
  // missing consumers that interpret any terminal activity as unread. Exercise
  // the actual lamp and renderer -> IPC -> island projection after read/reconnect.
  it('keeps shared replay tombstones out of lamps and island cards after reconnect', () => {
    clearRemoteSessionActivity();
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    const session = remoteSession('shared-session', peer);
    const state = createAgentIslandState();
    const completed = { sessionId: session.id, phase: 'completed', attention: true, compactDetail: 'Done', completionToken: 'turn-1' };
    const sync = () => syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions(
      buildAgentIslandRemoteSessionInputs([session], MACHINE_ALL, getRemoteSessionActivity),
    )!, 2000);
    try {
      applyRemoteSessionActivity(peer, completed);
      sync();
      expect(state.sessions.get(session.id)?.unread).toBe(true);
      expect(remoteLampOf(session.id, peer)?.tone).toBe('done');
      acknowledgeSharedTaskCompletion(session.id, peer);
      sync();
      expect(remoteLampOf(session.id, peer)).toBeNull();
      expect(state.sessions.has(session.id)).toBe(false);
      session.deviceLinkConnectionStatus = 'connecting';
      sync();
      session.deviceLinkConnectionStatus = 'connected';
      applyRemoteSessionActivity(peer, completed);
      sync();
      expect(remoteLampOf(session.id, peer)).toBeNull();
      expect(state.sessions.has(session.id)).toBe(false);
      applyRemoteSessionActivity(peer, { ...completed, completionToken: 'turn-2' });
      sync();
      expect(remoteLampOf(session.id, peer)?.tone).toBe('done');
      expect(state.sessions.get(session.id)?.unread).toBe(true);
    } finally {
      clearRemoteSessionActivity();
    }
  });
  // Unit regression #7972: the selected project must survive renderer -> IPC
  // parsing -> island state, including a later explicit move clearing membership.
  it('carries project membership through the complete remote island projection', () => {
    const state = createAgentIslandState();
    const session = remoteSession('a-1', 'device-a', {
      projectDir: '/products/Chosen', workingDir: '/tmp/checkout',
    });
    const sync = () => syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions(
      buildAgentIslandRemoteSessionInputs([session], MACHINE_ALL, readActivity),
    )!, 2000);
    sync();
    expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.projectName).toBe('Chosen · Mac device-a');
    session.projectDir = null;
    session.workingDir = '/products/Moved';
    sync();
    expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.projectName).toBe('Moved · Mac device-a');
  });

  // #7566 review, unit: new host plain text survives the complete transport chain;
  // an old/unknown format still uses Markdown compatibility on the same text.
  it('preserves literal code through relay, store, IPC and running/completed cards', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const relay = new SessionActivityRelay(payload => {
      applyRemoteSessionActivity('device-a', payload);
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions(inputs)!, 2000);
    }, { minIntervalMs: 0 });
    const plain = normalizeActivityText('`foo_bar **literal**`');
    const activity = { sessionId: 'a-1', phase: 'running' as const, recordStatus: 'active',
      compactDetail: plain, summaryFormat: 'plain-text' as const,
      startedAtMs: 1, lastActivityAtMs: 1, currentActionSummary: plain,
      attention: true, workflow: null, turnGeneration: null, gracefulStopState: 'none', source: 'live' } as const;
    try {
      for (const phase of ['running', 'completed'] as const) {
        relay.publish([{ ...activity, phase }]);
        expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.compactDetail).toBe(plain);
      }
      // The text itself does not change: format changes must invalidate relay/store signatures.
      relay.publish([{ ...activity, phase: 'completed', summaryFormat: undefined }]);
      expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.compactDetail).toBe('foo_bar literal');
      relay.publish([{ ...activity, phase: 'completed' }]);
      expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.compactDetail).toBe(plain);
    } finally {
      relay.dispose();
      clearRemoteSessionActivity();
    }
  });
  // Full production projection chain: a second completion with identical text
  // must replace the owner token, while an old host must not gain swipe actions.
  it('preserves completion identity through relay, store, parser and native projection', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const relay = new SessionActivityRelay(payload => {
      applyRemoteSessionActivity('device-a', payload);
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions(inputs)!, 2000);
    }, { minIntervalMs: 0 });
    const completion = { sessionId: 'a-1', phase: 'completed' as const, recordStatus: 'active',
      compactDetail: 'Done', startedAtMs: 1, lastActivityAtMs: 1, currentActionSummary: 'Done',
      attention: true, workflow: null, turnGeneration: null, gracefulStopState: 'none', source: 'live' } as const;
    try {
      relay.publish([{ ...completion, completionToken: 'owner:1' }]);
      expect(agentIslandCompletionToken(state.sessions.get('a-1')!)).toBe('owner:1');
      relay.publish([{ ...completion, completionToken: 'owner:2' }]);
      expect(agentIslandCompletionToken(state.sessions.get('a-1')!)).toBe('owner:2');
      relay.publish([completion]);
      expect(agentIslandCompletionToken(state.sessions.get('a-1')!)).toBeUndefined();
    } finally {
      relay.dispose();
      clearRemoteSessionActivity();
    }
  });
  const sessions = [
    remoteSession('a-1', 'device-a'),
    remoteSession('a-idle', 'device-a'),
    remoteSession('b-1', 'device-b'),
    remoteSession('b-2', 'device-b', { title: '  ' }),
  ];

  // Older hosts send pending, then teammate (or nothing) for a V1 background task's completion.
  it.each([true, false])('carries an older host notification ownership through store, IPC parsing and remote events (%s)', handled => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const events: string[] = [];
    const deliver = (payload: Parameters<typeof applyRemoteSessionActivity>[1]) => {
      applyRemoteSessionActivity('device-a', payload);
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      const parsed = parseAgentIslandRemoteSessions(inputs);
      expect(parsed).not.toBeNull();
      events.push(...syncAgentIslandDeviceSessions(state, parsed!, 2_000).events.map(event => event.kind));
    };
    deliver({ sessionId: 'a-1', phase: 'running', compactDetail: 'Working', attention: false });
    const done = { sessionId: 'a-1', phase: 'completed', attention: true, compactDetail: 'Final result' } as const;
    deliver({ ...done, completionNotification: 'pending' });
    expect(events).toEqual([]);
    expect(getRemoteSessionActivity('a-1', 'device-a')).toMatchObject({ phase: 'completed', attention: true, compactDetail: 'Final result' });
    deliver({ ...done, ...(handled ? { completionNotification: 'teammate' as const } : {}) });
    expect(events).toEqual(handled ? [] : ['done']);
    expect(state.sessions.get('a-1')).toMatchObject({ phase: 'completed', unread: true });
    clearRemoteSessionActivity();
  });

  it('carries silence through relay, store and IPC without losing unread or suppressing later errors', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const events: string[] = [];
    const relay = new SessionActivityRelay(payload => {
      applyRemoteSessionActivity('device-a', payload);
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      const parsed = parseAgentIslandRemoteSessions(inputs);
      expect(parsed).not.toBeNull();
      events.push(...syncAgentIslandDeviceSessions(state, parsed!, 2_000).events.map(event => event.kind));
    }, { minIntervalMs: 0 });
    const activity = { sessionId: 'a-1', phase: 'running', recordStatus: 'active', compactDetail: 'Working', startedAtMs: 1, lastActivityAtMs: 1, currentActionSummary: 'Working', attention: true, workflow: null, turnGeneration: null, gracefulStopState: 'none', source: 'live' } as const;
    try {
      relay.publish([activity]);
      const silent = { ...activity, phase: 'completed' as const, completionNotification: 'silent' as const };
      relay.publish([silent]);
      relay.replay([silent]);
      expect(events).toEqual([]);
      expect(state.sessions.get('a-1')).toMatchObject({ phase: 'completed', unread: true, completionNotification: 'silent' });
      expect(state.activeTransientSessionId).toBeNull();
      relay.publish([activity]);
      relay.publish([{ ...activity, phase: 'error' }]);
      expect(events).toEqual(['error']);
    } finally {
      relay.dispose();
      clearRemoteSessionActivity();
    }
  });

  it('includes every remote task with live activity under the "all" scope', () => {
    expect(buildAgentIslandRemoteSessionInputs(sessions, MACHINE_ALL, readActivity)).toEqual([
      {
        sessionId: 'a-1',
        deviceId: 'device-a',
        deviceName: 'Mac device-a',
        title: 'Task a-1',
        workingDir: '/Users/me/code/cindy',
        workspaceKind: 'project',
        agentKind: 'cc',
        phase: 'running',
        detail: 'Reading files',
        workingPhase: 'reading-file',
      },
      expect.objectContaining({
        sessionId: 'b-1',
        phase: 'needs-interaction',
        interactionKind: 'permission',
      }),
      expect.objectContaining({ sessionId: 'b-2', phase: 'completed', title: null }),
    ]);
  });

  it('follows the sidebar task scope', () => {
    expect(
      buildAgentIslandRemoteSessionInputs(sessions, ['device-b'], readActivity).map(
        (input) => input.sessionId,
      ),
    ).toEqual(['b-1', 'b-2']);
    expect(buildAgentIslandRemoteSessionInputs(sessions, [MACHINE_LOCAL], readActivity)).toEqual(
      [],
    );
  });

  // Agent Island ACP icon regression (unit): forward providerId for remote ACP tasks, and read
  // runtimeEffective agentKind/providerId as a pair so a null override does not leak baseline providerId.
  it('forwards remote Antigravity providerId and pairs runtimeEffective agentKind with providerId', () => {
    const agyRemote = remoteSession('a-1', 'device-a', {
      agentKind: 'acp' as Session['agentKind'],
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    });
    const overriddenToCodex = remoteSession('b-1', 'device-b', {
      agentKind: 'acp' as Session['agentKind'],
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      runtimeEffective: {
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: null,
        effort: null,
        fastMode: false,
      },
    });
    const inputs = parseAgentIslandRemoteSessions(
      buildAgentIslandRemoteSessionInputs([agyRemote, overriddenToCodex], MACHINE_ALL, readActivity),
    )!;
    expect(inputs).toEqual([
      expect.objectContaining({
        sessionId: 'a-1',
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      }),
      expect.objectContaining({
        sessionId: 'b-1',
        agentKind: 'codex',
      }),
    ]);
    expect(inputs[1]?.providerId).toBeUndefined();

    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, inputs, 1_000);
    const display = buildAgentIslandDisplayState(state, 1_000);
    expect(display.sessions.find((s) => s.sessionId === 'a-1')).toMatchObject({
      agentKind: 'acp',
      vendorIcon: 'antigravity',
    });
    expect(display.sessions.find((s) => s.sessionId === 'b-1')).toMatchObject({
      agentKind: 'codex',
    });
    expect(display.sessions.find((s) => s.sessionId === 'b-1')?.vendorIcon).toBeUndefined();
  });

  // A companion whose main computer is another device never reached the island: its chat is a
  // hidden Bot Session, skipped with the task list. It is account-wide, so the task scope does not apply.
  it('shows a remote companion chat as the companion, whatever the task scope', () => {
    const bot = {
      id: 'opus', deviceId: 'device-a', deviceName: 'Mac Studio', name: 'Opus',
      avatar: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', avatarColor: 'teal',
      description: '', preview: '', activityAt: 1, sessionId: 'a-1', online: true,
    };
    const offline = { ...bot, id: 'away', sessionId: 'b-2', online: false };
    const inputs = buildAgentIslandRemoteSessionInputs(
      [remoteSession('a-1', 'device-a', { source: 'bot' })], [MACHINE_LOCAL], readActivity, [bot, offline],
    );
    // A local path is not a companion avatar value: it never reaches main.
    const parsed = parseAgentIslandRemoteSessions([
      ...inputs,
      { ...inputs[0], sessionId: 'x-1', companion: { name: 'X', avatar: '/etc/passwd', avatarColor: 'red' } },
      // Oversized values are dropped before any trimming or grapheme parsing.
      { ...inputs[0], sessionId: 'x-2', companion: { name: 'Y', avatar: '🦊'.repeat(3_000_000), avatarColor: 'red' } },
    ]);
    expect(parsed?.[0]).toMatchObject({
      sessionId: 'a-1', deviceId: 'device-a', title: 'Opus', phase: 'running', detail: 'Reading files',
      companion: { name: 'Opus', avatar: bot.avatar, avatarColor: 'teal' },
    });
    expect(parsed?.map((input) => input.sessionId)).toEqual(['a-1', 'x-1', 'x-2']);
    expect(parsed?.[1]?.companion?.avatar).toBe('');
    expect(parsed?.[2]?.companion?.avatar).toBe('');

    const state = createAgentIslandState();
    const companion = { name: 'Opus', hue: 'teal' as const, glyph: 'O', glyphIsInitial: true };
    syncAgentIslandDeviceSessions(state, parsed!.slice(0, 1), 2_000, (input) => (input.companion ? companion : null));
    expect(state.sessions.get('a-1')).toMatchObject({ companion, title: 'Opus', projectName: 'Mac Studio' });
  });

  // Review of #6436: companions are prepended, so near the parser cap one extra entry voided the whole payload.
  it('never exceeds the IPC cap, trimming tasks before companions', () => {
    const many = Array.from({ length: 600 }, (_, index) => remoteSession(`t-${index}`, 'device-a'));
    const everyActivity = (sessionId: string): RemoteSessionActivity => ({ sessionId, phase: 'running', compactDetail: '', attention: false });
    const bot = { id: 'opus', deviceId: 'device-a', deviceName: 'Mac', name: 'Opus', avatar: '', avatarColor: '', description: '', preview: '', activityAt: 1, sessionId: 'bot-s', online: true };
    const inputs = buildAgentIslandRemoteSessionInputs(many, MACHINE_ALL, everyActivity, [bot]);
    expect(inputs).toHaveLength(500);
    expect(inputs[0]?.sessionId).toBe('bot-s');
    expect(parseAgentIslandRemoteSessions(inputs)).not.toBeNull();
  });

  // Review (#8381): a relay reconnect now leaves sessions `connecting` instead of
  // `disconnected`; their retained running / waiting activity must not stay live in the island.
  it('skips Bot tasks and disconnected or still-reconnecting devices', () => {
    expect(
      buildAgentIslandRemoteSessionInputs(
        [
          remoteSession('a-1', 'device-a', { source: 'bot' }),
          remoteSession('b-1', 'device-b', { deviceLinkConnectionStatus: 'disconnected' }),
          // b-2 has retained activity; while its device reconnects it must not be shown as live.
          remoteSession('b-2', 'device-c', { deviceLinkConnectionStatus: 'connecting' }),
        ],
        MACHINE_ALL,
        readActivity,
      ),
    ).toEqual([]);
  });

  // #13473: activity can remain in the mirror or arrive after an archive. Only restoring
  // the task should make that activity eligible for the island again.
  it('keeps archived remote errors off the island until the task is restored', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const deviceId = 'device-a';
    remoteProjectsStore.setDeviceSessions(
      deviceId,
      'Mac device-a',
      [remoteSession('a-1', deviceId), remoteSession('a-2', deviceId)],
      'active',
    );
    try {
      for (const sessionId of ['a-1', 'a-2']) {
        applyRemoteSessionActivity(deviceId, {
          sessionId,
          phase: 'error',
          attention: true,
          compactDetail: 'Session closed before the current turn delivered a terminal event',
        });
      }
      const sync = () => syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions(
        buildAgentIslandRemoteSessionInputs(
          remoteProjectsStore.getVisibleMergedRemoteSessions(),
          MACHINE_ALL,
          getRemoteSessionActivity,
        ),
      )!, 2_000);
      const cardIds = () => buildAgentIslandDisplayState(state, 2_000).sessions
        .map((session) => session.sessionId)
        .sort();
      sync();
      expect(cardIds()).toEqual(['a-1', 'a-2']);

      remoteProjectsStore.applyPatch(deviceId, 'a-1', { status: 'archived' });
      // The error activity outlives the archive, exactly like the truncated turn does.
      expect(getRemoteSessionActivity('a-1', deviceId)?.phase).toBe('error');
      sync();
      expect(cardIds()).toEqual(['a-2']);

      applyRemoteSessionActivity(deviceId, {
        sessionId: 'a-1',
        phase: 'error',
        attention: true,
        compactDetail: 'Late terminal event',
      });
      sync();
      expect(cardIds()).toEqual(['a-2']);

      remoteProjectsStore.applyPatch(deviceId, 'a-1', { status: 'active' });
      sync();
      expect(cardIds()).toEqual(['a-1', 'a-2']);
    } finally {
      remoteProjectsStore.removeDevice(deviceId);
      clearRemoteSessionActivity();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：buildAgentIslandRemoteSessionInputs + buildAgentIslandSidebarVisibilityInput →
  //   parseAgentIslandRemoteSessions → syncAgentIslandDeviceSessions → buildAgentIslandDisplayState。
  // - 需求依据：远端与本机任务在左侧栏隐藏规则下通过完整协议链传递 sidebarHidden，运行中与提问保留、完成/审批隐藏、伙伴主对话不受影响。
  // - 现有覆盖缺口：此前仅测试设备范围裁剪，未覆盖左侧栏隐藏/筛选规则对远端与本机岛面投影的影响。
  // - 最小失败输入：1 条远端自动化任务 + 1 条远端 AI 发起任务 + 1 个远端伙伴主对话，经完整解析与状态机投影；tier=unit。
  it('propagates sidebarHidden through remote IPC parsing and island display, while building bounded local visibility snapshots', () => {
    const context: SidebarVisibilityContext = {
      rules: {
        mode: 'tasks',
        hideAutomations: true,
        hideTaskCreated: true,
        creators: 'all',
        projects: 'all',
        vendor: 'all',
        lastActivity: 'all',
      },
      hiddenProjectKeys: new Set(),
      pinnedProjectKeys: new Set(),
      taskCreatorIndex: new Map(),
      localPlatform: 'darwin',
      now: 2_000,
    };
    const isHidden = createSidebarVisibilityMatcher(context);
    const bot = {
      id: 'opus', deviceId: 'device-a', deviceName: 'Mac Studio', name: 'Opus',
      avatar: '', avatarColor: 'teal', description: '', preview: '', activityAt: 1,
      sessionId: 'bot-main', online: true,
    };
    const remoteAuto = remoteSession('r-auto', 'device-a', { source: 'scheduler' });
    const remoteChild = remoteSession('r-child', 'device-a', {
      createdBySession: { kind: 'session', sessionId: 'parent', title: 'Parent' },
    });
    const remoteNormal = remoteSession('r-normal', 'device-a');
    const actMap = new Map<string, RemoteSessionActivity>([
      ['bot-main', { sessionId: 'bot-main', phase: 'completed', compactDetail: 'Hi', attention: true }],
      ['r-auto', { sessionId: 'r-auto', phase: 'completed', compactDetail: 'Done', attention: true }],
      ['r-child', { sessionId: 'r-child', phase: 'needs-interaction', interactionKind: 'ask_user_question', compactDetail: 'Question?', attention: true }],
      ['r-normal', { sessionId: 'r-normal', phase: 'completed', compactDetail: 'Finished', attention: true }],
    ]);

    const inputs = buildAgentIslandRemoteSessionInputs(
      [remoteAuto, remoteChild, remoteNormal],
      MACHINE_ALL,
      (id) => actMap.get(id),
      [bot],
      isHidden,
    );
    const parsed = parseAgentIslandRemoteSessions(inputs);
    expect(parsed).not.toBeNull();
    expect(parsed?.find((item) => item.sessionId === 'bot-main')?.sidebarHidden).toBeUndefined();
    expect(parsed?.find((item) => item.sessionId === 'r-auto')?.sidebarHidden).toBe(true);
    expect(parsed?.find((item) => item.sessionId === 'r-child')?.sidebarHidden).toBe(true);
    expect(parsed?.find((item) => item.sessionId === 'r-normal')?.sidebarHidden).toBeUndefined();

    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, parsed!, 2_000);
    // r-auto (completed & hidden) stays off the island; r-child (ask_user_question) & r-normal & bot-main remain visible.
    expect(buildAgentIslandDisplayState(state, 2_000).sessions.map((s) => s.sessionId).sort()).toEqual([
      'bot-main',
      'r-child',
      'r-normal',
    ]);

    // Local visibility snapshot excludes archived & Orca worker rows and preserves fallback rules.
    const localVisibility = buildAgentIslandSidebarVisibilityInput(
      [
        { id: 'l-normal', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop' } as Session,
        { id: 'l-auto', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'scheduler' } as Session,
        { id: 'l-archived', status: 'archived', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'scheduler' } as Session,
        { id: 'l-worker', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', orcaRole: 'worker' } as Session,
      ],
      context,
      { dataOwnerId: 'owner-1', ownerGeneration: 3 },
    );
    expect(localVisibility).toEqual({
      dataOwnerId: 'owner-1',
      ownerGeneration: 3,
      hiddenSessionIds: ['l-auto'],
      knownSessionIds: ['l-normal', 'l-auto'],
      fallbackRules: {
        hideAutomations: true,
        hideIm: false,
        hideTaskCreated: true,
        hideTeammates: false,
      },
    });
  });
});
