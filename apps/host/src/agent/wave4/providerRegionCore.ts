import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
  PROVIDER_SHARE_RELAY_CAPABILITY, providerShareHostPeer, providerShareParsers,
  type DeviceLinkClientOptions, type ProviderShareReceived,
} from '@cindy/device-link';
import {
  captureCrossRegionCatalog, parseProviderShareAgentDeviceId, type PeerCatalog,
} from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostWebSocketAgent } from '../../outbound.mjs';
import type { createHostServerApi } from '../../server-api.js';

type Region = 'global' | 'cn';
export interface RegionRequest {
  readonly region: Region;
  readonly device: string;
  readonly version: string;
  readonly ownerKey: string;
  readonly ownerLifetime: number;
  readonly authBase: string;
  readonly peerBase: string;
  readonly signal: AbortSignal;
  readonly serverApi: ReturnType<typeof createHostServerApi>;
  readonly createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  check(): void;
  checkRow(row: ProviderShareReceived): void;
}

function refuse(): never {
  throwIpcError('PERMISSION_DENIED', 'Provider catalog membership changed');
}

let nextEpoch = 0;
const directoryPath = '/api/device-link/provider-shares/x';
const deviceName = PROVIDER_SHARE_NEUTRAL_DEVICE_NAME;

export async function openPeerDirectory(ports: RegionRequest) {
  const { signal, serverApi, peerBase, device, version: appVersion } = ports;
  const check = () => { signal.throwIfAborted(); ports.check(); };
  check();
  const opts = {
    method: 'POST', signal, beforeDispatch: check, cache: 'no-store', skipAutoRefresh: true,
    skipSessionInvalidation: true, timeoutMs: 6000, redactErrorDetails: true, transientGatewayRetries: 0,
  } as const;
  const nonce = createHash('sha256').update(device).digest('hex');
  const identity = await serverApi<{ card?: unknown }>('/api/me/identity-card', {
    ...opts, baseUrl: ports.authBase, body: { audience: 'cindy-provider-share', purpose: 'share-session', nonce },
  });
  check();
  if (typeof identity?.card !== 'string' || !identity.card || identity.card.length > 8192) refuse();
  const session = await serverApi<Record<string, unknown>>(directoryPath + '/session', {
    ...opts, token: null, baseUrl: peerBase, body: {
      identityCard: identity.card, deviceId: device, deviceName, platform: process.platform,
    },
  });
  check();
  const shares = providerShareParsers.receivedList(session);
  const members = new Map(shares.map(row => [row.shareId, row]));
  if (shares.length !== members.size || shares.some(row => row.owner.region !== ports.region)) refuse();
  shares.forEach(ports.checkRow);
  const credential = shares.length ? providerShareParsers.secret(session.credential) : null;
  const deadline = credential ? Date.parse(providerShareParsers.timestamp(session.expiresAt)) : Infinity;
  if (credential && (deadline <= Date.now() || session.directoryReadSupported !== true)) refuse();
  const epochs = new Map(shares.map(row => [row, ++nextEpoch]));
  const generations = new Map<string, number>();
  let connection: number | undefined;
  let client: DeviceLinkClient | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    client?.stop();
  }
  signal.addEventListener('abort', close, { once: true });
  function current() {
    check();
    if (closed || deadline <= Date.now()) refuse();
    if (connection !== undefined && (!client || client.getStatus() !== 'online' || client.getConnectionEpoch() !== connection)) refuse();
    for (const [target, generation] of generations) {
      if (!client || client.getPeerLinkGeneration(target) !== generation || !client.isLinkReady(target)) refuse();
    }
  }
  const relay = peerBase.replace(/^https:/, 'wss:') + '/api/device-link/ws';
  function connect() {
    current();
    if (client) return client;
    if (!credential) refuse();
    client = new DeviceLinkClient({
      authorizationScheme: 'ProviderShareGuest',
      getWsUrl: () => relay,
      getToken: async () => { current(); return credential; },
      getHello: () => ({
        deviceName, appVersion, platform: process.platform, remoteControlEnabled: false, busy: false,
        capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
      }),
      async createWebSocket(url, headers) {
        current();
        if (url !== relay) refuse();
        if (ports.createWebSocket) return ports.createWebSocket(url, headers);
        const agent = await createHostWebSocketAgent(url);
        current();
        return new WebSocket(url, { headers, agent });
      },
    });
    client.start();
    return client;
  }
  const invoke: NonNullable<PeerCatalog['invoke']> = async (peer, channel, args, options) => {
    const id = parseProviderShareAgentDeviceId(peer);
    const row = id && members.get(id);
    const before = options?.preSend;
    if (!before || !row || row.status !== 'active' || channel !== 'maker:provider:list') refuse();
    const target = providerShareHostPeer(row.shareId, row.hostDeviceId);
    const preSend = () => { current(); ports.checkRow(row); before(); };
    preSend();
    const link = connect();
    await link.waitUntilOnline(6000);
    preSend();
    connection ??= link.getConnectionEpoch();
    if (!link.isLinkReady(target)) await link.openLink(target, {
      controllerName: deviceName, appVersion, protocolVersion: 1,
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
    }, undefined, { preSend });
    generations.set(target, link.getPeerLinkGeneration(target));
    preSend();
    const result = await link.invoke(target, { channel, args }, 6000, { preSend });
    preSend();
    return result;
  };
  return {
    close,
    capturePeerCatalog() {
      current();
      return captureCrossRegionCatalog({
        region: ports.region, ownerKey: ports.ownerKey, ownerLifetime: ports.ownerLifetime, shares, invoke,
      }, () => { current(); return true; }, row => epochs.get(row) ?? refuse());
    },
    async revalidate() {
      current();
      if (!credential) return;
      const result = await serverApi<unknown>(directoryPath + '/directory', {
        ...opts, baseUrl: peerBase, token: null, body: {}, beforeDispatch: current,
        headers: { Authorization: 'ProviderShareGuest ' + credential },
      });
      current();
      const observed = providerShareParsers.receivedList(result);
      if (!isDeepStrictEqual(observed, shares)) refuse();
    },
  };
}
