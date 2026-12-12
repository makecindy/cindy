import { describe, expect, it } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { remoteLampOf } from '@/features/cc-agent/lib/sessionLampAggregation';

import type { Session } from '@/lib/ccAgent.types';
import { createSidebarVisibilityMatcher, type SidebarVisibilityContext } from '@/features/cc-agent/lib/sidebarTaskFilters';
import {
  buildAgentIslandRemoteSessionInputs,
  buildAgentIslandSidebarVisibilityInput,
} from '../agentIslandRemoteSessions';
import { acknowledgeSharedTaskCompletion, applyRemoteSessionActivity, clearRemoteSessionActivity, getRemoteSessionActivity, reconcileRemoteSessionActivityWithHostPhase, type RemoteSessionActivity } from '../remoteSessionActivityStore';
import { parseAgentIslandRemoteSessions, parseAgentIslandSidebarVisibility } from '../../../../shared/agentIsland';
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
  it('lights the remote Worker row but does not project it into the island notification pipeline', () => {
    clearRemoteSessionActivity();
    const worker = remoteSession('worker', 'device', { orcaRole: 'worker', orcaLeadSessionId: 'lead' });
    const state = createAgentIslandState();
    const sync = () => syncAgentIslandDeviceSessions(state, parseAgentIslandRemoteSessions(
      buildAgentIslandRemoteSessionInputs([worker], MACHINE_ALL, getRemoteSessionActivity),
    )!, 2000);
    try {
      applyRemoteSessionActivity('device', { sessionId: worker.id, phase: 'running', compactDetail: '', attention: false });
      expect(remoteLampOf(worker.id, 'device')).toEqual({ running: true, tone: null });
      expect(buildAgentIslandRemoteSessionInputs([worker], MACHINE_ALL, getRemoteSessionActivity)).toEqual([]);
      sync();
      expect(state.sessions.size).toBe(0);
      applyRemoteSessionActivity('device', { sessionId: worker.id, phase: 'needs-interaction', interactionKind: 'permission', compactDetail: '', attention: false });
      expect(remoteLampOf(worker.id, 'device')).toEqual({ running: false, tone: 'awaiting' });
      sync();
      expect(state.sessions.size).toBe(0);
      applyRemoteSessionActivity('device', { sessionId: worker.id, phase: 'completed', compactDetail: '', attention: false });
      expect(remoteLampOf(worker.id, 'device')).toBeNull();
      sync();
      expect(state.sessions.size).toBe(0);
    } finally {
      clearRemoteSessionActivity();
    }
  });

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
      relay.publish([{ ...activity, phase: 'completed', summaryFormat: undefined }]);
      expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.compactDetail).toBe('foo_bar literal');
      relay.publish([{ ...activity, phase: 'completed' }]);
      expect(buildAgentIslandDisplayState(state, 2000).sessions[0]?.compactDetail).toBe(plain);
    } finally {
      relay.dispose();
      clearRemoteSessionActivity();
    }
  });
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
      relay.publish([{ ...activity, phase: 'error', lastActivityAtMs: Date.now() }]);
      expect(events).toEqual(['error']);
    } finally {
      relay.dispose();
      clearRemoteSessionActivity();
    }
  });

  it('does not notify the desktop for a completion the controller only inferred from the host phase', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const events: string[] = [];
    const sync = () => {
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      const parsed = parseAgentIslandRemoteSessions(inputs);
      expect(parsed).not.toBeNull();
      events.push(...syncAgentIslandDeviceSessions(state, parsed!, 2_000).events.map(event => event.kind));
    };
    applyRemoteSessionActivity('device-a', {
      sessionId: 'a-1',
      phase: 'running',
      compactDetail: 'Working',
      attention: false,
    });
    sync();
    reconcileRemoteSessionActivityWithHostPhase(
      'device-a',
      new Map([['a-1', { phase: 'completed', attention: true }]]),
    );
    sync();
    expect(events).toEqual([]);
    expect(getRemoteSessionActivity('a-1', 'device-a')).toMatchObject({ phase: 'completed', attention: true, recovered: true });
    expect(state.sessions.get('a-1')).toMatchObject({ phase: 'completed', unread: true, revealUntil: null, completedUntil: null });
    clearRemoteSessionActivity();
  });

  it('keeps the island error on the host deadline when the host reports a newer round', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const sync = (now: number) => {
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      const parsed = parseAgentIslandRemoteSessions(inputs);
      expect(parsed).not.toBeNull();
      syncAgentIslandDeviceSessions(state, parsed!, now);
    };
    try {
      const base = Date.now();
      applyRemoteSessionActivity('device-a', {
        sessionId: 'a-1',
        phase: 'running',
        compactDetail: 'Working',
        attention: false,
      });
      sync(base);
      reconcileRemoteSessionActivityWithHostPhase(
        'device-a',
        new Map([['a-1', { phase: 'error', attention: true, lastActivityAtMs: base - 60_000, startedAtMs: base - 90_000 }]]),
      );
      sync(base + 1_000);
      expect(state.sessions.get('a-1')).toMatchObject({ phase: 'error', errorOccurredAt: base - 60_000 });

      reconcileRemoteSessionActivityWithHostPhase(
        'device-a',
        new Map([['a-1', { phase: 'error', attention: true, lastActivityAtMs: base - 1_000, startedAtMs: base - 30_000 }]]),
      );
      sync(base + 2_000);
      expect(state.sessions.get('a-1')).toMatchObject({ phase: 'error', errorOccurredAt: base - 1_000 });
    } finally {
      clearRemoteSessionActivity();
    }
  });

  it('alerts once when the authoritative completion replaces the recovered one', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const events: string[] = [];
    const sync = () => {
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      const parsed = parseAgentIslandRemoteSessions(inputs);
      expect(parsed).not.toBeNull();
      events.push(...syncAgentIslandDeviceSessions(state, parsed!, 2_000).events.map(event => event.kind));
    };
    applyRemoteSessionActivity('device-a', {
      sessionId: 'a-1',
      phase: 'running',
      compactDetail: 'Working',
      attention: false,
    });
    sync();
    reconcileRemoteSessionActivityWithHostPhase(
      'device-a',
      new Map([['a-1', { phase: 'completed', attention: true }]]),
    );
    sync();
    expect(events).toEqual([]);

    applyRemoteSessionActivity('device-a', {
      sessionId: 'a-1',
      phase: 'completed',
      compactDetail: 'Done',
      attention: true,
    });
    sync();

    expect(events).toEqual(['done']);
    clearRemoteSessionActivity();
  });

  it('第一条就是补出来的完成时，真完成接过来也不再提醒', () => {
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const events: string[] = [];
    const sync = () => {
      const inputs = buildAgentIslandRemoteSessionInputs([remoteSession('a-1', 'device-a')], MACHINE_ALL, getRemoteSessionActivity);
      const parsed = parseAgentIslandRemoteSessions(inputs);
      expect(parsed).not.toBeNull();
      events.push(...syncAgentIslandDeviceSessions(state, parsed!, 2_000).events.map(event => event.kind));
    };
    applyRemoteSessionActivity('device-a', {
      sessionId: 'a-1',
      phase: 'running',
      attention: false,
      compactDetail: 'Working',
    });
    reconcileRemoteSessionActivityWithHostPhase(
      'device-a',
      new Map([['a-1', { phase: 'completed', attention: true }]]),
    );
    expect(getRemoteSessionActivity('a-1', 'device-a')?.recovered).toBe(true);
    sync();
    expect(events).toEqual([]);

    applyRemoteSessionActivity('device-a', {
      sessionId: 'a-1',
      phase: 'completed',
      compactDetail: 'Done',
      attention: true,
    });
    expect(getRemoteSessionActivity('a-1', 'device-a')?.recovered).toBeUndefined();
    sync();

    expect(events).toEqual([]);
    clearRemoteSessionActivity();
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
    const parsed = parseAgentIslandRemoteSessions([
      ...inputs,
      { ...inputs[0], sessionId: 'x-1', companion: { name: 'X', avatar: '/etc/passwd', avatarColor: 'red' } },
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

  it('never exceeds the IPC cap, trimming tasks before companions', () => {
    const many = Array.from({ length: 600 }, (_, index) => remoteSession(`t-${index}`, 'device-a'));
    const everyActivity = (sessionId: string): RemoteSessionActivity => ({ sessionId, phase: 'running', compactDetail: '', attention: false });
    const bot = { id: 'opus', deviceId: 'device-a', deviceName: 'Mac', name: 'Opus', avatar: '', avatarColor: '', description: '', preview: '', activityAt: 1, sessionId: 'bot-s', online: true };
    const inputs = buildAgentIslandRemoteSessionInputs(many, MACHINE_ALL, everyActivity, [bot]);
    expect(inputs).toHaveLength(500);
    expect(inputs[0]?.sessionId).toBe('bot-s');
    expect(parseAgentIslandRemoteSessions(inputs)).not.toBeNull();
  });

  it('skips Bot tasks and disconnected or still-reconnecting devices', () => {
    expect(
      buildAgentIslandRemoteSessionInputs(
        [
          remoteSession('a-1', 'device-a', { source: 'bot' }),
          remoteSession('b-1', 'device-b', { deviceLinkConnectionStatus: 'disconnected' }),
          remoteSession('b-2', 'device-c', { deviceLinkConnectionStatus: 'connecting' }),
        ],
        MACHINE_ALL,
        readActivity,
      ),
    ).toEqual([]);
  });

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
    expect(buildAgentIslandDisplayState(state, 2_000).sessions.map((s) => s.sessionId).sort()).toEqual([
      'bot-main',
      'r-child',
      'r-normal',
    ]);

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

  it('does not mark awaiting or errored task-created sessions as sidebarHidden on island sync', () => {
    const childOrigin = { kind: 'session' as const, sessionId: 'parent', title: 'Parent' };
    const remotePerm = remoteSession('r-child-perm', 'device-a', { createdBySession: childOrigin });
    const remoteErr = remoteSession('r-child-err', 'device-a', { createdBySession: childOrigin });
    const remoteDone = remoteSession('r-child-done', 'device-a', { createdBySession: childOrigin });
    const remoteRunning = remoteSession('r-child-running', 'device-a', { createdBySession: childOrigin });
    const remoteActMap = new Map<string, RemoteSessionActivity>([
      ['r-child-perm', { sessionId: 'r-child-perm', phase: 'needs-interaction', interactionKind: 'permission', compactDetail: 'Approve', attention: true }],
      ['r-child-err', { sessionId: 'r-child-err', phase: 'error', compactDetail: 'Failed', attention: true }],
      ['r-child-done', { sessionId: 'r-child-done', phase: 'completed', compactDetail: 'Done', attention: true }],
      ['r-child-running', { sessionId: 'r-child-running', phase: 'running', compactDetail: 'Working', attention: false }],
    ]);

    const context: SidebarVisibilityContext = {
      rules: {
        mode: 'tasks',
        hideAutomations: false,
        hideIm: false,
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
      attention: {
        attentionKinds: new Map([
          ['l-child-perm', 'awaiting'],
          ['l-child-err', 'error'],
          ['l-child-lead-q', 'awaiting'],
        ]),
        orcaLeadAttentionKinds: new Map([
          ['l-child-lead-q', 'awaiting'],
        ]),
        urgentSessionIds: new Set(['l-child-sched-err']),
        failedWorktreeSessionIds: new Set(['l-child-worktree-err']),
        pendingIssueConfirmSessionIds: new Set(['l-child-issue-confirm']),
        localActivities: new Map([
          ['l-child-perm', { phase: 'needs-interaction', interactionKind: 'permission', attention: true }],
          ['l-child-err', { phase: 'error', attention: true }],
        ]),
        remoteActivities: (id) => remoteActMap.get(id),
      },
    };

    const isHidden = createSidebarVisibilityMatcher(context);
    const inputs = buildAgentIslandRemoteSessionInputs(
      [remotePerm, remoteErr, remoteDone, remoteRunning],
      MACHINE_ALL,
      (id) => remoteActMap.get(id),
      [],
      isHidden,
    );
    const parsed = parseAgentIslandRemoteSessions(inputs);
    expect(parsed?.find((item) => item.sessionId === 'r-child-perm')?.sidebarHidden).toBeUndefined();
    expect(parsed?.find((item) => item.sessionId === 'r-child-err')?.sidebarHidden).toBeUndefined();
    expect(parsed?.find((item) => item.sessionId === 'r-child-done')?.sidebarHidden).toBe(true);
    expect(parsed?.find((item) => item.sessionId === 'r-child-running')?.sidebarHidden).toBe(true);

    const state = createAgentIslandState();
    syncAgentIslandDeviceSessions(state, parsed!, 2_000);
    expect(buildAgentIslandDisplayState(state, 2_000).sessions.map((s) => s.sessionId).sort()).toEqual([
      'r-child-err',
      'r-child-perm',
      'r-child-running',
    ]);

    const localVisibility = buildAgentIslandSidebarVisibilityInput(
      [
        { id: 'l-child-perm', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-child-err', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-child-done', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-child-lead-q', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-child-sched-err', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-child-worktree-err', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-child-issue-confirm', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'desktop', createdBySession: childOrigin } as Session,
        { id: 'l-auto-child', status: 'active', workingDir: '/repo', workspaceKind: 'project', agentKind: 'cc', source: 'scheduler', createdBySession: childOrigin } as Session,
      ],
      { ...context, rules: { ...context.rules, hideAutomations: true } },
      { dataOwnerId: 'owner-1', ownerGeneration: 3 },
    );
    expect(localVisibility.hiddenSessionIds).toEqual(['l-child-perm', 'l-child-err', 'l-child-done', 'l-auto-child']);
    expect(localVisibility.taskCreatedOnlyHiddenSessionIds).toEqual(['l-child-perm', 'l-child-err', 'l-child-done']);
    expect(localVisibility.knownSessionIds).toEqual([
      'l-child-perm',
      'l-child-err',
      'l-child-done',
      'l-child-lead-q',
      'l-child-sched-err',
      'l-child-worktree-err',
      'l-child-issue-confirm',
      'l-auto-child',
    ]);
    expect(parseAgentIslandSidebarVisibility(localVisibility)).toMatchObject({
      hiddenSessionIds: ['l-child-perm', 'l-child-err', 'l-child-done', 'l-auto-child'],
      taskCreatedOnlyHiddenSessionIds: ['l-child-perm', 'l-child-err', 'l-child-done'],
    });
    expect(parseAgentIslandSidebarVisibility({ ...localVisibility, taskCreatedOnlyHiddenSessionIds: [123] })).toBeNull();
  });
});
