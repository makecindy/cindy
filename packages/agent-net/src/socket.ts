import { sealNotification, type AgentNetClient } from '@cindy/agent-net-relay/client';
import { verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { AgentNetSocket as PortableSocket } from './portableSocket.js';
import { SingleHopControl, type SingleHopGrant } from './singleHopControl.js';
import type { PortableSocketOptions } from './socketPorts.js';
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
  tap?: TransportOptions['tap'];
  udpTraffic?: TransportOptions['udpTraffic'];
  native?: { binding: NodeNativeBinding | string; onFallback?(code: string): void };
  portMapping?: boolean;
  onLog?: TransportOptions['onLog'];
  webrtcRuntime?: TransportOptions['webrtcRuntime'];
  webrtcRole?: TransportOptions['webrtcRole'];
}
export class AgentNetSocket extends PortableSocket {
  async measureSingleHopControl() { return this.singleHop ? this.singleHop.measure() : null; }
  async readControlStatus() { return this.singleHop ? this.singleHop.read() : null; }

  static async open(options: AgentNetSocketOptions): Promise<AgentNetSocket> {
    const socket = await this.openWithBindings({ ...options, bindings: {
      verifyCertificate,
      verifyDelegation,
      async notify(recipient, input, signal, activeClient) {
        const client = activeClient as AgentNetClient;
        options.assertCurrent?.();
        let ciphertext = '';
        const payload = { ...input, title: Array.from(input.title).slice(0, 128).join('') };
        for (const length of [640, 320, 160, 0]) {
          payload.body = Array.from(input.body ?? '').slice(0, length).join('');
          try { ciphertext = sealNotification(client.rootPublicKey, client.certificate.networkId, client.identity, recipient, payload); break; }
          catch (error) {
            if (!(error instanceof Error) || error.message !== 'NOTIFICATION_TOO_LARGE') throw error;
            if (payload.sender?.avatar) { payload.sender = { id: payload.sender.id }; }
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
    } }) as AgentNetSocket;
    if (options.singleHopControl) {
      socket.singleHop = await SingleHopControl.create(options.singleHopControl, {
        local: socket.deviceId, member: id => socket.controlMember(id), targetStatus: () => socket.controlStatus(),
      }, options.client.identity.transportPrivateKey, options.module);
    }
    return socket;
  }
}

async function interfaceAddresses(): Promise<string[]> {
  const found: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4') found.push(entry.address);
      else if (entry.family === 'IPv6' && isUsableIpv6Candidate(entry.address)) found.push(entry.address);
    }
  }
  return [...new Set(found)];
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
    udpTraffic: options.udpTraffic, publicCandidatesOnly: options.publicCandidatesOnly, resolveUdpServer, resolveUdpServerCandidates, onLog: options.onLog,
    webrtcRuntime: options.webrtcRuntime, webrtcRole: options.webrtcRole,
    ...(enablePortMap ? { createPortMap: createPortMapSession } : {}) },
    interfaceAddresses, true);
}
