import { sealNotification, AgentNetClient, AgentNetUplink } from '@cindy/agent-net-relay/client';
import { verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { AgentNetSocket as PortableSocket } from './portableSocket.js';
import type { PortableSocketOptions, SocketClient, SocketUplink } from './socketPorts.js';
import { isUsableIpv6Candidate, type TransportOptions } from './types.js';
import { createCoreTransport } from './transport.js';
import { LanDiscovery } from './lan.js';
import { BonjourDiscovery } from './bonjour.js';
import os from 'node:os';
import type { KeyObject } from 'node:crypto';
import { NativeTransport } from './nativeTransport.js';
import { NodeNativeEngine, loadNodeNativeBinding, type NodeNativeBinding } from './nodeNativeEngine.js';
import { resolveUdpHost, resolveUdpHosts, splitHostPort } from './stun.js';
import { createPortMapSession } from './portMap.js';
import { SingleHopControl, type SingleHopGrant } from './singleHopControl.js';

export interface AgentNetSocketOptions extends Omit<PortableSocketOptions, 'client' | 'bindings'> {
  client: AgentNetClient;
  singleHopControl?: SingleHopGrant;
  module?: WebAssembly.Module;
  udp?: boolean;
  bindAddress?: string;
  bindPort?: number;
  stunServers?: string[];
  relayUdpServer?: string;
  publicCandidatesOnly?: boolean;
  hasRoute?: TransportOptions['hasRoute'];
  routes?: TransportOptions['routes'];
  tap?: TransportOptions['tap'];
  udpTraffic?: TransportOptions['udpTraffic'];
  native?: { binding: NodeNativeBinding | string; onFallback?(code: string): void };
  portMapping?: boolean;
  onLog?: TransportOptions['onLog'];
  webrtcRuntime?: TransportOptions['webrtcRuntime'];
  webrtcRole?: TransportOptions['webrtcRole'];
}
const relayOnlyBindings = new WeakSet<PortableSocketOptions['bindings']>();

export class AgentNetSocket extends PortableSocket {
  readonly executorClosed?: Promise<void>;
  private confirmClosed?: () => void;
  private rejectClose?: (reason: unknown) => void;
  private readonly relayCloses = new Set<Promise<void>>();

  protected constructor(options: PortableSocketOptions) {
    super(options);
    if (relayOnlyBindings.has(options.bindings)) {
      this.executorClosed = new Promise<void>((resolve, reject) => {
        this.confirmClosed = resolve;
        this.rejectClose = reject;
      });
      void this.executorClosed.catch(() => {});
    }
  }

  protected override connectUplink(client: SocketClient): Promise<SocketUplink> {
    if (!this.executorClosed) return client.connect();
    if (!(client instanceof AgentNetClient) || client.connect !== AgentNetClient.prototype.connect) {
      this.rejectClose!(new Error('AGENT_NET_CLOSE_UNVERIFIED'));
      return client.connect();
    }
    let connected!: (opening: Promise<AgentNetUplink>) => void;
    const attempt = new Promise<AgentNetUplink>(resolve => { connected = resolve; });
    const receipt = attempt.then(uplink => {
      if (!(uplink instanceof AgentNetUplink) || !uplink.executorClosed) throw new Error('AGENT_NET_CLOSE_UNVERIFIED');
      return uplink.executorClosed;
    });
    this.relayCloses.add(receipt);
    void receipt.then(() => this.relayCloses.delete(receipt), error => {
      this.relayCloses.delete(receipt);
      this.rejectClose!(error);
    });
    const opening = client.connect();
    connected(opening);
    return opening;
  }

  protected override observeShutdown(transport: Promise<void>, dials: Iterable<Promise<void>>): void {
    if (this.executorClosed) {
      void Promise.all([transport, Promise.allSettled(dials), ...this.relayCloses]).then(this.confirmClosed, this.rejectClose);
    }
  }

  static async open(options: AgentNetSocketOptions): Promise<AgentNetSocket> {
    options = { ...options };
    const bindings: PortableSocketOptions['bindings'] = {
      verifyCertificate,
      verifyDelegation,
      createSingleHop: options.singleHopControl
        ? ports => SingleHopControl.create(options.singleHopControl!, ports, options.client.identity.transportPrivateKey, options.module)
        : undefined,
      async notify(recipient, input, signal, activeClient) {
        const client = activeClient as AgentNetClient;
        options.assertCurrent?.();
        let ciphertext = '';
        const payload = { ...input, title: Array.from(input.title).slice(0, 128).join('') };
        const attempts: Array<{ lengths: readonly number[]; keepAvatar: boolean }> = payload.sender?.avatar
          ? [{ lengths: [640, 240, 140, 80], keepAvatar: true }, { lengths: [640, 320, 160, 0], keepAvatar: false }]
          : [{ lengths: [640, 320, 160, 0], keepAvatar: false }];
        outer: for (const attempt of attempts) {
          if (!attempt.keepAvatar && payload.sender?.avatar) {
            payload.sender = { id: payload.sender.id };
          }
          for (const length of attempt.lengths) {
            payload.body = Array.from(input.body ?? '').slice(0, length).join('');
            try {
              ciphertext = sealNotification(client.rootPublicKey, client.certificate.networkId, client.identity, recipient, payload);
              break outer;
            } catch (error) {
              if (!(error instanceof Error) || error.message !== 'NOTIFICATION_TOO_LARGE') throw error;
            }
          }
        }
        if (!ciphertext) throw new Error('NOTIFICATION_TOO_LARGE');
        options.assertCurrent?.();
        await client.request('POST', '/notify', { to: recipient.certificate.deviceId, ciphertext }, { signal });
        options.assertCurrent?.();
      },
      createTransport: async request => {
        const native = options.native && !options.tap && !options.bindAddress && !options.bindPort ? options.native : undefined;
        if (native) {
          try { return await createNativeTransport(options, native, request); }
          catch (error) { native.onFallback?.(error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'AGENT_NET_NATIVE_FAILED'); }
        }
        return createCoreTransport({ ...request,
          identity: options.client.identity.transportPrivateKey, module: options.module,
          bindAddress: options.bindAddress, bindPort: options.bindPort, udp: options.udp, stunServers: options.stunServers, tap: options.tap,
          udpTraffic: options.udpTraffic, onLog: options.onLog, portMapping: options.portMapping,
          relayUdpServer: options.relayUdpServer, publicCandidatesOnly: options.publicCandidatesOnly,
          hasRoute: options.hasRoute, routes: options.routes,
          webrtcRuntime: options.webrtcRuntime, webrtcRole: options.webrtcRole,
        });
      },
      createDiscovery: request => {
        const lan = new LanDiscovery({ ...request, identity: options.client.identity, interfaceAddress: options.bindAddress });
        const bonjour = new BonjourDiscovery(lan, request.port);
        return {
          start() { lan.start(); bonjour.start(); },
          updatePort(port: number) { lan.updatePort(port); bonjour.updatePort(port); },
          close() { lan.close(); bonjour.close(); },
        };
      },
    };
    if (options.scoped === true && options.udp === false && options.lanDiscovery === false && !options.native && !options.webrtcRuntime) {
      relayOnlyBindings.add(bindings);
    }
    return this.openWithBindings({ ...options, bindings }) as Promise<AgentNetSocket>;
  }

  async measureSingleHopControl() { return this.singleHop ? this.singleHop.measure() : null; }
  async readControlStatus() { return this.singleHop ? this.singleHop.read() : null; }
}

async function interfaceAddresses() {
  const found: { address: string; interfaceName: string; netmask: string }[] = [];
  for (const [interfaceName, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4' || (entry.family === 'IPv6' && isUsableIpv6Candidate(entry.address))) {
        found.push({ address: entry.address, interfaceName, netmask: entry.netmask });
      }
    }
  }
  return found;
}
async function resolveUdpServer(server: string): Promise<string> {
  const [host, port] = splitHostPort(server);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return server;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), UDP_SERVER_RESOLVE_TIMEOUT_MS); });
  try {
    const address = await Promise.race([resolveUdpHost(host), late]);
    if (!address) return server;
    return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
  } finally { clearTimeout(timer); }
}
async function resolveUdpServerCandidates(server: string): Promise<string[]> {
  const [host, port] = splitHostPort(server);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return [server];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), UDP_SERVER_RESOLVE_TIMEOUT_MS); });
  try {
    const addresses = await Promise.race([resolveUdpHosts(host), late]);
    if (!addresses || addresses.length === 0) return [server];
    return addresses.map((address) => (address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`));
  } finally { clearTimeout(timer); }
}
const UDP_SERVER_RESOLVE_TIMEOUT_MS = 3_000;
const rawPrivateKey = (key: KeyObject): string => {
  const raw = key.export({ format: 'jwk' }).d;
  if (!raw) throw new Error('AGENT_NET_NATIVE_KEY_UNAVAILABLE');
  return raw;
};
async function createNativeTransport(options: AgentNetSocketOptions, native: NonNullable<AgentNetSocketOptions['native']>,
  request: TransportOptions): Promise<NativeTransport> {
  const binding = typeof native.binding === 'string' ? loadNodeNativeBinding(native.binding) : native.binding;
  const identity = options.client.identity;
  const engine = await NodeNativeEngine.create(binding, { deviceId: identity.deviceId, udp: options.udp !== false, enhancedTransport: true,
    keys: { transport: rawPrivateKey(identity.transportPrivateKey), signing: rawPrivateKey(identity.signingPrivateKey) } });
  try {
    const own = await engine.command<{ transportKey?: string }>({ op: 'identity' });
    if (own.transportKey !== identity.transportKey) throw new Error('AGENT_NET_NATIVE_IDENTITY_MISMATCH');
  } catch (error) { await engine.destroy(); throw error; }
  const enablePortMap = options.udp !== false && !options.publicCandidatesOnly && options.portMapping !== false;
  return NativeTransport.create(engine, { ...request, stunServers: options.stunServers, relayUdpServer: options.relayUdpServer,
    udpTraffic: options.udpTraffic, publicCandidatesOnly: options.publicCandidatesOnly,
    hasRoute: options.hasRoute, routes: options.routes, resolveUdpServer, resolveUdpServerCandidates, onLog: options.onLog,
    webrtcRuntime: options.webrtcRuntime, webrtcRole: options.webrtcRole,
    ...(enablePortMap ? { createPortMap: createPortMapSession } : {}) },
    interfaceAddresses, true);
}
