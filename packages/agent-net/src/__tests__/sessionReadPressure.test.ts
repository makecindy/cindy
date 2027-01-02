import { DeviceLinkError, DL_SUBSCRIBE_CHANNEL, DL_UNSUBSCRIBE_CHANNEL, isPeerOfflineUnconfirmedError, providerShareHostPeer, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, expect, it, vi } from 'vitest';
import { EXPIRED_BEFORE_DELIVERY, SessionPeer, type SessionHandle, type SessionResult } from '../session/peer.js';
import { AgentNetSessionLinks } from '../session/sessionLinks.js';
import type { SessionLane } from '../session/lanes.js';

function setup(path: 'direct' | 'relay' | null = 'relay', rttMs: number | null = 220) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  const info = vi.fn<(message: string) => void>();
  const warn = vi.fn<(message: string) => void>();
  const calls: { channel: string; respond: (value: string) => void; timeout: () => void; expired: () => void }[] = [];
  const session: SessionHandle = {
    bufferedAmount: 0, closedReason: null, open: async () => ({}),
    accept: vi.fn(), reject: vi.fn(), close: vi.fn(), presence: vi.fn(), respond: vi.fn(),
    push: vi.fn(), dispose: vi.fn(), cancelRequest: vi.fn(),
    request: channel => new Promise<SessionResult>(resolve => calls.push({
      expired: () => resolve({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: EXPIRED_BEFORE_DELIVERY } }),
      timeout: () => resolve({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'late' } }),
      channel, respond: result => resolve({ ok: true, result: { ok: true, result } }),
    })),
  };
  const relay = vi.fn(), direct = vi.fn(), wake = vi.fn();
  let live = session;
  const links = new AgentNetSessionLinks({
    session: () => live, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => path, rttMs: () => rttMs, onRelayStall: relay, onDirectStall: direct, onSuspendWakeDetected: wake,
    log: { info, debug() {}, warn, error() {} },
  });
  return { calls, links, relay, direct, wake, session, info, warn,
    replace: () => { live = { ...session }; },
    switchToDirect: () => { path = 'direct'; },
    switchToRelay: () => { path = 'relay'; },
  };
}

afterEach(() => { vi.useRealTimers(); });

const resources = { channel: 'maker:remote-resources:list', args: [{ collectionId: 'skills', client: { protocolVersion: 1, primitives: [] } }] };
const catalog = { channel: 'maker:model-catalog:read', args: [{ op: 'locations' }] };

it.each([DL_SUBSCRIBE_CHANNEL, DL_UNSUBSCRIBE_CHANNEL])('permits only the same-account sessions topic for %s after outbound close', async channel => {
  const { links, calls } = setup();
  try {
    await links.openLink('peer', {});
    links.closeLink('peer', 'user', 'outbound');
    const invoke = (deviceId: string, topics: string[]) => links.invoke(deviceId, { channel, args: [{ topics }] });
    const listing = invoke('peer', ['sessions']);
    expect(calls.map(call => call.channel)).toEqual([channel]);
    calls[0]!.respond('done');
    await expect(listing).resolves.toEqual({ ok: true, result: 'done' });
    await expect(invoke('peer', ['sessions', 'session:detail'])).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    await expect(invoke('peer', ['session:detail'])).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    await expect(invoke('peer', [])).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    for (const scoped of [sharedTaskGuestPeer('task', 'member', 'guest'), providerShareHostPeer('share', 'host')]) {
      await links.openLink(scoped, {});
      links.closeLink(scoped, 'user', 'outbound');
      await expect(invoke(scoped, ['sessions'])).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    }
    await expect(links.invoke('peer', { channel: 'maker:worker:update', args: [] })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(calls.map(call => call.channel)).toEqual([channel]);
  } finally { links.stop(); }
});

it('shares a queued catalog read without shortening a later caller’s admission or wire budget', async () => {
  const { links, calls } = setup();
  const pending = Array.from({ length: 4 }, (_, i) => links.invoke('peer', { channel: 'git-context:pr-status', args: [i] }));
  const short = links.invoke('peer', catalog, 350).catch(error => error);
  await vi.advanceTimersByTimeAsync(20);
  const long = links.invoke('peer', catalog, 800);
  await vi.advanceTimersByTimeAsync(20);
  const joined = links.invoke('peer', catalog, 800);
  await vi.advanceTimersByTimeAsync(400);
  expect(await short).toMatchObject({ code: 'BACKPRESSURE' });
  for (const call of calls.slice()) call.respond('clear');
  await vi.advanceTimersByTimeAsync(500);
  expect(calls.filter(call => call.channel === catalog.channel)).toHaveLength(1);
  calls[4]!.respond('shared');
  await expect(Promise.all([long, joined])).resolves.toEqual(Array(2).fill({ ok: true, result: 'shared' }));
  await Promise.all(pending);
  links.stop();
});

it('shares only identical resource reads before invalidation and preserves caller guards', async () => {
  const { links, calls } = setup();
  await links.openLink('peer', {});
  const first = links.invoke('peer', resources);
  const second = links.invoke('peer', resources);
  const blocked = links.invoke('peer', resources, 1000, { preSend() { throw new Error('blocked'); } });
  await expect(blocked).rejects.toThrow('blocked');
  const other = links.invoke('peer', { ...resources, args: [{ ...resources.args[0], query: 'next' }] });
  await links.handlers('peer').onPush?.('maker:remote-resources:changed', { collectionId: 'skills' });
  const latest = links.invoke('peer', resources);
  expect(calls).toHaveLength(3);
  calls.forEach((c, i) => c.respond(String(i)));
  expect((await Promise.all([first, second, other, latest])).map(x => x.ok && x.result)).toEqual(['0', '0', '1', '2']);
  links.stop();
});

it('keeps the first write unsent when only a disconnected relay session remains', async () => {
  const { session, links, calls } = setup();
  const sent = vi.fn();
  const payload = { channel: 'maker:input:enqueue', args: ['task', { clientId: 'one' }] };
  const invoke = () => links.invoke('peer', payload, 5000, { requireConnected: true, onRequestWritten: sent });
  try {
    await links.openLink('peer', {});
    let connected = false;
    Object.assign(session, { canStartRequest: () => connected });
    const blocked = invoke();
    if (calls.length) calls[0]!.timeout();
    await expect(blocked).rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: false });
    expect(calls).toHaveLength(0);
    expect(sent).not.toHaveBeenCalled();
    connected = true;
    const pending = invoke();
    expect(calls).toHaveLength(1);
    connected = false;
    calls[0]!.timeout();
    await expect(pending).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
    expect(sent).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
  } finally { links.stop(); }
});

it.each([
  ['maker:input:stop', ['task']],
  ['maker:resolve-interaction', ['task', 'approve']],
  ['maker:input:enqueue', ['task', { clientId: 'direct' }]],
  ['maker:input:get-projection', ['task', {}]],
  ['device-link:file-peer', [{ action: 'stream-read', connection: 'c', ticket: 't', offset: 0, maxBytes: 1 }]],
])('still hands %s to the live session while its relay reconnects', async (channel, args) => {
  const { session, links, calls } = setup();
  try {
    await links.openLink('peer', {});
    Object.assign(session, { canStartRequest: () => false });
    const pending = links.invoke('peer', { channel, args }, 5000);
    expect(calls).toHaveLength(1);
    calls[0]!.respond('done');
    await expect(pending).resolves.toMatchObject({ ok: true, result: 'done' });
  } finally { links.stop(); }
});

it('reads resources again after an action settles even when the change push is late', async () => {
  const { links, calls } = setup();
  const first = links.invoke('peer', resources);
  const action = links.invoke('peer', { channel: 'maker:remote-resources:invoke', args: [{}] });
  calls[1]!.respond('done');
  await action;
  const latest = links.invoke('peer', resources);
  expect(calls).toHaveLength(3);
  calls[2]!.respond('after');
  calls[0]!.respond('before');
  expect((await Promise.all([first, latest])).map(x => x.ok && x.result)).toEqual(['before', 'after']);
  links.stop();
});

it('starts the admission window for a fresh follow-up when the previous read finishes', async () => {
  const { links, calls } = setup();
  const list = { channel: 'local-db:sessions:list', args: [] };
  const first = links.invoke('peer', list, 60_000);
  const fresh = links.invoke('peer', { ...list, args: [null, null, { fresh: true }] }, 60_000);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(calls).toHaveLength(1);
  calls[0]!.respond('before');
  await first;
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(2);
  calls[1]!.respond('after');
  await expect(fresh).resolves.toEqual({ ok: true, result: 'after' });
  links.stop();
});

it.each(['direct', 'relay'] as const)('checks stalled %s even with a measured RTT and unrelated pushes, without replaying anything', async path => {
  const { links, calls, relay, direct, session } = setup(path);
  const handlers = links.handlers('peer');
  await links.openLink('peer', {});
  const requests = [catalog, resources, { channel: 'maker:send', args: ['task'] }].map(p => links.invoke('peer', p));
  await vi.advanceTimersByTimeAsync(3000);
  await handlers.onPush?.('maker:event', { other: true });
  expect(direct).not.toHaveBeenCalled();
  expect(relay).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5500);
  expect(direct.mock.calls).toEqual(path === 'direct' ? [['peer']] : []);
  expect(relay.mock.calls).toEqual(path === 'relay' ? [['peer'], ['peer']] : []);
  expect(session.close).not.toHaveBeenCalled();
  expect(session.cancelRequest).not.toHaveBeenCalled();
  expect(calls).toHaveLength(3);
  calls.forEach(c => c.respond('done'));
  await Promise.all(requests);
  links.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores a single slow channel, different peers, writes, and reads that finish or lose their link', async () => {
  const { links, calls, relay } = setup();
  const requests = [links.invoke('peer', catalog), links.invoke('other', resources),
    links.invoke('peer', { channel: 'maker:create-session', args: [] }),
    links.invoke('peer', { channel: 'device-link:file-peer', args: [{ action: 'stream-read' }] })];
  await vi.advanceTimersByTimeAsync(5000);
  requests.push(links.invoke('peer', resources));
  await vi.advanceTimersByTimeAsync(3500);
  calls.at(-1)!.respond('ok');
  await vi.advanceTimersByTimeAsync(5000);
  requests.push(links.invoke('peer', resources));
  links.closeLink('peer', 'transport-timeout');
  await vi.advanceTimersByTimeAsync(5000);
  expect(relay).not.toHaveBeenCalled();
  calls.forEach(c => c.respond('done'));
  await Promise.all(requests);
  links.stop();
});

it('rechecks a changed route with a new observation window and ignores stale session timers', async () => {
  const { links, calls, relay, direct, replace, switchToDirect } = setup();
  const first = links.invoke('peer', catalog);
  const second = links.invoke('peer', resources);
  await vi.advanceTimersByTimeAsync(3500);
  switchToDirect();
  await vi.advanceTimersByTimeAsync(1000);
  expect(relay).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4000);
  expect(direct).toHaveBeenCalledOnce();
  const third = links.invoke('other', catalog);
  const fourth = links.invoke('other', resources);
  replace();
  await vi.advanceTimersByTimeAsync(5000);
  expect(direct).toHaveBeenCalledOnce();
  calls.forEach(c => c.respond('done'));
  await Promise.all([first, second, third, fourth]);
  links.stop();
});

it('keeps the original observation window for two slow channels despite other completed reads', async () => {
  const { links, calls, relay } = setup();
  const slow = [catalog, resources].map(p => links.invoke('peer', p, 30_000));
  for (let i = 0; i < 9; i++) {
    await vi.advanceTimersByTimeAsync(1000);
    const fast = links.invoke('peer', { channel: 'git-context:pr-status', args: [i] });
    calls.at(-1)!.respond('fast');
    await fast;
  }
  expect(relay.mock.calls).toEqual([['peer'], ['peer']]);
  calls.slice(0, 2).forEach(c => c.respond('done'));
  await Promise.all(slow);
  links.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([0, 500, 5000])('checks the fallback relay after a %i ms route switch without replaying reads', async delay => {
  const { links, calls, direct, relay, switchToRelay } = setup('direct');
  direct.mockImplementation(() => {
    if (delay) setTimeout(switchToRelay, delay);
    else switchToRelay();
  });
  const slow = [catalog, resources].map(p => links.invoke('peer', p, 30_000));
  await vi.advanceTimersByTimeAsync(24000);
  expect(direct).toHaveBeenCalledOnce();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(calls).toHaveLength(2);
  calls.forEach(c => c.respond('done'));
  await Promise.all(slow);
  links.stop();
});

it('retains the overlap of the remaining slow reads as earlier requests finish', async () => {
  const { links, calls, relay } = setup();
  const slow = links.invoke('peer', catalog);
  const quick = links.invoke('peer', { channel: 'git-context:pr-status', args: [] });
  await vi.advanceTimersByTimeAsync(500);
  const other = links.invoke('peer', resources);
  await vi.advanceTimersByTimeAsync(3000);
  calls[1]!.respond('quick');
  await quick;
  await vi.advanceTimersByTimeAsync(999);
  expect(relay).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(relay).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(4000);
  expect(relay).toHaveBeenCalledTimes(2);
  calls.forEach(c => c.respond('done'));
  await Promise.all([slow, other]);
  links.stop();
});

it.each(['relay', null] as const)('observes a late direct route after %s without repeating probes', async path => {
  const { links, calls, direct, relay, switchToDirect } = setup(path);
  const slow = [catalog, resources].map(p => links.invoke('peer', p, 30_000));
  await vi.advanceTimersByTimeAsync(9500);
  switchToDirect();
  await vi.advanceTimersByTimeAsync(3500);
  expect(direct).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(12000);
  expect(direct).toHaveBeenCalledOnce();
  expect(relay).toHaveBeenCalledTimes(path ? 2 : 0);
  expect(calls).toHaveLength(2);
  calls.forEach(c => c.respond('done'));
  await Promise.all(slow);
  links.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['direct', 'route', 'session', 'closed', 'progress', 'scoped', 'late timer', 'short budget'] as const)(
  'does not report a stale or ineligible control handshake (%s)', async change => {
    const { links, session, relay, direct, switchToDirect, replace, calls } = setup(change === 'direct' ? 'direct' : 'relay');
    const peer = change === 'scoped' ? providerShareHostPeer('share', 'host') : 'peer';
    let accept!: () => void;
    session.open = () => new Promise(resolve => { accept = () => resolve({}); });
    const opened = links.openLink(peer, {}, change === 'short budget' ? 4000 : 30_000).catch(error => error);
    try {
      if (change === 'route') switchToDirect();
      if (change === 'session') replace();
      if (change === 'closed') links.closeLink(peer, 'user');
      if (change === 'progress') {
        await vi.advanceTimersByTimeAsync(50);
        const request = links.invoke(peer, resources);
        calls[0]!.respond('ok');
        await request;
      }
      if (change === 'late timer') vi.spyOn(performance, 'now').mockReturnValue(15_000);
      await vi.advanceTimersByTimeAsync(4500);
      expect(relay).not.toHaveBeenCalled();
      expect(direct).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      accept();
      await opened;
      links.stop();
    }
  },
);

it.each([[15_700, 360], [19_300, 630]])('recovers a fresh probe after a delayed %i ms handshake reply', async (handshake, response) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let down!: (lane: SessionLane, bytes: Uint8Array) => void;
  let up!: typeof down;
  let delay = handshake;
  const run = vi.fn();
  const caller = new SessionPeer({
    role: 'call', laneFor: () => 'normal',
    wire: { onData: fn => { down = fn; }, write: (lane, bytes) => up(lane, bytes), bufferedAmount: 0 },
  });
  const host: SessionPeer = new SessionPeer({
    role: 'serve', laneFor: () => 'normal',
    wire: { onData: fn => { up = fn; }, bufferedAmount: 0,
      write: (lane, bytes) => { setTimeout(() => down(lane, bytes), delay); } },
    onOpen: id => host.accept(id, {}),
    onRequest: ({ id, channel }) => {
      run(channel);
      host.respond(id, { ok: true, result: { ok: true, result: 'live' } });
    },
  });
  const links = new AgentNetSessionLinks({
    session: () => caller, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  try {
    const open = links.openLink('peer', {}, 35_000);
    await vi.advanceTimersByTimeAsync(handshake);
    await open;
    delay = response;
    const read = links.invoke('peer', { channel: 'local-db:sessions:list', args: [1, 'all', { includePinned: false }] }, 12_000);
    await vi.advanceTimersByTimeAsync(response - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(response + 1);
    await expect(read).resolves.toEqual({ ok: true, result: 'live' });
    expect(run).toHaveBeenCalledExactlyOnceWith('local-db:sessions:list');
  } finally {
    links.stop();
    caller.dispose('DEVICE_OFFLINE');
    host.dispose('DEVICE_OFFLINE');
  }
});

it.each(['local-db:sessions:list', 'local-db:sessions:get', 'local-db:messages:view'])(
  'resends %s only once after an early delivery rejection, inside the original budget', async channel => {
    const { links, calls, relay, session } = setup();
    const request = vi.spyOn(session, 'request');
    const onRequestWritten = vi.fn();
    const pending = links.invoke('peer', { channel, args: [] }, 12_000, { onRequestWritten });
    await vi.advanceTimersByTimeAsync(630);
    calls[0]!.expired();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    const [first, second] = request.mock.calls.map(c => c[2]!);
    expect(second!.id).not.toBe(first!.id);
    expect(second!.timeoutMs).toBe(11_370);
    calls[1]!.respond('fresh');
    await expect(pending).resolves.toEqual({ ok: true, result: 'fresh' });
    expect(onRequestWritten).toHaveBeenCalledTimes(1);
    expect(relay).not.toHaveBeenCalled();
    links.stop();
  },
);

it('does not retry an expired one-shot history recovery inside the session', async () => {
  const { links, calls } = setup();
  const pending = links.invoke('peer', { channel: 'local-db:messages:view', args: ['current', {}] }, 12_000,
    { noResultCache: true, singleHistoryRead: true }).catch(error => error);
  await vi.advanceTimersByTimeAsync(250);
  calls[0]!.expired();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(1);
  await expect(pending).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT', expiredBeforeDelivery: true });
  links.stop();
});

it.each(['write', 'late', 'session', 'twice', 'local-timeout', 'cancelled'] as const)(
  'never loops on expiry or confuses a reply with missing traffic (%s)', async mode => {
    const { links, calls, relay, replace } = setup();
    let current = true;
    const channel = mode === 'write' ? 'maker:send' : 'local-db:sessions:get';
    const pending = links.invoke('peer', { channel, args: [] }, 12_000, {
      preSend: () => { if (!current) throw new Error('superseded'); },
    }).catch(error => error);
    await vi.advanceTimersByTimeAsync(mode === 'late' ? 6_000 : 360);
    if (mode === 'session') replace();
    if (mode === 'cancelled') current = false;
    if (mode === 'local-timeout') calls[0]!.timeout();
    else calls[0]!.expired();
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'twice') calls[1]!.expired();
    expect(calls).toHaveLength(mode === 'twice' ? 2 : 1);
    if (mode === 'cancelled') await expect(pending).resolves.toMatchObject({ message: 'superseded' });
    else if (mode === 'local-timeout') await expect(pending).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    else await expect(pending).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT', expiredBeforeDelivery: true });
    expect(relay).toHaveBeenCalledTimes(mode === 'local-timeout' ? 1 : 0);
    links.stop();
  },
);

it('counts fast and timed out interactive requests on the original path without logging arguments', async () => {
  const { links, calls, info, warn, switchToDirect, relay } = setup('relay');
  const channel = 'maker:close-session';
  const payload = { channel, args: ['SECRET_SESSION'] };
  const fast = links.invoke('peer-device', payload);
  calls[0]!.respond('SECRET_REPLY');
  await fast;
  const late = links.invoke('peer-device', payload, 10_000).catch(error => error);
  await vi.advanceTimersByTimeAsync(9_500);
  switchToDirect();
  calls[1]!.timeout();
  await expect(late).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  expect(relay).not.toHaveBeenCalled();
  const slow = links.invoke('peer-device', payload);
  await vi.advanceTimersByTimeAsync(1_500);
  calls[2]!.respond('SECRET_REPLY');
  await slow;
  links.stop();
  const events = info.mock.calls.map(([line]) => line).filter(line => line.startsWith('device-link diagnostic '))
    .map(line => JSON.parse(line.slice('device-link diagnostic '.length)));
  const timeout = events.find(event => event.stage === 'request');
  expect(timeout).toMatchObject({ channel, outcome: 'timeout', elapsedMs: 9_500, admissionMs: 0, path: 'relay' });
  expect(warn.mock.calls[0]?.[0]).toContain(`request=${timeout.request} path=relay`);
  const summaries = events.filter(event => event.stage === 'interaction-summary');
  expect(summaries).toHaveLength(2);
  expect(summaries[0]).toMatchObject({ dst: 'peer-dev', path: 'relay', channels: { [channel]: {
    completed: 1, timeout: 1, failed: 0, slowCompleted: 0, maxRequestMs: 9_500,
  } } });
  expect(summaries[1]).toMatchObject({ dst: 'peer-dev', path: 'direct', channels: { [channel]: {
    completed: 1, timeout: 0, failed: 0, slowCompleted: 1, maxRequestMs: 1_500,
  } } });
  expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain('SECRET');
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['unchanged', 'route', 'session'])('attributes a timeout only to the original session and route (%s)', async change => {
  const { links, calls, direct, relay, switchToDirect, replace } = setup();
  const request = links.invoke('peer', catalog, 10000).catch(error => error);
  await vi.advanceTimersByTimeAsync(9500);
  if (change === 'route') switchToDirect();
  if (change === 'session') replace();
  calls[0]!.timeout();
  await expect(request).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  expect(direct).not.toHaveBeenCalled();
  expect(relay).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
  links.stop();
});

it.each([true, false])('isolates null-RTT and suspend detectors when the session is replaced (%s)', async replaced => {
  const { links, calls, direct, replace, wake } = setup('direct', null);
  const request = links.invoke('peer', catalog, 30000).catch(error => error);
  await vi.advanceTimersByTimeAsync(1000);
  if (replaced) replace();
  await vi.advanceTimersByTimeAsync(60000);
  calls[0]!.timeout();
  await expect(request).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  expect(direct).toHaveBeenCalledTimes(replaced ? 0 : 1);
  expect(wake).toHaveBeenCalledTimes(replaced ? 0 : 1);
  links.stop();
});

it.each([true, false])('keeps a short restore deadline independent from a shared dial (dial first %s)', async dialFirst => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const connect = vi.fn(async () => true);
  const links = new AgentNetSessionLinks({
    session: () => null, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    agentNetPeer: () => 'online', connectedAt: () => null, connect, path: () => 'relay',
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  try {
    const done: string[] = [];
    const dial = () => links.sessionWait('peer')!.then(() => done.push('dial'));
    const restore = () => links.awaitSession('peer', 100).then(() => done.push('restore'));
    const requests = dialFirst ? [dial(), restore()] : [restore(), dial()];
    requests.push(dial());
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toEqual(['restore']);
    expect(connect).toHaveBeenCalledOnce();
    links.handlers('peer');
    await Promise.all(requests);
    expect(done).toEqual(['restore', 'dial', 'dial']);
    expect(vi.getTimerCount()).toBe(0);
  } finally { links.stop(); }
});

it('coalesces ordinary route waits and releases every independent budget on stop', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const links = new AgentNetSessionLinks({
    session: () => null, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    connectedAt: () => 0, path: () => 'relay',
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const pending = links.sessionWait('peer');
  const short = links.awaitSession('peer', 120);
  const other = links.awaitSession('other', 250);
  expect(pending).not.toBeNull();
  expect(links.sessionWait('peer')).toBe(pending);
  expect(short).not.toBe(pending);
  links.stop();
  await Promise.all([pending, short, other]);
  expect(vi.getTimerCount()).toBe(0);
});

it('probes a stalled parallel direct file read once, preserving the outstanding requests and other sessions', async () => {
  const { links, calls, direct, relay, session } = setup('direct');
  const block = (offset: number) => links.invoke('peer', { channel: 'device-link:file-peer',
    args: [{ action: 'stream-read', connection: 'c', ticket: 't', offset, maxBytes: 262144 }] }, 30_000);
  const reads = [block(0), block(262144), block(524288), block(786432)];
  try {
    await vi.advanceTimersByTimeAsync(3500);
    expect(direct).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3500);
    expect(direct.mock.calls).toEqual([['peer']]);
    expect(relay).not.toHaveBeenCalled();
    expect(session.cancelRequest).not.toHaveBeenCalled();
    expect(session.close).not.toHaveBeenCalled();
    expect(calls).toHaveLength(4);
  } finally {
    calls.forEach(c => c.respond('done'));
    await Promise.all(reads);
    links.stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('does not probe a single background block or submit another request when a foreground block stalls', async () => {
  const { links, calls, direct, session } = setup('direct');
  const payload = { channel: 'device-link:file-peer', args: [{ action: 'stream-read', connection: 'c', ticket: 't', offset: 0, maxBytes: 65536 }] };
  try {
    for (const background of [true, false]) {
      const read = links.invoke('peer', payload, 30_000, { background });
      await vi.advanceTimersByTimeAsync(7_999);
      expect(direct).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_001);
      expect(direct).toHaveBeenCalledTimes(background ? 0 : 1);
      calls.at(-1)!.respond('ok');
      await expect(read).resolves.toMatchObject({ ok: true });
    }
    expect(calls).toHaveLength(2);
    expect(session.cancelRequest).not.toHaveBeenCalled();
    expect(session.close).not.toHaveBeenCalled();
  } finally { links.stop(); }
});

it('does not reroute a file read that keeps making progress or a lone block within the grace period', async () => {
  const { links, calls, direct, relay } = setup('direct');
  const read = (i: number) => links.invoke('peer', { channel: 'device-link:file-peer',
    args: [{ action: 'stream-read', connection: 'c', ticket: 't', offset: i * 262144, maxBytes: 262144 }] }, 30_000);
  const reads = [read(0), read(1), read(2), read(3)];
  try {
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(3000);
      calls[i]!.respond('result');
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(7000);
    expect(direct).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
  } finally {
    calls.forEach(c => c.respond('result'));
    await Promise.all(reads);
    links.stop();
  }
});

it.each(['relay', 'replace', 'stop', 'outbound'] as const)('forgets a pending parallel file stall after %s', async change => {
  const { links, calls, direct, relay, replace, switchToRelay } = setup('direct');
  const reads = [0, 1].map(index => links.invoke('peer', { channel: 'device-link:file-peer',
    args: [{ action: 'stream-read', connection: 'c', ticket: 't', offset: index * 262144, maxBytes: 262144 }] }, 30_000));
  try {
    await vi.advanceTimersByTimeAsync(2000);
    if (change === 'relay') switchToRelay();
    if (change === 'replace') replace();
    if (change === 'stop') links.stop();
    if (change === 'outbound') links.closeLink('peer', 'user', 'outbound');
    await vi.advanceTimersByTimeAsync(6000);
    expect(direct).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
  } finally {
    calls.forEach(c => c.respond('done'));
    await Promise.allSettled(reads);
    links.stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('marks Agent-Net NOT_SENT and pre-send LINK_NOT_OPEN failures as inFlight=false, while preserving inFlight=true after a prior sent attempt', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  const results: SessionResult[] = [];
  const makeSession = (): SessionHandle => ({
    bufferedAmount: 0, closedReason: null,
    open: async () => ({ agentNetResumeOnly: true, agentNetInvokeEpoch: 'epoch-1' }),
    accept: vi.fn(), reject: vi.fn(), close: vi.fn(), presence: vi.fn(), respond: vi.fn(),
    push: vi.fn(), dispose: vi.fn(), cancelRequest: vi.fn(),
    request: async () => results.shift() ?? { ok: false, error: { code: 'NOT_SENT', message: 'not sent' } },
  });
  let live: SessionHandle | null = makeSession();
  const links = new AgentNetSessionLinks({
    session: () => live, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => 'relay', rttMs: () => 100,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  try {
    await links.openLink('peer', {});

    results.push({ ok: false, error: { code: 'NOT_SENT', message: 'session closed before write' } });
    const notSent = await links.invoke('peer', { channel: 'maker:worker:create', args: [] }).catch(err => err);
    expect(notSent).toBeInstanceOf(DeviceLinkError);
    expect(notSent).toMatchObject({ code: 'LINK_NOT_OPEN', inFlight: false });

    results.push({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'lost after send' } });
    const offlinePending = links.invoke('peer', { channel: 'maker:worker:create', args: [] }, 1_000).catch(err => err);
    await vi.advanceTimersByTimeAsync(1_500);
    const offline = await offlinePending;
    expect(offline).toBeInstanceOf(DeviceLinkError);
    expect(offline).toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });

    results.push(
      { ok: false, error: { code: 'SESSION_REPLACED', message: 'replaced after write' } },
      { ok: false, error: { code: 'NOT_SENT', message: 'resume failed before write' } },
    );
    const resumable = links.invoke('peer', { channel: 'maker:worker:create', args: [] }, 5_000).catch(err => err);
    await vi.advanceTimersByTimeAsync(0);
    live = makeSession();
    await links.openLink('peer', {});
    const afterResumeNotSent = await resumable;
    expect(afterResumeNotSent).toBeInstanceOf(DeviceLinkError);
    expect(afterResumeNotSent).toMatchObject({ code: 'LINK_NOT_OPEN', inFlight: true });

    links.closeLink('peer', 'user', 'outbound');
    const closedLocally = await links.invoke('peer', { channel: 'maker:worker:create', args: [] }).catch(err => err);
    expect(closedLocally).toBeInstanceOf(DeviceLinkError);
    expect(closedLocally).toMatchObject({ code: 'LINK_NOT_OPEN', inFlight: false });

    live = null;
    const noSession = await links.invoke('peer', { channel: 'maker:worker:create', args: [] }).catch(err => err);
    expect(noSession).toBeInstanceOf(DeviceLinkError);
    expect(noSession).toMatchObject({ code: 'LINK_NOT_OPEN', inFlight: false });
  } finally {
    links.stop();
  }
});

it.each([
  ['a message a shared task host may have received', 'shared', ['DEVICE_OFFLINE'], 'NOT_CONNECTED', true, true],
  ['a message that never left for a shared task host', 'shared', ['NOT_SENT'], 'LINK_NOT_OPEN', false, false],
  ['a message an own computer may have received', 'own', ['DEVICE_OFFLINE'], 'DEVICE_OFFLINE', true, false],
] as const)('classifies %s when its session is lost', async (_name, kind, codes, code, inFlight, unconfirmed) => {
  const outcomes: string[] = [...codes];
  const session: SessionHandle = {
    bufferedAmount: 0, closedReason: null,
    open: async () => ({ agentNetResumeOnly: true, agentNetInvokeEpoch: 'epoch-1' }),
    accept: vi.fn(), reject: vi.fn(), close: vi.fn(), presence: vi.fn(), respond: vi.fn(),
    push: vi.fn(), dispose: vi.fn(), cancelRequest: vi.fn(),
    request: async () => ({ ok: false, error: { code: outcomes.shift()!, message: 'session lost' } }),
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  const links = new AgentNetSessionLinks({
    session: () => session, connectionEpoch: () => 1, selfDeviceId: () => 'self', path: () => 'relay', rttMs: () => 100,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const peer = kind === 'shared' ? sharedTaskHostPeer('task', 'peer') : 'peer';
  try {
    await links.openLink(peer, {});
    const pending = links.invoke(peer, { channel: 'maker:input:enqueue', args: [] }, 1_000).catch(err => err);
    await vi.advanceTimersByTimeAsync(1_500);
    const error = await pending;
    expect(error).toMatchObject({ code, inFlight });
    expect(isPeerOfflineUnconfirmedError(error)).toBe(unconfirmed);
  } finally { links.stop(); }
});
