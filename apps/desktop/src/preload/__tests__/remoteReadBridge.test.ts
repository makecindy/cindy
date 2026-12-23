import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc';
import { createRemoteReadBridge } from '../remoteReadBridge';

const history = 'local-db:history:query';
const roster = 'maker:remote-resources:list';
const contextLimit = 'maker:model-context-limit:get';
const modelGroups = 'model-groups:get';
const prRefs = 'git-context:pr-refs:list';
const prStatus = 'git-context:pr-status';
const hostMissingPolls = [
  prRefs, prStatus, 'git-context:mr-status', 'git-context:get-for-session',
  'maker:session-background-activity', 'maker:session-background-tasks:list',
];

const missing = (channel: string) => new Error(
  `Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] no local IPC handler for channel '${channel}'`,
);
const disallowedRemotely = (channel: string) => new Error(
  `Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`,
);

function fixture() {
  const events = new EventEmitter();
  const invoke = vi.fn();
  const bridge = createRemoteReadBridge({ invoke, on: events.on.bind(events) });
  const read = (device = 'old', channel = history) => bridge.invoke(device, channel, []);
  const push = (event: string, payload: unknown) => events.emit(event, {}, payload);
  return { bridge, invoke, read, push };
}

describe('remote optional reads at the desktop IPC boundary', () => {
  it('stops only the missing or remotely disallowed channel on the answering peer without caching data', async () => {
    const { read, invoke } = fixture();
    invoke
      .mockRejectedValueOnce(missing(history))
      .mockRejectedValueOnce(disallowedRemotely(contextLimit))
      .mockRejectedValueOnce(disallowedRemotely(modelGroups))
      .mockResolvedValueOnce(['teammate'])
      .mockResolvedValueOnce(['task']);

    await expect(read('old', history)).rejects.toThrow('no local IPC handler');
    await expect(read('old', history)).rejects.toThrow('[NOT_FOUND]');

    await expect(read('old', contextLimit)).rejects.toThrow('not allowed remotely');
    for (let i = 0; i < 80; i++) {
      await expect(read('old', contextLimit)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    }
    await expect(read('old', modelGroups)).rejects.toThrow('not allowed remotely');
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');

    await expect(read('old', roster)).resolves.toEqual(['teammate']);
    await expect(read('new', contextLimit)).resolves.toEqual(['task']);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it.each([
    '[DEVICE_LINK_TIMEOUT] no result within 30000ms',
    '[REQUEST_TIMEOUT] timed out waiting for the peer',
    '[BACKPRESSURE] peer is busy',
    '[PERMISSION_DENIED] history is private',
    '[PRECONDITION_FAILED] remote model groups require an owner controller',
    '[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Transport disabled by current host policy',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Not available for shared providers',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] An account-owned link is required',
    `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${history}' not allowed`,
    `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${roster}' not allowed remotely`,
    `[UNSUPPORTED_CAPABILITY] Capability ${history} is not supported in host client mode`,
    '[NOT_FOUND] Session does not exist',
    `[NOT_FOUND] no local IPC handler for channel '${roster}'`,
    '[UNSUPPORTED_CAPABILITY] This collection does not support the requested action',
  ])('allows a successful next read after %s', async (message) => {
    const { read, invoke } = fixture();
    const error = new Error(message);
    invoke.mockRejectedValueOnce(error).mockResolvedValueOnce(['task']);
    await expect(read()).rejects.toBe(error);
    await expect(read()).resolves.toEqual(['task']);
  });

  it.each(hostMissingPolls)('asks a peer without %s once per link generation across tasks and refresh rounds', async (channel) => {
    const { bridge, invoke, push } = fixture();
    const sends = () => invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE).length;
    invoke.mockImplementation(async (method: string) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) return { appVersion: '1', allowlistHash: 'h', capabilities: [] };
      throw disallowedRemotely(channel);
    });
    await bridge.openLink('host');
    for (let round = 0; round < 3; round++) {
      for (const task of ['a', 'b', 'c']) {
        await expect(bridge.invoke('host', channel, [task])).rejects.toThrow(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}'`);
      }
    }
    expect(sends()).toBe(1);
    const relinks: Array<[string, unknown]> = [
      [DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'host', online: true, remoteControlEnabled: true, appVersion: '2' }],
      [DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: 'host' }],
      ['auth:state-change', {}],
    ];
    for (const [event, payload] of relinks) {
      push(event, payload);
      await expect(bridge.invoke('host', channel, ['a'])).rejects.toThrow('not allowed remotely');
      await expect(bridge.invoke('host', channel, ['b'])).rejects.toThrow('not allowed remotely');
    }
    expect(sends()).toBe(4);
  });

  it.each([
    [prRefs, `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${prRefs}' not allowed`],
    [prRefs, `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${prStatus}' not allowed remotely`],
    [prRefs, `[NOT_FOUND] no local IPC handler for channel '${prRefs}'`],
    ['local-db:sessions:get-many', "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:sessions:get-many' not allowed remotely"],
  ])('keeps sending %s after %s', async (channel, message) => {
    const { read, invoke } = fixture();
    invoke.mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce(['ok']);
    await expect(read('host', channel)).rejects.toThrow(message);
    await expect(read('host', channel)).resolves.toEqual(['ok']);
  });

  it('rechecks known misses on reconnect and ignores in-flight failures from before it', async () => {
    const { read, invoke, push } = fixture();
    invoke.mockRejectedValueOnce(disallowedRemotely(contextLimit));
    await expect(read('old', contextLimit)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    let rejectOld!: (cause: Error) => void;
    invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const old = read();
    push(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'old' });
    rejectOld(disallowedRemotely(history));
    await expect(old).rejects.toThrow('not allowed remotely');
    invoke.mockResolvedValue(['now supported']);
    await expect(read()).resolves.toEqual(['now supported']);
    await expect(read('old', contextLimit)).resolves.toEqual(['now supported']);
  });

  it.each([
    'maker:list-plugin-engines',
    contextLimit,
  ])('reads late-registered %s on the same link after splash missing-handler', async (channel) => {
    const { read, invoke } = fixture();
    invoke.mockRejectedValueOnce(missing(channel)).mockResolvedValueOnce(['ready']);
    await expect(read('old', channel)).rejects.toThrow('[NOT_FOUND]');
    await expect(read('old', channel)).resolves.toEqual(['ready']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('lets a late-starting legacy scheduler become readable without reopening unrelated history', async () => {
    const { read, invoke, push } = fixture();
    const schedule = 'maker:schedule:list';
    invoke.mockRejectedValueOnce(missing(history)).mockRejectedValueOnce(missing(schedule)).mockResolvedValueOnce(['run']);
    await expect(read()).rejects.toThrow('[NOT_FOUND]');
    await expect(read('old', schedule)).rejects.toThrow('[NOT_FOUND]');
    push(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: 'old', channel: 'maker:schedule:event', payload: { type: 'ready' } });
    await expect(read()).rejects.toThrow('[NOT_FOUND]');
    await expect(read('old', schedule)).resolves.toEqual(['run']);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['maker:schedule:list', missing('maker:schedule:list')],
    ['maker:schedule:list-sidebar-index-runs', missing('maker:schedule:list-sidebar-index-runs')],
    [contextLimit, disallowedRemotely(contextLimit)],
    [modelGroups, disallowedRemotely(modelGroups)],
  ])('retries %s on an upgraded peer even when initial presence arrived before the first probe', async (channel, failure) => {
    const { read, invoke, push } = fixture();
    const presence = (appVersion: string) => push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old', online: true, remoteControlEnabled: true, appVersion,
    });
    presence('1');
    invoke.mockRejectedValueOnce(failure).mockResolvedValueOnce(['run']);
    await expect(read('old', channel)).rejects.toThrow();
    await expect(read('old', channel)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
    presence('2');
    await expect(read('old', channel)).resolves.toEqual(['run']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('invalidates a miss when the peer first reports its version after the read', async () => {
    const { read, invoke, push } = fixture();
    invoke.mockRejectedValueOnce(disallowedRemotely(modelGroups)).mockResolvedValueOnce(['available']);
    await expect(read('old', modelGroups)).rejects.toThrow('not allowed remotely');
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'old', online: true, appVersion: '2' });
    await expect(read('old', modelGroups)).resolves.toEqual(['available']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('rechecks after changed capabilities, but not an identical handshake or routine presence', async () => {
    const { bridge, invoke, read, push } = fixture();
    let capabilities: string[] = [];
    invoke.mockImplementation(async (method: string) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) return { appVersion: '1', allowlistHash: 'a', capabilities };
      if (!capabilities.length) throw disallowedRemotely(modelGroups);
      return ['available'];
    });
    await bridge.openLink('old');
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'old', online: true, remoteControlEnabled: true, appVersion: '1', busy: true });
    await bridge.openLink('old');
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE)).toHaveLength(1);
    capabilities = ['new'];
    await bridge.openLink('old');
    await expect(read('old', modelGroups)).resolves.toEqual(['available']);
  });

  it('does not let a stale openLink handshake overwrite knownVersions after peer reset or upgrade', async () => {
    const { bridge, invoke, read, push } = fixture();
    let resolveStaleHandshake!: (accepted: { appVersion: string; allowlistHash: string; capabilities: string[] }) => void;
    invoke
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveStaleHandshake = resolve;
          }),
      )
      .mockRejectedValueOnce(disallowedRemotely(modelGroups))
      .mockResolvedValueOnce(['upgraded']);

    const staleOpen = bridge.openLink('old');
    push(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: 'old' });
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old',
      online: true,
      remoteControlEnabled: true,
      appVersion: '2',
    });
    resolveStaleHandshake({ appVersion: '1', allowlistHash: 'old-hash', capabilities: [] });
    await staleOpen;

    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old',
      online: true,
      remoteControlEnabled: true,
      appVersion: '2',
    });
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE)).toHaveLength(1);

    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old',
      online: true,
      remoteControlEnabled: true,
      appVersion: '3',
    });
    await expect(read('old', modelGroups)).resolves.toEqual(['upgraded']);
  });

  it('single-flights concurrent initial probes for an unconfirmed optional read, sharing miss without caching success payloads', async () => {
    const { bridge, invoke, push } = fixture();
    const invokeCalls = () => invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE);

    push(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'cloud-host' });
    let rejectProbe!: (err: Error) => void;
    invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectProbe = reject; }));
    const burst = Array.from({ length: 6 }, (_, i) => bridge.invoke('cloud-host', history, [{ page: i }]));
    expect(invokeCalls()).toHaveLength(1);
    rejectProbe(disallowedRemotely(history));
    const settledBurst = await Promise.allSettled(burst);
    expect(settledBurst).toHaveLength(6);
    for (const entry of settledBurst) {
      expect(entry.status).toBe('rejected');
      if (entry.status === 'rejected') {
        expect(String(entry.reason)).toContain(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${history}' not allowed remotely`);
      }
    }
    expect(invokeCalls()).toHaveLength(1);

    let resolveFirst!: (value: unknown) => void;
    let resolveThird!: (value: unknown) => void;
    let resolveFourth!: (value: unknown) => void;
    invoke.mockImplementation((_method: string, payload: { args: Array<{ id: string }> }) => {
      const id = payload.args[0]?.id;
      if (id === 'first') return new Promise((resolve) => { resolveFirst = resolve; });
      if (id === 'third') return new Promise((resolve) => { resolveThird = resolve; });
      if (id === 'fourth') return new Promise((resolve) => { resolveFourth = resolve; });
      return Promise.resolve({ ok: true, id });
    });

    const p1 = bridge.invoke('modern', history, [{ id: 'first' }]);
    const p2 = bridge.invoke('modern', history, [{ id: 'second' }]);
    expect(invokeCalls()).toHaveLength(2);
    resolveFirst({ ok: true, id: 'first' });
    await expect(p1).resolves.toEqual({ ok: true, id: 'first' });
    await expect(p2).resolves.toEqual({ ok: true, id: 'second' });
    expect(invokeCalls()).toHaveLength(3);

    const p3 = bridge.invoke('modern', history, [{ id: 'third' }]);
    const p4 = bridge.invoke('modern', history, [{ id: 'fourth' }]);
    expect(invokeCalls()).toHaveLength(5);
    resolveFourth({ ok: true, id: 'fourth' });
    resolveThird({ ok: true, id: 'third' });
    await expect(p3).resolves.toEqual({ ok: true, id: 'third' });
    await expect(p4).resolves.toEqual({ ok: true, id: 'fourth' });

    let resolveNonOpt1!: (value: unknown) => void;
    let resolveNonOpt2!: (value: unknown) => void;
    invoke
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNonOpt1 = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNonOpt2 = resolve; }));
    const n1 = bridge.invoke('non-opt-peer', 'local-db:sessions:list', []);
    const n2 = bridge.invoke('non-opt-peer', 'local-db:sessions:list', []);
    expect(invokeCalls()).toHaveLength(7);
    resolveNonOpt1(['a']);
    resolveNonOpt2(['b']);
    await expect(Promise.all([n1, n2])).resolves.toEqual([['a'], ['b']]);
  });

  it('does not negative-cache transient leader errors and keeps remaining followers single-flight gated', async () => {
    const { bridge, invoke } = fixture();
    const transient = new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
    let rejectFirst!: (err: Error) => void;
    let rejectSecond!: (err: Error) => void;
    invoke
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSecond = reject; }));

    const p1 = bridge.invoke('flaky', history, ['a']);
    const p2 = bridge.invoke('flaky', history, ['b']);
    const p3 = bridge.invoke('flaky', history, ['c']);
    expect(invoke).toHaveBeenCalledTimes(1);

    rejectFirst(transient);
    await expect(p1).rejects.toBe(transient);
    expect(invoke).toHaveBeenCalledTimes(2);

    rejectSecond(disallowedRemotely(history));
    await expect(p2).rejects.toThrow('not allowed remotely');
    await expect(p3).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('cancels queued waiters on closeLink even across PEER_LINK_REOPENED and >256 peer evictions, while allowing post-close reads', async () => {
    const { bridge, invoke, push } = fixture();
    const invokeCallsFor = (deviceId: string) =>
      invoke.mock.calls.filter(
        ([method, payload]) => method === DEVICE_LINK_INVOKE.INVOKE && (payload as { deviceId?: string })?.deviceId === deviceId,
      );

    let resolveLeader!: (value: unknown) => void;
    invoke.mockImplementation((method: string, payload: { deviceId: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) return Promise.resolve({ ok: true });
      if (payload.deviceId === 'target' && payload.args?.[0] === 'leader') {
        return new Promise((resolve) => { resolveLeader = resolve; });
      }
      return Promise.resolve({ ok: true, deviceId: payload.deviceId, args: payload.args });
    });

    const leader = bridge.invoke('target', history, ['leader']);
    const waiter = bridge.invoke('target', history, ['waiter']);
    expect(invokeCallsFor('target')).toHaveLength(1);

    push(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'target' });
    const closeTarget = bridge.closeLink('target');

    const churnPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 260; i++) {
      const other = `churn-${i}`;
      push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: other, online: true, remoteControlEnabled: true, appVersion: '1' });
      churnPromises.push(bridge.invoke(other, history, [i]));
    }
    await closeTarget;
    await Promise.all(churnPromises);

    await expect(waiter).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeCallsFor('target')).toHaveLength(1);

    resolveLeader({ ok: true, stale: true });
    await expect(leader).resolves.toEqual({ ok: true, stale: true });
    expect(invokeCallsFor('target')).toHaveLength(1);

    let resolveLeader2!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveLeader2 = resolve; }));
    const leader2 = bridge.invoke('target-micro', history, ['leader2']);
    const waiter2 = bridge.invoke('target-micro', history, ['waiter2']);
    expect(invokeCallsFor('target-micro')).toHaveLength(1);
    resolveLeader2({ ok: true });
    const closePromise = bridge.closeLink('target-micro');
    for (let i = 0; i < 260; i++) {
      push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: `churn2-${i}`, online: true, remoteControlEnabled: true, appVersion: '1' });
    }
    await closePromise;
    await expect(leader2).resolves.toEqual({ ok: true });
    await expect(waiter2).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeCallsFor('target-micro')).toHaveLength(1);

    await expect(bridge.invoke('target', history, ['fresh-after-close'])).resolves.toEqual({
      ok: true,
      deviceId: 'target',
      args: ['fresh-after-close'],
    });
    expect(invokeCallsFor('target')).toHaveLength(2);
  });

  it('delivers leader miss to all followers and supports immediate closeLink cancellation across 257 concurrent peers', async () => {
    const { bridge, invoke } = fixture();
    const invokeCalls = () => invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE);
    const rejectors = new Map<string, (err: Error) => void>();

    invoke.mockImplementation((method: string, payload: { deviceId: string }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) return Promise.resolve({ ok: true });
      return new Promise((_resolve, reject) => {
        rejectors.set(payload.deviceId, reject);
      });
    });

    const leaders: Array<Promise<unknown>> = [];
    const followers: Array<Promise<unknown>> = [];
    for (let i = 0; i < 257; i++) {
      const id = `peer-${i}`;
      leaders.push(bridge.invoke(id, history, ['leader']));
      followers.push(bridge.invoke(id, history, ['follower']));
    }
    expect(invokeCalls()).toHaveLength(257);

    await bridge.closeLink('peer-0');
    await expect(followers[0]).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeCalls()).toHaveLength(257);

    for (let i = 0; i < 257; i++) {
      rejectors.get(`peer-${i}`)!(disallowedRemotely(history));
    }
    const leaderResults = await Promise.allSettled(leaders);
    const followerResults = await Promise.allSettled(followers.slice(1));
    expect(leaderResults.every((r) => r.status === 'rejected')).toBe(true);
    expect(followerResults.every((r) => r.status === 'rejected' && String(r.reason).includes('not allowed remotely'))).toBe(true);
    expect(invokeCalls()).toHaveLength(257);

    invoke.mockClear();
    rejectors.clear();
    const all514: Array<Promise<unknown>> = [];
    for (let i = 0; i < 257; i++) {
      const id = `miss-${i}`;
      all514.push(bridge.invoke(id, history, ['a']));
      all514.push(bridge.invoke(id, history, ['b']));
    }
    expect(invokeCalls()).toHaveLength(257);
    for (let i = 0; i < 257; i++) {
      rejectors.get(`miss-${i}`)!(disallowedRemotely(history));
    }
    const settled514 = await Promise.allSettled(all514);
    expect(settled514).toHaveLength(514);
    for (const r of settled514) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') expect(String(r.reason)).toContain('not allowed remotely');
    }
    expect(invokeCalls()).toHaveLength(257);
  });

  it('invalidates in-flight probes on version upgrade, capability change, and schedule ready even after 256-slot eviction', async () => {
    const { bridge, invoke, push } = fixture();
    const invokeCallsFor = (deviceId: string, channel?: string) =>
      invoke.mock.calls.filter(
        ([method, payload]) =>
          method === DEVICE_LINK_INVOKE.INVOKE &&
          (payload as { deviceId?: string })?.deviceId === deviceId &&
          (channel === undefined || (payload as { channel?: string })?.channel === channel),
      );

    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'up', online: true, remoteControlEnabled: true, appVersion: '1' });
    let rejectOldV1!: (err: Error) => void;
    invoke.mockImplementation((method: string, payload: { deviceId: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) {
        return Promise.resolve({ appVersion: '1', allowlistHash: 'h2', capabilities: ['new-cap'] });
      }
      if (payload.deviceId === 'up' && payload.args?.[0] === 'v1') {
        return new Promise((_resolve, reject) => { rejectOldV1 = reject; });
      }
      return Promise.resolve(['ok']);
    });

    const upLeader = bridge.invoke('up', modelGroups, ['v1']);
    const upFollower = bridge.invoke('up', modelGroups, ['v2']);
    for (let i = 0; i < 260; i++) {
      await bridge.invoke(`evict-a-${i}`, history, [i]);
    }
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'up', online: true, remoteControlEnabled: true, appVersion: '1', busy: true });
    expect(invokeCallsFor('up', modelGroups)).toHaveLength(1);

    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'up', online: true, remoteControlEnabled: true, appVersion: '2' });
    await expect(upFollower).resolves.toEqual(['ok']);
    rejectOldV1(disallowedRemotely(modelGroups));
    await expect(upLeader).rejects.toThrow('not allowed remotely');
    await expect(bridge.invoke('up', modelGroups, ['after-v2'])).resolves.toEqual(['ok']);

    invoke.mockReset();
    let openCapabilities: string[] = [];
    let rejectOldCap!: (err: Error) => void;
    invoke.mockImplementation((method: string, payload: { deviceId: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) {
        return Promise.resolve({ appVersion: '1', allowlistHash: 'h1', capabilities: openCapabilities });
      }
      if (payload.deviceId === 'cap-peer' && payload.args?.[0] === 'before-cap') {
        return new Promise((_resolve, reject) => { rejectOldCap = reject; });
      }
      return Promise.resolve(['cap-ok']);
    });

    await bridge.openLink('cap-peer');
    const capLeader = bridge.invoke('cap-peer', modelGroups, ['before-cap']);
    const capFollower = bridge.invoke('cap-peer', modelGroups, ['after-cap']);
    await bridge.openLink('cap-peer');
    expect(invokeCallsFor('cap-peer', modelGroups)).toHaveLength(1);
    openCapabilities = ['model-groups-v1'];
    await bridge.openLink('cap-peer');
    await expect(capFollower).resolves.toEqual(['cap-ok']);
    rejectOldCap(disallowedRemotely(modelGroups));
    await expect(capLeader).rejects.toThrow('not allowed remotely');
    await expect(bridge.invoke('cap-peer', modelGroups, ['post-cap'])).resolves.toEqual(['cap-ok']);

    invoke.mockReset();
    let rejectSchedOld!: (err: Error) => void;
    let rejectHistOld!: (err: Error) => void;
    invoke.mockImplementation((_method: string, payload: { deviceId: string; channel: string; args?: unknown[] }) => {
      if (payload.deviceId === 'sched-peer' && payload.channel === 'maker:schedule:list' && payload.args?.[0] === 's1') {
        return new Promise((_resolve, reject) => { rejectSchedOld = reject; });
      }
      if (payload.deviceId === 'sched-peer' && payload.channel === history && payload.args?.[0] === 'h1') {
        return new Promise((_resolve, reject) => { rejectHistOld = reject; });
      }
      return Promise.resolve(['ready-run']);
    });

    const sched1 = bridge.invoke('sched-peer', 'maker:schedule:list', ['s1']);
    const sched2 = bridge.invoke('sched-peer', 'maker:schedule:list', ['s2']);
    const hist1 = bridge.invoke('sched-peer', history, ['h1']);
    const hist2 = bridge.invoke('sched-peer', history, ['h2']);
    for (let i = 0; i < 260; i++) {
      await bridge.invoke(`evict-b-${i}`, modelGroups, [i]);
    }
    push(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'sched-peer',
      channel: 'maker:schedule:event',
      payload: { type: 'ready' },
    });
    await expect(sched2).resolves.toEqual(['ready-run']);
    rejectSchedOld(missing('maker:schedule:list'));
    await expect(sched1).rejects.toThrow('[NOT_FOUND]');
    rejectHistOld(disallowedRemotely(history));
    await expect(hist1).rejects.toThrow('not allowed remotely');
    await expect(hist2).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invokeCallsFor('sched-peer', history)).toHaveLength(1);
  });

  it.each([
    ['auth:state-change', (push: (event: string, payload?: unknown) => void) => push('auth:state-change', {})],
    ['auth:session-expired', (push: (event: string, payload?: unknown) => void) => push('auth:session-expired', {})],
    ['OWNERSHIP_CHANGED', (push: (event: string, payload?: unknown) => void) => push(DEVICE_LINK_PUSH.OWNERSHIP_CHANGED, { standby: true })],
    ['ACCESS_REVOKED', (push: (event: string, payload?: unknown) => void) => push(DEVICE_LINK_PUSH.ACCESS_REVOKED, { deviceId: 'peer-sec' })],
  ])('cancels queued waiters across %s boundary without leaking stale reads into the next session', async (_label, triggerBoundary) => {
    const { bridge, invoke, push } = fixture();
    let resolveLeader!: (value: unknown) => void;
    invoke.mockImplementation((_method: string, payload: { args?: unknown[] }) => {
      if (payload.args?.[0] === 'stale-leader') {
        return new Promise((resolve) => { resolveLeader = resolve; });
      }
      return Promise.resolve({ ok: true, arg: payload.args?.[0] });
    });

    const leader = bridge.invoke('peer-sec', history, ['stale-leader']);
    const queued = bridge.invoke('peer-sec', history, ['stale-queued']);
    expect(invoke).toHaveBeenCalledTimes(1);

    triggerBoundary(push);
    await expect(queued).rejects.toThrow(/\[DEVICE_LINK_(?:NOT_CONNECTED|ACCESS_REVOKED)\]/);
    expect(invoke).toHaveBeenCalledTimes(1);

    await expect(bridge.invoke('peer-sec', history, ['fresh-next-session'])).resolves.toEqual({
      ok: true,
      arg: 'fresh-next-session',
    });
    expect(invoke).toHaveBeenCalledTimes(2);

    resolveLeader({ ok: true, arg: 'stale-leader' });
    await expect(leader).resolves.toEqual({ ok: true, arg: 'stale-leader' });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('refreshes LRU recency on reads and covers all optional read channels under concurrent initial probes', async () => {
    const { bridge, invoke } = fixture();
    const allOptionalChannels = [
      'maker:remote-resources:list',
      'local-db:history:query',
      'maker:schedule:list-sidebar-index-runs',
      'maker:schedule:list',
      'maker:git-safety:get',
      'model-groups:get',
      'maker:model-context-limit:get',
      'git-context:get-for-session',
      'git-context:pr-refs:list',
      'git-context:pr-status',
      'git-context:mr-status',
      'maker:session-background-activity',
      'maker:session-background-tasks:list',
      'sidebar-settings:get-project-aliases',
    ];
    for (const channel of allOptionalChannels) {
      let rejectProbe!: (err: Error) => void;
      invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectProbe = reject; }));
      const p1 = bridge.invoke('old-all', channel, [1]);
      const p2 = bridge.invoke('old-all', channel, [2]);
      const p3 = bridge.invoke('old-all', channel, [3]);
      rejectProbe(disallowedRemotely(channel));
      const settled = await Promise.allSettled([p1, p2, p3]);
      expect(settled.every((r) => r.status === 'rejected' && String(r.reason).includes('not allowed remotely'))).toBe(true);
    }
    expect(invoke).toHaveBeenCalledTimes(allOptionalChannels.length);

    invoke.mockReset();
    invoke.mockImplementation(async (_method: string, payload: { channel: string }) => {
      throw disallowedRemotely(payload.channel);
    });
    for (let i = 0; i < 256; i++) {
      await expect(bridge.invoke(`lru-${i}`, history, [])).rejects.toThrow('not allowed remotely');
    }
    expect(invoke).toHaveBeenCalledTimes(256);
    await expect(bridge.invoke('lru-0', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(256);
    await expect(bridge.invoke('lru-256', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(257);
    await expect(bridge.invoke('lru-0', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(257);
    await expect(bridge.invoke('lru-1', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(258);
  });

  it('cancels queued reads in another window via PEER_LINK_CLOSED while preserving same-window post-close reads across local echo', async () => {
    const windowAEvents = new EventEmitter();
    const windowBEvents = new EventEmitter();
    const epochs = new Map<string, number>();
    const sentEpochs: number[] = [];
    let rejectWindowBLeader!: (err: Error) => void;
    let resolveWindowAPostClose!: (value: unknown) => void;

    const broadcast = (event: string, payload: unknown) => {
      windowAEvents.emit(event, {}, payload);
      windowBEvents.emit(event, {}, payload);
    };

    const makeInvoke = (win: 'A' | 'B') =>
      vi.fn(async (method: string, payload: { deviceId: string; closeToken?: string; args?: unknown[] }) => {
        if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
          const next = (epochs.get(payload.deviceId) ?? 0) + 1;
          epochs.set(payload.deviceId, next);
          broadcast(
            DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
            { deviceId: payload.deviceId, closeEpoch: next, closeToken: payload.closeToken },
          );
          rejectWindowBLeader?.(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting to reconnect'));
          return { ok: true, closeEpoch: next };
        }
        const epoch = epochs.get(payload.deviceId) ?? 0;
        sentEpochs.push(epoch);
        if (win === 'B' && payload.args?.[0] === 'b-leader') {
          return new Promise((_resolve, reject) => { rejectWindowBLeader = reject; });
        }
        if (win === 'A' && payload.args?.[0] === 'a-post-close-1') {
          return new Promise((resolve) => { resolveWindowAPostClose = resolve; });
        }
        return { ok: true, win, epoch, arg: payload.args?.[0] };
      });

    const invokeA = makeInvoke('A');
    const invokeB = makeInvoke('B');
    const bridgeA = createRemoteReadBridge({ invoke: invokeA, on: windowAEvents.on.bind(windowAEvents) });
    const bridgeB = createRemoteReadBridge({ invoke: invokeB, on: windowBEvents.on.bind(windowBEvents) });

    const bLeader = bridgeB.invoke('peer-x', history, ['b-leader']);
    const bFollower = bridgeB.invoke('peer-x', history, ['b-follower']);
    expect(sentEpochs).toEqual([0]);

    const deferredClose = Promise.withResolvers<void>();
    invokeA.mockImplementationOnce(async (_method: string, payload: { deviceId: string; closeToken?: string }) => {
      await deferredClose.promise;
      const next = (epochs.get(payload.deviceId) ?? 0) + 1;
      epochs.set(payload.deviceId, next);
      broadcast(
        DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
        { deviceId: payload.deviceId, closeEpoch: next, closeToken: payload.closeToken },
      );
      rejectWindowBLeader?.(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting to reconnect'));
      return { ok: true, closeEpoch: next };
    });

    const closeA = bridgeA.closeLink('peer-x');
    const aPost1 = bridgeA.invoke('peer-x', history, ['a-post-close-1']);
    const aPost2 = bridgeA.invoke('peer-x', history, ['a-post-close-2']);
    deferredClose.resolve();
    await closeA;

    await expect(bLeader).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    await expect(bFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeB).toHaveBeenCalledTimes(1);

    resolveWindowAPostClose({ ok: true, win: 'A', arg: 'a-post-close-1' });
    await expect(aPost1).resolves.toEqual({ ok: true, win: 'A', arg: 'a-post-close-1' });
    await expect(aPost2).resolves.toEqual({ ok: true, win: 'A', epoch: 1, arg: 'a-post-close-2' });

    let rejectMainCloseLeader!: (err: Error) => void;
    invokeB.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectMainCloseLeader = reject; }));
    const b2Leader = bridgeB.invoke('peer-y', history, ['leader']);
    const b2Follower = bridgeB.invoke('peer-y', history, ['follower']);
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'peer-y', closeEpoch: 1 });
    await expect(b2Follower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    rejectMainCloseLeader(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed'));
    await expect(b2Leader).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeB).toHaveBeenCalledTimes(2);
  });

  it('ignores an older foreign PEER_LINK_CLOSED arriving before a local closeLink echo and normalizes padded deviceIds', async () => {
    const events = new EventEmitter();
    let resolveNewLeader!: (value: unknown) => void;
    const deferredClose = Promise.withResolvers<void>();
    let capturedCloseToken: string | undefined;

    const invoke = vi.fn(async (method: string, payload: { deviceId: string; closeToken?: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
        capturedCloseToken = payload.closeToken;
        await deferredClose.promise;
        events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-fifo', closeEpoch: 1, closeToken: 'foreign-b:c:1' });
        events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-fifo', closeEpoch: 2, closeToken: capturedCloseToken });
        return { ok: true, closeEpoch: 2 };
      }
      if (payload.args?.[0] === 'new-leader') {
        return new Promise((resolve) => { resolveNewLeader = resolve; });
      }
      return { ok: true, arg: payload.args?.[0] };
    });

    const bridge = createRemoteReadBridge({ invoke, on: events.on.bind(events) });

    const closePromise = bridge.closeLink('peer-fifo');
    const newLeader = bridge.invoke('peer-fifo', history, ['new-leader']);
    const newFollower = bridge.invoke('peer-fifo', history, ['new-follower']);
    deferredClose.resolve();
    await closePromise;

    resolveNewLeader({ ok: true, arg: 'new-leader' });
    await expect(newLeader).resolves.toEqual({ ok: true, arg: 'new-leader' });
    await expect(newFollower).resolves.toEqual({ ok: true, arg: 'new-follower' });

    let resolveThirdLeader!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveThirdLeader = resolve; }));
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_RESET, {}, { deviceId: 'peer-fifo' });
    const thirdLeader = bridge.invoke('peer-fifo', history, ['third-leader']);
    const thirdFollower = bridge.invoke('peer-fifo', history, ['third-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-fifo', closeEpoch: 3, closeToken: 'foreign-b:c:2' });
    await expect(thirdFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveThirdLeader({ ok: true });
    await expect(thirdLeader).resolves.toEqual({ ok: true });

    let resolveOldP!: (value: unknown) => void;
    invoke
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldP = resolve; }))
      .mockImplementationOnce(async (_method: string, payload: { closeToken?: string }) => {
        events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'p', closeEpoch: 1, closeToken: payload.closeToken });
        return { ok: true, closeEpoch: 1 };
      })
      .mockResolvedValueOnce({ ok: true, arg: 'fresh-p' });

    const oldP = bridge.invoke('p', history, ['old-p']);
    await bridge.closeLink(' p ');
    await expect(bridge.invoke('p', history, ['fresh-p'])).resolves.toEqual({ ok: true, arg: 'fresh-p' });
    resolveOldP({ ok: true, arg: 'old-p' });
    await expect(oldP).resolves.toEqual({ ok: true, arg: 'old-p' });

    let resolveOldQ!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveOldQ = resolve; }));
    const qLeader = bridge.invoke(' q ', history, ['q-leader']);
    const qFollower = bridge.invoke(' q ', history, ['q-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'q', closeEpoch: 1 });
    await expect(qFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveOldQ({ ok: true, arg: 'q-leader' });
    await expect(qLeader).resolves.toEqual({ ok: true, arg: 'q-leader' });
  });

  it('ignores stale foreign and own PEER_LINK_CLOSED arriving after closeLink resolves without swallowing newer closes', async () => {
    const events = new EventEmitter();
    let capturedCloseToken: string | undefined;
    let resolvePostCloseLeader!: (value: unknown) => void;
    let resolveAfterEchoLeader!: (value: unknown) => void;
    let resolveAfterRejectLeader!: (value: unknown) => void;
    let failNextClose = false;

    const invoke = vi.fn(async (method: string, payload: { deviceId: string; closeToken?: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
        capturedCloseToken = payload.closeToken;
        if (failNextClose) {
          failNextClose = false;
          throw new Error('[PERMISSION_DENIED] closeLink rejected');
        }
        return { ok: true, closeEpoch: 2 };
      }
      if (payload.args?.[0] === 'post-close-leader') {
        return new Promise((resolve) => { resolvePostCloseLeader = resolve; });
      }
      if (payload.args?.[0] === 'after-echo-leader') {
        return new Promise((resolve) => { resolveAfterEchoLeader = resolve; });
      }
      if (payload.args?.[0] === 'after-reject-leader') {
        return new Promise((resolve) => { resolveAfterRejectLeader = resolve; });
      }
      return { ok: true, arg: payload.args?.[0] };
    });

    const bridge = createRemoteReadBridge({ invoke, on: events.on.bind(events) });

    await bridge.closeLink('peer-late-echo');
    expect(capturedCloseToken).toBeTruthy();

    const postLeader = bridge.invoke('peer-late-echo', history, ['post-close-leader']);
    const postFollower = bridge.invoke('peer-late-echo', history, ['post-close-follower']);

    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 1 });
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 2, closeToken: capturedCloseToken });
    resolvePostCloseLeader({ ok: true, arg: 'post-close-leader' });
    await expect(postLeader).resolves.toEqual({ ok: true, arg: 'post-close-leader' });
    await expect(postFollower).resolves.toEqual({ ok: true, arg: 'post-close-follower' });

    events.emit(DEVICE_LINK_PUSH.PEER_LINK_RESET, {}, { deviceId: 'peer-late-echo' });
    const afterLeader = bridge.invoke('peer-late-echo', history, ['after-echo-leader']);
    const afterFollower = bridge.invoke('peer-late-echo', history, ['after-echo-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 3 });
    await expect(afterFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveAfterEchoLeader({ ok: true, arg: 'after-echo-leader' });
    await expect(afterLeader).resolves.toEqual({ ok: true, arg: 'after-echo-leader' });

    await bridge.closeLink('peer-foreign-while-unmatched');
    let resolveForeignRaceLeader!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveForeignRaceLeader = resolve; }));
    const foreignRaceLeader = bridge.invoke('peer-foreign-while-unmatched', history, ['foreign-race-leader']);
    const foreignRaceFollower = bridge.invoke('peer-foreign-while-unmatched', history, ['foreign-race-follower']);
    events.emit(
      DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
      {},
      { deviceId: 'peer-foreign-while-unmatched', closeEpoch: 3, closeToken: 'other-window:c:1' },
    );
    await expect(foreignRaceFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveForeignRaceLeader({ ok: true, arg: 'foreign-race-leader' });
    await expect(foreignRaceLeader).resolves.toEqual({ ok: true, arg: 'foreign-race-leader' });

    failNextClose = true;
    await expect(bridge.closeLink('peer-late-echo')).rejects.toThrow('[PERMISSION_DENIED]');
    const rejectedCloseToken = capturedCloseToken;
    const afterRejectLeader = bridge.invoke('peer-late-echo', history, ['after-reject-leader']);
    const afterRejectFollower = bridge.invoke('peer-late-echo', history, ['after-reject-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 4, closeToken: rejectedCloseToken });
    await expect(afterRejectFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveAfterRejectLeader({ ok: true, arg: 'after-reject-leader' });
    await expect(afterRejectLeader).resolves.toEqual({ ok: true, arg: 'after-reject-leader' });
  });

  it.each(['succeeded', 'rejected'] as const)(
    'applies a newer foreign close already received when the local close %s',
    async (result) => {
      const { bridge, invoke, read, push } = fixture();
      const closeReply = Promise.withResolvers<{ ok: true; closeEpoch: number }>();
      const readReply = Promise.withResolvers<string>();
      invoke.mockReturnValueOnce(closeReply.promise).mockReturnValueOnce(readReply.promise);

      const localClose = bridge.closeLink('old');
      const leader = read();
      const follower = read();
      const cancelled = expect(follower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
      push(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'old', closeEpoch: 2 });

      if (result === 'succeeded') {
        closeReply.resolve({ ok: true, closeEpoch: 1 });
        await expect(localClose).resolves.toEqual({ ok: true });
      } else {
        closeReply.reject(new Error('[PERMISSION_DENIED] closeLink rejected'));
        await expect(localClose).rejects.toThrow('[PERMISSION_DENIED]');
      }
      await cancelled;
      readReply.resolve('leader');
      await expect(leader).resolves.toBe('leader');
      expect(invoke).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the higher local close epoch when two close replies settle out of order', async () => {
    const { bridge, invoke, read, push } = fixture();
    const first = Promise.withResolvers<{ ok: true; closeEpoch: number }>();
    const second = Promise.withResolvers<{ ok: true; closeEpoch: number }>();
    const readReply = Promise.withResolvers<string>();
    invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(readReply.promise).mockResolvedValueOnce('follower');

    const firstClose = bridge.closeLink('old');
    const secondClose = bridge.closeLink('old');
    second.resolve({ ok: true, closeEpoch: 3 });
    await secondClose;
    const leader = read();
    const follower = read();
    push(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'old', closeEpoch: 2 });
    first.resolve({ ok: true, closeEpoch: 1 });
    await firstClose;

    readReply.resolve('leader');
    await expect(leader).resolves.toBe('leader');
    await expect(follower).resolves.toBe('follower');
  });
});

describe('periodic project and task reads against peers without those channels', () => {
  const aliases = 'sidebar-settings:get-project-aliases';
  const batch = 'local-db:sessions:get-many';
  const presence = (push: (event: string, payload: unknown) => void, appVersion: string) =>
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'old', online: true, remoteControlEnabled: true, appVersion });
  const sendsOf = (invoke: ReturnType<typeof vi.fn>, channel: string, shape?: (args: unknown[]) => boolean) =>
    invoke.mock.calls.filter(([method, payload]) => method === DEVICE_LINK_INVOKE.INVOKE
      && payload.channel === channel && (!shape || shape(payload.args))).length;

  it('sends each refused read once per link generation across six one-minute rounds and resumes every round after an upgrade', async () => {
    const { bridge, invoke, push } = fixture();
    let version = 'before-project-names';
    invoke.mockImplementation(async (method: string, payload: { channel: string }) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) return { appVersion: version, allowlistHash: version, capabilities: [] };
      if (version === 'before-project-names') throw disallowedRemotely(payload.channel);
      return payload.channel === aliases ? { aliases: [], platform: 'darwin' } : [];
    });
    await bridge.openLink('old');
    for (let round = 0; round < 6; round++) {
      await expect(bridge.invoke('old', aliases, [])).rejects.toThrow(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${aliases}' not allowed remotely`);
      await expect(bridge.invoke('old', batch, [['a', 'b']])).rejects.toThrow(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${batch}' not allowed remotely`);
    }
    expect([sendsOf(invoke, aliases), sendsOf(invoke, batch)]).toEqual([1, 1]);

    version = 'with-project-names';
    presence(push, version);
    for (let round = 0; round < 3; round++) {
      await expect(bridge.invoke('old', aliases, [])).resolves.toEqual({ aliases: [], platform: 'darwin' });
      await expect(bridge.invoke('old', batch, [['a']])).resolves.toEqual([]);
    }
    expect([sendsOf(invoke, aliases), sendsOf(invoke, batch)]).toEqual([4, 4]);
  });

  it('remembers only the refused id-list form of the batch read so other request forms still reach the host', async () => {
    const { bridge, invoke } = fixture();
    invoke.mockImplementation(async (_method: string, payload: { args: unknown[] }) => {
      if (Array.isArray(payload.args[0])) throw disallowedRemotely(batch);
      return { sessions: [] };
    });
    const projection = [{ projection: 'status', ids: ['a'] }];
    for (let round = 0; round < 3; round++) {
      await expect(bridge.invoke('host', batch, [['a']])).rejects.toThrow('not allowed remotely');
      await expect(bridge.invoke('host', batch, projection)).resolves.toEqual({ sessions: [] });
    }
    expect(sendsOf(invoke, batch, (args) => Array.isArray(args[0]))).toBe(1);
    expect(sendsOf(invoke, batch, (args) => !Array.isArray(args[0]))).toBe(3);
  });

  it.each([
    [aliases, []],
    [batch, [['a']]],
  ])('keeps sending %s after transport policy, timeout or startup refusals', async (channel, args) => {
    const { bridge, invoke } = fixture();
    const refusals = [
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode',
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required',
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Transport disabled by current host policy',
      '[DEVICE_LINK_TIMEOUT] no result within 30000ms',
      `[NOT_FOUND] no local IPC handler for channel '${channel}'`,
    ];
    for (const message of refusals) {
      invoke.mockRejectedValueOnce(new Error(message));
      await expect(bridge.invoke('peer', channel, args)).rejects.toThrow(message);
    }
    invoke.mockResolvedValueOnce('ok');
    await expect(bridge.invoke('peer', channel, args)).resolves.toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(refusals.length + 1);
  });

  it.each([
    [aliases, []],
    [batch, [['a']]],
  ])('does not let a refusal from before an upgrade disable %s after the upgraded peer answered', async (channel, args) => {
    const { bridge, invoke, push } = fixture();
    const stale = Promise.withResolvers<unknown>();
    invoke.mockReturnValueOnce(stale.promise).mockResolvedValue('fresh');
    presence(push, 'old-build');
    const beforeUpgrade = bridge.invoke('old', channel, args);
    presence(push, 'new-build');
    await expect(bridge.invoke('old', channel, args)).resolves.toBe('fresh');
    stale.reject(disallowedRemotely(channel));
    await expect(beforeUpgrade).rejects.toThrow('not allowed remotely');
    await expect(bridge.invoke('old', channel, args)).resolves.toBe('fresh');
    expect(invoke).toHaveBeenCalledTimes(3);
  });
});
