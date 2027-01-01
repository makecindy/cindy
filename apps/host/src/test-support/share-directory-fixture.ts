import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { TestContext } from 'node:test';

import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, REMOTE_AGENT_CHANNEL,
  parseProviderSharePeer, providerShareHostPeer, type Envelope, type HelloPayload, type InvokePayload, type InvokeResultPayload,
} from '@cindy/device-link';
import { DEVICE_LINK_REVOCATION_COUNTS_V1, deviceLinkRevocationKey } from '@cindy/maker-shared/device-link-revocation';
import WebSocket, { WebSocketServer } from 'ws';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { PARITY_ENDPOINT, parityRow, type ParityServer } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createHostShareDirectory } from '../agent/provider-share-directory.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { captureDirIdentity } from '../device-link/fsDomainKey.js';
import { LOCAL, claude, providerGroupFixture } from './provider-group-fixture.js';
import { assembleHostReceivedShares } from './received-shares.js';
import { shareRelayRefusal } from './share-relay-rule.js';

export const SHARE_CATALOG = { providers: [{ ...claude('anthropic'), auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true }] };
export const shareMember = (shareId: string) => ({
  ...LOCAL, key: `share:${shareId}:anthropic`, kind: 'share', agentDeviceId: `share:${shareId}`, providerId: 'anthropic',
});

type Row = { shareId: string; memberId?: string; providerId?: string; hostDeviceId?: string; status?: string };
type ListReply = { rows: Row[] } | { status: number };

export function shareListServer() {
  const queue: { reply: ListReply; gate?: Promise<void> }[] = [];
  const releases: (() => void)[] = [];
  let last: ListReply = { rows: [] };
  let hits = 0;
  return {
    get hits() { return hits; },
    reply(reply: ListReply) { queue.push({ reply }); },
    replyHeld(reply: ListReply) {
      const gate = Promise.withResolvers<void>();
      queue.push({ reply, gate: gate.promise });
      releases.push(gate.resolve);
    },
    release() { releases.shift()?.(); },
    async fetch(_url: string, _init?: RequestInit): Promise<Response> {
      hits++;
      const next = queue.shift() ?? { reply: last };
      await next.gate;
      last = next.reply;
      if ('status' in next.reply) return Response.json({ error: { code: 'HTTP_' + next.reply.status, message: 'fixture' } }, { status: next.reply.status });
      return Response.json({ shares: next.reply.rows.map(row => ({ ...parityRow(row.shareId, row.memberId),
        hostDeviceId: row.hostDeviceId ?? 'desk', status: row.status ?? 'active', ...row.providerId ? { providerId: row.providerId } : {} })) });
    },
  };
}

function scopedFrame(src: string, frame: Envelope) {
  const peer = parseProviderSharePeer(src)!;
  return { ...frame, src: peer.deviceId, providerShare: { shareId: peer.shareId, target: { role: 'guest', memberId: 'member' }, source: { role: 'host' } } };
}

async function startRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const hellos = new Map<string, HelloPayload>();
  const sent: Array<{ src: string; frame: Envelope }> = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        hellos.set(id, frame.payload as HelloPayload);
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst) {
        sent.push({ src: id, frame });
        const scope = frame.providerShare as { shareId: string } | undefined;
        if (scope) {
          const to = providerShareHostPeer(scope.shareId, frame.dst);
          const refused = shareRelayRefusal(hellos.get(id), hellos.get(to));
          if (refused) socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'relay-error', ...(frame.id ? { id: frame.id } : {}),
            payload: { ...refused, dst: frame.dst }, providerShare: scope }));
          else sockets.get(to)?.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
        }
        else if (parseProviderSharePeer(id)) sockets.get(frame.dst)?.send(JSON.stringify(scopedFrame(id, frame)));
      }
    });
  });
  await once(wss, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    frames: (kind: Envelope['kind'], dst?: string) => sent.filter(entry => entry.src === 'host' && entry.frame.kind === kind
      && (dst === undefined || entry.frame.dst === dst)).length,
    dropGuest: () => sockets.get('host')?.terminate(),
    inject: (src: string, kind: Envelope['kind'], payload: unknown) => sockets.get('host')!.send(JSON.stringify(parseProviderSharePeer(src)
      ? scopedFrame(src, { v: PROTOCOL_VERSION, kind, payload, dst: 'host' } as Envelope) : { v: PROTOCOL_VERSION, kind, payload, src })),
  };
}

export type ShareHostBehaviour = 'catalog' | 'refuse' | 'hold';
type HostLink = ReturnType<typeof createHostDeviceLink>;
type LinkHook = Partial<Pick<Parameters<typeof createHostDeviceLink>[0], 'settingsAuthority' | 'desktopSettings'>>;

async function startShareHost(t: TestContext, url: string, shareId: string, hostDeviceId: string, invoked: string[]) {
  const peerId = providerShareHostPeer(shareId, hostDeviceId);
  const held: Envelope[] = [];
  const asked: Array<[channel: string, args: unknown[]]> = [];
  let linkOpens = 0;
  const state = { acceptLinks: true, behaviour: 'catalog' as ShareHostBehaviour, refusal: { ok: false, error: { code: 'ACCESS_REVOKED', message: 'share revoked' } } as InvokeResultPayload };
  const remote = {
    handle: null as null | ((src: string, request: unknown) => Promise<unknown>),
    frames: [] as Array<{ op?: string; method?: string; runId?: string; callId?: string }>,
    holdNext: 0,
    held: [] as Array<() => Promise<void>>,
  };
  const peer = new DeviceLinkClient({
    getWsUrl: () => url, getToken: async () => 'synthetic-' + peerId,
    getHello: () => ({ deviceName: hostDeviceId, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false,
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  const answer = (frame: Envelope, result: InvokeResultPayload) => peer.sendInvokeResult('host', frame.id!, result);
  peer.onFrame(frame => {
    if (frame.kind === 'link-open') linkOpens++;
    if (frame.kind === 'link-open' && state.acceptLinks) peer.sendLinkAccept('host', frame.id!, { appVersion: 'fixture', allowlistHash: 'fixture',
      capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] });
    if (frame.kind !== 'invoke') return;
    const payload = frame.payload as InvokePayload;
    if (payload.channel === REMOTE_AGENT_CHANNEL && remote.handle) {
      const request = (payload.args?.[0] ?? {}) as (typeof remote.frames)[number];
      remote.frames.push(request);
      const respond = async () => {
        let result: InvokeResultPayload;
        try {
          result = { ok: true, result: await remote.handle!(frame.src ?? 'host', request) };
        } catch (error) {
          result = { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } };
        }
        try { answer(frame, result); } catch { }
      };
      if (remote.holdNext > 0) {
        remote.holdNext--;
        remote.held.push(respond);
      } else void respond();
      return;
    }
    asked.push([payload.channel, payload.args]);
    invoked.push(`${shareId}@${hostDeviceId} ${payload.channel}`);
    if (state.behaviour === 'hold') held.push(frame);
    else answer(frame, state.behaviour === 'refuse' ? state.refusal : { ok: true, result: SHARE_CATALOG });
  });
  t.after(() => peer.stop());
  peer.start();
  await peer.waitUntilOnline(4_000);
  return {
    state,
    remote,
    asked,
    held: () => held.length,
    linkOpens: () => linkOpens,
    finish(result: InvokeResultPayload = { ok: true, result: SHARE_CATALOG }) { answer(held.shift()!, result); },
  };
}

export async function until(read: () => boolean) {
  const deadline = Date.now() + 4_000;
  while (!read()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the loopback state');
    await nextTurn();
  }
}

export async function shareDirectoryFixture(t: TestContext, settingsAuthority: 'desktop' | 'host' = 'desktop',
  shares: Array<[shareId: string, hostDeviceId: string]> = [['a', 'desk'], ['b', 'desk']],
  options: { desktopSettings?(...args: [...Parameters<NonNullable<Parameters<typeof createHostDeviceLink>[0]['desktopSettings']>>, profile: string]):
    ReturnType<NonNullable<Parameters<typeof createHostDeviceLink>[0]['desktopSettings']>>;
    start?(create: (hook: LinkHook) => HostLink, profile: string): HostLink; } = {}) {
  const list = shareListServer();
  const received = assembleHostReceivedShares(t, list as unknown as ParityServer);
  const hold = { generation: 0 };
  const evidence: { format: unknown; counts: Record<string, number> } = { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: {} };
  const invoked: string[] = [];
  let directory: ReturnType<typeof createHostShareDirectory> | undefined;
  const group = await providerGroupFixture(t, {
    receivedShares: received.guest, profileHold: received.profileHold,
    shareDirectory: {
      readCatalog: (...args) => directory!.readCatalog(...args),
      captureShareGuestAccess: shareId => directory!.captureShareGuestAccess(shareId),
    },
  });
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => group.profile, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false });
  await settings.writeDeviceLinkSetting('agentNetEnabled', false);
  await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
  const relay = await startRelay(t);
  const hosts = Object.fromEntries(await Promise.all(shares.map(async ([shareId, hostDeviceId]) =>
    [`${shareId}@${hostDeviceId}`, await startShareHost(t, relay.url, shareId, hostDeviceId, invoked)] as const)));
  const refuseWrite = () => { throw new Error('A shared computer read attempted a write'); };
  const startup = new EventEmitter();
  const worktree = createHostWorktreeLifecycle(group.profile);
  const build = (hook: LinkHook) => createHostDeviceLink({
    profileDir: group.profile, worktree, version: 'fixture', settingsAuthority,
    readDeviceInfo: async () => ({ osVersion: 'fixture' }),
    revocationEvidence: () => evidence.format === undefined ? undefined : { format: evidence.format, counts: { ...evidence.counts } },
    ...options.desktopSettings ? { desktopSettings: (store, closeEpochs) => options.desktopSettings!(store, closeEpochs, group.profile) } : {},
    ...hook,
    receivedShareHost: shareId => received.guest.list({ retainUnavailable: true }).find(row => row.shareId === shareId)?.hostDeviceId ?? null,
    profileHoldGeneration: () => hold.generation,
    getWsUrl: () => relay.url, getToken: async () => { startup.emit('connecting'); return 'synthetic-host'; }, canRegister: () => true,
    createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    atContext: () => { throw new Error('Context queries are outside the share directory fixture'); },
    disableShareAvailability: refuseWrite, send: refuseWrite, preparePiSkillRuntime: refuseWrite, createRuntimeSession: refuseWrite, publish: refuseWrite,
    closeRuntimeSession: refuseWrite, abortRuntimeSession: refuseWrite, onProjectTaskStatus: refuseWrite, assertRemoteInputControlBoundary: refuseWrite,
    setExtraDirs: refuseWrite, piSubagent: { control: refuseWrite, stopDetachedTask: refuseWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false, isSessionClaimed: async () => false,
  });
  const started = new Set<HostLink>();
  let live: HostLink | undefined;
  async function launch() {
    const connecting = once(startup, 'connecting', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(10_000)]) });
    let made: HostLink | undefined;
    const create = (hook: LinkHook) => {
      made = build(hook);
      started.add(made);
      return made;
    };
    try {
      live = options.start ? options.start(create, group.profile) : create({});
    } catch (error) {
      connecting.catch(() => {});
      throw Object.assign(error as object, { link: made });
    }
    const next = live;
    await connecting;
    await until(() => next.state().status === 'online');
    return next;
  }
  t.after(() => Promise.all([...started].map(link => link.stop())));
  const link = await launch();
  directory = createHostShareDirectory({
    ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending, holdGeneration: () => hold.generation,
    shares: received.guest, revocation: () => live?.settingsRevocation ?? null, read: read => live!.invokeGuardedDeviceRead(read),
  });
  group.writes.length = 0;
  let barriers = 0;
  return {
    ...group, list, received, relay, hosts, invoked, evidence, link, directory: directory!,
    current: () => live,
    relink: launch,
    async stopLink(target = live) {
      if (target === live) live = undefined;
      await target?.stop();
    },
    trusted: captureDirIdentity(group.profile, { followSymlink: true }).kind === 'directory',
    endpoint: PARITY_ENDPOINT,
    bump(key: string) { evidence.counts = { ...evidence.counts, [key]: (evidence.counts[key] ?? 0) + 1 }; },
    async closeSetting(target: readonly ['device', string] | readonly ['share', string]) {
      const before = group.writes.length;
      const id = target[0] === 'device' ? target[1] : 'share:' + target[1];
      await settings.writeDeviceLinkSetting('disabledControlDeviceIds', [...settings.readDeviceLinkSettings().disabledControlDeviceIds, id]);
      evidence.counts = { ...evidence.counts, [deviceLinkRevocationKey(target)]: (evidence.counts[deviceLinkRevocationKey(target)] ?? 0) + 1 };
      group.writes.splice(before);
    },
    holdGeneration: () => hold.generation,
    holdChanged() { hold.generation++; },
    async scopedClose(shareId: string, hostDeviceId: string, reason = 'peer-closed') {
      const barrier = `barrier-${++barriers}`;
      const seen = new Promise<void>(resolve => {
        const off = link.onRemoteLinkClosed(peer => { if (peer === barrier) { off(); resolve(); } });
      });
      relay.inject(providerShareHostPeer(shareId, hostDeviceId), 'link-close', { reason });
      relay.inject(barrier, 'link-close', { reason: 'peer-closed' });
      await seen;
    },
    async drain() {
      await (live ?? link).drainGuardedDeviceReads();
      for (let i = 0; i < 20; i++) await nextTurn();
    },
  };
}
