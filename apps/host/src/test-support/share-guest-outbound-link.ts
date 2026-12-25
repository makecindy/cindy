import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL, parseProviderSharePeer, providerShareHostPeer,
  type Envelope, type InvokePayload, type InvokeResultPayload, type LinkOpenPayload,
} from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { lifoCleanup } from './cleanup.mjs';

export const SHARE_ID = 'share-1';
export const OWNER_DEVICE = 'owner-pc';
export const OWNER_PEER = providerShareHostPeer(SHARE_ID, OWNER_DEVICE);
export const GUEST_OWNER = 'share-outbound-link-owner';

export type OwnerRequest = { op?: string; runId?: string; callId?: string; method?: string };
export type OwnerHandler = (controller: string, request: OwnerRequest) => Promise<unknown>;

export async function until(condition: () => boolean, label = 'loopback state') {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

export function wireRequest(frame: Envelope): OwnerRequest | undefined {
  let payload: unknown = frame.payload;
  if (typeof payload === 'string') payload = JSON.parse(payload);
  const wrapped = payload as { __cindyDeviceLinkTransport?: unknown; data?: unknown };
  if (wrapped?.__cindyDeviceLinkTransport && typeof wrapped.data === 'string') payload = JSON.parse(wrapped.data);
  return (payload as InvokePayload | undefined)?.args?.[0] as OwnerRequest | undefined;
}

function scopedToGuest(src: string, frame: Envelope): Envelope {
  const peer = parseProviderSharePeer(src)!;
  return {
    ...frame,
    src: peer.deviceId,
    providerShare: { shareId: peer.shareId, target: { role: 'guest', memberId: 'member-1' }, source: { role: 'host' } },
  } as Envelope;
}

export async function shareOutboundLinkHarness(input: TestContext, handle: OwnerHandler) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-outbound-link-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: GUEST_OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', GUEST_OWNER, true);

  const identities: Record<string, string> = { guest: 'host', owner: OWNER_PEER };
  const sockets = new Map<string, WebSocket>();
  const wire = { sent: [] as Envelope[], swallow: new Set<string>() };
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => { for (const socket of wss.clients) socket.terminate(); await new Promise(resolve => wss.close(resolve)); });
  wss.on('connection', (socket, request) => {
    const id = identities[/^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst) {
        const scope = frame.providerShare as { shareId: string } | undefined;
        if (id === 'host') wire.sent.push(frame);
        const callId = frame.kind === 'invoke' ? wireRequest(frame)?.callId : undefined;
        if (id === 'host' && callId && wire.swallow.delete(callId)) return;
        if (scope) sockets.get(providerShareHostPeer(scope.shareId, frame.dst))?.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
        else if (parseProviderSharePeer(id)) sockets.get(frame.dst)?.send(JSON.stringify(scopedToGuest(id, frame)));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;

  const owner = {
    linkOpens: [] as LinkOpenPayload[],
    invokes: [] as Array<{ id: string; channel: string; request: OwnerRequest }>,
    held: [] as Array<{ id: string; request: OwnerRequest; release(): Promise<void> }>,
    holdNext: 0,
    acceptLinks: true,
  };
  const ownerClient = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-owner',
    getHello: () => ({ deviceName: 'owner', platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  const reply = async (id: string, request: OwnerRequest, src: string) => {
    let result: InvokeResultPayload;
    try {
      result = { ok: true, result: await handle(src, request) };
    } catch (error) {
      const message = (error as Error).message;
      result = { ok: false, error: { code: 'IPC_ERROR', message } };
    }
    try { ownerClient.sendInvokeResult(src, id, result); } catch { }
  };
  ownerClient.onFrame(frame => {
    if (frame.kind === 'link-open') {
      const open = frame.payload as LinkOpenPayload;
      owner.linkOpens.push(open);
      if (!owner.acceptLinks || !open.capabilities?.includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
        ownerClient.closeLink(frame.src!, 'revoked', 'inbound');
        return;
      }
      ownerClient.sendLinkAccept(frame.src!, frame.id!, {
        appVersion: 'fixture', allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
      });
    }
    if (frame.kind === 'invoke') {
      const payload = frame.payload as InvokePayload;
      const request = (payload.args?.[0] ?? {}) as OwnerRequest;
      owner.invokes.push({ id: frame.id!, channel: payload.channel, request });
      if (payload.channel !== REMOTE_AGENT_CHANNEL) {
        ownerClient.sendInvokeResult(frame.src!, frame.id!, { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: payload.channel } });
        return;
      }
      if (owner.holdNext > 0) {
        owner.holdNext--;
        owner.held.push({ id: frame.id!, request, release: () => reply(frame.id!, request, frame.src!) });
        return;
      }
      void reply(frame.id!, request, frame.src!);
    }
  });
  t.after(() => ownerClient.stop());
  ownerClient.start();
  await ownerClient.waitUntilOnline(5_000);

  const guest = { host: OWNER_DEVICE as string | null, holdGeneration: 0, held: false };
  const host = createHostDeviceLink({
    profileHoldGeneration: () => guest.holdGeneration,
    businessWriteHold: () => (guest.held ? 'Synthetic profile hold' : null),
    receivedShareHost: (shareId: string) => (shareId === SHARE_ID ? guest.host : null),
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-guest', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  let stopped = false;
  t.after(() => (stopped ? undefined : host.stop()));
  await host.setEnabled(true);
  await until(() => host.state().status === 'online' && sockets.has('host'), 'guest online');

  return {
    host, owner, ownerClient, guest, sockets, wire,
    stopHost: async () => { stopped = true; await host.stop(); },
    dropGuestSocket: () => { sockets.get('host')?.terminate(); },
    ownerCloseLink: (reason: 'user' | 'revoked' = 'user') => ownerClient.closeLink('host', reason, 'inbound'),
    switchAccount: () => commitVolatileAppSession('cloud', 'another-account', true),
    remoteAgentInvokes: () => owner.invokes.filter(row => row.channel === REMOTE_AGENT_CHANNEL),
  };
}
