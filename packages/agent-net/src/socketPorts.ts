import type { Delegation, DelegationRequest, DeviceCertificate, DeviceView } from '@cindy/agent-net-protocol';
import type { Transport, TransportOptions } from './types.js';
export type ControllerProbeResult = 'started' | 'answered' | 'kept' | 'timeout';
export interface ControllerProbe {
  allowRecovery(): boolean;
  onResult(result: ControllerProbeResult): void;
  rttMs?: number;
}
export interface SocketUplink {
  readonly kind: 'agent-net';
  readonly devices: DeviceView[];
  readonly notifications?: boolean;
  readonly relayRttMs?: number | null;
  relayProbeAgeMs?(): number | null;
  probeRelay?(controller?: ControllerProbe): void;
  readonly delegations?: Delegation[];
  readonly delegationRequests?: DelegationRequest[];
  readonly udp?: { session: Uint8Array; key: Uint8Array; probe?: boolean } | null;
  readonly reconnectRequested?: boolean;
  setDatagramGuard?(guard: (deviceId: string) => boolean): void;
  send(deviceId: string, data: Uint8Array): void;
  presence(enabled: boolean, capabilities: readonly string[], metadata?: import('@cindy/agent-net-protocol').DeviceMetadata): void;
  onDatagram(receive: (deviceId: string, data: Uint8Array) => void): void;
  on(event: 'directory' | 'reconnect', listener: () => void): unknown;
  once(event: 'close', listener: (code: number, serverReason?: string, localReason?: string) => void): unknown;
  close(): void;
}
export interface UplinkOptions {
  instance?: string;
}
export interface SocketClient {
  readonly base: string;
  readonly rootPublicKey: string;
  readonly certificate: DeviceCertificate;
  readonly identity: { deviceId: string; signingKey: string; transportKey: string };
  readonly delegation?: Delegation;
  proofNow?(): number;
  connect(options?: UplinkOptions): Promise<SocketUplink>;
  directory?(signal?: AbortSignal): Promise<DeviceView[]>;
  directorySnapshot?(signal?: AbortSignal): Promise<{ devices: DeviceView[]; delegations?: Delegation[] }>;
  resetMediaRoutes?(): void;
}
export interface SocketDiscovery {
  start(): void;
  syncPeers?(): void;
  networkChanged?(): void;
  updatePort?(port: number): void;
  close(): void;
}
export interface PeerRule {
  allowed: readonly string[] | null;
  refused: readonly string[];
}
export interface DiscoveryOptions {
  networkId: string;
  port: number;
  peers(): ReadonlyMap<string, 'direct' | 'online' | 'offline'>;
  certificateFor(deviceId: string): DeviceCertificate | undefined;
  onCandidate(deviceId: string, candidate: { address: string; port: number }): void;
}
export interface PeerDialReport {
  outcome: 'connected' | 'failed' | 'superseded';
  route: 'lan' | 'relay';
  lanTried: boolean;
  elapsedMs: number;
  timeoutMs: number;
  timeoutBasis: import('./relayDialBudget.js').RelayDialBasis;
  rttMs: number | null;
  reason: string | null;
  attempt: number | null;
  listedOnline: boolean;
  relayConnected: boolean;
}
export interface PortableSocketOptions {
  client: SocketClient;
  assertCurrent?(): void;
  userId: string;
  lanDiscovery?: boolean;
  scoped?: boolean;
  cachedDirectory?: DeviceView[];
  directoryExpiresAt?: number;
  initialCandidates?: ReadonlyMap<string, { address: string; port: number }>;
  initialPeerPathPreferences?: Readonly<Record<string, import('./types.js').PathPreference>>;
  deferRelay?: boolean;
  verifyUpgradeRefusal?: boolean;
  peerRule?: PeerRule;
  onDirectory?(directory: DeviceView[]): void;
  onRelayConnected?(attempt: number): void;
  onRelayConnectFailed?(reason: string, attempt: number, retryMs: number): void;
  onRelayReplaced?(): void;
  onRelayClosed?(code: number, serverReason?: string, localReason?: string, grant?: Pick<Delegation, 'id' | 'expiresAt'>): void;
  onDelegationRequests?(requests: DelegationRequest[]): void;
  onDelegations?(delegations: Delegation[]): void;
  onPathChanged?(deviceId: string, path: 'direct' | 'relay' | null): void;
  shouldProbeControllerOpen?(deviceId: string): boolean;
  onControllerProbe?(result: ControllerProbeResult, elapsedMs: number): void;
  onPeerDialSlow?(deviceId: string): void;
  onPeerDial?(deviceId: string, report: PeerDialReport): void;
  onDirectAddress?(deviceId: string, address: { address: string; port: number }): void;
  onUdpRebound?(reason: import('./types.js').UdpRebindReason): void;
  onIdentityRefused?(reason: string): boolean;
  bindings: {
    notify?(recipient: DeviceView, payload: import('@cindy/device-link-protocol').NotifyPayload, signal: AbortSignal, client: SocketClient): Promise<void>;
    verifyCertificate(rootPublicKey: string, certificate: DeviceCertificate, now?: number): boolean;
    verifyDelegation?(rootPublicKey: string, delegation: unknown, now?: number): delegation is Delegation;
    createTransport(options: TransportOptions): Promise<Transport>;
    createDiscovery?(options: DiscoveryOptions): SocketDiscovery;
  };
}
