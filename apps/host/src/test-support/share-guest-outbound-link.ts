import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { AgentNetSocket, AgentNetWorkerSocket } from '@cindy/agent-net';
import { issueCertificate, publicBytes, startAgentNetRelay, type Identity } from '@cindy/agent-net-relay';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL, parseProviderSharePeer, providerShareHostPeer,
  type Envelope, type HelloPayload, type InvokePayload, type InvokeResultPayload, type LinkOpenPayload,
} from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { lifoCleanup } from './cleanup.mjs';
import { shareRelayRefusal } from './share-relay-rule.ts';

export const SHARE_ID = 'share-1';
export const OWNER_DEVICE = 'owner-pc';
export const OWNER_PEER = providerShareHostPeer(SHARE_ID, OWNER_DEVICE);
export const EXECUTOR_DEVICE = 'exec-pc';
export const EXECUTOR_PEER = providerShareHostPeer(SHARE_ID, EXECUTOR_DEVICE);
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

type SharePeerState = {
  linkOpens: LinkOpenPayload[];
  invokes: Array<{ id: string; channel: string; request: OwnerRequest }>;
  held: Array<{ id: string; request: OwnerRequest; release(): Promise<void> }>;
  holdNext: number;
  acceptLinks: boolean;
};

async function startSharePeer(t: ReturnType<typeof lifoCleanup>, url: string, token: string, name: string, handle: OwnerHandler) {
  const state: SharePeerState = { linkOpens: [], invokes: [], held: [], holdNext: 0, acceptLinks: true };
  const client = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-' + token,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false,
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] }),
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
    try { client.sendInvokeResult(src, id, result); } catch { }
  };
  client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      const open = frame.payload as LinkOpenPayload;
      state.linkOpens.push(open);
      if (!state.acceptLinks || !open.capabilities?.includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
        client.closeLink(frame.src!, 'revoked', 'inbound');
        return;
      }
      client.sendLinkAccept(frame.src!, frame.id!, {
        appVersion: 'fixture', allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
      });
    }
    if (frame.kind === 'invoke') {
      const payload = frame.payload as InvokePayload;
      const request = (payload.args?.[0] ?? {}) as OwnerRequest;
      state.invokes.push({ id: frame.id!, channel: payload.channel, request });
      if (payload.channel !== REMOTE_AGENT_CHANNEL) {
        client.sendInvokeResult(frame.src!, frame.id!, { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: payload.channel } });
        return;
      }
      if (state.holdNext > 0) {
        state.holdNext--;
        state.held.push({ id: frame.id!, request, release: () => reply(frame.id!, request, frame.src!) });
        return;
      }
      void reply(frame.id!, request, frame.src!);
    }
  });
  t.after(() => client.stop());
  client.start();
  await client.waitUntilOnline(5_000);
  return { state, client, remoteAgentInvokes: () => state.invokes.filter(row => row.channel === REMOTE_AGENT_CHANNEL) };
}

async function startEncryptedNetwork(t: ReturnType<typeof lifoCleanup>, dataDir: string) {
  const root = generateKeyPairSync('ed25519').privateKey;
  const networkId = 'account:' + GUEST_OWNER;
  const relay = await startAgentNetRelay({ dataDir, host: '127.0.0.1', port: 0, mode: 'official', enroll: async (_request, body) => ({
    networkId, name: 'Synthetic', rootPublicKey: publicBytes(root), deviceName: 'Host',
    certificate: issueCertificate(root, { networkId, subject: GUEST_OWNER, role: 'member', identity: body as unknown as Identity }),
  }) });
  t.after(() => relay.close());
  const module = await WebAssembly.compile(fs.readFileSync(new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url)));
  const opened: AgentNetSocket[] = [];
  t.mock.method(AgentNetWorkerSocket, 'open', async (options: Parameters<typeof AgentNetWorkerSocket.open>[0]) => {
    const socket = await AgentNetSocket.open({ ...options, udp: false, lanDiscovery: false } as Parameters<typeof AgentNetSocket.open>[0]);
    opened.push(socket);
    return socket;
  });
  const secrets = new Map<string, string>();
  return {
    drop: () => opened.at(-1)?.close(),
    ports: {
      base: () => relay.url, subject: () => GUEST_OWNER, deviceId: () => 'host', deviceName: () => 'Host',
      readSecret: async (key: string) => secrets.get(key) ?? null,
      writeSecret: async (key: string, value: string) => { secrets.set(key, value); },
      enroll: async (base: string, body: unknown) =>
        (await fetch(base + '/api/agent-net/enroll', { method: 'POST', body: JSON.stringify(body) })).json(),
      fetch, createWebSocket: async (url: string, init: WebSocket.ClientOptions) => new WebSocket(url, init),
      workerFile: () => 'runs-in-process', coreModule: async () => module, log: { info() {}, warn() {} },
    },
  };
}

export async function shareOutboundLinkHarness(input: TestContext, handle: OwnerHandler,
  options: { executor?: OwnerHandler; encryptedNetwork?: boolean } = {}) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-outbound-link-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: GUEST_OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', GUEST_OWNER, true);

  const identities: Record<string, string> = { guest: 'host', owner: OWNER_PEER, executor: EXECUTOR_PEER };
  const sockets = new Map<string, WebSocket>();
  const hellos = new Map<string, HelloPayload>();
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
        hellos.set(id, frame.payload as HelloPayload);
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst) {
        const scope = frame.providerShare as { shareId: string } | undefined;
        if (id === 'host') wire.sent.push(frame);
        const callId = frame.kind === 'invoke' ? wireRequest(frame)?.callId : undefined;
        if (id === 'host' && callId && wire.swallow.delete(callId)) return;
        if (scope) {
          const to = providerShareHostPeer(scope.shareId, frame.dst);
          const target = sockets.get(to);
          const refused = shareRelayRefusal(hellos.get(id), hellos.get(to))
            ?? (target ? null : { code: 'DEVICE_OFFLINE', message: 'target device is offline' });
          if (refused) socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'relay-error', ...(frame.id ? { id: frame.id } : {}),
            payload: { ...refused, dst: frame.dst }, providerShare: scope }));
          else target!.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
        }
        else if (parseProviderSharePeer(id)) sockets.get(frame.dst)?.send(JSON.stringify(scopedToGuest(id, frame)));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;

  const ownerPeer = await startSharePeer(t, url, 'owner', 'owner', handle);
  const executorPeer = options.executor ? await startSharePeer(t, url, 'executor', 'executor', options.executor) : null;
  const owner = ownerPeer.state;
  const ownerClient = ownerPeer.client;

  const guest = {
    host: OWNER_DEVICE as string | null,
    holdGeneration: 0,
    held: false,
    authRealm: 'global' as 'cn' | 'global',
    shareRegion: 'global' as 'cn' | 'global',
  };
  const encryptedNetwork = options.encryptedNetwork ? await startEncryptedNetwork(t, path.join(profile, 'encrypted-network')) : null;
  const host = createHostDeviceLink({
    ...(encryptedNetwork ? { agentNet: encryptedNetwork.ports } : {}),
    profileHoldGeneration: () => guest.holdGeneration,
    businessWriteHold: () => (guest.held ? 'Synthetic profile hold' : null),
    authRealm: () => guest.authRealm,
    receivedShareHost: (shareId: string) => (shareId === SHARE_ID && guest.shareRegion === guest.authRealm ? guest.host : null),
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
  if (encryptedNetwork) await host.setAgentNetEnabled(true);
  await host.setEnabled(true);
  await until(() => host.state().status === 'online' && sockets.has('host'), 'guest online');

  return {
    host, owner, ownerClient, guest, sockets, wire,
    executor: executorPeer?.state ?? null,
    executorClient: executorPeer?.client ?? null,
    stopHost: async () => { stopped = true; await host.stop(); },
    dropGuestSocket: () => { sockets.get('host')?.terminate(); },
    dropEncryptedNetwork: () => { encryptedNetwork!.drop(); },
    dropExecutorSocket: () => { sockets.get(EXECUTOR_PEER)?.terminate(); },
    ownerCloseLink: (reason: 'user' | 'revoked' = 'user') => ownerClient.closeLink('host', reason, 'inbound'),
    executorCloseLink: (reason: 'user' | 'revoked' = 'user') => executorPeer!.client.closeLink('host', reason, 'inbound'),
    switchAccount: () => commitVolatileAppSession('cloud', 'another-account', true),
    remoteAgentInvokes: ownerPeer.remoteAgentInvokes,
    executorInvokes: () => executorPeer?.remoteAgentInvokes() ?? [],
  };
}
