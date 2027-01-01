import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdatePlan, UpdateRow, UpdateRowState } from '@/features/remote-connection-v2/updateAll/updatePlan';
import {
  describeDevice,
  deviceAbilities,
  deviceCallout,
  groupEntries,
  mergeSessions,
  resolveListState,
  resolveSelfIssue,
  rowText,
  staysVisibleWhenFolded,
  summarizeSelf,
  toEntry,
  updateMark,
  waitText,
  type DeviceState,
  type SelfIssue,
  type StatusDevice,
  type StatusSession,
} from '../statusModel';
import { cloudMachine, minutesAgo, node, NO_WAKE, NOW, statusDevice, t } from './statusFixtures';

const session = (overrides: Partial<StatusSession> = {}): StatusSession => ({
  peerId: 'ipad', name: 'iPad', controlling: true, mine: false, endable: true, ...overrides,
});
const away = (overrides: Partial<StatusDevice> = {}) =>
  statusDevice({ online: false, node: null, lastSeenAt: minutesAgo(24), ...overrides });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('what the list says about a device', () => {
  it.each([
    ['nothing to report', {}, { group: 'online', line: null, hint: null, pip: 'ok', action: null }],
    ['it controls this computer', { here: 'using' }, {
      group: 'active', line: 'statusDevices.device.here.using', action: 'disconnect',
    }],
    ['tasks run there', { tasks: 3, busy: true }, {
      group: 'active', line: 'statusDevices.device.tasksRunning(3)', action: null,
    }],
    ['it is busy without saying why', { busy: true }, { group: 'active', line: 'settings.devices.status.busy' }],
    ['another device controls it and tasks run there', { sessions: [session()], tasks: 2 }, {
      group: 'active',
      line: 'statusDevices.device.session.peerControls(iPad)statusDevices.factSeparatorstatusDevices.device.tasks(2)',
    }],
    ['you and two others are connected to it', {
      sessions: [session({ mine: true }), session({ peerId: 'a' }), session({ peerId: 'b' })],
    }, { line: 'statusDevices.device.session.youAndOthers(2)' }],
    ['several others are connected to it', { sessions: [session(), session({ peerId: 'b', controlling: false })] }, {
      line: 'statusDevices.device.session.several(2)',
    }],
    ['its identity was not verified', { problem: 'identity' }, {
      group: 'attention', line: 'statusDevices.device.line.identity', pip: 'bad',
    }],
    ['it stopped answering', { problem: 'unresponsive' }, { group: 'attention', pip: 'bad' }],
    ['its app is not running', { appNotRunning: true }, {
      group: 'online', hint: { text: 'settings.devices.status.appNotRunning' }, pip: 'ok',
      status: 'settings.devices.status.onlinestatusDevices.factSeparatorsettings.devices.status.appNotRunning',
    }],
    ['its app is not running and its last known work is stale', { appNotRunning: true, tasks: 3, busy: true }, {
      group: 'online', hint: { text: 'settings.devices.status.appNotRunning' },
    }],
    ['its app is not running while its screen is in use', { appNotRunning: true, here: 'viewing' }, {
      group: 'active', line: 'statusDevices.device.here.viewing', hint: { text: 'settings.devices.status.appNotRunning' },
    }],
    ['it is new', { fresh: true }, { hint: { text: 'remoteDevice.statusModal.card.newBadge' } }],
    ['it does not allow remote control', { peerAllows: false }, { hint: { text: 'statusDevices.device.hint.peerOff' } }],
    ['it took access back', { peerRevoked: true }, { hint: { text: 'statusDevices.device.hint.peerRevoked' } }],
    ['control was turned off here', { iControl: false }, { hint: { text: 'statusDevices.device.hint.controlOff' } }],
    ['a phone cannot be controlled anyway', { controllable: false, peerAllows: false }, { hint: null }],
    ['the connection is slow', { node: node({ rttMs: 300 }) }, { hint: { text: 'statusDevices.device.hint.slow' } }],
    ['it is still connecting', { node: node({ status: 'connecting', path: null, rttMs: null }) }, {
      hint: { text: 'statusDevices.device.hint.connecting', moving: true },
    }],
  ] as [string, Partial<StatusDevice>, Partial<DeviceState>][])('%s', (_name, device, state) => {
    expect(describeDevice(statusDevice(device), t)).toMatchObject(state);
  });

  it.each([
    ['only says when it was last online', {}, { hint: { text: 'settings.devices.minutesAgo(24)' }, action: null }],
    ['can be woken', { wake: { ...NO_WAKE, ready: true } }, { action: 'wake' }],
    ['is being woken', { wake: { ...NO_WAKE, ready: true, phase: 'waiting' } }, {
      hint: { text: 'settings.devices.wol.waitingOnline', moving: true }, moving: true, action: null,
    }],
    ['did not wake up', { wake: { ...NO_WAKE, ready: true, failed: true } }, {
      hint: { text: 'statusDevices.device.hint.wakeFailed', bad: true }, action: 'wake',
    }],
  ] as [string, Partial<StatusDevice>, Partial<DeviceState>][])('an offline device %s', (_name, device, state) => {
    expect(describeDevice(away(device), t)).toMatchObject({ group: 'offline', pip: 'none', ...state });
  });

  it.each([
    ['stopped', { start: () => undefined }, { group: 'offline', moving: false, action: 'start' }],
    ['stopped', {}, { group: 'offline', action: null }],
    ['starting', {}, { group: 'offline', moving: true, action: null }],
    ['unknown', {}, { group: 'offline', moving: false }],
    ['blocked', {}, { group: 'attention', pip: 'bad' }],
    ['lost', {}, { group: 'attention', line: 'statusDevices.cloud.line.lost' }],
    ['failed', {}, { group: 'attention' }],
  ] as [Parameters<typeof cloudMachine>[0], Parameters<typeof cloudMachine>[1], Partial<DeviceState>][])(
    'a cloud computer that is %s %o',
    (kind, machine, state) => {
      expect(describeDevice(away({ cloud: cloudMachine(kind, machine) }), t)).toMatchObject(state);
    },
  );

  it('treats running and offline cloud computers like any other device', () => {
    expect(describeDevice(statusDevice({ cloud: cloudMachine('running') }), t).group).toBe('online');
    expect(describeDevice(away({ cloud: cloudMachine('offline') }), t).hint?.text).toBe('settings.devices.minutesAgo(24)');
  });

  it('keeps an older cloud service readable without raising an alarm', () => {
    const legacy = (live: boolean, progress: boolean) =>
      describeDevice(away({ legacyCloud: { label: 'Starting up', live, progress } }), t);
    expect(legacy(false, false)).toMatchObject({ group: 'offline', hint: { text: 'Starting up', moving: false } });
    expect(legacy(true, true)).toMatchObject({ group: 'offline', hint: { text: 'Starting up', moving: true } });
    expect(legacy(true, false)).toMatchObject({ group: 'offline', status: 'statusDevices.cloud.status.lost' });
  });
});

describe('where the hint of a row goes', () => {
  const blocked = { peerAllows: false };
  const words = 'statusDevices.device.hint.peerOff';

  it.each([
    ['beside a plain name', blocked, { line: null, lineBad: false, hint: { text: words } }],
    ['below a name with its version', { ...blocked, suffix: 'v0.1.190' }, { line: words, lineBad: false, hint: null }],
    ['below a name marked as a development build', { ...blocked, development: true }, { line: words, lineBad: false, hint: null }],
    ['below in red when something failed', {
      development: true, online: false, node: null, wake: { ...NO_WAKE, failed: true },
    }, { line: 'statusDevices.device.hint.wakeFailed', lineBad: true, hint: null }],
    ['nowhere when a tagged name has a line already', { development: true, here: 'using' as const }, {
      line: 'statusDevices.device.here.using', lineBad: false, hint: null,
    }],
    ['nowhere when there is nothing to say', { development: true }, { line: null, lineBad: false, hint: null }],
  ])('%s', (_what, overrides, expected) => {
    expect(rowText(toEntry(statusDevice(overrides), t))).toMatchObject(expected);
  });

  it('beside a tagged name while something is moving', () => {
    const entry = toEntry(away({ development: true, wake: { ...NO_WAKE, phase: 'waking' } }), t);
    expect(entry.state.hint?.moving).toBe(true);
    expect(rowText(entry)).toEqual({ line: entry.state.line, lineBad: false, hint: entry.state.hint });
  });
});

describe('a device while it is updated', () => {
  it.each([
    ['restarts', 'relaunching', 'statusDevices.device.status.relaunching'],
    ['left after it took the request', 'returning', 'statusDevices.device.status.reconnecting'],
  ] as const)('stays where it was when it %s', (_name, update, status) => {
    const state = describeDevice(away({ update, wake: { ...NO_WAKE, ready: true, blocked: 'no-proxy' } }), t);
    expect(state).toMatchObject({
      group: 'online', status, moving: true, action: null,
      hint: { text: 'statusDevices.device.hint.updating', moving: true },
    });
    expect(deviceCallout(away({ update, wake: { ...NO_WAKE, blocked: 'no-proxy' } }))).toBeNull();
  });

  it('keeps showing who uses it while the update downloads', () => {
    expect(describeDevice(statusDevice({ update: 'downloading', tasks: 1 }), t)).toMatchObject({
      group: 'active', hint: { text: 'statusDevices.device.hint.updating' }, status: 'settings.devices.status.online',
    });
  });

  it('asks for attention only when it did not come back', () => {
    expect(describeDevice(away({ update: 'lost' }), t)).toMatchObject({
      group: 'attention', line: 'statusDevices.update.failed.lost', pip: 'bad',
    });
    expect(describeDevice(away({ update: 'reconnecting' }), t)).toMatchObject({ group: 'attention', moving: true });
    expect(describeDevice(statusDevice({ update: 'failed' }), t)).toMatchObject({
      group: 'online', hint: { text: 'statusDevices.device.hint.updateFailed', bad: true },
    });
  });

  it('never hides a refused identity', () => {
    const device = statusDevice({ update: 'relaunching', problem: 'identity' });
    expect(describeDevice(device, t).group).toBe('attention');
    expect(deviceCallout(device)).toBe('identity');
  });
});

describe('what can be done with a device', () => {
  it.each([
    ['it is online and allowed', {}, { ready: true, desktop: true, terminal: true }],
    ['remote desktop is off there', { desktopReady: false }, { ready: true, desktop: false, terminal: true }],
    ['its app is not running', { appNotRunning: true }, { ready: true, desktop: true, terminal: true }],
    ['it is offline', { online: false }, { ready: false, desktop: false, terminal: false }],
    ['it does not answer', { problem: 'unresponsive' }, { ready: false, desktop: false, terminal: false }],
    ['it does not allow control', { peerAllows: false }, { ready: false, desktop: false, terminal: true }],
    ['control was turned off here', { iControl: false }, { ready: false, desktop: false, terminal: true }],
    ['it restarts', { update: 'relaunching' }, { ready: false, desktop: false, terminal: false }],
    ['its update downloads', { update: 'downloading' }, { ready: true, desktop: true, terminal: true }],
    ['its cloud host is stopping', { cloud: cloudMachine('stopping') }, { ready: false, desktop: false, terminal: false }],
  ] as [string, Partial<StatusDevice>, ReturnType<typeof deviceAbilities>][])('%s', (_name, device, abilities) => {
    expect(deviceAbilities(statusDevice({ sshCommand: 'ssh cindy-mini', ...device }))).toEqual(abilities);
  });

  it.each([
    ['nothing is wrong', statusDevice(), null],
    ['a phone does not allow control', statusDevice({ controllable: false, peerAllows: false }), null],
    ['access was taken back', statusDevice({ peerRevoked: true, peerAllows: false }), 'peer-revoked'],
    ['it does not allow control', statusDevice({ peerAllows: false, iControl: false }), 'peer-off'],
    ['control was turned off here', statusDevice({ iControl: false }), 'control-off'],
    ['it does not answer', statusDevice({ problem: 'unresponsive', peerAllows: false }), 'unresponsive'],
    ['it is simply off', away(), null],
    ['it is off and no longer allows control', away({ peerAllows: false }), null],
    ['waking failed', away({ wake: { ...NO_WAKE, failed: true, blocked: 'no-proxy' } }), 'wake-failed'],
    ['the waking computer is too old', away({ wake: { ...NO_WAKE, blocked: 'outdated-proxy' } }), 'wake-outdated'],
    ['no computer can wake it', away({ wake: { ...NO_WAKE, blocked: 'no-proxy' } }), 'wake-none'],
    ['it is being woken', away({ wake: { ...NO_WAKE, phase: 'waking', blocked: 'no-proxy' } }), null],
    ['it did not come back from its update', away({ update: 'lost', wake: { ...NO_WAKE, failed: true } }), 'update-lost'],
    ['its cloud host lost its sign-in', away({ cloud: cloudMachine('lost') }), 'cloud-lost'],
    ['its cloud host could not start', away({ cloud: cloudMachine('failed') }), 'cloud-failed'],
    ['its cloud host is stopped', away({ cloud: cloudMachine('stopped') }), null],
    ['restarting its cloud host failed', statusDevice({ cloud: cloudMachine('running', { powerFailed: true }) }), 'cloud-failed'],
  ] as [string, StatusDevice, ReturnType<typeof deviceCallout>][])('explains: %s', (_name, device, callout) => {
    expect(deviceCallout(device)).toBe(callout);
  });
});

describe('remote desktop sessions of a device', () => {
  const merge = (overrides: Partial<Parameters<typeof mergeSessions>[0]> = {}) =>
    mergeSessions({
      sessions: [], sessionsSupported: true, viewerOpen: false, selfId: 'self', nameOf: (id) => id.toUpperCase(), ...overrides,
    });
  const active = (peerDeviceId: string, controlling: boolean) =>
    ({ peerDeviceId, controlling, displayIds: ['1'], kind: 'desktop' as const });

  it('counts a device once and puts yours first', () => {
    const sessions = merge({ sessions: [active('ipad', false), active('ipad', true), active('self', false)] });
    expect(sessions).toEqual([
      { peerId: 'self', name: 'SELF', controlling: false, mine: true, endable: true },
      { peerId: 'ipad', name: 'IPAD', controlling: true, mine: false, endable: true },
    ]);
  });

  it('knows about your own open window even when the computer cannot tell', () => {
    expect(merge({ sessionsSupported: false, viewerOpen: true })).toEqual([
      { peerId: 'self', name: '', controlling: true, mine: true, endable: false },
    ]);
    expect(merge({ sessions: [active('self', true)], viewerOpen: true })).toHaveLength(1);
  });
});

describe('order of the list', () => {
  const entry = (overrides: Partial<StatusDevice>) => toEntry(statusDevice({ ...overrides, id: overrides.id ?? overrides.title }), t);
  const ids = (entries: readonly { device: StatusDevice }[]) => entries.map(({ device }) => device.id);

  it('puts what needs you first, then names, and offline devices by when they left', () => {
    const groups = groupEntries([
      entry({ title: 'b-online' }),
      entry({ title: 'a-online' }),
      entry({ title: 'z-new', fresh: true }),
      entry({ title: 'a-silent', problem: 'unresponsive' }),
      entry({ title: 'b-identity', problem: 'identity' }),
      entry({ title: 'c-lost', online: false, update: 'lost' }),
      entry({ title: 'a-tasks', tasks: 1 }),
      entry({ title: 'b-here', here: 'viewing' }),
      entry({ title: 'a-long-gone', online: false, lastSeenAt: minutesAgo(900) }),
      entry({ title: 'b-just-left', online: false, lastSeenAt: minutesAgo(3) }),
      entry({ title: 'c-never', online: false, lastSeenAt: null }),
    ]);
    expect(ids(groups.attention)).toEqual(['c-lost', 'b-identity', 'a-silent']);
    expect(ids(groups.active)).toEqual(['b-here', 'a-tasks']);
    expect(ids(groups.online)).toEqual(['z-new', 'a-online', 'b-online']);
    expect(ids(groups.offline)).toEqual(['b-just-left', 'a-long-gone', 'c-never']);
  });

  it('finds a device by the name shown for it, whatever the case', () => {
    const groups = groupEntries([
      entry({ title: 'Mac Studio', actionName: 'Mac Studio · v0.1.193' }),
      entry({ title: 'Mac mini' }),
    ], '  STUDIO · V0.1 ');
    expect(ids(groups.online)).toEqual(['Mac Studio']);
  });

  it('keeps a device visible in the folded group while something happens to it', () => {
    const offline = (overrides: Partial<StatusDevice>) => staysVisibleWhenFolded(toEntry(away(overrides), t));
    expect(offline({})).toBe(false);
    expect(offline({ wake: { ...NO_WAKE, phase: 'waking' } })).toBe(true);
    expect(offline({ wake: { ...NO_WAKE, failed: true } })).toBe(true);
    expect(offline({ cloud: cloudMachine('starting') })).toBe(true);
    expect(offline({ cloud: cloudMachine('stopped') })).toBe(false);
  });
});

describe('this computer', () => {
  const issueOf = (overrides: Partial<Parameters<typeof resolveSelfIssue>[0]>) =>
    resolveSelfIssue({ linkStatus: 'online', issue: null, twin: false, standby: false, ...overrides });

  it.each([
    ['everything works', {}, null],
    ['it is still connecting', { linkStatus: 'connecting' }, 'connecting'],
    ['Agent-Net enrollment was rejected before the link opened', { linkStatus: 'connecting', untrustedEnrollment: true }, 'enrollment-untrusted'],
    ['the connection is stopped', { linkStatus: 'stopped' }, 'stopped'],
    ['it waits for another copy of Cindy', { standby: true, linkStatus: 'stopped' }, 'standby'],
    ['its own relay is down', { issue: { kind: 'agent-net-relay-down' }, linkStatus: 'connecting' }, 'relay-down'],
    ['another computer has its identity', { twin: true, issue: { kind: 'replaced' } }, 'twin'],
    ['it was removed from the account', { twin: true, issue: { kind: 'device-removed' }, linkStatus: 'stopped' }, 'removed'],
    ['the sign-in has expired', { issue: { kind: 'auth-failed' }, linkStatus: 'stopped' }, 'auth'],
    ['a newer problem it does not know', { issue: { kind: 'from-the-future' } }, null],
  ] as [string, Partial<Parameters<typeof resolveSelfIssue>[0]>, SelfIssue | null][])('%s', (_name, input, issue) => {
    expect(issueOf(input)).toBe(issue);
  });

  it.each([
    ['nobody is signed in', { signedIn: false, hasDevices: true }, 'signed-out'],
    ['devices are known', { hasDevices: true, failed: true }, 'ready'],
    ['the state has not arrived yet', { stateKnown: false, linkStatus: 'stopped' }, 'loading'],
    ['the relay connects', { linkStatus: 'connecting', issue: 'connecting' }, 'loading'],
    ['a relay of its own is down', { linkStatus: 'connecting', issue: 'relay-down' }, 'loading'],
    ['this computer was removed', { linkStatus: 'stopped', issue: 'removed' }, 'blocked'],
    ['the connection is stopped', { linkStatus: 'stopped' }, 'blocked'],
    ['reading the list failed', { failed: true }, 'error'],
  ] as [string, Partial<Parameters<typeof resolveListState>[0]>, string][])('the list when %s', (_name, input, state) => {
    expect(resolveListState({
      signedIn: true, stateKnown: true, hasDevices: false, failed: false, linkStatus: 'online', issue: null, ...input,
    })).toBe(state);
  });

  it.each([
    ['names the problem first', { issue: 'twin', twinName: 'Old Mac' }, {
      line: 'statusDevices.self.issue.twin.line(Old Mac)', dot: 'bad', moving: false,
    }],
    ['does not alarm while it connects', { issue: 'connecting' }, { dot: null, moving: true }],
    ['names the only visitor', { visitors: [{ id: 'a', name: 'iPhone', here: 'viewing' }] }, {
      line: 'statusDevices.self.visitor.viewing(iPhone)', dot: 'active',
    }],
    ['counts several visitors', {
      visitors: [{ id: 'a', name: 'iPhone', here: 'viewing' }, { id: 'b', name: 'iPad', here: 'using' }],
    }, { line: 'statusDevices.self.visitors(2)' }],
    ['says that control is off', { allowed: false, permissionGap: true }, { line: 'statusDevices.self.notAllowed', dot: null }],
    ['mentions a missing permission', { permissionGap: true }, { line: 'statusDevices.self.permissionGap', dot: 'active' }],
    ['is calm otherwise', {}, { line: 'statusDevices.self.allowed', dot: null }],
  ] as [string, Partial<Parameters<typeof summarizeSelf>[0]>, object][])('its row %s', (_name, input, summary) => {
    expect(summarizeSelf({
      issue: null, twinName: '', visitors: [], allowed: true, permissionGap: false, ...input,
    }, t)).toMatchObject(summary);
  });
});

describe('update marks', () => {
  const row = (state: UpdateRowState): UpdateRow => ({
    id: 'mini', from: '0.1.186', to: '0.1.193', state, hasBackgroundWork: false,
  });
  const mark = (state: UpdateRowState) => updateMark({ rows: [row(state)] } as unknown as UpdatePlan, 'mini');

  it('marks moving and failed computers only', () => {
    expect(mark({ kind: 'moving', step: 'relaunching' })).toBe('relaunching');
    expect(mark({ kind: 'moving', step: 'reconnecting' })).toBe('reconnecting');
    expect(mark({ kind: 'moving', step: 'reconnecting', expected: true })).toBe('returning');
    expect(mark({ kind: 'failed', reason: 'lost' })).toBe('lost');
    expect(mark({ kind: 'failed', reason: 'download' })).toBe('failed');
    expect(mark({ kind: 'queued' })).toBeNull();
    expect(updateMark({ rows: [] } as unknown as UpdatePlan, 'mini')).toBeNull();
  });

  it.each([
    ['tasks', 2, undefined, 'tasks', { count: 2 }],
    ['tasks', 0, statusDevice({ tasks: 4 }), 'tasks', { count: 4 }],
    ['tasks', 0, undefined, 'busy', undefined],
    ['remote', 0, statusDevice({ sessions: [session({ mine: true })] }), 'you', undefined],
    ['remote', 0, statusDevice({ sessions: [session()] }), 'peer', { name: 'iPad' }],
    ['remote', 0, statusDevice({ sessions: [session(), session({ peerId: 'b' })] }), 'peers', { count: 2 }],
    ['remote', 0, statusDevice({ here: 'using' }), 'here', undefined],
    ['remote', 0, undefined, 'remote', undefined],
    ['person', 0, undefined, 'person', undefined],
    ['unknown', 0, undefined, 'unknown', undefined],
  ] as const)('says what a computer waits for (%s, %i tasks)', (waitingFor, tasks, device, key, values) => {
    expect(waitText(row({ kind: 'waiting', waitingFor, tasks }), device)).toEqual({
      key: `statusDevices.update.wait.${key}`, ...(values ? { values } : {}),
    });
  });
});
