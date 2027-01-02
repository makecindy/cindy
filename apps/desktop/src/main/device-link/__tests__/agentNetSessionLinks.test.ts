import { describe, expect, it, vi } from 'vitest';
import { AgentNetSessionLinks, SESSION_INVOKE_REPLAY, SessionPeer, agentNetSessionLane, routeSessionPeers, type AgentNetSessionLinksOptions, type SessionLane } from '@cindy/agent-net';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DeviceLinkError, DeviceLinkUnsentInvokeError, DL_REMOTE_TERMINAL_CHANNEL, DL_REMOTE_TERMINAL_EVENT_CHANNEL, DL_VOICE_CALL_CHANNEL, DL_VOICE_CALL_EVENT_CHANNEL, REMOTE_DESKTOP_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL, providerShareGuestPeer, providerShareHostPeer, sharedTaskGuestPeer, sharedTaskHostPeer, DeviceLinkClient, type DeviceLinkPeerRouteStateChanged, type Envelope,
  RoutedDeviceLinkClient, type DeviceLinkClientOptions, type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import WebSocket from 'ws';
import { createRelayFixture } from '../../../../../../scripts/device-link/relayFixture';
import { ensureInvokeLinkReady } from '../linkRecovery';
import { createSharedTaskHostSessionNotifier } from '../sharedTaskHostSession';
import { desktopTransferCodec } from '../transferCodec';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const openPayload = { controllerName: 'test', protocolVersion: 1, appVersion: 'test' };

function pair(options: { connected?: boolean; connectedAt?(id: string): number | null; hostKey?: string; controllerKey?: string;
  connect?(id: string): Promise<boolean>; agentNetPeer?(id: string): 'online' | 'offline' | null; controllerEpoch?(id: string): number;
  reopenLink?(id: string): void; onSessionClosed?(id: string): void; hostInvokeEpoch?(id: string): string | null; controllerLog?: AgentNetSessionLinksOptions['log'];
  controllerPath?(id: string): 'direct' | 'relay' | null; controllerRttMs?(id: string): number | null;
  onRelayStall?(id: string): void; onDirectStall?(id: string): void; onSuspendWakeDetected?(): void;
  requestTimeoutMs?: number; holdBodies?: boolean } = {}) {
  const hostKey = options.hostKey ?? 'a-host', controllerKey = options.controllerKey ?? 'b-controller';
  const sessions: Record<'host' | 'controller', SessionPeer | null> = { host: null, controller: null };
  const bytes = { toHost: 0, toController: 0 };
  const controllerLanes: SessionLane[] = [];
  const links = {
    host: new AgentNetSessionLinks({ session: (id) => (id === controllerKey ? sessions.host : null), connectionEpoch: () => 7,
      selfDeviceId: () => 'a-host', transferCodec: desktopTransferCodec, invokeEpoch: options.hostInvokeEpoch, log: quiet }),
    controller: new AgentNetSessionLinks({ session: (id) => (id === hostKey ? sessions.controller : null), connectionEpoch: options.controllerEpoch ?? (() => 3),
      selfDeviceId: () => 'b-controller', transferCodec: desktopTransferCodec, connectedAt: options.connectedAt, connect: options.connect,
      agentNetPeer: options.agentNetPeer, reopenLink: options.reopenLink, onSessionClosed: options.onSessionClosed, log: options.controllerLog ?? quiet,
      path: options.controllerPath, rttMs: options.controllerRttMs, onRelayStall: options.onRelayStall,
      onDirectStall: options.onDirectStall, onSuspendWakeDetected: options.onSuspendWakeDetected, requestTimeoutMs: options.requestTimeoutMs }),
  };
  const receivers: Record<'host' | 'controller', ((lane: SessionLane, data: Uint8Array) => void) | null> = { host: null, controller: null };
  const bodyReceivers: Record<'host' | 'controller', ((key: number, data: Uint8Array | null) => void) | undefined> = {
    host: undefined, controller: undefined,
  };
  const bodies: Array<{ key: number; data: Uint8Array; deliver(data: Uint8Array | null): void }> = [];
  const wire = (side: 'host' | 'controller') => ({
    ...(options.holdBodies ? {
      onBody(handler: (key: number, data: Uint8Array | null) => void) { bodyReceivers[side] = handler; },
      openBody(_lane: SessionLane, key: number) {
        const to = side === 'host' ? 'controller' : 'host';
        const chunks: Uint8Array[] = [];
        const deliver = (data: Uint8Array | null) => bodyReceivers[to]?.(key, data);
        return {
          write: (data: Uint8Array) => chunks.push(data.slice()),
          finish: () => bodies.push({ key, data: Buffer.concat(chunks), deliver }),
          abandon: () => deliver(null),
        };
      },
    } : {}),
    write: (lane: SessionLane, data: Uint8Array) => {
      const to = side === 'host' ? 'controller' : 'host';
      bytes[to === 'host' ? 'toHost' : 'toController'] += data.length;
      if (side === 'controller') controllerLanes.push(lane);
      const copy = data.slice();
      queueMicrotask(() => receivers[to]?.(lane, copy));
    },
    get bufferedAmount() { return 0; },
    onData: (handler: (lane: SessionLane, data: Uint8Array) => void) => { receivers[side] = handler; },
  });
  const scoped = options.hostKey !== undefined;
  const connect = () => {
    sessions.host = new SessionPeer({ wire: wire('host'), laneFor: agentNetSessionLane, bodies: options.holdBodies, ...(scoped ? { role: 'serve' as const } : {}),
      ...links.host.handlers(controllerKey) });
    sessions.controller = new SessionPeer({ wire: wire('controller'), laneFor: agentNetSessionLane, bodies: options.holdBodies, ...(scoped ? { role: 'call' as const } : {}),
      ...links.controller.handlers(hostKey) });
  };
  if (options.connected !== false) connect();
  return { links, sessions, bytes, connect, controllerLanes, bodies };
}

function idleDeviceLink(calls: string[], deviceLinkGeneration = 0): DeviceLinkClient {
  return {
    onPresenceChanged: () => () => {},
    onPeerStreamAccepted: () => () => {},
    onPeerRouteStateChanged: () => () => {},
    getPeerLinkGeneration: () => deviceLinkGeneration,
    isLinkReady: () => false,
    needsLinkRecovery: () => false,
    hasPendingRequestsTo: () => false,
    getReliableSendQueueDepth: () => 0,
    openLink: async (dst: string) => { calls.push(`device-link:openLink:${dst}`); return { appVersion: 'dl', allowlistHash: 'dl' }; },
    invoke: async (dst: string) => { calls.push(`device-link:invoke:${dst}`); return { ok: true, result: 'device-link' }; },
  } as unknown as DeviceLinkClient;
}

function answerOnSession(host: AgentNetSessionLinks): void {
  host.onFrame((env) => {
    if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
    if (env.kind === 'invoke') host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'session' });
  });
}

function listResult(rows: number, changed = -1) {
  return { items: Array.from({ length: rows }, (_, index) => ({ id: `session-${index}`, title: `Task number ${index}`,
    updatedAt: index === changed ? 2_000_000 : 1_000_000 + index, preview: 'x'.repeat(120) })) };
}

describe('shared task host session signal', () => {
  const hostKey = sharedTaskHostPeer('share', 'host-device'), controllerKey = sharedTaskGuestPeer('share', 'member', 'guest-device');

  it.each(['shutdown', 'user', 'transport-timeout', null] as const)('announces a lost and a restored host session after close reason %s', async (reason) => {
    const states: { deviceId: string; connected: boolean }[] = [];
    let stopped = false;
    const reopenLink = vi.fn();
    let controller: AgentNetSessionLinks | undefined;
    const note = createSharedTaskHostSessionNotifier({
      isAvailable: id => controller?.available(id) === true, isStopped: () => stopped, notify: state => states.push(state),
    });
    const { links, sessions, connect } = pair({ hostKey, controllerKey, reopenLink, onSessionClosed: note });
    controller = links.controller;
    answerOnSession(links.host);
    await links.controller.openLink(hostKey, openPayload);
    if (reason) await links.controller.handlers(hostKey).onClose?.(reason);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    await Promise.resolve();
    expect(states).toEqual([{ deviceId: hostKey, connected: false }]);

    connect();
    note(hostKey);
    await Promise.resolve();
    expect(states).toEqual([{ deviceId: hostKey, connected: false }, { deviceId: hostKey, connected: true }]);
    expect(reopenLink).toHaveBeenCalledTimes(reason === 'shutdown' || reason === 'user' ? 0 : 1);

    stopped = true;
    sessions.controller!.dispose('DEVICE_OFFLINE');
    await Promise.resolve();
    expect(states).toHaveLength(2);
  });

  it('stays silent for guests, provider shares and ordinary devices', async () => {
    const notify = vi.fn();
    const note = createSharedTaskHostSessionNotifier({ isAvailable: () => true, isStopped: () => false, notify });
    for (const peer of [controllerKey, providerShareHostPeer('share', 'host-device'), 'host-device']) note(peer);
    await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
  });
});

it('keeps a guarded retry on a ready Device Link and refuses an Agent-Net handoff', async () => {
  const calls: string[] = [];
  const fallback = idleDeviceLink(calls, 7);
  fallback.isLinkReady = () => true;
  const { links } = pair();
  const owns = vi.spyOn(links.controller, 'ownsOutbound');
  owns.mockReturnValue(false);
  const wait = vi.spyOn(links.controller, 'sessionWait');
  const agentNetInvoke = vi.spyOn(links.controller, 'invoke');
  const routed = routeSessionPeers(fallback, links.controller);
  const signal = new AbortController().signal;
  const invoke = () => routed.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{op: 'call', method: 'setModel'}] },
    1_000, { cancelBeforeWrite: signal });
  await expect(invoke()).resolves.toMatchObject({ result: 'device-link' });
  owns.mockReturnValue(true);
  await expect(invoke()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(calls).toEqual(['device-link:invoke:a-host']);
  expect(agentNetInvoke).not.toHaveBeenCalled();
  expect(wait).not.toHaveBeenCalled();
});

describe('AgentNetSessionLinks', () => {
  it.each([['relay', ['a-host']], ['direct', []]] as const)(
    'reports a timed-out request to a peer on the %s path to its connection only when relayed', async (path, stalled) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const reported: string[] = [];
        const { links } = pair({ controllerPath: () => path, onRelayStall: (id) => reported.push(id), requestTimeoutMs: 1_000 });
        links.host.onFrame((env) => {
          if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        });
        const opened = links.controller.openLink('a-host', openPayload);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
        const call = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }).catch((error) => error);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(await call).toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(reported).toEqual(stalled);
      } finally { vi.useRealTimers(); }
    });

  it('keeps shared catalog preloads inside background capacity while model calls proceed', async () => {
    const hostKey = providerShareHostPeer('share', 'host'), controllerKey = providerShareGuestPeer('share', 'member', 'controller');
    const { links, controllerLanes } = pair({ hostKey, controllerKey });
    const metadata = ['maker:provider:list', 'maker:get-capabilities', 'maker:list-available-agents', 'maker:agent:status'];
    const held: Envelope[] = [], visible: string[] = [];
    const pending: Promise<unknown>[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const channel = (env.payload as { channel: string }).channel;
      if (metadata.includes(channel)) held.push(env);
      else {
        visible.push(((env.payload as { args: [{ method: string }] }).args[0]).method);
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'visible' });
      }
    });
    await links.controller.openLink(hostKey, openPayload);
    controllerLanes.length = 0;
    for (let n = 0; n < 12; n++) pending.push(links.controller.invoke(hostKey, { channel: metadata[n % metadata.length], args: [] }).catch(error => error));
    const reads = ['setModel', 'getContextUsage'].map(method => links.controller.invoke(hostKey, {
      channel: 'maker:remote-agent:v1', args: [{ op: 'call', method }],
    }));
    pending.push(...reads.map(request => request.catch(error => error)));
    for (let n = 0; n < 20; n++) await Promise.resolve();
    try {
      expect(held).toHaveLength(4);
      expect(visible).toEqual(['setModel', 'getContextUsage']);
      expect(controllerLanes.slice(0, 4)).toEqual(['background', 'background', 'background', 'background']);
      await expect(Promise.all(reads)).resolves.toEqual([{ ok: true, result: 'visible' }, { ok: true, result: 'visible' }]);
    } finally {
      links.controller.closeLink(hostKey, 'user');
      for (const env of held) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: null });
      await Promise.allSettled(pending);
      links.controller.stop(); links.host.stop();
    }
    expect(held).toHaveLength(4);
  });

  it('drops a cancelled queued invoke and preserves an already dispatched result', async () => {
    const { links } = pair();
    const sent: Envelope[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') sent.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    const payload = { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] };
    let cancelled = false;
    const guard = () => { if (cancelled) throw new DOMException('cancelled', 'AbortError'); };
    const active = Array.from({ length: 12 }, () => links.controller.invoke('a-host', payload, undefined, { beforeDispatch: guard }));
    await vi.waitFor(() => expect(sent).toHaveLength(12));
    const queued = links.controller.invoke('a-host', payload, undefined, { beforeDispatch: guard }).catch(error => error);
    cancelled = true;
    try {
      for (const env of sent) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'accepted' });
      expect(await queued).toMatchObject({ name: 'AbortError' });
      expect(await Promise.all(active)).toEqual(Array.from({ length: 12 }, () => ({ ok: true, result: 'accepted' })));
      expect(sent).toHaveLength(12);
    } finally { links.controller.stop(); links.host.stop(); await Promise.allSettled([...active, queued]); }
  });

  it('admits remote agent controls on their wire lane under bounded saturation', async () => {
    const { links, controllerLanes } = pair();
    const held: Envelope[] = [];
    const controls: Envelope[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const request = (env.payload as { args: [{ op: string }] }).args[0];
      if (request.op === 'call') controls.push(env);
      else held.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    const channel = 'maker:remote-agent:v1';
    const active = Array.from({ length: 12 }, () => links.controller.invoke('a-host', { channel, args: [{ op: 'poll' }] }));
    await vi.waitFor(() => expect(held).toHaveLength(12));
    const queued = Array.from({ length: 128 }, () => links.controller.invoke('a-host', { channel, args: [{ op: 'poll' }] }).catch(error => error));
    controllerLanes.length = 0;
    const control = () => links.controller.invoke('a-host', { channel, args: [{ op: 'call', method: 'abort' }] });
    const admitted = [control(), control()];
    for (let i = 0; i < 20; i++) await Promise.resolve();
    try {
      expect(controls).toHaveLength(2);
      expect(controllerLanes).toEqual(['control', 'control']);
      await expect(control()).rejects.toMatchObject({ code: 'BACKPRESSURE' });
    } finally {
      links.controller.closeLink('a-host', 'user');
      for (const env of [...held, ...controls]) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: null });
      await Promise.allSettled([...active, ...admitted, ...queued]);
      links.controller.stop(); links.host.stop();
    }
    expect(held).toHaveLength(12);
    expect(await Promise.all(queued)).toEqual(Array.from({ length: 128 }, () => expect.objectContaining({ code: 'LINK_NOT_OPEN' })));
  });

  it('bounds queued remote agent uploads so interactive controls still enter reserved waiting slots', async () => {
    const { links, controllerLanes } = pair();
    const held: Envelope[] = [];
    const controls: Envelope[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const request = (env.payload as { args: [{ op: string }] }).args[0];
      if (request.op === 'call') controls.push(env);
      else held.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    const channel = 'maker:remote-agent:v1';
    const active = Array.from({ length: 12 }, () => links.controller.invoke('a-host', { channel, args: [{ op: 'poll' }] }));
    await vi.waitFor(() => expect(held).toHaveLength(12));
    const uploads = Array.from({ length: 128 }, () => links.controller.invoke('a-host', { channel, args: [{ op: 'upload' }] }).catch(error => error));
    controllerLanes.length = 0;
    const control = () => links.controller.invoke('a-host', { channel, args: [{ op: 'call', method: 'abort' }] });
    const admitted = [control(), control()];
    const queuedControl = control();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    try {
      expect(controls).toHaveLength(2);
      expect(controllerLanes).toEqual(['control', 'control']);
      links.host.sendInvokeResult(controls[0]!.src!, controls[0]!.id!, { ok: true, result: null });
      await vi.waitFor(() => expect(controls).toHaveLength(3));
      expect(controllerLanes).toEqual(['control', 'control', 'control']);
      links.host.sendInvokeResult(controls[1]!.src!, controls[1]!.id!, { ok: true, result: null });
      links.host.sendInvokeResult(controls[2]!.src!, controls[2]!.id!, { ok: true, result: null });
      await expect(Promise.all([...admitted, queuedControl])).resolves.toEqual([
        { ok: true, result: null },
        { ok: true, result: null },
        { ok: true, result: null },
      ]);
    } finally {
      links.controller.closeLink('a-host', 'user');
      for (const env of [...held, ...controls]) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: null });
      await Promise.allSettled([...active, ...admitted, queuedControl, ...uploads]);
      links.controller.stop(); links.host.stop();
    }
    expect(held).toHaveLength(12);
    const uploadResults = await Promise.all(uploads);
    expect(uploadResults.slice(0, 96)).toEqual(Array.from({ length: 96 }, () => expect.objectContaining({ code: 'LINK_NOT_OPEN' })));
    expect(uploadResults.slice(96)).toEqual(Array.from({ length: 32 }, () => expect.objectContaining({ code: 'BACKPRESSURE' })));
  });

  it('opens a control link and reads a list through the same result compression and delta as Device Link', async () => {
    const { links, bytes } = pair();
    let result: unknown = listResult(200);
    const hostFrames: Envelope[] = [];
    links.host.onFrame((env) => {
      hostFrames.push(env);
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash', capabilities: ['github-read-v1'] });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result });
    });
    await expect(links.controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(hostFrames[0]).toMatchObject({ kind: 'link-open', src: 'b-controller', payload: { controllerName: 'test' } });
    expect(links.controller.isLinkReady('a-host')).toBe(true);
    expect(links.controller.getPeerLinkGeneration('a-host')).toBe(1);
    expect(links.host.getPeerLinkGeneration('b-controller')).toBe(1);

    const raw = JSON.stringify(result).length;
    let before = bytes.toController;
    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [{ limit: 200 }] })).resolves
      .toEqual({ ok: true, result: listResult(200) });
    expect(bytes.toController - before).toBeLessThan(raw / 4);
    expect(hostFrames[1]).toMatchObject({ kind: 'invoke', src: 'b-controller', payload: { channel: 'local-db:sessions:list', transfer: { gzip: 1, delta: 1 } } });

    result = listResult(200, 5);
    before = bytes.toController;
    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [{ limit: 200 }] })).resolves
      .toEqual({ ok: true, result: listResult(200, 5) });
    expect(bytes.toController - before).toBeLessThan(2_000);
  });

  it('delivers a compressed push with its owner stamp and returns business failures as results', async () => {
    const { links, bytes } = pair();
    const controllerFrames: Envelope[] = [];
    links.controller.onFrame((env) => { controllerFrames.push(env); });
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } });
    });
    await links.controller.openLink('a-host', openPayload);
    const payload = { sessionId: 's1', events: Array.from({ length: 80 }, (_, index) => ({ type: 'text', text: `streamed text chunk ${index} `.repeat(4) })) };
    const ownerStamp = { ownerUserId: 'user-1', ownerEpoch: 4 } as never;
    const before = bytes.toController;
    links.host.sendPush('b-controller', 'maker:event-batch', payload, ownerStamp);
    await expect.poll(() => controllerFrames.length).toBe(1);
    expect(controllerFrames[0]).toMatchObject({ kind: 'push', src: 'a-host', payload: { channel: 'maker:event-batch', payload, ownerStamp } });
    expect(bytes.toController - before).toBeLessThan(JSON.stringify(payload).length / 3);

    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:get', args: ['s1'] })).resolves
      .toEqual({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } } satisfies InvokeResultPayload);
  });

  it('fails calls in flight when the session breaks and reports the peer offline at its link generation', async () => {
    const lines: string[] = [];
    const { links, sessions } = pair({ controllerLog: { ...quiet, debug: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } } });
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
    });
    const offline: unknown[] = [];
    links.controller.onPeerRouteStateChanged((change) => offline.push(change));
    await links.controller.openLink('a-host', openPayload);
    const read = links.controller.invoke('a-host', { channel: 'local-db:sessions:get', args: ['never-answered'] });
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['s1', 'hello'] }, 40);
    await expect.poll(() => links.controller.hasPendingRequestsTo('a-host')).toBe(true);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    await expect(read).rejects.toMatchObject({ code: 'PEER_RESET', inFlight: true });
    await expect(write).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
    const logged = lines.find((line) => line.startsWith('agent-net session request failed channel=unknown'));
    expect(logged).toMatch(/code=DEVICE_OFFLINE elapsed=\d+ms$/);
    expect(lines.join('\n')).not.toContain('hello');
    expect(offline).toEqual([{ deviceId: 'a-host', state: 'offline', connectionEpoch: 3, linkGeneration: 1 }]);
    expect(links.controller.isLinkReady('a-host')).toBe(false);
    expect(links.controller.needsLinkRecovery('a-host')).toBe(true);
    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:get', args: [] })).rejects
      .toSatisfy((error) => error instanceof DeviceLinkError && error.code === 'LINK_NOT_OPEN' && error.inFlight !== true);
  });

  it('runs the write receipt only for a request the session took, once, before the call settles', async () => {
    const { links, sessions } = pair();
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke' && (env.payload as InvokePayload).args?.[0] === 'answered') {
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'done' });
      }
    });
    await links.controller.openLink('a-host', openPayload);
    const refused = vi.fn();
    const stop = new Error('stopped before the write');
    await expect(links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['refused'] }, 1_000,
      { preSend: () => { throw stop; }, onRequestWritten: refused })).rejects.toBe(stop);
    expect(refused).not.toHaveBeenCalled();
    const order: string[] = [];
    await links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['answered'] }, 1_000,
      { onRequestWritten: () => order.push('written') }).then(() => order.push('result'));
    expect(order).toEqual(['written', 'result']);
    const lost = vi.fn();
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['lost'] }, 40, { onRequestWritten: lost });
    await expect.poll(() => links.controller.hasPendingRequestsTo('a-host')).toBe(true);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    await expect(write).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
    expect(lost).toHaveBeenCalledTimes(1);
    const gone = vi.fn();
    await expect(links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['gone'] }, 1_000, { onRequestWritten: gone }))
      .rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(gone).not.toHaveBeenCalled();
  });

  it('sends a write that was in flight when the session broke again on the re-opened link, with its request id, so it runs once', async () => {
    let controller: AgentNetSessionLinks | null = null;
    const { links, sessions, connect } = pair({ reopenLink: (id) => { void controller?.openLink(id, openPayload); }, hostInvokeEpoch: () => 'run-1' });
    controller = links.controller;
    const seen: string[] = [];
    const replay: Array<true | undefined> = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const payload = env.payload as { [SESSION_INVOKE_REPLAY]?: true };
      replay.push(payload[SESSION_INVOKE_REPLAY]);
      if (seen.push(env.id!) === 2) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'sent once' });
    });
    await links.controller.openLink('a-host', openPayload);
    const onRequestWritten = vi.fn();
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['s1', 'hello'] }, 5_000, { onRequestWritten });
    await expect.poll(() => seen.length).toBe(1);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    connect();
    await expect(write).resolves.toEqual({ ok: true, result: 'sent once' });
    expect(seen).toEqual([seen[0], seen[0]]);
    expect(replay).toEqual([undefined, true]);
    expect(onRequestWritten).toHaveBeenCalledTimes(1);
    expect(links.controller.getPeerLinkGeneration('a-host')).toBe(2);
  });

  it('sends a guest write again on the re-dialed share connection after its session broke, and it runs once', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host'), guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    let controller: AgentNetSessionLinks | null = null;
    let reopening = false;
    const { links, sessions, connect } = pair({ hostKey, controllerKey: guestKey, hostInvokeEpoch: () => 'run-1',
      reopenLink: (id) => {
        if (reopening) return;
        reopening = true;
        connect();
        void controller?.openLink(id, openPayload).finally(() => { reopening = false; });
      } });
    controller = links.controller;
    const seen: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke' && seen.push(env.id!) === 2) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'sent once' });
    });
    await links.controller.openLink(hostKey, openPayload);
    const onRequestWritten = vi.fn();
    const write = links.controller.invoke(hostKey, { channel: 'maker:send-message', args: ['s1', 'hello'] }, 5_000, { onRequestWritten });
    await expect.poll(() => seen.length).toBe(1);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    await expect(write).resolves.toEqual({ ok: true, result: 'sent once' });
    expect(seen).toEqual([seen[0], seen[0]]);
    expect(onRequestWritten).toHaveBeenCalledTimes(1);
  });

  it('does not send a write again once the re-opened link says the peer no longer remembers it', async () => {
    let controller: AgentNetSessionLinks | null = null;
    let run = 'run-1';
    const { links, sessions, connect } = pair({ reopenLink: (id) => { void controller?.openLink(id, openPayload); }, hostInvokeEpoch: () => run });
    controller = links.controller;
    const seen: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') seen.push(env.id!);
    });
    await links.controller.openLink('a-host', openPayload);
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['s1', 'hello'] }, 5_000);
    await expect.poll(() => seen.length).toBe(1);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    run = 'run-2';
    connect();
    await expect(write).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
    expect(seen).toHaveLength(1);
    await expect.poll(() => links.controller.getPeerLinkGeneration('a-host')).toBe(2);
  });

  it('ends a control link the target refuses at once, as Device Link does, instead of waiting for the timeout', async () => {
    const { links } = pair();
    links.host.onFrame((env) => { if (env.kind === 'link-open') links.host.closeLink(env.src!, 'revoked', 'inbound'); });
    const startedAt = performance.now();
    await expect(links.controller.openLink('a-host', openPayload, 20_000)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(links.controller.ownsOutbound('a-host')).toBe(false);
    links.controller.noteRemoteControlDisabled('a-host');
    await expect(links.controller.openLink('a-host', openPayload)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
  });

  function loopbackOptions(url: string, id: string): DeviceLinkClientOptions {
    return {
      getWsUrl: () => url, getToken: async () => 'fixture-' + id,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
      timing: { transportRetryIntervalMs: 100 }, logger: quiet,
    };
  }

  it('moves the next task list and desktop request off an accepted legacy link when the encrypted session arrives late', async () => {
    const relay = await createRelayFixture();
    const primary = await createRelayFixture();
    const client = (id: string) => new RoutedDeviceLinkClient(loopbackOptions(primary.url, id), undefined, {
      active: () => true, useForPeer: () => true, primaryCapability: 'agent-net-node-v2', options: loopbackOptions(relay.url, id),
    });
    const host = client('a-host');
    const viewer = client('b-controller');
    const { links, connect } = pair({ connected: false });
    const sender = routeSessionPeers(viewer, links.controller, undefined, { legacyForHandoff: () => viewer.legacyConnection() });
    const sessionCalls: string[] = [];
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
    });
    links.host.onFrame(env => {
      if (env.kind === 'link-open') sessionCalls.push(env.kind);
      if (env.kind === 'invoke') sessionCalls.push((env.payload as InvokePayload).channel);
    });
    answerOnSession(links.host);
    const send = async (payload: InvokePayload) => {
      await ensureInvokeLinkReady(() => sender.needsLinkRecovery('a-host'), () => sender.openLink('a-host', openPayload), () => {});
      return sender.invoke('a-host', payload);
    };
    try {
      host.start();
      viewer.start();
      await vi.waitFor(() => expect([host, viewer].every(c => c.legacyConnection()?.getStatus() === 'online')).toBe(true));
      const legacyInvoke = vi.spyOn(viewer.legacyConnection()!, 'invoke');
      await sender.openLink('a-host', { ...openPayload, capabilities: ['agent-net-node-v2'] });
      const list = { channel: 'local-db:sessions:list', args: [] };
      await expect(send(list)).resolves.toMatchObject({
        ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' },
      });
      expect(sender.needsLinkRecovery('a-host')).toBe(false);
      connect();
      await vi.waitFor(() => expect(viewer.getReliableSendQueueDepth('a-host')).toBe(0));
      expect(viewer.isLinkReady('a-host')).toBe(true);
      await expect(send(list)).resolves.toEqual({ ok: true, result: 'session' });
      await expect(send({ channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start' }] })).resolves.toEqual({ ok: true, result: 'session' });
      expect(sender.needsLinkRecovery('a-host')).toBe(false);
      expect(legacyInvoke).toHaveBeenCalledOnce();
      expect(sessionCalls).toEqual(['link-open', list.channel, REMOTE_DESKTOP_CHANNEL]);
      expect(viewer.legacyConnection()?.getStatus()).toBe('online');
      expect(relay.connections.get('b-controller')).toBe(1);
    } finally {
      viewer.stop();
      host.stop();
      links.controller.stop();
      links.host.stop();
      await Promise.all([relay.close(), primary.close()]);
    }
  });

  it('only offers a late session to an idle, authorized, same-account legacy controller', async () => {
    const calls: string[] = [];
    const legacy = idleDeviceLink(calls);
    legacy.isLinkReady = () => true;
    legacy.hasActiveOutboundLink = () => true;
    legacy.isOutboundExplicitlyClosed = () => false;
    const target = Object.assign(idleDeviceLink(calls), {
      connectionFor: () => legacy,
      isLinkReady: () => true,
    });
    const { links, connect } = pair({ connected: false });
    const blocked = vi.fn(() => false);
    const allowed = vi.fn(() => true);
    const sender = routeSessionPeers(target, links.controller, undefined, {
      legacyForHandoff: () => legacy, isHandoffBlocked: blocked, canRecoverPendingOpen: allowed,
    });
    const recover = () => sender.needsLinkRecovery('a-host');
    const opening = sender.openLink('a-host', openPayload);
    connect();
    expect(recover()).toBe(false);
    await opening;
    expect(routeSessionPeers(target, links.controller).needsLinkRecovery('a-host')).toBe(false);
    expect(recover()).toBe(true);
    expect(sender.needsLinkRecovery('other-host')).toBe(false);
    vi.spyOn(target, 'hasPendingRequestsTo').mockReturnValueOnce(true);
    expect(recover()).toBe(false);
    vi.spyOn(target, 'getReliableSendQueueDepth').mockReturnValueOnce(1);
    expect(recover()).toBe(false);
    vi.spyOn(target, 'connectionFor').mockReturnValueOnce(target);
    expect(recover()).toBe(false);
    vi.spyOn(legacy, 'hasActiveOutboundLink').mockReturnValueOnce(false);
    expect(recover()).toBe(false);
    vi.spyOn(legacy, 'isOutboundExplicitlyClosed').mockReturnValueOnce(true);
    expect(recover()).toBe(false);
    blocked.mockReturnValueOnce(true);
    expect(recover()).toBe(false);
    allowed.mockReturnValueOnce(false);
    expect(recover()).toBe(false);
    vi.spyOn(links.controller, 'available').mockReturnValueOnce(true);
    expect(sender.needsLinkRecovery(providerShareHostPeer('share', 'a-host'))).toBe(false);
    expect(recover()).toBe(true);
    await expect(sender.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start' }] }, 1000,
      { cancelBeforeWrite: new AbortController().signal })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    links.controller.noteRemoteControlDisabled('a-host');
    await expect(sender.openLink('a-host', openPayload)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    expect(calls).toEqual(['device-link:openLink:a-host']);
    expect(links.controller.ownsOutbound('a-host')).toBe(false);
  });

  it('opens a desktop once over the peer session while a ready loopback Device Link has 27 unacknowledged frames', async () => {
    const relay = await createRelayFixture();
    const client = (id: string) => new DeviceLinkClient(loopbackOptions(relay.url, id));
    const host = client('a-host');
    const viewer = client('b-controller');
    const { links } = pair();
    const receiver = routeSessionPeers(host, links.host);
    const sender = routeSessionPeers(viewer, links.controller);
    const received: string[] = [];
    const pushes: number[] = [];
    receiver.onFrame(env => {
      if (env.kind === 'link-open') receiver.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'push') {
        const push = env.payload as { channel: string; payload: number };
        if (push.channel === 'maker:event') pushes.push(push.payload);
      }
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const op = channel === REMOTE_DESKTOP_CHANNEL ? (args[0] as { op: string }).op : channel;
      received.push((links.host.ownsRequest(env.src!, env.id!) ? 'session:' : 'device-link:') + op);
      receiver.sendInvokeResult(env.src!, env.id!, { ok: true, result: op === 'start' ? { lease: 'test-lease' } : op });
    });
    try {
      host.start();
      viewer.start();
      await vi.waitFor(() => expect(host.getStatus() === 'online' && viewer.getStatus() === 'online').toBe(true));
      await viewer.openLink('a-host', openPayload);
      relay.dropFrames(env => env.src === 'b-controller' && env.dst === 'a-host' && env.kind === 'push');
      for (let i = 0; i < 27; i++) viewer.sendPush('a-host', 'maker:event', i);
      expect(viewer.isLinkReady('a-host')).toBe(true);
      expect(viewer.getReliableSendQueueDepth('a-host')).toBe(27);
      await sender.invoke('a-host', { channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [] });
      await sender.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start', displayId: '1' }] });
      relay.dropFrames(() => false);
      await vi.waitFor(() => {
        expect(pushes).toHaveLength(27);
        expect(viewer.getReliableSendQueueDepth('a-host')).toBe(0);
      }, { timeout: 4000 });
      await sender.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'heartbeat', lease: 'test-lease' }] });
      expect(received).toEqual(['session:' + REMOTE_RESOURCE_LIST_CHANNEL, 'session:start', 'session:heartbeat']);
      expect(pushes).toEqual(Array.from({ length: 27 }, (_, i) => i));
    } finally {
      viewer.stop();
      host.stop();
      await relay.close();
    }
  });

  it('reroutes unsent coalesced listing reads to a standby session while preserving error isolation, no-standby backpressure, and in-flight boundaries', async () => {
    const relay = await createRelayFixture();
    const client = (id: string) => new DeviceLinkClient({
      getWsUrl: () => relay.url, getToken: async () => 'fixture-' + id,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
      timing: { transportRetryIntervalMs: 120 }, logger: quiet,
    });
    const host = client('a-host');
    const viewer = client('b-controller');
    const { links, sessions, connect } = pair();
    const receiver = routeSessionPeers(host, links.host);
    const sender = routeSessionPeers(viewer, links.controller);
    const received: string[] = [];
    receiver.onFrame((env) => {
      if (env.kind === 'link-open') receiver.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const via = links.host.ownsRequest(env.src!, env.id!) ? 'session' : 'device-link';
      const tag = typeof args?.[0] === 'number' ? `${channel}:${args[0]}` : channel;
      received.push(`${via}:${tag}`);
      receiver.sendInvokeResult(env.src!, env.id!, { ok: true, result: `${via}:${tag}` });
    });
    try {
      host.start();
      viewer.start();
      await vi.waitFor(() => expect(host.getStatus() === 'online' && viewer.getStatus() === 'online').toBe(true));
      await viewer.openLink('a-host', openPayload);

      relay.dropFrames((env) => env.src === 'b-controller' && env.dst === 'a-host' && env.kind === 'push');
      for (let i = 0; i < 27; i++) viewer.sendPush('a-host', 'maker:event', i);
      expect(viewer.isLinkReady('a-host')).toBe(true);
      expect(viewer.getReliableSendQueueDepth('a-host')).toBe(27);

      await expect(
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [10, 'active'] }),
      ).resolves.toEqual({ ok: true, result: 'session:local-db:sessions:list:10' });

      const [coalescedA, coalescedB] = await Promise.all([
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }),
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [20, 'all'] }),
      ]);
      expect(coalescedA).toEqual({ ok: true, result: 'session:local-db:sessions:list' });
      expect(coalescedB).toEqual({ ok: true, result: 'session:local-db:sessions:list' });
      expect(received).toEqual([
        'session:local-db:sessions:list:10',
        'session:local-db:sessions:list',
      ]);

      const [unsentA, unsentB] = await Promise.all([
        viewer.invoke('a-host', { channel: 'maker:schedule:list-sidebar-index-runs', args: [] }, 500, { canRerouteBeforeWrite: () => true }).catch((e) => e),
        viewer.invoke('a-host', { channel: 'maker:schedule:list-sidebar-index-runs', args: [] }, 500, { canRerouteBeforeWrite: () => true }).catch((e) => e),
      ]);
      expect(unsentA).toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(unsentB).toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(unsentA).not.toBe(unsentB);
      expect((unsentA as DeviceLinkError).inFlight).toBe(false);

      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      const queuedWithoutStandby = sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [25] }, 2_000);
      connect();
      await expect(
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [25] }, 500),
      ).resolves.toEqual({ ok: true, result: 'session:local-db:sessions:list:25' });

      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      while (viewer.getReliableSendQueueDepth('a-host') < 64) {
        viewer.sendPush('a-host', 'maker:event', 999);
      }
      const [backpressureA, backpressureB] = await Promise.all([
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [40] }, 500).catch((e) => e),
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [40] }, 500).catch((e) => e),
      ]);
      expect(backpressureA).toBeInstanceOf(DeviceLinkError);
      expect(backpressureB).toBeInstanceOf(DeviceLinkError);
      expect(backpressureA).not.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(backpressureB).not.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(backpressureA).not.toBe(backpressureB);
      expect((backpressureA as DeviceLinkError).code).toBe('BACKPRESSURE');
      expect((backpressureA as DeviceLinkError).inFlight).not.toBe(true);

      relay.dropFrames(() => false);
      await expect(queuedWithoutStandby).resolves.toEqual({ ok: true, result: 'device-link:local-db:sessions:list:25' });
      await vi.waitFor(() => expect(viewer.getReliableSendQueueDepth('a-host')).toBe(0), { timeout: 4_000 });
      connect();

      received.length = 0;
      relay.dropFrames((env) => env.kind === 'invoke-result');
      const startReadsWithSameDeadline = () => {
        const read = () => sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [99] }, 120).catch((e: unknown) => e);
        const startedAt = performance.now();
        const clock = vi.spyOn(performance, 'now').mockReturnValue(startedAt);
        try {
          return Promise.all([read(), read()]);
        } finally {
          clock.mockRestore();
        }
      };
      const [inFlightErrA, inFlightErrB] = await startReadsWithSameDeadline();
      expect(inFlightErrA).toBeInstanceOf(DeviceLinkError);
      expect(inFlightErrB).toBeInstanceOf(DeviceLinkError);
      expect(inFlightErrA).not.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(inFlightErrA).not.toBe(inFlightErrB);
      expect((inFlightErrA as DeviceLinkError).code).toBe('INVOKE_TIMEOUT');
      expect((inFlightErrA as DeviceLinkError).inFlight).toBe(true);
      expect(inFlightErrB).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      expect(received).toEqual(['device-link:local-db:sessions:list:99']);

      await expect(
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [99] }, 500),
      ).resolves.toEqual({ ok: true, result: 'session:local-db:sessions:list:99' });
      expect(received).toEqual([
        'device-link:local-db:sessions:list:99',
        'session:local-db:sessions:list:99',
      ]);
    } finally {
      viewer.stop();
      host.stop();
      await relay.close();
    }
  });

  it('moves an unwritten negotiation and keeps only the granted desktop lease on its session', async () => {
    const { links, connect } = pair();
    const seen: string[] = [];
    links.host.onFrame(env => {
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const op = channel === REMOTE_DESKTOP_CHANNEL ? (args?.[0] as { op: string }).op : channel;
      seen.push(op);
      links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: op === 'start' ? { lease: 'new' } : 'session' });
    });
    const old = idleDeviceLink([]);
    old.isLinkReady = () => true;
    old.isOutboundExplicitlyClosed = () => false;
    old.getReliableSendQueueDepth = () => 27;
    let failure: DeviceLinkError | undefined;
    old.invoke = vi.fn(async (_dst, _payload, _timeout, options) => {
      if (failure) throw failure;
      if (options?.canRerouteBeforeWrite?.()) throw new DeviceLinkUnsentInvokeError();
      return { ok: true as const, result: 'device-link' };
    });
    const router = routeSessionPeers(old, links.controller);
    const desktop = (op: string, lease?: string) => router.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL,
      args: [{ op, ...(lease ? { lease } : { displayId: '1' }) }] });
    await expect(router.invoke('a-host', { channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [] })).resolves.toMatchObject({ result: 'session' });
    await expect(desktop('capabilities')).resolves.toMatchObject({ result: 'session' });
    const cancelled = () => { throw new Error('viewer closed'); };
    await expect(router.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start' }] },
      1_000, { beforeDispatch: cancelled })).rejects.toThrow('viewer closed');
    await expect(desktop('start')).resolves.toMatchObject({ result: { lease: 'new' } });
    await expect(desktop('input', 'old')).resolves.toMatchObject({ result: 'device-link' });
    const calls = vi.mocked(old.invoke).mock.calls.length;
    await expect(desktop('input', 'new')).resolves.toMatchObject({ result: 'session' });
    await expect(desktop('stop', 'new')).resolves.toMatchObject({ result: 'session' });
    expect(old.invoke).toHaveBeenCalledTimes(calls);
    await expect(desktop('input', 'new')).resolves.toMatchObject({ result: 'device-link' });
    await expect(router.invoke('other-host', { channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [] })).resolves.toMatchObject({ result: 'device-link' });
    failure = new DeviceLinkError('BACKPRESSURE', 'peer reported backpressure');
    await expect(desktop('start')).rejects.toBe(failure);
    failure = new DeviceLinkError('INVOKE_TIMEOUT', 'already written');
    failure.inFlight = true;
    await expect(desktop('start')).rejects.toBe(failure);
    failure = undefined;
    await desktop('start');
    connect();
    await expect(desktop('input', 'new')).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    old.invoke = async (_dst, _payload, _timeout, options) => {
      expect(options?.canRerouteBeforeWrite?.()).toBe(true);
      connect();
      throw new DeviceLinkUnsentInvokeError();
    };
    await expect(desktop('start')).rejects.toBeInstanceOf(DeviceLinkUnsentInvokeError);
    expect(seen).toEqual([REMOTE_RESOURCE_LIST_CHANNEL, 'capabilities', 'start', 'input', 'stop', 'start']);
  });

  it('routes a peer to the session unless a Device Link link is up or waiting to recover, and replies on the path a request came by', async () => {
    const { links } = pair();
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'session' });
    });
    const calls: string[] = [];
    let deviceLinkRecovering = true;
    let queued = 64;
    let pending = true;
    const deviceLink = {
      onPresenceChanged: () => () => {},
      isLinkReady: () => false,
      needsLinkRecovery: () => deviceLinkRecovering,
      hasPendingRequestsTo: () => pending,
      getReliableSendQueueDepth: () => queued,
      openLink: async () => { calls.push('device-link:openLink'); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async () => { calls.push('device-link:invoke'); return { ok: true, result: 'device-link' }; },
      sendInvokeResult: () => { calls.push('device-link:sendInvokeResult'); },
      connectionFor() { return deviceLink; },
      crossAccountConnection() { return deviceLink; },
    } as unknown as DeviceLinkClient;
    const controller = routeSessionPeers(deviceLink, links.controller);
    expect(controller.connectionFor('peer-on-device-link')).toBe(controller);
    expect(controller.crossAccountConnection()).toBe(controller);
    await expect(controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
    await expect(controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    queued = 0;
    pending = false;
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    await expect(controller.invoke('a-host', { channel: 'device-link:subscribe', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    deviceLinkRecovering = false;
    await expect(controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(calls).toEqual(['device-link:invoke', 'device-link:openLink']);
    expect(controller.isLinkReady('a-host')).toBe(true);
    expect(controller.connectionFor('a-host')).toBe(controller);
    controller.sendInvokeResult('a-host', 'request-from-device-link', { ok: true, result: 1 });
    expect(calls).toEqual(['device-link:invoke', 'device-link:openLink', 'device-link:sendInvokeResult']);
  });

  it('waits past 1.5s for a relayed session, escapes return-path timeouts for remote-agent polls, and upgrades an idle Device Link on reopen', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => { vi.useRealTimers(); });

    const relayedConnectedAt = new Map<string, number>([['a-host', performance.now()]]);
    const relayedPair = pair({
      connected: false,
      connectedAt: (id) => relayedConnectedAt.get(id) ?? null,
      controllerPath: (id) => (id === 'a-host' ? 'relay' : 'direct'),
    });
    answerOnSession(relayedPair.links.host);
    const relayedCalls: string[] = [];
    const relayedRouter = routeSessionPeers(idleDeviceLink(relayedCalls), relayedPair.links.controller);
    const relayedOpen = relayedRouter.openLink('a-host', openPayload);
    setTimeout(relayedPair.connect, 2_800);
    await vi.advanceTimersByTimeAsync(2_800);
    await expect(relayedOpen).resolves.toMatchObject({ appVersion: 'host' });
    expect(relayedCalls).toEqual([]);

    const { links } = pair();
    const sessionCalls: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const op = (args?.[0] as { op?: string } | undefined)?.op;
      sessionCalls.push(op ? `${channel}:${op}` : channel);
      links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'session' });
    });
    const dlCalls: string[] = [];
    let hostReturnStalled = true;
    let hostPending = true;
    let releasePreStallCall!: () => void;
    const preStallGate = new Promise<void>((resolve) => { releasePreStallCall = resolve; });
    const old = idleDeviceLink(dlCalls, 4);
    old.isLinkReady = (dst) => dst === 'a-host' || dst === 'other-host';
    old.isOutboundExplicitlyClosed = () => false;
    old.hasPendingRequestsTo = (dst) => dst === 'a-host' && hostPending;
    old.closeLink = (dst, reason) => { dlCalls.push(`device-link:closeLink:${dst}:${reason}`); };
    old.invoke = async (dst, payload) => {
      const op = (payload.args?.[0] as { op?: string } | undefined)?.op;
      dlCalls.push(`device-link:invoke:${dst}:${op ? `${payload.channel}:${op}` : payload.channel}`);
      if (dst === 'a-host' && op === 'pre-stall') {
        await preStallGate;
        return { ok: true, result: 'pre-stall-device-link' };
      }
      if (dst === 'a-host' && hostReturnStalled) {
        const timeout = new DeviceLinkError('INVOKE_TIMEOUT', 'return path blocked behind large response');
        timeout.inFlight = true;
        throw timeout;
      }
      return { ok: true, result: 'device-link' };
    };
    const router = routeSessionPeers(old, links.controller);
    const preStallInFlight = router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'pre-stall' }] });
    await vi.advanceTimersByTimeAsync(10);
    await expect(
      router.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }).catch(async (err) => {
        await expect(router.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
        throw err;
      }),
    ).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    expect(links.controller.ownsOutbound('a-host')).toBe(false);
    await expect(router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [] }] })).resolves.toEqual({ ok: true, result: 'session' });
    await expect(router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'session' });
    releasePreStallCall();
    await expect(preStallInFlight).resolves.toEqual({ ok: true, result: 'pre-stall-device-link' });
    await expect(router.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    await vi.advanceTimersByTimeAsync(10);
    hostReturnStalled = false;
    await expect(router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'send' }] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(router.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(router.invoke('other-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'device-link' });
    hostPending = false;
    await expect(router.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(links.controller.ownsOutbound('a-host')).toBe(true);
    router.closeLink('a-host', 'user');
    expect(sessionCalls).toEqual(['maker:remote-agent:v1:poll', 'maker:remote-agent:v1:caps', 'local-db:sessions:list']);
    expect(dlCalls).toContain('device-link:closeLink:a-host:user');
  });

  it('waits for the session of a peer that just connected instead of settling on Device Link, and only within the grace period', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const connectedAt = new Map<string, number>([['a-host', performance.now()]]);
    const { links, connect } = pair({ connected: false, connectedAt: (id) => connectedAt.get(id) ?? null });
    answerOnSession(links.host);
    const calls: string[] = [];
    const controller = routeSessionPeers(idleDeviceLink(calls), links.controller);
    const probe = controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [] });
    const opened = controller.openLink('a-host', openPayload);
    setTimeout(connect, 20);
    await vi.advanceTimersByTimeAsync(20);
    await expect(probe).resolves.toEqual({ ok: true, result: 'session' });
    await expect(opened).resolves.toMatchObject({ appVersion: 'host' });
    expect(calls).toEqual([]);
    void controller.invoke('offline-peer', { channel: 'device-link:remote-desktop:v1', args: [] });
    expect(calls).toEqual(['device-link:invoke:offline-peer']);
    connectedAt.set('c-old', performance.now() - 1450.25);
    const late = controller.openLink('c-old', openPayload);
    await vi.advanceTimersByTimeAsync(49);
    expect(calls).toEqual(['device-link:invoke:offline-peer']);
    await vi.advanceTimersByTimeAsync(1);
    await expect(late).resolves.toMatchObject({ appVersion: 'dl' });
    void controller.invoke('c-old', { channel: 'device-link:remote-desktop:v1', args: [] });
    expect(calls).toEqual(['device-link:invoke:offline-peer', 'device-link:openLink:c-old', 'device-link:invoke:c-old']);
  });

  it('connects first to an online peer it has no connection to yet, so the first link starts on the session', async () => {
    const connectedAt = new Map<string, number>([['c-old', performance.now() - 5000]]);
    const online = new Set(['a-host', 'c-old', 'd-gone']);
    const dialed: string[] = [];
    const { links, connect } = pair({ connected: false, connectedAt: (id) => connectedAt.get(id) ?? null,
      agentNetPeer: (id) => (online.has(id) ? 'online' : null),
      connect: async (id) => {
        dialed.push(id);
        if (id !== 'a-host') return false;
        connectedAt.set(id, performance.now()); setTimeout(connect, 20); return true;
      } });
    answerOnSession(links.host);
    const calls: string[] = [];
    const controller = routeSessionPeers(idleDeviceLink(calls), links.controller);
    const opens = await Promise.all(Array.from({ length: 4 }, () => controller.openLink('a-host', { ...openPayload })));
    expect(opens.map(accepted => accepted.appVersion)).toEqual(['host', 'host', 'host', 'host']);
    expect(links.controller.getPeerLinkGeneration('a-host')).toBe(1);
    await expect(controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    expect(dialed).toEqual(['a-host']);
    expect(calls).toEqual([]);
    void controller.openLink('offline-peer', openPayload);
    expect(calls).toEqual(['device-link:openLink:offline-peer']);
    void controller.openLink('c-old', openPayload);
    expect(calls).toEqual(['device-link:openLink:offline-peer', 'device-link:openLink:c-old']);
    const goneAt = performance.now();
    await expect(controller.openLink('d-gone', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
    expect(performance.now() - goneAt).toBeLessThan(500);
    expect(dialed).toEqual(['a-host', 'd-gone']);
  });

  it('keeps the next wait alive when a previous dial fails late', async () => {
    vi.useFakeTimers();
    try {
      const dials: ((connected: boolean) => void)[] = [];
      const { links, connect } = pair({ connected: false, agentNetPeer: () => 'online',
        connect: () => new Promise<boolean>(resolve => dials.push(resolve)) });
      answerOnSession(links.host);
      const calls: string[] = [];
      const client = routeSessionPeers(idleDeviceLink(calls), links.controller);
      const first = client.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(first).resolves.toMatchObject({ appVersion: 'dl' });
      const second = client.openLink('a-host', openPayload);
      expect(dials).toHaveLength(2);
      dials[0](false);
      await vi.advanceTimersByTimeAsync(0);
      connect();
      dials[1](true);
      await expect(second).resolves.toMatchObject({ appVersion: 'host' });
      expect(calls).toEqual(['device-link:openLink:a-host']);
    } finally { vi.useRealTimers(); }
  });

  it('gives previously session-capable peers the full relay grace window on reconnect instead of falling back at 1.5s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const connectedAt = new Map<string, number>();
      let resolveDial!: (connected: boolean) => void;
      const { links, sessions, connect } = pair({
        connected: true,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        controllerPath: () => 'relay',
        agentNetPeer: () => 'online',
        connect: () => new Promise<boolean>((resolve) => { resolveDial = resolve; }),
      });
      answerOnSession(links.host);
      const calls: string[] = [];
      const client = routeSessionPeers(idleDeviceLink(calls), links.controller);

      await expect(client.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      connectedAt.delete('a-host');

      const reopening = client.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toEqual([]);
      connectedAt.set('a-host', performance.now());
      resolveDial(true);
      await vi.advanceTimersByTimeAsync(200);
      connect();
      await vi.advanceTimersByTimeAsync(0);
      await expect(reopening).resolves.toMatchObject({ appVersion: 'host' });
      expect(calls).toEqual([]);

      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      connectedAt.delete('a-host');
      const failedReconnect = client.openLink('a-host', openPayload);
      resolveDial(false);
      await vi.advanceTimersByTimeAsync(0);
      await expect(failedReconnect).resolves.toMatchObject({ appVersion: 'dl' });
      expect(calls).toEqual(['device-link:openLink:a-host']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the re-open of a peer that attested Agent-Net on its session once it arrives, and on the main connection otherwise', async () => {
    const connectedAt = new Map<string, number>([['c-old', performance.now() - 5000]]);
    const { links, connect } = pair({ connected: false, connectedAt: (id) => connectedAt.get(id) ?? null });
    answerOnSession(links.host);
    let primaryOpens = 0;
    const primary = async () => { primaryOpens++; return { appVersion: 'dl', allowlistHash: 'dl' }; };
    const opening = links.controller.openAttested('a-host', openPayload, undefined, primary);
    setTimeout(connect, 20);
    await expect(opening).resolves.toMatchObject({ appVersion: 'host' });
    expect(primaryOpens).toBe(0);
    expect(links.controller.ownsOutbound('a-host')).toBe(true);
    const oldAt = performance.now();
    await expect(links.controller.openAttested('c-old', openPayload, undefined, primary)).resolves.toMatchObject({ appVersion: 'dl' });
    expect(performance.now() - oldAt).toBeLessThan(500);
    expect(primaryOpens).toBe(1);
  });

  it('takes pushes only on a control link except the unlinked ones, sends those on the session, and renews remote desktop on control', async () => {
    const { links, sessions, controllerLanes } = pair();
    answerOnSession(links.host);
    const received: string[] = [];
    links.controller.onFrame((env) => { if (env.kind === 'push') received.push((env.payload as { channel: string }).channel); });
    const hostPushes: string[] = [];
    links.host.onFrame((env) => { if (env.kind === 'push') hostPushes.push((env.payload as { channel: string }).channel); });
    links.host.sendPush('b-controller', 'maker:event', { text: 'x' });
    sessions.host!.push('device-link:remote-control-consent', { channel: 'device-link:voice:dictionary:sync-state', payload: { v: 1 } });
    links.host.sendPush('b-controller', 'device-link:remote-control-consent', { op: 'request' });
    links.host.sendPush('b-controller', 'device-link:voice:dictionary:sync-state', { v: 1 });
    await vi.waitFor(() => expect(received).toEqual(['device-link:remote-control-consent', 'device-link:voice:dictionary:sync-state']));
    const calls: string[] = [];
    const deviceLink = { ...idleDeviceLink(calls), sendPush: (dst: string) => calls.push(`device-link:sendPush:${dst}`) } as unknown as DeviceLinkClient;
    const controller = routeSessionPeers(deviceLink, links.controller);
    controller.sendPush('a-host', 'device-link:remote-control-consent', { op: 'request' });
    controller.sendPush('a-host', 'device-link:voice:dictionary:sync-state', { v: 1 });
    controller.sendPush('a-host', 'maker:event', { text: 'y' });
    await vi.waitFor(() => expect(hostPushes).toEqual(['device-link:remote-control-consent', 'device-link:voice:dictionary:sync-state']));
    expect(calls).toEqual(['device-link:sendPush:a-host']);
    await controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;
    await controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [{ op: 'heartbeat', lease: 'l' }] });
    expect(controllerLanes).toEqual(['control']);
    controllerLanes.length = 0;
    await controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [{ op: 'frame', lease: 'l' }] });
    expect(controllerLanes).toEqual(['normal']);
    links.host.sendPush('b-controller', 'maker:event', { text: 'z' });
    await vi.waitFor(() => expect(received).toEqual(['device-link:remote-control-consent', 'device-link:voice:dictionary:sync-state', 'maker:event']));
  });

  it('keeps the blocks of one upload in send order on the background lane, the small last one too', async () => {
    const { links, controllerLanes } = pair();
    const order: number[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      order.push((env.payload as { args: [{ block: number }] }).args[0].block);
      links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: '{}' });
    });
    await links.controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;
    const write = (block: number, bytes: number) => links.controller.invoke('a-host', { channel: 'device-link:file-peer',
      args: [{ action: 'stream-rpc', connection: '00000000-0000-4000-8000-000000000000', block, payload: '{}', body: 'A'.repeat(bytes) }] });
    await Promise.all([write(0, 1_398_104), write(1, 1_398_104), write(2, 4_096)]);
    expect(order).toEqual([0, 1, 2]);
    expect([...new Set(controllerLanes)]).toEqual(['background']);
  });

  it('sends remote-agent upload chunks on the background lane and the other remote-agent calls on the normal lane', async () => {
    const { links, controllerLanes } = pair();
    answerOnSession(links.host);
    await links.controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;
    await links.controller.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'upload', uploadId: 'u1', index: 0, data: 'AAAA' }] });
    expect(controllerLanes).toEqual(['background']);
    controllerLanes.length = 0;
    await links.controller.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [], waitMs: 0 }] });
    expect(controllerLanes).toEqual(['normal']);
  });

  it('reports a new stream per session and keeps the session generation for its offline event', async () => {
    const { links, sessions, connect } = pair();
    answerOnSession(links.host);
    const calls: string[] = [];
    const controller = routeSessionPeers(idleDeviceLink(calls, 5), links.controller);
    const streams: string[] = [];
    controller.onPeerStreamAccepted((_peer, streamId) => streams.push(streamId));
    const offline: Array<{ event: number; current: number }> = [];
    controller.onPeerRouteStateChanged((change) => {
      if (change.state === 'offline') offline.push({ event: change.linkGeneration, current: controller.getPeerLinkGeneration(change.deviceId) });
    });
    await controller.openLink('a-host', openPayload);
    controller.closeLink('a-host', 'user');
    await controller.openLink('a-host', openPayload);
    sessions.controller!.dispose('DEVICE_OFFLINE'); sessions.host!.dispose('DEVICE_OFFLINE');
    expect(offline).toEqual([{ event: 2, current: 2 }]);
    connect();
    await controller.openLink('a-host', openPayload);
    expect(streams).toHaveLength(3);
    expect(streams[1]).toBe(streams[0]);
    expect(streams[2]).not.toBe(streams[0]);
    expect(calls).toEqual([]);
  });

  it('hands the control direction back to Device Link once a re-open lands there, and keeps the session generation for a dropped inbound link', async () => {
    const { links, sessions, connect } = pair();
    answerOnSession(links.host);
    const calls: string[] = [];
    let deviceLinkReady = false;
    const legacy = { getPeerLinkGeneration: () => 9 };
    const deviceLink = {
      ...idleDeviceLink(calls, 9),
      isLinkReady: () => deviceLinkReady,
      isOutboundExplicitlyClosed: () => false,
      closeLink: (dst: string, reason: string) => { calls.push(`device-link:closeLink:${dst}:${reason}`); },
      sendLinkAccept: () => {},
      connectionFor: () => legacy,
    } as unknown as DeviceLinkClient;
    const controller = routeSessionPeers(deviceLink, links.controller);
    const dropSession = () => { sessions.controller!.dispose('DEVICE_OFFLINE'); sessions.host!.dispose('DEVICE_OFFLINE'); };
    const reopenOnDeviceLink = async () => {
      await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
      deviceLinkReady = true;
    };

    await controller.openLink('a-host', openPayload);
    controller.closeLink('a-host', 'user');
    expect(controller.isOutboundExplicitlyClosed('a-host')).toBe(true);
    dropSession();
    await reopenOnDeviceLink();
    expect(controller.isOutboundExplicitlyClosed('a-host')).toBe(false);

    deviceLinkReady = false;
    connect();
    await controller.openLink('a-host', openPayload);
    dropSession();
    expect(controller.needsLinkRecovery('a-host')).toBe(true);
    await reopenOnDeviceLink();
    expect(controller.needsLinkRecovery('a-host')).toBe(false);
    controller.closeLink('a-host', 'user');
    expect(calls).toEqual(['device-link:openLink:a-host', 'device-link:openLink:a-host', 'device-link:closeLink:a-host:user']);

    const host = routeSessionPeers(deviceLink, links.host);
    const seen: Array<{ event: number; current: number }> = [];
    host.onPeerRouteStateChanged((change) => {
      seen.push({ event: change.linkGeneration, current: host.connectionFor(change.deviceId).getPeerLinkGeneration(change.deviceId) });
    });
    connect();
    await links.controller.openLink('a-host', openPayload);
    dropSession();
    expect(seen).toEqual([{ event: 3, current: 3 }]);
  });

  it('carries a guest link to a shared provider over its session with the cross-account encoding of Device Link', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host'), guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const connectedAt = new Map<string, number>();
    let dialed = 0;
    const { links, bytes, connect, sessions } = pair({ connected: false, hostKey, controllerKey: guestKey, connectedAt: (id) => connectedAt.get(id) ?? null,
      controllerEpoch: (id) => (id === hostKey ? 11 : 3),
      agentNetPeer: (id) => (id === hostKey ? 'online' : null),
      connect: async (id) => { dialed++; connectedAt.set(id, performance.now()); setTimeout(connect, 20); return true; } });
    const hostFrames: Envelope[] = [];
    const big = 'event text '.repeat(20_000);
    links.host.onFrame((env) => {
      hostFrames.push(env);
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        links.host.sendPush(env.src!, 'maker:event', { text: big });
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: listResult(200) });
      }
    });
    const pushes: Envelope[] = [];
    links.controller.onFrame((env) => { if (env.kind === 'push') pushes.push(env); });
    const calls: string[] = [];
    const shareConnection = { getStatus: () => 'online', getConnectionEpoch: () => 11,
      isLinkReady: () => false, needsLinkRecovery: () => false, getReliableSendQueueDepth: () => 0 } as unknown as DeviceLinkClient;
    const deviceLink = {
      onPresenceChanged: () => () => {},
      isLinkReady: () => false, needsLinkRecovery: () => false, hasPendingRequestsTo: () => false, getReliableSendQueueDepth: () => 0,
      openLink: async () => { calls.push('device-link:openLink'); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async () => { calls.push('device-link:invoke'); return { ok: true, result: 'device-link' }; },
      connectionFor: (id: string) => (id === hostKey ? shareConnection : deviceLink),
    } as unknown as DeviceLinkClient;
    const guest = routeSessionPeers(deviceLink, links.controller);
    expect(guest.connectionFor(hostKey)).toBe(shareConnection);
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(dialed).toBe(1);
    expect(calls).toEqual([]);
    expect(hostFrames[0]).toMatchObject({ kind: 'link-open', src: guestKey });
    expect((hostFrames[0].payload as { capabilities?: string[] }).capabilities ?? []).toEqual([]);
    for (let read = 0; read < 2; read++) {
      await expect(guest.invoke(hostKey, { channel: 'local-db:sessions:list', args: [{ limit: 200 }] })).resolves.toEqual({ ok: true, result: listResult(200) });
    }
    expect(hostFrames.filter((env) => env.kind === 'invoke').map((env) => (env.payload as { transfer?: unknown }).transfer)).toEqual([undefined, undefined]);
    await vi.waitFor(() => expect(pushes).toHaveLength(2));
    expect(pushes[0]).toMatchObject({ src: hostKey, payload: { channel: 'maker:event', payload: { text: big } } });
    expect(bytes.toController).toBeGreaterThan(2 * (big.length + JSON.stringify(listResult(200)).length));
    const view = guest.connectionFor(hostKey);
    expect(view).not.toBe(guest);
    expect(view.getStatus()).toBe('online');
    expect(view.getConnectionEpoch()).toBe(11);
    expect(view.isLinkReady(hostKey)).toBe(true);
    expect(view.getPeerLinkGeneration(hostKey)).toBe(1);
    const offline: DeviceLinkPeerRouteStateChanged[] = [];
    links.controller.onPeerRouteStateChanged((change) => offline.push(change));
    sessions.controller!.dispose('DEVICE_OFFLINE');
    expect(offline).toEqual([{ deviceId: hostKey, state: 'offline', connectionEpoch: 11, linkGeneration: 1 }]);
    void guest.openLink(providerShareHostPeer('share-2', 'a-host'), openPayload);
    expect(calls).toEqual(['device-link:openLink']);
    expect(dialed).toBe(1);
  });

  it('upgrades an already-open Device Link provider share onto its Agent-Net session once pending requests drain', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host'), guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const connectedAt = new Map<string, number>();
    let dialed = 0, pending = true;
    const { links, connect } = pair({
      connected: false, hostKey, controllerKey: guestKey,
      connectedAt: (id) => connectedAt.get(id) ?? null,
      agentNetPeer: (id) => (id === hostKey ? 'online' : null),
      connect: async (id) => { dialed++; connectedAt.set(id, performance.now()); queueMicrotask(connect); return true; },
    });
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'session-host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'agent-net-session' });
    });
    const calls: string[] = [];
    const deviceLink = {
      onPresenceChanged: () => () => {},
      isLinkReady: (id: string) => id === hostKey,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: (id: string) => id === hostKey && pending,
      getReliableSendQueueDepth: () => 0,
      openLink: async () => { calls.push('device-link:openLink'); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async () => { calls.push('device-link:invoke'); return { ok: true, result: 'device-link' }; },
      connectionFor: () => deviceLink,
    } as unknown as DeviceLinkClient;
    const guest = routeSessionPeers(deviceLink, links.controller);
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'device-link' });
    expect(dialed).toBe(0);
    expect(calls).toEqual(['device-link:openLink', 'device-link:invoke']);
    pending = false;
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'session-host' });
    expect(dialed).toBe(1);
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    expect(calls).toEqual(['device-link:openLink', 'device-link:invoke']);
  });

  it('bypasses a recovering or return-stalled Device Link for scoped peer reads when a live session exists, retires old DL on handoff, and suppresses superseded host link-close', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host');
    const guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const pureV1Key = providerShareHostPeer('share-v1-only', 'v1-host');
    const { links } = pair({ hostKey, controllerKey: guestKey });
    const sessionCalls: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'session-host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        const payload = env.payload as InvokePayload;
        const op = (payload.args?.[0] as { op?: string } | undefined)?.op;
        sessionCalls.push(op ? `${payload.channel}:${op}` : payload.channel);
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'agent-net-session' });
      }
    });

    const dlCalls: string[] = [];
    let pending = true;
    let ready = true;
    let needsRecovery = false;
    let stallReturn = true;
    const targetFrameHandlers = new Set<(env: Envelope) => unknown>();
    const deviceLink = {
      onPresenceChanged: () => () => {},
      onFrame: (cb: (env: Envelope) => unknown) => { targetFrameHandlers.add(cb); return () => targetFrameHandlers.delete(cb); },
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      getPeerLinkGeneration: () => 1,
      isLinkReady: (id: string) => id === hostKey ? ready : id === pureV1Key,
      needsLinkRecovery: (id: string) => id === hostKey && needsRecovery,
      hasPendingRequestsTo: (id: string) => id === hostKey && pending,
      isOutboundExplicitlyClosed: () => false,
      getReliableSendQueueDepth: () => 0,
      closeLink: (dst: string, reason: string) => {
        dlCalls.push(`device-link:closeLink:${dst}:${reason}`);
        if (dst === hostKey) { ready = false; needsRecovery = false; }
      },
      openLink: async (dst: string) => { dlCalls.push(`device-link:openLink:${dst}`); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async (dst: string, payload: InvokePayload) => {
        dlCalls.push(`device-link:invoke:${dst}:${payload.channel}`);
        if (dst === hostKey && stallReturn) {
          throw new DeviceLinkError('INVOKE_TIMEOUT', 'stalled old DL return path');
        }
        return { ok: true, result: 'device-link' };
      },
      connectionFor: () => deviceLink,
    } as unknown as DeviceLinkClient;

    const handoffs: string[] = [];
    const guest = routeSessionPeers(deviceLink, links.controller, undefined, {
      onSessionHandoff: (dst) => handoffs.push(dst),
    });

    await expect(guest.invoke(hostKey, { channel: 'local-db:sessions:list', args: [] })).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [] }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    stallReturn = false;
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'send' }] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(guest.invoke(pureV1Key, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'device-link' });

    ready = false; needsRecovery = true;
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [] }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });

    ready = true; needsRecovery = false; pending = false;
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'session-host' });
    expect(links.controller.ownsOutbound(hostKey)).toBe(true);
    expect(ready).toBe(false);
    expect(handoffs).toEqual([hostKey]);
    expect(dlCalls).toContain(`device-link:closeLink:${hostKey}:transport-timeout`);
    expect(sessionCalls).toEqual(['maker:remote-agent:v1:poll', 'maker:remote-agent:v1:caps', 'maker:remote-agent:v1:poll']);

    const hostTargetFrames = new Set<(env: Envelope) => unknown>();
    const hostTarget = {
      onPresenceChanged: () => () => {},
      onFrame: (cb: (env: Envelope) => unknown) => { hostTargetFrames.add(cb); return () => hostTargetFrames.delete(cb); },
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
    } as unknown as DeviceLinkClient;
    const hostRouter = routeSessionPeers(hostTarget, links.host);
    const hostSeenCloses: string[] = [];
    hostRouter.onFrame((env) => {
      if (env.kind === 'link-close') hostSeenCloses.push(`${env.src}:${(env.payload as { reason?: string })?.reason}`);
    });
    expect(links.host.ownsInbound(guestKey)).toBe(true);
    for (const cb of hostTargetFrames) cb({ v: 1, kind: 'link-close', src: guestKey, payload: { reason: 'user' } } as Envelope);
    expect(hostSeenCloses).toEqual([]);
    guest.closeLink(hostKey, 'user');
    await vi.waitFor(() => expect(hostSeenCloses).toEqual([`${guestKey}:user`]));
  });

  it('opens attested scoped peers on their Agent-Net session when available or connecting, and falls back immediately for pure V1 scoped peers', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host');
    const guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const pureV1Key = providerShareHostPeer('share-v1', 'v1-host');
    const connectedAt = new Map<string, number>();
    const { links, connect } = pair({
      connected: false, hostKey, controllerKey: guestKey,
      connectedAt: (id) => connectedAt.get(id) ?? null,
      agentNetPeer: (id) => (id === hostKey ? 'online' : null),
      connect: async (id) => {
        if (id !== hostKey) return false;
        connectedAt.set(id, performance.now());
        queueMicrotask(connect);
        return true;
      },
    });
    answerOnSession(links.host);
    let primaryOpens = 0;
    const primary = async () => { primaryOpens += 1; return { appVersion: 'dl', allowlistHash: 'dl' }; };
    await expect(links.controller.openAttested(pureV1Key, openPayload, undefined, primary)).resolves.toMatchObject({ appVersion: 'dl' });
    expect(primaryOpens).toBe(1);
    await expect(links.controller.openAttested(hostKey, openPayload, undefined, primary)).resolves.toMatchObject({ appVersion: 'host' });
    expect(primaryOpens).toBe(1);
    expect(links.controller.ownsOutbound(hostKey)).toBe(true);
  });

  it('caps scoped openAttested total wait across dial and post-dial session wait to a single deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const hostKey = providerShareHostPeer('share-budget', 'a-host');
      const guestKey = providerShareGuestPeer('share-budget', 'member-1', 'g-guest');
      const connectedAt = new Map<string, number>();
      const { links } = pair({
        connected: false, hostKey, controllerKey: guestKey,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        agentNetPeer: (id) => (id === hostKey ? 'online' : null),
        connect: async (id) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2_800));
          connectedAt.set(id, performance.now());
          return true;
        },
      });
      const startedAt = performance.now();
      let primaryOpens = 0;
      const openPromise = links.controller.openAttested(hostKey, openPayload, undefined, async () => {
        primaryOpens += 1;
        return { appVersion: 'dl-fallback', allowlistHash: 'dl' };
      });
      await vi.advanceTimersByTimeAsync(3_100);
      await expect(openPromise).resolves.toMatchObject({ appVersion: 'dl-fallback' });
      expect(primaryOpens).toBe(1);
      expect(performance.now() - startedAt).toBeLessThanOrEqual(3_100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes new writes to session atomically during handoff and defers retiring old DL until its send queue drains', async () => {
    const hostKey = providerShareHostPeer('share-race', 'a-host');
    const guestKey = providerShareGuestPeer('share-race', 'member-1', 'g-guest');
    const { links } = pair({ hostKey, controllerKey: guestKey });
    let releaseAccept: (() => void) | null = null;
    const sessionCalls: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        releaseAccept = () => links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'session-host', allowlistHash: 'h' });
      }
      if (env.kind === 'invoke') {
        const p = env.payload as InvokePayload;
        sessionCalls.push(p.channel);
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'agent-net-session' });
      }
    });

    let ready = true;
    let queueDepth = 0;
    const sendProgressListeners = new Set<(peer: string) => void>();
    const dlInvokes: string[] = [];
    const dlCloses: string[] = [];
    const deviceLink = {
      onPresenceChanged: () => () => {},
      onFrame: () => () => {},
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: (cb: (peer: string) => void) => { sendProgressListeners.add(cb); return () => sendProgressListeners.delete(cb); },
      getPeerLinkGeneration: () => 1,
      isLinkReady: (id: string) => id === hostKey && ready,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: () => false,
      isOutboundExplicitlyClosed: () => false,
      getReliableSendQueueDepth: (id: string) => (id === hostKey ? queueDepth : 0),
      closeLink: (dst: string, reason: string) => {
        dlCloses.push(`${dst}:${reason}`);
        if (dst === hostKey) ready = false;
      },
      openLink: async () => ({ appVersion: 'dl', allowlistHash: 'dl' }),
      invoke: async (_dst: string, payload: InvokePayload) => {
        dlInvokes.push(payload.channel);
        return { ok: true, result: 'device-link' };
      },
      connectionFor: () => deviceLink,
    } as unknown as DeviceLinkClient;

    const guest = routeSessionPeers(deviceLink, links.controller);
    const handoffOpen = guest.openLink(hostKey, openPayload);
    await vi.waitFor(() => expect(releaseAccept).not.toBeNull());

    const duringHandoffWrite = guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'send' }] });
    expect(dlInvokes).toEqual([]);

    queueDepth = 1;
    releaseAccept!();
    await expect(handoffOpen).resolves.toMatchObject({ appVersion: 'session-host' });
    await expect(duringHandoffWrite).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    expect(sessionCalls).toEqual(['maker:remote-agent:v1']);
    expect(dlInvokes).toEqual([]);
    expect(dlCloses).toEqual([]);

    queueDepth = 0;
    for (const cb of sendProgressListeners) cb(hostKey);
    expect(dlCloses).toEqual([`${hostKey}:transport-timeout`]);
  });

  it('lets coalesced Agent-Net listing callers receive a slowly arriving body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links, sessions, bodies } = pair({ holdBodies: true });
      const payload = { channel: 'local-db:sessions:list', args: [] };
      const response = { ok: true, result: { preview: 'x'.repeat(140_000) } };
      const invokes = vi.fn();
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        if (env.kind === 'invoke') {
          invokes();
          sessions.host!.respond(env.id!, { ok: true, result: response });
        }
      });
      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      const first = links.controller.invoke('a-host', payload, 100).catch((error) => error);
      await vi.advanceTimersByTimeAsync(20);
      const joined = links.controller.invoke('a-host', payload, 100).catch((error) => error);
      expect(invokes).toHaveBeenCalledTimes(1);
      expect(bodies).toHaveLength(1);
      const body = bodies[0]!;
      body.deliver(body.data.subarray(0, 4096));
      await vi.advanceTimersByTimeAsync(150);
      const lateJoin = links.controller.invoke('a-host', payload, 100).catch((error) => error);
      expect(invokes).toHaveBeenCalledTimes(1);
      body.deliver(body.data.subarray(4096));
      body.deliver(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(await first).toEqual(response);
      expect(await joined).toEqual(response);
      expect(await lateJoin).toEqual(response);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent session listing reads and piggybacks retired read request ids after timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links } = pair({ requestTimeoutMs: 500 });
      const seenInvokes: Array<{ id: string; payload: InvokePayload }> = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        if (env.kind === 'invoke') seenInvokes.push({ id: env.id!, payload: env.payload as InvokePayload });
      });
      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      const timedOutA = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }).catch((e) => e);
      const timedOutB = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [20, 'all', { includePinned: false }] }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(seenInvokes).toHaveLength(1);
      const firstId = seenInvokes[0]!.id;

      await vi.advanceTimersByTimeAsync(600);
      expect(await timedOutA).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(await timedOutB).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      const retry = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(seenInvokes).toHaveLength(2);
      expect(seenInvokes[1]!.payload.transfer?.retired).toEqual([firstId]);
      links.host.sendInvokeResult('b-controller', seenInvokes[1]!.id, { ok: true, result: listResult(5) });
      await vi.advanceTimersByTimeAsync(0);
      await expect(retry).resolves.toEqual({ ok: true, result: listResult(5) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues a 1500ms co-waiter hatched 5ms after a 350ms timeout without extending sub-100ms deadlines', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links } = pair({ requestTimeoutMs: 5_000 });
      let nextDelay: () => number = () => 600;
      const seenInvokes: Array<{ id: string; payload: InvokePayload }> = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') {
          links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        }
        if (env.kind === 'invoke') {
          const id = env.id!;
          seenInvokes.push({ id, payload: env.payload as InvokePayload });
          const delay = nextDelay();
          setTimeout(() => {
            links.host.sendInvokeResult('b-controller', id, { ok: true, result: listResult(3) });
          }, delay);
        }
      });
      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      let shortSettledAt: number | null = null;
      let longSettledAt: number | null = null;
      const startedAt = performance.now();
      const shortCall = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [] }, 350)
        .then(
          (v) => ({ ok: true as const, v }),
          (e) => {
            shortSettledAt = Math.round(performance.now() - startedAt);
            return { ok: false as const, e };
          },
        );
      await vi.advanceTimersByTimeAsync(5);
      const longCall = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [] }, 1_500)
        .then(
          (v) => {
            longSettledAt = Math.round(performance.now() - startedAt);
            return { ok: true as const, v };
          },
          (e) => ({ ok: false as const, e }),
        );

      await vi.advanceTimersByTimeAsync(350);
      expect(await shortCall).toMatchObject({ ok: false, e: { code: 'INVOKE_TIMEOUT' } });
      expect(shortSettledAt).toBeGreaterThanOrEqual(350);
      expect(shortSettledAt).toBeLessThan(370);
      expect(longSettledAt).toBeNull();

      await vi.advanceTimersByTimeAsync(620);
      const longRes = await longCall;
      expect(longRes).toEqual({ ok: true, v: { ok: true, result: listResult(3) } });
      expect(longSettledAt).toBeLessThanOrEqual(1_000);
      expect(seenInvokes).toHaveLength(2);
      expect(seenInvokes[1]!.payload.transfer?.retired).toEqual([seenInvokes[0]!.id]);

      const subDelays = [400, 90];
      nextDelay = () => subDelays.shift() ?? 90;
      const subStart = performance.now();
      let subBSettledAt: number | null = null;
      const subA = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [50] }, 350)
        .catch((e) => e);
      await vi.advanceTimersByTimeAsync(5);
      const subB = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [50] }, 380)
        .catch((e) => {
          subBSettledAt = Math.round(performance.now() - subStart);
          return e;
        });
      await vi.advanceTimersByTimeAsync(390);
      expect(await subA).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(await subB).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(subBSettledAt).not.toBeNull();
      expect(subBSettledAt!).toBeLessThanOrEqual(395);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes mobile companion voice call live ops on the control lane, delivers audio pushes, and skips replay for ephemeral frames on break', async () => {
    const { links, sessions, controllerLanes } = pair();
    const receivedPushes: Envelope[] = [];
    links.controller.onFrame((env) => {
      if (env.kind === 'push') receivedPushes.push(env);
    });

    let holdAudioInvoke = false;
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke') {
        const payload = env.payload as InvokePayload;
        const req = payload.args?.[0] as { op?: string } | undefined;
        if (payload.channel === DL_VOICE_CALL_CHANNEL && req?.op === 'audio' && holdAudioInvoke) {
          return;
        }
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: { op: req?.op ?? null } });
      }
    });

    await links.controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;

    for (const req of [
      { op: 'start', callId: 'call-1', botId: 'bot-1', sessionId: 'sess-1' },
      { op: 'audio', callId: 'call-1', inputGeneration: 1, pcmBase64: 'AAAA' },
      { op: 'interrupt', callId: 'call-1', position: { itemId: 'item-1', playedMs: 250 } },
      { op: 'ping', callId: 'call-1' },
    ]) {
      const res = await links.controller.invoke('a-host', {
        channel: DL_VOICE_CALL_CHANNEL,
        args: [req],
      });
      expect(res.ok).toBe(true);
    }
    expect(controllerLanes.length).toBeGreaterThanOrEqual(4);
    expect(controllerLanes.every((lane) => lane === 'control')).toBe(true);

    const pcmBase64 = Buffer.alloc(4800, 0x2a).toString('base64');
    links.host.sendPush('b-controller', DL_VOICE_CALL_EVENT_CHANNEL, {
      callId: 'call-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-1',
        pcmBase64,
        sampleRate: 24_000,
        done: false,
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(receivedPushes).toHaveLength(1);
    expect(receivedPushes[0]!.payload).toMatchObject({
      channel: DL_VOICE_CALL_EVENT_CHANNEL,
      payload: {
        callId: 'call-1',
        event: { type: 'realtime-audio-chunk', itemId: 'item-1', pcmBase64, sampleRate: 24_000, done: false },
      },
    });

    holdAudioInvoke = true;
    const inFlightAudio = links.controller
      .invoke('a-host', {
        channel: DL_VOICE_CALL_CHANNEL,
        args: [{ op: 'audio', callId: 'call-1', inputGeneration: 1, pcmBase64: 'BBBB' }],
      }, 2_000)
      .catch((err) => err);
    await new Promise((r) => setTimeout(r, 10));
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    const audioErr = await inFlightAudio;
    expect(audioErr).toBeInstanceOf(DeviceLinkError);
    expect((audioErr as DeviceLinkError).code).toBe('DEVICE_OFFLINE');
    expect((audioErr as Record<symbol, unknown>)[SESSION_INVOKE_REPLAY]).not.toBe(true);
  });

  it('coalesces concurrent openLink calls across differing timeouts and keeps overlapping inbound link-open offers keyed by requestId', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links, sessions } = pair({ hostInvokeEpoch: () => 'epoch-1' });
      const inboundOpens: Array<{ src: string; id: string }> = [];
      const hostAccepts: unknown[] = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') inboundOpens.push({ src: env.src!, id: env.id! });
      });

      const longOpen = links.controller.openLink('a-host', openPayload, 2_000);
      const shortOpen = links.controller.openLink('a-host', openPayload, 300).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(inboundOpens).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(300);
      expect(await shortOpen).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      await vi.advanceTimersByTimeAsync(200);
      links.host.sendLinkAccept(inboundOpens[0]!.src, inboundOpens[0]!.id, { appVersion: 'host', allowlistHash: 'h1' });
      await vi.advanceTimersByTimeAsync(0);
      const accepted = await longOpen;
      hostAccepts.push(accepted);
      expect(accepted).toMatchObject({ appVersion: 'host', allowlistHash: 'h1', agentNetInvokeEpoch: 'epoch-1', agentNetResumeOnly: true });
      expect(inboundOpens).toHaveLength(1);

      const wireOpen1 = sessions.controller!.open({ ...openPayload, capabilities: ['push-dict'], agentNetResumeOnly: true }, 5_000);
      const wireOpen2 = sessions.controller!.open({ ...openPayload, capabilities: [], agentNetResumeOnly: true }, 5_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(inboundOpens).toHaveLength(3);
      links.host.sendLinkAccept(inboundOpens[1]!.src, inboundOpens[1]!.id, { appVersion: 'host', allowlistHash: 'h2' });
      links.host.sendLinkAccept(inboundOpens[2]!.src, inboundOpens[2]!.id, { appVersion: 'host', allowlistHash: 'h2' });
      await vi.advanceTimersByTimeAsync(0);
      await expect(wireOpen1).resolves.toMatchObject({ agentNetInvokeEpoch: 'epoch-1', agentNetResumeOnly: true });
      await expect(wireOpen2).resolves.toMatchObject({ agentNetInvokeEpoch: 'epoch-1', agentNetResumeOnly: true });
      expect(hostAccepts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('SESSION_REPLACED recovery', () => {
    async function setup(epoch: string | null = 'host') {
      const { links, sessions, connect } = pair({
        hostInvokeEpoch: () => epoch,
        reopenLink: id => { void links.controller.openLink(id, openPayload); },
      });
      const seen: Array<{ id: string; channel: string; args: unknown[]; replay?: true }> = [];
      let replaced = false;
      let accept: (() => void) | undefined;
      links.host.onFrame(env => {
        if (env.kind === 'link-open') {
          accept = () => links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'h' });
          if (!replaced) accept();
        }
        if (env.kind !== 'invoke') return;
        const payload = env.payload as InvokePayload & { [SESSION_INVOKE_REPLAY]?: true };
        const replay = payload[SESSION_INVOKE_REPLAY];
        seen.push({ id: env.id!, channel: payload.channel, args: payload.args ?? [], replay });
        if (replaced) links.host.sendInvokeResult(env.src!, env.id!, replay
          ? { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'result unavailable' } }
          : { ok: true, result: 'applied' });
      });
      await links.controller.openLink('a-host', openPayload);
      const replace = async (beforeAccept?: () => Promise<void>) => {
        await vi.advanceTimersByTimeAsync(0);
        sessions.controller!.dispose('SESSION_REPLACED');
        sessions.host!.dispose('SESSION_REPLACED');
        replaced = true;
        connect();
        const requests = vi.spyOn(sessions.controller!, 'request');
        await vi.advanceTimersByTimeAsync(0);
        await beforeAccept?.();
        accept?.();
        await vi.advanceTimersByTimeAsync(0);
        return requests.mock.calls;
      };
      return { controller: links.controller, seen, replace };
    }

    it.each(['host', null])('resyncs ordered subscription changes on a new link with host epoch %s', async epoch => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const { controller, seen, replace } = await setup(epoch);
        const sub = { channel: 'device-link:subscribe', args: [{ topics: ['sessions', 'session:a'], controllerName: 'test' }] };
        const unsub = { channel: 'device-link:unsubscribe', args: [{ topics: ['session:a'] }] };
        const results = Promise.allSettled([controller.invoke('a-host', sub), controller.invoke('a-host', unsub)]);
        const retries = await replace();
        expect(seen).toHaveLength(4);
        expect(seen.slice(2)).toMatchObject([
          { channel: sub.channel, args: [{ topics: ['sessions'], controllerName: 'test' }], replay: undefined },
          { ...unsub, replay: undefined },
        ]);
        expect(new Set(seen.map(item => item.id)).size).toBe(4);
        expect(retries.map(call => [call[2]?.lane, call[2]?.unordered])).toEqual([['control', false], ['control', false]]);
        expect(await results).toEqual(Array(2).fill({ status: 'fulfilled', value: { ok: true, result: 'applied' } }));
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['device-link:subscribe', 'device-link:unsubscribe'])('does not replay %s over a newer change on acceptance', async channel => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const { controller, seen, replace } = await setup();
        const args = [{ topics: ['sessions'] }];
        const opposite = channel === 'device-link:subscribe' ? 'device-link:unsubscribe' : 'device-link:subscribe';
        const first = controller.invoke('a-host', { channel, args }).catch(error => error);
        let last: Promise<InvokeResultPayload> | undefined;
        controller.onPeerStreamAccepted(() => { last = controller.invoke('a-host', { channel: opposite, args }); });
        await replace();
        expect(seen.map(item => item.channel)).toEqual([channel, opposite]);
        await expect(last).resolves.toEqual({ ok: true, result: 'applied' });
        expect(await first).toMatchObject({ code: 'DEVICE_OFFLINE' });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['device-link:subscribe', 'device-link:unsubscribe'])('respects changes before link acceptance when resyncing %s', async channel => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const { controller, seen, replace } = await setup();
        const args = [{ topics: ['sessions'] }];
        const opposite = channel === 'device-link:subscribe' ? 'device-link:unsubscribe' : 'device-link:subscribe';
        const first = controller.invoke('a-host', { channel, args }).catch(error => error);
        await replace(async () => {
          const last = controller.invoke('a-host', { channel: opposite, args });
          await vi.advanceTimersByTimeAsync(0);
          await expect(last).resolves.toEqual({ ok: true, result: 'applied' });
        });
        expect(seen.map(item => item.channel)).toEqual([channel, opposite]);
        expect(await first).toMatchObject({ code: 'DEVICE_OFFLINE' });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['close', 'disable', 'cancel'] as const)('rechecks subscription intent after acceptance and %s', async change => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const { controller, seen, replace } = await setup();
        const cancelled = new Error('subscription released');
        let current = true;
        const result = controller.invoke('a-host', {
          channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }],
        }, 5_000, { preSend: () => { if (!current) throw cancelled; } }).catch(error => error);
        controller.onPeerStreamAccepted(() => {
          if (change === 'close') controller.closeLink('a-host', 'user');
          if (change === 'disable') {
            controller.noteRemoteControlDisabled('a-host');
            controller.noteRemoteControlEnabled('a-host');
          }
          if (change === 'cancel') current = false;
        });
        expect(await replace()).toHaveLength(0);
        expect(seen).toHaveLength(1);
        if (change === 'cancel') expect(await result).toBe(cancelled);
        else expect(await result).toBeInstanceOf(DeviceLinkError);
        expect(controller.hasPendingRequestsTo('a-host')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([REMOTE_RESOURCE_LIST_CHANNEL, 'maker:schedule:list', 'local-db:history:query', 'sidebar-settings:get-project-aliases'])(
      'reissues %s once as an unordered read with a fresh id', async channel => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
          const { controller, seen, replace } = await setup();
          const result = Promise.allSettled([controller.invoke('a-host', { channel, args: [{ collectionId: 'teammates' }] })]);
          const retries = await replace();
          expect(retries.map(call => call[2]?.unordered)).toEqual([true]);
          expect(seen.map(item => item.replay)).toEqual([undefined, undefined]);
          expect(seen[1]!.id).not.toBe(seen[0]!.id);
          expect(await result).toEqual([{ status: 'fulfilled', value: { ok: true, result: 'applied' } }]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each(['maker:send', 'device-link:wol:wake:v1'])('only looks up an in-flight %s and propagates a missing result', async channel => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const { controller, seen, replace } = await setup();
        const args = channel === 'maker:send' ? ['task', 'hello'] : [{ op: 'wake' }];
        const result = controller.invoke('a-host', { channel, args }).catch(error => error);
        const retries = await replace();
        expect(retries.map(call => call[2]?.unordered)).toEqual([false]);
        expect(seen.map(item => item.replay)).toEqual([undefined, true]);
        expect(seen[1]!.id).toBe(seen[0]!.id);
        expect(await result).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('suppresses spurious offline flicker and retries an in-flight idempotent read once on SESSION_REPLACED while keeping DEVICE_OFFLINE fail-fast', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const states: Array<{ state: string; linkGeneration: number }> = [];
      const seenInvokes: Array<{ id: string; channel: string }> = [];
      let respondImmediately = false;
      let reopenCount = 0;
      const ctx = pair({
        hostInvokeEpoch: () => 'epoch-r',
        reopenLink: (peerId) => {
          reopenCount += 1;
          void links.controller.openLink(peerId, openPayload).catch(() => undefined);
        },
      });
      const { links, sessions, connect } = ctx;
      links.controller.onPeerRouteStateChanged((e) => states.push({ state: e.state, linkGeneration: e.linkGeneration }));
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') {
          links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'h' });
        }
        if (env.kind === 'invoke') {
          seenInvokes.push({ id: env.id!, channel: (env.payload as InvokePayload).channel });
          if (respondImmediately) {
            links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: listResult(2) });
          }
        }
      });

      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      const onRequestWritten = vi.fn();
      const readPromise = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }, 10_000, { onRequestWritten });
      await vi.advanceTimersByTimeAsync(0);
      expect(seenInvokes).toHaveLength(1);
      const firstReadId = seenInvokes[0]!.id;

      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      await vi.advanceTimersByTimeAsync(50);
      expect(states.filter((s) => s.state === 'offline')).toEqual([]);

      respondImmediately = true;
      connect();
      await vi.advanceTimersByTimeAsync(0);

      await expect(readPromise).resolves.toEqual({ ok: true, result: listResult(2) });
      expect(onRequestWritten).toHaveBeenCalledTimes(1);
      expect(seenInvokes).toHaveLength(2);
      expect(seenInvokes[1]!.id).not.toBe(firstReadId);
      expect(states.filter((s) => s.state === 'offline')).toEqual([]);
      expect(reopenCount).toBeGreaterThanOrEqual(1);

      respondImmediately = false;
      const offlineRead = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [10] }, 10_000).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      await vi.advanceTimersByTimeAsync(0);
      expect(await offlineRead).toMatchObject({ code: 'PEER_RESET' });
      expect(states.filter((s) => s.state === 'offline')).toHaveLength(1);

      connect();
      const reopened2 = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await reopened2;
      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(states.filter((s) => s.state === 'offline')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(states.filter((s) => s.state === 'offline')).toHaveLength(2);

      const hostStates: Array<{ state: string; linkGeneration: number }> = [];
      links.host.onPeerRouteStateChanged((e) => hostStates.push({ state: e.state, linkGeneration: e.linkGeneration }));
      connect();
      const reopened3 = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await reopened3;
      const hostGenBefore = links.host.getPeerLinkGeneration('b-controller');
      sessions.host!.dispose('SESSION_REPLACED');
      expect(hostStates.filter((s) => s.state === 'offline')).toEqual([]);
      connect();
      expect(hostStates.filter((s) => s.state === 'offline')).toEqual([]);
      sessions.host!.dispose('DEVICE_OFFLINE');
      expect(hostStates.filter((s) => s.state === 'offline')).toEqual([
        { state: 'offline', linkGeneration: hostGenBefore },
      ]);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(hostStates.filter((s) => s.state === 'offline')).toHaveLength(1);

      links.controller.onFrame((env) => {
        if (env.kind === 'link-open') {
          links.controller.sendLinkAccept(env.src!, env.id!, { appVersion: 'controller', allowlistHash: 'hc' });
        }
      });
      connect();
      const bidirOut = links.controller.openLink('a-host', openPayload);
      const bidirIn = links.host.openLink('b-controller', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([bidirOut, bidirIn]);
      const genBeforeReplace = links.controller.getPeerLinkGeneration('a-host');
      const offlineBeforeBidir = states.filter((s) => s.state === 'offline').length;

      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      connect();
      await vi.advanceTimersByTimeAsync(0);
      const genAfterPartialRecover = links.controller.getPeerLinkGeneration('a-host');
      expect(genAfterPartialRecover).toBe(genBeforeReplace + 1);

      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      const offlineAfterBidir = states.filter((s) => s.state === 'offline');
      expect(offlineAfterBidir).toHaveLength(offlineBeforeBidir + 1);
      expect(offlineAfterBidir.at(-1)!.linkGeneration).toBe(genAfterPartialRecover);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pins remote terminal requests and pushes strictly to Device Link even when an Agent-Net session is active, and rejects remote terminal over Agent-Net sessions', async () => {
    const { links } = pair();
    const hostFrames: Envelope[] = [];
    const controllerSessionPushes: Envelope[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'h' });
        return;
      }
      hostFrames.push(env);
    });
    links.controller.onFrame((env) => {
      if (env.kind === 'push') controllerSessionPushes.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    expect(links.host.ownsInbound('b-controller')).toBe(true);

    await expect(
      links.controller.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'status' }],
      }),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: 'CHANNEL_NOT_ALLOWED',
        message: 'remote terminal requires Device Link transport',
      },
    });
    expect(hostFrames).toHaveLength(0);
    expect(links.host.ownsRequest('b-controller', 'any-terminal-req')).toBe(false);

    const targetInvokes: Array<{ dst: string; payload: InvokePayload }> = [];
    const targetPushes: Array<{ dst: string; channel: string; payload: unknown; hasGuard: boolean }> = [];
    const scrubSpy = vi.fn();
    const fakeTarget = {
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
      hasReliableSendProgress: () => true,
      canSendPush: () => true,
      hasPendingRequestsTo: () => false,
      isOutboundExplicitlyClosed: () => false,
      getPeerLinkGeneration: () => 1,
      invoke: vi.fn(async (dst: string, payload: InvokePayload) => {
        targetInvokes.push({ dst, payload });
        return { ok: true, result: { version: 1, enabled: true } };
      }),
      sendInvokeResult: vi.fn(),
      sendPush: vi.fn((dst: string, channel: string, payload: unknown, _ownerStamp?: unknown, guard?: unknown) => {
        targetPushes.push({ dst, channel, payload, hasGuard: guard !== undefined });
      }),
      scrubUnauthorizedPending: scrubSpy,
      onFrame: () => () => {},
      onPresenceChanged: () => () => {},
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: () => () => {},
      noteRemoteControlDisabled: () => {},
      noteRemoteControlEnabled: () => {},
      getPeerLinkSnapshots: () => [],
      start: () => {},
      stop: () => {},
      connectionFor: () => fakeTarget,
      crossAccountConnection: () => fakeTarget,
    };

    const controllerRouted = routeSessionPeers(fakeTarget as unknown as DeviceLinkClient, links.controller);
    const hostRouted = routeSessionPeers(fakeTarget as unknown as DeviceLinkClient, links.host);

    await controllerRouted.invoke('a-host', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'status' }],
    });
    expect(targetInvokes).toHaveLength(1);
    expect(targetInvokes[0]!.payload.channel).toBe(DL_REMOTE_TERMINAL_CHANNEL);

    const guard = { isAuthorized: () => true };
    hostRouted.sendPush(
      'b-controller',
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term_12345678', generation: 'g1', event: { type: 'data', seq: 1, chunk: 'LIVE' } },
      undefined,
      guard,
    );
    hostRouted.sendPush(
      'b-controller',
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term_12345678', generation: 'g1', event: { type: 'closed', reason: 'disabled' } },
    );
    hostRouted.scrubUnauthorizedPending();

    expect(targetPushes).toHaveLength(2);
    expect(targetPushes[0]).toMatchObject({ dst: 'b-controller', channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL, hasGuard: true });
    expect(targetPushes[1]).toMatchObject({ dst: 'b-controller', channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL, hasGuard: false });
    expect(controllerSessionPushes).toHaveLength(0);
    expect(scrubSpy).toHaveBeenCalledTimes(1);
  });

  it('delivers remote-terminal invokes and pushes over a real explicitlyClosed DeviceLinkClient once normal control reopens on Agent-Net, without reopening on close cleanup', async () => {
    const { links, connect } = pair({ connected: false });
    const observedLinkOpens: Envelope[] = [];
    const sockets = new Map<string, { emit(event: string, ...args: unknown[]): void }>();
    const makeSocket = (selfId: string) => {
      const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      const emit = (event: string, ...args: unknown[]) => {
        for (const cb of handlers.get(event) ?? []) cb(...args);
      };
      sockets.set(selfId, { emit });
      return {
        send(text: string) {
          const env = JSON.parse(text) as Envelope;
          if (env.kind === 'hello') {
            queueMicrotask(() => {
              emit('message', JSON.stringify({
                v: 1,
                kind: 'hello-ack',
                payload: { serverProtocolVersion: 1, userId: 'u1', deviceId: selfId, serverTime: Date.now() },
              }));
            });
            return;
          }
          if (env.kind === 'link-open') observedLinkOpens.push(env);
          if (env.dst) {
            const peer = sockets.get(env.dst);
            if (peer) {
              queueMicrotask(() => {
                peer.emit('message', JSON.stringify({ ...env, src: selfId }));
              });
            }
          }
        },
        close() {},
        on(event: string, cb: (...args: any[]) => void) {
          const list = handlers.get(event) ?? [];
          list.push(cb);
          handlers.set(event, list);
        },
      };
    };

    const controllerTarget = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok-c',
      getHello: () => ({
        deviceId: 'b-controller',
        deviceName: 'Controller',
        platform: 'ios',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        const ws = makeSocket('b-controller');
        setTimeout(() => sockets.get('b-controller')?.emit('open'), 0);
        return ws;
      },
    });
    const hostTarget = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok-h',
      getHello: () => ({
        deviceId: 'a-host',
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        const ws = makeSocket('a-host');
        setTimeout(() => sockets.get('a-host')?.emit('open'), 0);
        return ws;
      },
    });

    const controllerRouted = routeSessionPeers(controllerTarget, links.controller);
    const hostRouted = routeSessionPeers(hostTarget, links.host);

    const receivedTerminalPushes: Envelope[] = [];
    controllerRouted.onFrame((env) => {
      if (env.kind === 'push' && (env.payload as { channel?: string })?.channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL) {
        receivedTerminalPushes.push(env);
      }
    });
    hostRouted.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        hostRouted.sendLinkAccept(env.src, env.id, { appVersion: 'host', allowlistHash: 'h' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        const payload = env.payload as InvokePayload;
        const op = (payload.args?.[0] as { op?: string } | undefined)?.op;
        if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL && op === 'status') {
          hostRouted.sendInvokeResult(env.src, env.id, { ok: true, result: { version: 1, enabled: true } });
        } else if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL && op === 'open') {
          hostRouted.sendInvokeResult(env.src, env.id, { ok: true, result: { version: 1, sessionId: 'term-1' } });
          hostRouted.sendPush(env.src, DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
            sessionId: 'term-1',
            generation: 'g1',
            event: { type: 'data', seq: 1, chunk: 'READY' },
          });
        }
      }
    });

    try {
      controllerTarget.start();
      hostTarget.start();
      await vi.waitFor(() => {
        expect(controllerTarget.getStatus()).toBe('online');
        expect(hostTarget.getStatus()).toBe('online');
      });

      await controllerTarget.openLink('a-host', openPayload);
      controllerTarget.closeLink('a-host', 'user');
      hostTarget.closeLink('b-controller', 'user');
      expect(controllerTarget.isOutboundExplicitlyClosed('a-host')).toBe(true);
      expect(hostTarget.isOutboundExplicitlyClosed('b-controller')).toBe(true);

      connect();
      await controllerRouted.openLink('a-host', openPayload);
      expect(controllerRouted.isLinkReady('a-host')).toBe(true);
      expect(controllerTarget.isOutboundExplicitlyClosed('a-host')).toBe(true);

      observedLinkOpens.length = 0;
      const statusRes = await controllerRouted.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'status' }],
      });
      expect(statusRes).toEqual({ ok: true, result: { version: 1, enabled: true } });

      const openRes = await controllerRouted.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'open', cols: 80, rows: 24 }],
      });
      expect(openRes).toEqual({ ok: true, result: { version: 1, sessionId: 'term-1' } });
      await vi.waitFor(() => {
        expect(receivedTerminalPushes).toHaveLength(1);
      });
      expect(observedLinkOpens).toHaveLength(0);

      controllerRouted.closeLink('a-host', 'user');
      observedLinkOpens.length = 0;
      await expect(
        controllerRouted.invoke('a-host', {
          channel: DL_REMOTE_TERMINAL_CHANNEL,
          args: [{ op: 'close', sessionId: 'term-1' }],
        }),
      ).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      expect(observedLinkOpens).toHaveLength(0);

      const closedStatusRes = await controllerRouted.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'status' }],
      });
      expect(closedStatusRes).toEqual({ ok: true, result: { version: 1, enabled: true } });
      expect(observedLinkOpens).toHaveLength(0);
    } finally {
      controllerTarget.stop();
      hostTarget.stop();
    }
  });

  it('triggers options.connect once for unconnected same-account peers in openAttested while keeping the shared deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const connectedAt = new Map<string, number>();
      const connectCalls: string[] = [];
      const { links, connect } = pair({
        connected: false,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        connect: async (id) => {
          connectCalls.push(id);
          if (id === 'a-host') {
            connectedAt.set(id, performance.now());
            queueMicrotask(connect);
            return true;
          }
          await new Promise<void>(() => {});
          return false;
        },
      });
      answerOnSession(links.host);
      let primaryOpens = 0;
      const primary = async () => { primaryOpens += 1; return { appVersion: 'dl-fallback', allowlistHash: 'dl' }; };

      const opening = links.controller.openAttested('a-host', openPayload, undefined, primary);
      await vi.advanceTimersByTimeAsync(100);
      await expect(opening).resolves.toMatchObject({ appVersion: 'host' });
      expect(connectCalls).toEqual(['a-host']);
      expect(primaryOpens).toBe(0);
      expect(links.controller.ownsOutbound('a-host')).toBe(true);

      const startedAt = performance.now();
      const hanging = links.controller.openAttested('b-unreachable', openPayload, undefined, primary);
      await vi.advanceTimersByTimeAsync(3_100);
      await expect(hanging).resolves.toMatchObject({ appVersion: 'dl-fallback' });
      expect(connectCalls).toEqual(['a-host', 'b-unreachable']);
      expect(primaryOpens).toBe(1);
      expect(performance.now() - startedAt).toBeLessThanOrEqual(3_100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports canSendPush false during Agent-Net SESSION_REPLACED inbound grace and when underlying Device Link is explicitly closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const sockets = new Map<string, { emit(event: string, ...args: unknown[]): void }>();
    const makeSocket = (selfId: string) => {
      const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      const emit = (event: string, ...args: unknown[]) => {
        for (const cb of handlers.get(event) ?? []) cb(...args);
      };
      sockets.set(selfId, { emit });
      return {
        send(text: string) {
          const env = JSON.parse(text) as Envelope;
          if (env.kind === 'hello') {
            queueMicrotask(() => {
              emit('message', JSON.stringify({
                v: 1,
                kind: 'hello-ack',
                payload: { serverProtocolVersion: 1, userId: 'u1', deviceId: selfId, serverTime: Date.now() },
              }));
            });
            return;
          }
          if (env.dst) {
            const peer = sockets.get(env.dst);
            if (peer) {
              queueMicrotask(() => {
                peer.emit('message', JSON.stringify({ ...env, src: selfId }));
              });
            }
          }
        },
        close() {},
        on(event: string, cb: (...args: any[]) => void) {
          const list = handlers.get(event) ?? [];
          list.push(cb);
          handlers.set(event, list);
        },
      };
    };

    const hostTarget = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok-h',
      getHello: () => ({
        deviceId: 'a-host',
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        const ws = makeSocket('a-host');
        setTimeout(() => sockets.get('a-host')?.emit('open'), 0);
        return ws;
      },
    });
    const { links, sessions, connect } = pair();
    const routedHost = routeSessionPeers(hostTarget, links.host);
    answerOnSession(links.host);

    try {
      hostTarget.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(hostTarget.getStatus()).toBe('online');

      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      expect(routedHost.canSendPush('b-controller')).toBe(true);

      sessions.host!.dispose('SESSION_REPLACED');
      sessions.controller!.dispose('SESSION_REPLACED');
      expect(routedHost.canSendPush('b-controller')).toBe(false);

      connect();
      const reopened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await reopened;
      expect(routedHost.canSendPush('b-controller')).toBe(true);

      hostTarget.onFrame((env) => {
        if (env.kind === 'link-open' && env.src && env.id) {
          hostTarget.sendLinkAccept(env.src, env.id, { appVersion: '1.0.0', allowlistHash: 'h' });
        }
      });
      sockets.get('a-host')?.emit('message', JSON.stringify({
        v: 1,
        kind: 'link-open',
        id: 'dl-open-1',
        src: 'c-closed-peer',
        payload: {
          controllerName: 'ClosedPeer',
          protocolVersion: 1,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: 'closed-stream',
          transportBaseSeq: 1,
        },
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(routedHost.canSendPush('c-closed-peer')).toBe(true);

      hostTarget.closeLink('c-closed-peer', 'user');
      expect(routedHost.canSendPush('c-closed-peer')).toBe(false);
      expect(routedHost.canSendPush('b-controller')).toBe(true);

      sockets.get('a-host')?.emit('message', JSON.stringify({
        v: 1,
        kind: 'link-open',
        id: 'dl-open-2',
        src: 'c-closed-peer',
        payload: {
          controllerName: 'ClosedPeer',
          protocolVersion: 1,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: 'closed-stream-2',
          transportBaseSeq: 1,
        },
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(routedHost.canSendPush('c-closed-peer')).toBe(true);
    } finally {
      hostTarget.stop();
      links.host.stop();
      links.controller.stop();
      vi.useRealTimers();
    }
  });

  it('records admission diagnostics on Agent-Net scheduler overflow and routes task mutations on control while composer catalog stays background', async () => {
    const infoLogs: string[] = [];
    const debugLogs: string[] = [];
    const controllerLog = {
      debug: (message: string) => { debugLogs.push(message); },
      info: (message: string) => { infoLogs.push(message); },
      warn() {},
      error() {},
    };
    const { links, sessions, controllerLanes } = pair({
      controllerLog,
      controllerPath: () => 'direct',
    });
    const held: Array<{ src: string; id: string }> = [];
    let holdInvokes = false;
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke') {
        if (holdInvokes) {
          held.push({ src: env.src!, id: env.id! });
          return;
        }
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: [] });
      }
    });

    try {
      await links.controller.openLink('a-host', openPayload);
      controllerLanes.length = 0;

      await links.controller.invoke('a-host', { channel: 'local-db:sessions:patch-meta', args: ['s1', { status: 'archived' }] });
      await links.controller.invoke('a-host', { channel: 'maker:schedule:mark-run-read', args: ['run-1'] });
      await links.controller.invoke('a-host', { channel: 'ghosts:composer-list', args: ['/repo-a'] });
      await links.controller.invoke('a-host', { channel: 'maker:schedule:list-sidebar-index-runs', args: [] }, undefined, { background: false });
      expect(controllerLanes).toEqual(['control', 'control', 'background', 'normal']);

      holdInvokes = true;
      const backgroundFlood: Array<Promise<unknown>> = [];
      for (let i = 0; i < 4 + 96; i++) {
        backgroundFlood.push(
          links.controller.invoke('a-host', { channel: 'git-context:pr-status', args: [i] }, 10_000).catch((err) => err),
        );
      }
      await expect(
        links.controller.invoke('a-host', { channel: 'git-context:pr-status', args: ['overflow'] }, 10_000),
      ).rejects.toMatchObject({ code: 'BACKPRESSURE' });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(held).toHaveLength(4);
      expect(infoLogs.some((line) => line.includes('device-link diagnostic') && line.includes('"stage":"admission"') && line.includes('"reason":"full"') && line.includes('"path":"direct"'))).toBe(true);
      expect(debugLogs.some((line) => line.includes('agent-net session invoke admission failed') && line.includes('channel=git-context:pr-status'))).toBe(true);

      links.controller.stop();
      sessions.controller?.dispose('DEVICE_OFFLINE');
      sessions.host?.dispose('DEVICE_OFFLINE');
      await Promise.all(backgroundFlood);
    } finally {
      sessions.controller?.dispose('DEVICE_OFFLINE');
      sessions.host?.dispose('DEVICE_OFFLINE');
      links.host.stop();
      links.controller.stop();
    }
  });

  it('suppresses superseded target transport-reset, route-state, and stale link-close for non-scoped peers owned by an Agent-Net session', async () => {
    const { links, connect } = pair({ connected: false });
    answerOnSession(links.host);
    const makeTarget = () => {
      const frames = new Set<(env: Envelope) => unknown>();
      const resets = new Set<(change: { deviceId: string; reason: 'transport-timeout' }) => void>();
      const routes = new Set<(change: { deviceId: string; state: 'ready' | 'recovering' | 'offline'; connectionEpoch: number; linkGeneration: number }) => void>();
      const target = {
        onPresenceChanged: () => () => {},
        onFrame: (cb: (env: Envelope) => unknown) => { frames.add(cb); return () => frames.delete(cb); },
        onPeerTransportReset: (cb: (change: { deviceId: string; reason: 'transport-timeout' }) => void) => {
          resets.add(cb);
          return () => resets.delete(cb);
        },
        onPeerRouteStateChanged: (cb: (change: { deviceId: string; state: 'ready' | 'recovering' | 'offline'; connectionEpoch: number; linkGeneration: number }) => void) => {
          routes.add(cb);
          return () => routes.delete(cb);
        },
        onPeerStreamAccepted: () => () => {},
        onInboundPeerReleased: () => () => {},
        openLink: vi.fn().mockRejectedValue(new Error('legacy open failed')),
        isLinkReady: () => false,
        needsLinkRecovery: () => false,
        hasPendingRequestsTo: () => false,
        getReliableSendQueueDepth: () => 0,
        getPeerLinkGeneration: () => 1,
        connectionFor: () => target,
      } as unknown as DeviceLinkClient;
      return { target, frames, resets, routes };
    };
    const controllerMock = makeTarget();
    const hostMock = makeTarget();

    const controller = routeSessionPeers(controllerMock.target, links.controller);
    const host = routeSessionPeers(hostMock.target, links.host);
    const controllerCloses: string[] = [];
    const hostCloses: string[] = [];
    const controllerResets: string[] = [];
    const controllerRoutes: string[] = [];
    const hostResets: string[] = [];
    const hostRoutes: string[] = [];
    controller.onFrame((env) => {
      if (env.kind === 'link-close') controllerCloses.push(`${env.src}:${(env.payload as { reason?: string })?.reason}`);
    });
    host.onFrame((env) => {
      if (env.kind === 'link-close') hostCloses.push(`${env.src}:${(env.payload as { reason?: string })?.reason}`);
    });
    controller.onPeerTransportReset((change) => controllerResets.push(change.deviceId));
    controller.onPeerRouteStateChanged((change) => controllerRoutes.push(`${change.deviceId}:${change.state}`));

    host.onPeerTransportReset((change) => hostResets.push(change.deviceId));
    host.onPeerRouteStateChanged((change) => hostRoutes.push(change.deviceId));

    await expect(host.openLink('b-controller', openPayload)).rejects.toThrow('legacy open failed');
    connect();
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(links.controller.ownsOutbound('a-host')).toBe(true);
    expect(links.host.ownsInbound('b-controller')).toBe(true);

    for (const cb of controllerMock.resets) cb({ deviceId: 'a-host', reason: 'transport-timeout' });
    for (const cb of controllerMock.routes) cb({ deviceId: 'a-host', state: 'offline', connectionEpoch: 1, linkGeneration: 1 });
    hostRoutes.length = 0;
    for (const cb of hostMock.resets) cb({ deviceId: 'b-controller', reason: 'transport-timeout' });
    for (const cb of hostMock.routes) cb({ deviceId: 'b-controller', state: 'offline', connectionEpoch: 1, linkGeneration: 1 });
    for (const cb of controllerMock.frames) cb({ v: 1, kind: 'link-close', src: 'a-host', payload: { reason: 'transport-timeout' } } as Envelope);
    for (const cb of hostMock.frames) cb({ v: 1, kind: 'link-close', src: 'b-controller', payload: { reason: 'transport-timeout' } } as Envelope);
    for (const cb of hostMock.frames) cb({ v: 1, kind: 'link-close', src: 'b-controller', payload: { reason: 'user' } } as Envelope);

    expect(controllerResets).toEqual([]);
    expect(controllerRoutes).toEqual([]);
    expect(controllerCloses).toEqual([]);
    expect(hostCloses).toEqual([]);
    expect(hostResets).toEqual([]);
    expect(hostRoutes).toEqual([]);

    for (const cb of controllerMock.frames) cb({ v: 1, kind: 'link-close', src: 'a-host', payload: { reason: 'revoked' } } as Envelope);
    expect(controllerCloses).toEqual(['a-host:revoked']);

    for (const cb of controllerMock.resets) cb({ deviceId: 'other-legacy-peer', reason: 'transport-timeout' });
    expect(controllerResets).toEqual(['other-legacy-peer']);
  });

  it('preserves real DeviceLinkClient outbound link-close events in bidirectional desktop-to-desktop routing when inbound lives on session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const sent: Envelope[] = [];
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const cb of handlers.get(event) ?? []) cb(...args);
    };
    const target = new DeviceLinkClient({
      getWsUrl: () => 'ws://bidirectional-test',
      getToken: async () => 'unit-token',
      getHello: () => ({ deviceName: 'desktop-a', platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: () => ({
        send(data: string) {
          const env = JSON.parse(data) as Envelope;
          sent.push(env);
          if (env.kind === 'hello') {
            emit('message', JSON.stringify({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'a-host', userId: 'u1', capabilities: [] },
            }));
          }
        },
        close() { emit('close', 1000, ''); },
        terminate() {},
        on(event: string, cb: (...args: never[]) => void) {
          handlers.set(event, [...(handlers.get(event) ?? []), cb as (...args: unknown[]) => void]);
        },
      }),
    });
    const { links, connect } = pair({ connected: false });
    answerOnSession(links.host);
    try {
      target.start();
      await vi.advanceTimersByTimeAsync(1);
      emit('open');
      await vi.advanceTimersByTimeAsync(1);
      expect(target.getStatus()).toBe('online');

      const hostSideA = routeSessionPeers(target, links.host);
      const receivedCloses = (closes: string[]) => (env: Envelope) => {
        if (env.kind === 'link-close') closes.push(`${env.src}:${(env.payload as { reason?: string })?.reason}`);
      };
      const seenCloses: string[] = [];
      const siblingCloses: string[] = [];
      hostSideA.onFrame(receivedCloses(seenCloses));
      hostSideA.onFrame(receivedCloses(siblingCloses));

      const outboundOpen = hostSideA.openLink('b-controller', openPayload);
      await vi.advanceTimersByTimeAsync(1);
      vi.spyOn(target, 'openLink').mockRejectedValueOnce(new Error('concurrent legacy open failed'));
      await expect(hostSideA.openLink('b-controller', openPayload)).rejects.toThrow('concurrent legacy open failed');
      const openFrame = sent.find((frame) => frame.kind === 'link-open' && frame.dst === 'b-controller')!;
      expect(openFrame).toBeDefined();
      emit('message', JSON.stringify({
        v: 1,
        kind: 'link-accept',
        id: openFrame.id,
        src: 'b-controller',
        payload: { appVersion: 'dl', allowlistHash: 'unit', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT] },
      }));
      await expect(outboundOpen).resolves.toMatchObject({ appVersion: 'dl' });
      expect(target.isLinkReady('b-controller')).toBe(true);

      connect();
      await expect(links.controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
      expect(links.host.ownsInbound('b-controller')).toBe(true);
      expect(links.host.ownsOutbound('b-controller')).toBe(false);

      emit('message', JSON.stringify({ v: 1, kind: 'link-close', src: 'b-controller', payload: { reason: 'transport-timeout' } }));
      emit('message', JSON.stringify({ v: 1, kind: 'link-close', src: 'b-controller', payload: { reason: 'user' } }));
      expect(seenCloses).toEqual(['b-controller:transport-timeout', 'b-controller:user']);
      expect(siblingCloses).toEqual(seenCloses);

      emit('message', JSON.stringify({ v: 1, kind: 'link-close', src: 'b-controller', payload: { reason: 'transport-timeout' } }));
      expect(seenCloses).toEqual(['b-controller:transport-timeout', 'b-controller:user']);

      emit('message', JSON.stringify({ v: 1, kind: 'link-close', src: 'b-controller', payload: { reason: 'user' } }));
      expect(seenCloses).toEqual(['b-controller:transport-timeout', 'b-controller:user']);
      expect(siblingCloses).toEqual(seenCloses);
    } finally {
      target.stop();
      links.host.stop();
      links.controller.stop();
      vi.useRealTimers();
    }
  });

  it('forwards a session offline while a legacy open is still in flight', async () => {
    const { links } = pair();
    answerOnSession(links.host);
    const routes = new Set<(change: { deviceId: string; state: 'ready' | 'recovering' | 'offline'; connectionEpoch: number; linkGeneration: number }) => void>();
    const target = {
      onPresenceChanged: () => () => {},
      onFrame: () => () => {},
      onPeerTransportReset: () => () => {},
      onPeerRouteStateChanged: (cb: (change: { deviceId: string; state: 'ready' | 'recovering' | 'offline'; connectionEpoch: number; linkGeneration: number }) => void) => {
        routes.add(cb);
        return () => routes.delete(cb);
      },
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      openLink: vi.fn(() => new Promise(() => {})),
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: () => false,
      getReliableSendQueueDepth: () => 0,
      getPeerLinkGeneration: () => 1,
      connectionFor: () => target,
    } as unknown as DeviceLinkClient;
    const client = routeSessionPeers(target, links.host);
    const states: string[] = [];
    client.onPeerRouteStateChanged((change) => states.push(change.state));
    void client.openLink('a-host', openPayload);
    for (const cb of routes) cb({ deviceId: 'a-host', state: 'offline', connectionEpoch: 1, linkGeneration: 1 });
    expect(states).toEqual(['offline']);
  });

  it('gives cold-start relay peers the full relay sessionWait window and does not release early before connectedAt is recorded', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const connectedAt = new Map<string, number>();
      let resolveDial!: (connected: boolean) => void;
      const { links, connect } = pair({
        connected: false,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        controllerPath: () => 'relay',
        agentNetPeer: () => 'online',
        connect: () => new Promise<boolean>((resolve) => { resolveDial = resolve; }),
      });
      answerOnSession(links.host);
      const calls: string[] = [];
      const client = routeSessionPeers(idleDeviceLink(calls), links.controller);

      const opening = client.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toEqual([]);
      resolveDial(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(calls).toEqual([]);
      connect();
      await vi.advanceTimersByTimeAsync(0);
      await expect(opening).resolves.toMatchObject({ appVersion: 'host' });
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives cold-start unknown-path peers the full 4s sessionWait window in connectFirst', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      let resolveDial!: (connected: boolean) => void;
      const { links, connect } = pair({
        connected: false,
        connectedAt: () => null,
        controllerPath: () => null,
        agentNetPeer: () => 'online',
        connect: () => new Promise<boolean>((resolve) => { resolveDial = resolve; }),
      });
      answerOnSession(links.host);
      const calls: string[] = [];
      const client = routeSessionPeers(idleDeviceLink(calls), links.controller);

      const opening = client.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(2_200);
      expect(calls).toEqual([]);
      resolveDial(true);
      connect();
      await vi.advanceTimersByTimeAsync(0);
      await expect(opening).resolves.toMatchObject({ appVersion: 'host' });
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports direct stalls on direct invoke timeout and proactively on direct null-rtt stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const directStalls: string[] = [];
      let currentRtt: number | null = 40;
      const { links, sessions } = pair({
        controllerPath: () => 'direct',
        controllerRttMs: () => currentRtt,
        onDirectStall: (id) => directStalls.push(id),
        requestTimeoutMs: 1_000,
      });
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      });
      await links.controller.openLink('a-host', openPayload);

      const timedOut = links.controller.invoke('a-host', { channel: 'maker:sessions:list', args: [] }, 1_000);
      const timedOutErr = timedOut.catch((err) => err);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(await timedOutErr).toBeInstanceOf(DeviceLinkError);
      expect(directStalls).toEqual(['a-host']);

      await vi.advanceTimersByTimeAsync(5_500);
      directStalls.length = 0;
      currentRtt = null;
      const nullRttReq = links.controller.invoke('a-host', { channel: 'maker:sessions:list', args: [] }, 10_000);
      const nullRttErr = nullRttReq.catch((err) => err);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(directStalls).toEqual(['a-host']);
      sessions.controller?.dispose('DEVICE_OFFLINE');
      links.controller.stop();
      await nullRttErr;
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs stopped cancellations and OS sleep-jump timeouts at debug without triggering stall callbacks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const debugLogs: string[] = [];
    const warnLogs: string[] = [];
    const relayStalls: string[] = [];
    const directStalls: string[] = [];
    let suspendWakes = 0;
    try {
      const { links } = pair({
        controllerPath: () => 'relay',
        onRelayStall: (id) => relayStalls.push(id),
        onDirectStall: (id) => directStalls.push(id),
        onSuspendWakeDetected: () => { suspendWakes += 1; },
        controllerLog: {
          debug: (msg) => debugLogs.push(msg),
          info: () => {},
          warn: (msg) => warnLogs.push(msg),
          error: () => {},
        },
      });
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      });
      await links.controller.openLink('a-host', openPayload);

      const cancelled = links.controller.invoke('a-host', { channel: 'maker:provider:list', args: [] }, 10_000).catch((err) => err);
      await vi.advanceTimersByTimeAsync(0);
      links.controller.stop();
      expect(await cancelled).toBeInstanceOf(DeviceLinkError);
      expect(warnLogs).toEqual([]);
      expect(debugLogs.some((m) => m.includes('agent-net session request cancelled'))).toBe(true);
      expect(relayStalls).toEqual([]);
      expect(directStalls).toEqual([]);

      debugLogs.length = 0;
      const pair2 = pair({
        controllerPath: () => 'relay',
        onRelayStall: (id) => relayStalls.push(id),
        onDirectStall: (id) => directStalls.push(id),
        onSuspendWakeDetected: () => { suspendWakes += 1; },
        controllerLog: {
          debug: (msg) => debugLogs.push(msg),
          info: () => {},
          warn: (msg) => warnLogs.push(msg),
          error: () => {},
        },
      });
      pair2.links.host.onFrame((env) => {
        if (env.kind === 'link-open') pair2.links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      });
      await pair2.links.controller.openLink('a-host', openPayload);
      let perfOffset = 0;
      const origPerfNow = performance.now.bind(performance);
      const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => origPerfNow() + perfOffset);
      try {
        const sleepReq = pair2.links.controller.invoke('a-host', { channel: 'maker:sessions:list', args: [] }, 5_000).catch((err) => err);
        perfOffset = 120_000;
        await vi.advanceTimersByTimeAsync(5_100);
        expect(await sleepReq).toBeInstanceOf(DeviceLinkError);
        expect(warnLogs).toEqual([]);
        expect(debugLogs.some((m) => m.includes('expired across suspend'))).toBe(true);
        expect(suspendWakes).toBe(1);
        expect(relayStalls).toEqual([]);
        expect(directStalls).toEqual([]);
      } finally {
        perfSpy.mockRestore();
        pair2.links.controller.stop();
        pair2.links.host.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires superseded legacy inbound peer when Agent-Net accepts an inbound link-open', async () => {
    const { links } = pair();
    const retireSpy = vi.fn();
    const target = {
      ...idleDeviceLink([]),
      onFrame: () => () => {},
      onPeerTransportReset: () => () => {},
      onInboundPeerReleased: () => () => {},
      retireSupersededInboundPeer: retireSpy,
    } as unknown as DeviceLinkClient;
    const hostRouted = routeSessionPeers(target, links.host);
    hostRouted.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        hostRouted.sendLinkAccept(env.src, env.id, { appVersion: 'host', allowlistHash: 'hash' });
      }
    });
    await expect(links.controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(retireSpy).toHaveBeenCalledExactlyOnceWith('b-controller');
    links.controller.stop();
    links.host.stop();
  });

  it('marks legacy onPeerPathChanged events as superseded when Agent-Net owns the live session', async () => {
    const { links } = pair();
    const pathListeners: Array<(change: { deviceId: string; path: 'direct' | 'relay'; reason?: string }) => void> = [];
    const emitTargetPath = (change: { deviceId: string; path: 'direct' | 'relay'; reason?: string }) => {
      for (const listener of pathListeners) listener(change);
    };
    const target = {
      ...idleDeviceLink([]),
      onFrame: () => () => {},
      onPeerPathChanged: (cb: (change: { deviceId: string; path: 'direct' | 'relay'; reason?: string }) => void) => {
        pathListeners.push(cb);
        return () => {};
      },
      onPeerTransportReset: () => () => {},
      onInboundPeerReleased: () => () => {},
      retireSupersededInboundPeer: (dst: string) => {
        emitTargetPath({ deviceId: dst, path: 'relay', reason: 'link-closed' });
      },
    } as unknown as DeviceLinkClient;
    const hostRouted = routeSessionPeers(target, links.host);
    const observed: Array<{ deviceId: string; path: string; reason?: string; superseded?: boolean }> = [];
    hostRouted.onPeerPathChanged((change) => observed.push(change));
    hostRouted.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        hostRouted.sendLinkAccept(env.src, env.id, { appVersion: 'host', allowlistHash: 'hash' });
      }
    });
    await expect(links.controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    emitTargetPath({ deviceId: 'other-peer', path: 'relay', reason: 'channel-closed' });
    expect(observed).toEqual([
      { deviceId: 'b-controller', path: 'relay', reason: 'link-closed', superseded: true },
      { deviceId: 'other-peer', path: 'relay', reason: 'channel-closed' },
    ]);
    links.controller.stop();
    links.host.stop();
  });

  it('re-arms the direct null-rtt stall watchdog after inbound pushes and sibling invoke replies while work remains pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const directStalls: string[] = [];
      const { links, sessions } = pair({
        controllerPath: () => 'direct',
        controllerRttMs: () => null,
        onDirectStall: (id) => directStalls.push(id),
        requestTimeoutMs: 20_000,
      });
      const pendingHostInvokes: Envelope[] = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        if (env.kind === 'invoke') pendingHostInvokes.push(env);
      });
      await links.controller.openLink('a-host', openPayload);

      const firstReq = links.controller.invoke('a-host', { channel: 'maker:sessions:list', args: ['first'] }, 20_000);
      const secondReq = links.controller.invoke('a-host', { channel: 'maker:sessions:list', args: ['second'] }, 20_000);
      const secondErr = secondReq.catch((err) => err);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(directStalls).toEqual([]);
      links.host.sendPush('b-controller', 'maker:sessions:changed', { seq: 1 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(directStalls).toEqual([]);

      const firstHost = pendingHostInvokes.find((e) => (e.payload as { args?: unknown[] })?.args?.[0] === 'first')!;
      expect(firstHost).toBeDefined();
      links.host.sendInvokeResult('b-controller', firstHost.id!, { ok: true, result: 'done' });
      await expect(firstReq).resolves.toMatchObject({ ok: true, result: 'done' });

      await vi.advanceTimersByTimeAsync(2_000);
      expect(directStalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(directStalls).toEqual(['a-host']);

      sessions.controller?.dispose('DEVICE_OFFLINE');
      links.controller.stop();
      links.host.stop();
      await secondErr;
    } finally {
      vi.useRealTimers();
    }
  });
});
