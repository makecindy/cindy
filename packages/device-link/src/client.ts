import { assertViewPackageActive, waitForViewPackagePressure } from './viewPackageTransfer.js';
import {
  isPeerResetRetryableInvoke,
  isMakerSessionListRead,
  isRetirableReadChannel,
  bypassInvokeScheduling,
  isLatestHistoryRead, isRemoteAgentBulkInvoke, resolveInvokePriority,
  isViewPackageBlockRequest,
  invokeIntendedHoldMs,
} from './invokePolicy.js';
import { REMOTE_AGENT_CHANNEL } from './remoteAgent.js';
import { InvokeScheduler } from './invokeScheduler.js';
import { RemoteListingReadCoalescer, type ListingUnderlyingControls } from './listingReadCoalescer.js';
import { RelayHeartbeatMeasurements, StallDiagnostics, diagnosticChannel, diagnosticOperation, diagnosticRef, shortDeviceRef } from './stallDiagnostics.js';
import { SessionMessageReuse } from './sessionMessageReuse.js';
import { HistoryViewDeltaCache, isHistoryViewDeltaMiss, type HistoryViewDeltaMiss } from './historyViewDelta.js';
import {
  InboundInvokeTransferOptions,
  InvokeResultCache,
  RetiredInvokeTracker,
  encodeInvokeResultTransfer,
  type DeviceLinkTransferCodec,
} from './invokeTransfer.js';
import { InvokeDeltaBases } from './invokeDelta.js';
import {
  decodePushTransfer,
  encodePushTransfer,
  encodedPushDictionary,
  isEncodedPushPayload,
  acceptedPushDeflateDictionaries,
  pushDeflateCapabilities,
} from './pushTransfer.js';
import { decodeScopedEnvelope, encodeScopedEnvelope, type ScopeSupport } from './providerShareEnvelope.js';
import { isProviderSharePeer, parseProviderSharePeer } from './providerSharePeer.js';
import { isSharedTaskPeer, parseSharedTaskPeer } from './sharedTaskPeer.js';
import { isDeviceSharePeer, parseDeviceSharePeer } from './deviceSharePeer.js';
import { DEVICE_SHARE_CHANNEL, DEVICE_SHARE_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY, PROVIDER_SHARE_DIRECT_SIGNAL_CAPABILITY, ROUTED_KINDS, SHARED_TASK_RELAY_CAPABILITY } from '@cindy/device-link-protocol';
import { PeerOfflineGate } from './peerOfflineGate.js';
import {
  requestSessionTagCatalog,
  decodeSessionTagCatalog,
  decodeModelSpeedPayload,
  encodeModelSpeedPayload,
} from './sessionListTransport.js';
import { CongestionSendBudget } from './congestionSendBudget.js';
import { DL_SUBSCRIBE_CHANNEL, PUSH_FORWARD_ALLOWLIST, REMOTE_INVOKE_ALLOWLIST } from './allowlist.js';
import {
  BACKLOG_WARN_BYTES,
  BACKLOG_WARN_MESSAGES,
  BacklogWarnLimiter,
  backlogLabel,
  isBacklogChannel,
  summarizeBacklog,
  summarizeQueuedChannels,
} from './transportBacklog.js';
import {
  PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  SERVER_CAPABILITY_NOTIFY,
  DeviceLinkError,
  DeviceLinkUnsentInvokeError,
  isScopedPeer,
  type Envelope,
  type HelloPayload,
  type HelloAckPayload,
  type NotifyPayload,
  type PresenceSetPayload,
  type PresenceSnapshot,
  type RelayErrorPayload,
  type LinkOpenPayload,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type LinkCloseReason,
  type LinkClosePayload,
} from './protocol.js';
import {
  DEVICE_LINK_CAPABILITY_GITHUB_READ_V1,
  DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
  DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  MAX_TRANSPORT_CHUNK_BYTES,
  MAX_TRANSPORT_PENDING_BYTES,
  MAX_TRANSPORT_PENDING_MESSAGES,
  MAX_TRANSPORT_READ_DEADLINE_MS,
  MAX_TRANSPORT_REASSEMBLIES,
  MAX_TRANSPORT_REASSEMBLY_BYTES,
  MAX_TRANSPORT_SEQUENCE_WINDOW,
  MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES,
  TRANSPORT_MAX_RETRY_ATTEMPTS,
  TRANSPORT_PENDING_PUSH_MAX_AGE_MS,
  TRANSPORT_RETRY_INTERVAL_MS,
  TRANSPORT_RETRY_PASS_BUDGET,
  decodeTransportJson,
  DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2,
  TRANSPORT_DELAYED_ACK_BYTES,
  TRANSPORT_DELAYED_ACK_MESSAGES,
  TRANSPORT_DELAYED_ACK_MS,
  buildReliableFrames,
  encodeReliableFrames,
  isTransportSkipPayload,
  prepareReliablePayload,
  type PreparedReliablePayload,
  type ReliableTransportMeta,
  type ReliableTransportPayload,
  makeTransportAck,
  makeTransportSkipPayload,
  parseTransportAck,
  parseTransportPayload,
  reliableRetryDelayMs,
  retransmitBaseMs,
  updateRetransmitEstimate,
  updateDeliveryEstimate,
  byteLength,
  type RetransmitEstimate,
} from './transport.js';
import { PLUGIN_SYNC_CHANNEL } from './pluginSyncProtocol.js';
import { REMOTE_PLUGIN_CATALOG_CHANNEL, REMOTE_PLUGIN_RECEIPT_CHANNEL } from './remotePluginCall.js';
import { SSH_ACCESS_ANNOUNCE_CHANNEL } from './sshAccess.js';
import { DL_REMOTE_TERMINAL_CHANNEL } from './remoteTerminal.js';
import { RELAY_AUTH_CHANNEL, relayAuthHandshake } from './selfHostedRelayAuth.js';
import { DeviceSignatureAnswerLimit, DeviceSignatureOrders, LargeBodyDigests, carriesDeviceSignature, deviceSignatureRequestNonce, deviceSignatureResponse,
  withDeviceSignature, type DeviceSigner, type LargeBodyTurn } from './deviceSignature.js';
import { pushCarriesDeviceSignature } from './deviceSignedPushes.js';
import { DeviceSignatureCoverage } from './deviceSignatureCoverage.js';
import { DIRECT_LINK_CAPABILITY, DIRECT_LINK_SIGNAL, PROVIDER_SHARE_DIRECT_CAPABILITY, DirectLinkNegotiator, parseDirectSignal,
  type DirectRuntime, type DirectDiagnostic, type DirectDiagnosticReason } from './directNegotiation.js';
import { DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING, isSessionsSubscriptionAccepted, MAKER_EVENT_BATCH_CHANNEL } from './topics.js';
import {
  DIRECT_PATH_HIGH_WATER_BYTES,
  DIRECT_PATH_SIGNALING_GRACE_MS,
  PROVIDER_SHARE_DIRECT_LEASE_MS,
  type DeviceLinkDirectChannel,
  type DeviceLinkDirectCloseReason,
  type DeviceLinkDirectPathHandle,
  type DeviceLinkPeerPath,
  type DeviceLinkPeerLinkSnapshot,
  type DeviceLinkPeerPathChanged,
} from './directPath.js';

const ALL_SCOPES: ScopeSupport = { sharedTask: true, providerShare: true, deviceShare: true };
const DUPLICATE_CONNECTION_CLOSE_CODE = 4409;
const RELAY_RESTART_CLOSE_CODE = 1012;
const RELAY_RESTART_CLOSE_REASON = 'service restart';
const RELAY_NOT_CURRENT_CLOSE_REASON = 'connection no longer current';
const RELAY_RESTART_PACING_MS = 10_000;
const RELAY_TRY_AGAIN_LATER_CLOSE_CODE = 1013;
const COALESCIBLE_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'maker:event',
  MAKER_EVENT_BATCH_CHANNEL,
]);
const PUSH_ADMISSION_DROP_LOG_INTERVAL_MS = 5_000;
const MAX_OUTBOUND_ROUTE_IDS_PER_PEER = 1_024;
const MAX_OUTBOUND_ROUTE_IDS_TOTAL = 16_384;
const MAX_OUTBOUND_ROUTE_GENERATION_RUNS_PER_ID = 256;
const MAX_SETTLED_OUTBOUND_ROUTE_IDS_PER_PEER = 1_024;
const MAX_SETTLED_OUTBOUND_ROUTE_IDS_TOTAL = 16_384;
const MAX_PROVIDER_SHARE_SIGNAL_ROUTE_IDS = 16_384;
const PROVIDER_SHARE_SIGNAL_ROUTE_TTL_MS = 2 * 60_000;

export function isCoalesciblePushChannel(channel: string): boolean {
  return COALESCIBLE_PUSH_CHANNELS.has(channel);
}

function isCoalesciblePushEnvelope(env: Envelope): boolean {
  if (env.kind !== 'push') return false;
  const payload = env.payload as { channel?: unknown } | undefined;
  return typeof payload?.channel === 'string'
    && isCoalesciblePushChannel(payload.channel);
}
const HANDSHAKE_TIMEOUT_WIDEN_AFTER = 2;
const STALLED_PEER_RESET_LIMIT = 3;
const STALLED_PEER_BACKOFF_MS = 1_000;
const STALE_LINK_NOTIFY_THROTTLE_MS = 30_000;
const TRANSPORT_ATTESTATION_LOG_THROTTLE_MS = 30_000;
const SLOW_REQUEST_WARN_MS = 1_000;
export const SYSTEM_SUSPEND_RECONNECT_HOLD_MS = 60_000;
const SYSTEM_SUSPEND_WAKE_CHECK_MS = 5_000;
const SYSTEM_SUSPEND_SLEEP_SLACK_MS = 2_000;
const SLOW_PONG_RECONNECT_BASE_ONLINE_MS = 30_000;
const SLOW_PONG_STABLE_MS = 10 * 60_000;
const HEARTBEAT_HIGH_RTT_THRESHOLD_MS = 500;
const HEARTBEAT_SEVERE_RTT_THRESHOLD_MS = 1_000;
const HEARTBEAT_ADAPTIVE_MAX_EXTRA_MISSES = 2;
export const SERVER_RETRY_MAX_WAIT_MS = 10 * 60_000;

function serverRetryWaitFromError(err: unknown, now: number): number {
  const retryAt = (err as { retryAt?: unknown } | null | undefined)?.retryAt;
  if (typeof retryAt !== 'number' || !Number.isFinite(retryAt) || retryAt <= now) return 0;
  return Math.min(retryAt - now, SERVER_RETRY_MAX_WAIT_MS);
}
const REQUEST_SEND_WAIT_MAX_MS = 10_000;
const LINK_OPEN_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000];
const LINK_OPEN_PRESENCE_RESEND_MIN_AGE_MS = 500;
const LINK_OPEN_RESEND_MIN_INTERVAL_MS = 1_500;
const SOCKET_DATA_HIGH_WATER_BYTES = 512 * 1024;
const SOCKET_DATA_LOW_WATER_BYTES = 128 * 1024;
const SOCKET_CONTROL_RESERVE_BYTES = 64 * 1024;
const SOCKET_SEND_CREDIT_BYTES = 64 * 1024;
const RELAY_BURST_INTERVAL_MS = 25;
const RELIABLE_ACK_BATCH_MESSAGES = 2;
const RELIABLE_ACK_BATCH_BYTES = 256 * 1024;
const RECOVERY_TRACE_WINDOW_MS = 30_000;
const RELIABLE_RETRY_BYTES_PER_INTERVAL = 16 * 1024;
const RELIABLE_UNDERLAY_ACK_PATIENCE_MS = 120_000;
const DIRECT_ACK_STALL_MS = 4_000;
const DIRECT_ACK_PROBE_COOLDOWN_MS = 10_000;
const RELIABLE_UNDERLAY_ALIVE_WINDOW_MS = 10_000;
const RELIABLE_RETRY_MAX_SIZE_INTERVALS = 60;
const SHORT_LIVED_STREAK_LIMIT = 3;
const MAX_LEGACY_INBOUND_FRAMES = 128;
const MAX_LEGACY_INBOUND_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_INBOUND_LINK_OFFERS = 64;
const MAX_UNLINKED_LEGACY_RESPONSE_IDS = 128;

type DeviceLinkCrypto = {
  randomUUID?: () => string;
  getRandomValues?: <T extends Uint8Array>(array: T) => T;
};

function createRequestId(): string {
  const cryptoLike = (globalThis as { crypto?: DeviceLinkCrypto }).crypto;
  if (typeof cryptoLike?.randomUUID === 'function') {
    return cryptoLike.randomUUID();
  }
  if (typeof cryptoLike?.getRandomValues === 'function') {
    const bytes = cryptoLike.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return uuidFromBytes(bytes);
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const n = Math.floor(Math.random() * 16);
    return (c === 'x' ? n : (n & 0x3) | 0x8).toString(16);
  });
}

function uuidFromBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const LINK_OPEN_LOST = 'LINK_OPEN_LOST';
export const PEER_UNREACHABLE = 'PEER_UNREACHABLE';
export const PEER_NOT_REACHED_MESSAGE = 'peer is listed online but could not be reached yet';
export const PEER_NOT_REACHED_UNSENT_MESSAGE = `${PEER_NOT_REACHED_MESSAGE} (request not sent)`;
export const PEER_OFFLINE_UNCONFIRMED_MESSAGE = 'peer went offline before confirming the request';

export function isPeerNotReachedError(error: unknown): boolean {
  return error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED'
    && (error.message === PEER_NOT_REACHED_MESSAGE || error.message === PEER_NOT_REACHED_UNSENT_MESSAGE);
}

export function isPeerOfflineUnconfirmedError(error: unknown): boolean {
  return error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED' && error.message === PEER_OFFLINE_UNCONFIRMED_MESSAGE;
}

export interface WsWireEpochCheck {
  buffer: SharedArrayBuffer;
  expected: number;
}

export interface WsWireGuard {
  isAuthorized?: () => boolean;
  epochs?: readonly WsWireEpochCheck[];
  replacement: string | null;
}

export interface TransportCloseReceipt {
  readonly executorClosed: Promise<void>;
}

export interface WsLike extends Partial<TransportCloseReceipt> {
  setControllerRedialHandler?(prepare: (deviceId: string) => (() => void) | undefined): void;
  pathTo?(deviceId: string): 'direct' | 'relay' | null;
  directStalled?(deviceId: string): void;
  send(data: string): void;
  sendGuarded?(data: string, wireGuard: WsWireGuard): void;
  scrubUnauthorizedPending?(): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  readonly bufferedAmount?: number;
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: { toString(): string }) => void): void;
  on(event: 'close', cb: (code: number, reason?: unknown) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
}

export type WsFactory = (
  url: string,
  headers: Record<string, string>,
) => WsLike | Promise<WsLike>;

export interface DeviceLinkLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface DeviceLinkTransportAttestationRejected {
  deviceId: string;
  kind: 'link-open' | 'link-accept';
  requestId: string;
  hasProof: boolean;
  proofEnabled: boolean | null;
}

export type DeviceLinkAuthorizationScheme = 'Bearer' | 'ProviderShareGuest' | 'CindyRelay';

export interface DeviceLinkFrameAuth {
  sign(frame: Readonly<Envelope>): unknown;
  verify(frame: Readonly<Record<string, unknown>>): boolean;
  peerChallenge?: {
    session: object;
    state(deviceId: string): 'ready' | 'needed' | 'unknown';
  };
}

export interface OutboundSendGuard {
  isAuthorized: () => boolean;
  revokedPayload?: InvokeResultPayload;
  wireEpochs?: readonly WsWireEpochCheck[];
  handoffOnClose?: boolean;
}

interface WireFrameSendGuard extends OutboundSendGuard {
  replacementEnvelope?: Envelope | null;
}

interface RelayChallengeQueue {
  session: object;
  id: string;
  startedAt: number;
  startedMonotonicAt: number;
  lastProbeAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  standaloneProbe: boolean;
  rescheduleReadyDrain: () => void;
  frames: Map<string, {
    env: Envelope;
    bytes: number;
    pending?: PendingRequest;
    verifying?: boolean;
    enqueuedAt: number;
    enqueuedMonotonicAt: number;
    sendGuard?: OutboundSendGuard;
  }>;
}

export interface InvokeRequestTiming {
  outcome: 'ok' | 'error' | 'timeout';
  admissionMs: number;
  elapsedMs: number;
  firstWriteWaitMs: number | null;
  afterFirstWriteMs: number | null;
  firstWriteToAckMs: number | null;
  lastWritePath: DeviceLinkPeerPath | null;
  writes: number | null;
}

interface ReliableRequestTiming {
  lastWritePath?: DeviceLinkPeerPath;
  writes?: number;
  acknowledgedAt?: number;
}

export interface DeviceLinkClientOptions {
  directRuntime?: DirectRuntime & { confirmExecutorStopped?(): Promise<void> };
  directRuntimeEnabled?(): boolean;
  waitUntilOnlineAllowed?(): boolean;
  transportAllowed?(): boolean;
  transportCapabilities?(): readonly string[];
  transportAttestation?(peer: string, requestId: string): unknown;
  verifyTransportAttestation?(peer: string, requestId: string, value: unknown): boolean;
  deviceSigner?(): DeviceSigner | null;
  isPeerBusy?(peer: string): boolean;
  retainDirectPathsOnRelayLoss?: boolean;
  getWsUrl(): string;
  getToken(): Promise<string | null>;
  authorizationScheme?: DeviceLinkAuthorizationScheme | (() => DeviceLinkAuthorizationScheme);
  frameAuth?: (socket: WsLike | null) => DeviceLinkFrameAuth | null;
  getHello(): HelloPayload;
  createWebSocket: WsFactory;
  logger?: DeviceLinkLogger;
  peerFailurePolicy?: DeviceLinkPeerFailurePolicy;
  reliablePeerTransport?: () => boolean;
  peerResetReadRetry?: boolean;
  backoffOfflineLinkOpen?: boolean;
  coalesceControllerOpens?: boolean;
  shouldCloseRevokedLinkAccept?(accepted: LinkAcceptPayload | undefined): boolean;
  transferCodec?: DeviceLinkTransferCodec;
  invokeMetrics?: {
    enabled(): boolean;
    record(event: { channel: string; phase: 'sent' | 'result' | 'decoded'; payloadBytes?: number;
      notModified?: boolean; gzip?: boolean; delta?: boolean; inflateMs?: number; parseMs?: number }): void;
    label?(channel: string, args: unknown[] | undefined): string;
  };
  scopedPeersOnly?: boolean;
  timing?: Partial<DeviceLinkTiming>;
}

export type DeviceLinkPeerFailurePolicy = 'legacy' | 'isolate-peer' | 'isolate-outbound';

export interface DeviceLinkTiming {
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  reconnectStableResetMs: number;
  pingIntervalMs: number;
  pongMissLimit: number;
  weakNetPongMissLimit?: number;
  pongTimeoutMs?: number;
  requestTimeoutMs: number;
  weakNetRequestTimeoutMs?: number;
  getTokenTimeoutMs: number;
  handshakeTimeoutMs: number;
  transportRetryIntervalMs: number;
  transportMaxRetryAttempts: number;
  transportRetryPassBudget: number;
  presenceRetryIntervalMs: number;
  stalledLinkPendingMaxAgeMs: number;
  congestionBackoffBaseMs: number;
  congestionBackoffMaxMs: number;
  congestionStableResetMs: number;
  duplicateIdentityCooldownBaseMs: number;
  duplicateIdentityCooldownMaxMs: number;
  duplicateIdentityStreakResetMs: number;
}

const DEFAULT_TIMING: DeviceLinkTiming = {
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 30_000,
  reconnectStableResetMs: 10_000,
  pingIntervalMs: 20_000,
  pongMissLimit: 3,
  requestTimeoutMs: 30_000,
  getTokenTimeoutMs: 15_000,
  handshakeTimeoutMs: 15_000,
  transportRetryIntervalMs: TRANSPORT_RETRY_INTERVAL_MS,
  transportMaxRetryAttempts: TRANSPORT_MAX_RETRY_ATTEMPTS,
  transportRetryPassBudget: TRANSPORT_RETRY_PASS_BUDGET,
  presenceRetryIntervalMs: 500,
  stalledLinkPendingMaxAgeMs: 60_000,
  congestionBackoffBaseMs: 5_000,
  congestionBackoffMaxMs: 30_000,
  congestionStableResetMs: 15 * 60_000,
  duplicateIdentityCooldownBaseMs: 5_000,
  duplicateIdentityCooldownMaxMs: 60_000,
  duplicateIdentityStreakResetMs: 5 * 60_000,
};

function normalizeRetryPassBudget(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TRANSPORT_RETRY_PASS_BUDGET;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : TRANSPORT_RETRY_PASS_BUDGET;
}

function normalizeTransportRetryInterval(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return TRANSPORT_RETRY_INTERVAL_MS;
  }
  return value;
}

function normalizeTransportRetryAttempts(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TRANSPORT_MAX_RETRY_ATTEMPTS;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : TRANSPORT_MAX_RETRY_ATTEMPTS;
}

function normalizeCongestionStableResetMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_TIMING.congestionStableResetMs;
  }
  const floored = Math.floor(value);
  return floored >= 1 ? floored : DEFAULT_TIMING.congestionStableResetMs;
}

export function computeReconnectDelayMs(input: {
  attempt: number;
  congestionCloseStreak: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  congestionBackoffBaseMs: number;
  congestionBackoffMaxMs: number;
  random: number;
}): number {
  const attempt = Number.isFinite(input.attempt) ? Math.max(0, Math.floor(input.attempt)) : 0;
  const streak = Number.isFinite(input.congestionCloseStreak)
    ? Math.max(0, Math.floor(input.congestionCloseStreak))
    : 0;
  const random = Number.isFinite(input.random) ? Math.min(Math.max(input.random, 0), 1) : 0;
  const base = Math.min(
    input.reconnectBaseMs * 2 ** attempt,
    input.reconnectMaxMs,
  );
  const congestionFloor = streak > 0
    ? Math.min(
      input.congestionBackoffBaseMs * 2 ** (streak - 1),
      input.congestionBackoffMaxMs,
    )
    : 0;
  return Math.round(Math.max(base, congestionFloor) * (0.7 + random * 0.3));
}

export type DeviceLinkStatus = 'stopped' | 'connecting' | 'online';

export type DeviceLinkConnectionIssueKind =
  | 'auth-failed'
  | 'device-removed'
  | 'replaced'
  | 'too-many-connections'
  | 'version-mismatch'
  | 'unstable';

export interface DeviceLinkConnectionIssue {
  kind: DeviceLinkConnectionIssueKind;
  closeCode?: number;
  detail?: string;
  at: number;
}

export interface DeviceLinkPeerRouteStateChanged {
  deviceId: string;
  state: 'offline';
  connectionEpoch: number;
  linkGeneration: number;
}

export interface DeviceLinkPeerTransportReset {
  deviceId: string;
  reason: 'ack-timeout' | 'peer-redial';
  connectionEpoch: number;
  linkGeneration: number;
  seq: number;
}

export class DeviceLinkRegistrationRemovedError extends Error {}

class RetiredUnwrittenRequest extends DeviceLinkError {}

class TransportDisabledError extends DeviceLinkError {}

class PresenceOwnerChangedError extends Error {}

const SCHEDULED_MODEL_RETRY_DELAY_MS = 350;

export { DeviceLinkUnsentInvokeError } from './protocol.js';

export function classifyConnectionIssue(
  code?: number,
  reason?: string,
  socketErrorMessage?: string | null,
): DeviceLinkConnectionIssueKind | null {
  if (code === 4410) return 'device-removed';
  if (code === 4409) return 'replaced';
  if (code === 4429) return 'too-many-connections';
  if (code === 4400 && /version/i.test(reason ?? '')) return 'version-mismatch';
  const detail = `${reason ?? ''} ${socketErrorMessage ?? ''}`;
  if (/\b401\b|unauthorized/i.test(detail)) return 'auth-failed';
  return null;
}

export function isReplacedByAnotherConnection(code?: number, reason?: string): boolean {
  return code === DUPLICATE_CONNECTION_CLOSE_CODE
    || (code === RELAY_RESTART_CLOSE_CODE && reason === RELAY_NOT_CURRENT_CLOSE_REASON);
}

export interface DeviceLinkReplacedEvent {
  closeCode: number;
  onlineForMs: number | null;
  at: number;
}

export function computeDuplicateIdentityCooldownMs(input: {
  streak: number;
  baseMs: number;
  maxMs: number;
}): number {
  const streak = Number.isFinite(input.streak) ? Math.max(0, Math.floor(input.streak)) : 0;
  if (streak === 0) return 0;
  return Math.min(input.baseMs * 2 ** (streak - 1), input.maxMs);
}

export type InboundFrameHandler = (env: Envelope) => unknown | Promise<unknown>;

type RecoverLinkOpen = (remainingMs: number) => Promise<LinkAcceptPayload>;
type WatchLinkRecovery = (resume: (open: RecoverLinkOpen) => void) => () => void;

type ResumeCatalogRead = (payload: InvokePayload, remainingMs: number, check: () => void) => Promise<InvokeResultPayload>;

class CatalogReadHandoff {
  constructor(readonly resume: ResumeCatalogRead) {}
}

interface PendingRequest {
  reliableTiming?: ReliableRequestTiming;
  canHandoffCatalogRead?: boolean;
  expireIfOverdue(): boolean;
  noteFirstWrite?: () => void;
  cancel?: () => void;
  hasWritten(): boolean;
  firstWriteSocket?: WsLike | null;
  writtenFrames: number;
  writeFailed?: boolean;
  resolve(env: Envelope): void;
  reject(err: DeviceLinkError): void;
  beforeDispatch?: () => void;
  preSend?: () => void;
  preSendAsync?: () => Promise<void>;
  relayLinkRetryVerifying?: boolean;
  failWith?: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  expectKind: 'invoke-result' | 'link-accept';
  dst?: string;
  channel?: string;
  reliableDst?: string;
  unlinkedSessionsProbe?: true;
  linkGeneration?: number;
  retryAfterPeerReset?: () => void;
  relayLinkRetry?: { envelope: Envelope; session: object };
  lostLinkOpen?: { envelope: Envelope; resent: boolean };
  linkOpenRetry?: {
    envelope: Envelope;
    resends: number;
    firstWriteMonotonicAt: () => number | undefined;
    handoff: (open: RecoverLinkOpen) => void;
    lastSentAt?: number;
    sawOffline?: boolean;
  };
  readDeadlineAfterWriteMs?: number;
  firstWrittenMonotonicAt?: () => number | undefined;
}


function isPeerResetRetryableRead(env: Omit<Envelope, 'id'>): boolean {
  if (env.kind !== 'invoke') return false;
  const payload = env.payload as InvokePayload | undefined;
  return typeof payload?.channel === 'string' && isPeerResetRetryableInvoke(payload.channel, payload.args);
}

interface SerializedReliableFrames {
  totalBytes: number;
  frameBytes: number[];
  texts: string[];
  encodedUnchanged: boolean[];
}

interface InitialReliableSend {
  baseSeq: number;
  deadlineMs?: number;
  frames: Envelope[];
  serialized: SerializedReliableFrames;
}

interface PreSerializedWireFrame {
  scope: ScopeSupport;
  sameAsRaw: boolean;
  text: string;
  bytes: number;
}

interface PendingReliableMessage {
  reliableTiming?: ReliableRequestTiming;
  seq: number;
  envelope: Envelope;
  preparedPayload?: PreparedReliablePayload;
  bytes: number;
  attempts: number;
  lastSentAt: number;
  lastWriteMonotonicAt?: number;
  overtakenByReopen?: boolean;
  sent: boolean;
  enqueuedAt: number;
  relaySigningSession?: object;
  firstSentAt?: number;
  firstWireAt?: number;
  ackWaitSince?: number;
  ackWaitSocketPath?: 'direct' | 'relay' | null;
  totalAttempts?: number;
  directAckWatch?: { since: number; checkedAt: number; reported: boolean };
  ackTimingUnusable?: boolean;
  lastBlockedBy?: 'link' | 'receive-window' | 'recovery-ack' | 'relay-budget' | 'relay-burst' | 'socket' | 'socket-budget' | 'pass-budget'
    | 'direct-buffer';
  path?: DeviceLinkPeerPath;
  diagChannel?: string;
  writtenPreviously?: boolean;
  verifyingPreSend?: boolean;
  expiresAt?: number;
  sendGuard?: OutboundSendGuard;
  sanitizedRevokedReply?: boolean;
}

type ReliableSendPhase = 'down' | 'awaiting-confirm' | 'ready';

type LinkDownReason = 'new' | 'direct-grace-expired' | 'share-direct-lease-expired' | 'local-close'
  | 'superseded-session' | 'relay-reconnect' | 'route-failure' | 'peer-transport-timeout' | 'peer-close'
  | 'direct-signaling-lost' | 'renegotiated' | 'ack-timeout';

interface ReliableResumePlan {
  duplicateOpen: boolean;
  resumedLink: boolean;
  enterRecovery: boolean;
}

interface PendingLinkConfirmation {
  requestId: string;
  minimumAckSeq: number;
  resume: ReliableResumePlan;
  previousSendPhase: 'down' | 'ready';
  timer: ReturnType<typeof setTimeout> | null;
}

interface OutboundLinkConfirmationAck {
  requestId: string;
  streamId: string;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface RecoveryTrace {
  startedAt: number;
  connectionEpoch: number;
  requestId: string;
  stages: Set<string>;
  ackProgressLogs: number;
  replayThroughSeq: number | null;
}

interface PeerTransportState {
  controllerOpen?: { id: string; epoch: number; generation: number; offer: string; response: Promise<Envelope>;
    dispatchChecks: Array<(() => void) | undefined> };
  streamId: string;
  remoteStreamId: string | null;
  remoteBaseSeq: number;
  nextSeq: number;
  reliable: boolean;
  sendPhase: ReliableSendPhase;
  sendPhaseSince: number;
  linkDown?: { reason: LinkDownReason; since: number };
  relayPeerWentOffline?: boolean;
  heldWrites?: Set<number>;
  receiveReady: boolean;
  stalledRecovery?: {
    resets: number;
    timer?: ReturnType<typeof setTimeout>;
    hasStagedPush?: () => boolean;
  };
  pendingLinkConfirmation: PendingLinkConfirmation | null;
  outboundLinkConfirmationAck: OutboundLinkConfirmationAck | null;
  explicitlyClosed: boolean;
  linkAcceptedInbound: boolean;
  inboundSessionToken?: symbol;
  inboundSessionRelayEpoch?: number;
  inboundSessionDirectPath?: DeviceLinkDirectChannel;
  detachedInboundSession?: symbol;
  linkOpenedOutbound: boolean;
  supportsGithubRead?: boolean;
  supportsViewPackages?: boolean;
  outboundExplicitlyClosed: boolean;
  supportsTransportTimeoutClose: boolean;
  acceptsPushDeflate?: boolean;
  pushDeflateDict?: number;
  acceptsAckV2?: boolean;
  acceptsReadDeadline?: boolean;
  unlinkedLegacyResponses: Map<string, 'subscription' | 'other'>;
  pending: Map<number, PendingReliableMessage>;
  pendingBytes: number;
  retryTimer: ReturnType<typeof setInterval> | null;
  retryIntervalMs?: number;
  receive: Map<string, ReceiveStreamState>;
  highestAckSeq: number;
  ackAdvancedAt?: number;
  lastReplayEpoch: number;
  lastReplayRemoteStreamId: string | null;
  duplicateOpenRepair: { requestId: string; headSeq: number; throughSeq: number } | null;
  acceptedInboundLinkOpen: { requestId: string; envelope: Envelope } | null;
  confirmedGapRepair: { awaitingSeq: number; throughSeq: number } | null;
  lastDuplicateOpenRepairSeq: number;
  lastDuplicateOpenRepairAt: number;
  recoveryNeedsAck: boolean;
  recoveryFramesSent: number;
  rtt: RetransmitEstimate;
  recoveryTrace: RecoveryTrace | null;
  stalledBypassHead: PendingReliableMessage | null;
  pushAdmissionDropCount: number;
  pushAdmissionDropLogAt: number;
  linkGeneration: number;
  lastInboundPath: DeviceLinkPeerPath;
  directBufferWait?: { channel: DeviceLinkDirectChannel; bytes: number; since: number };
  lastBusinessSentAt: number | null;
  lastBusinessReceivedAt: number | null;
  lastFrameReceivedAt: number;
  ackPatienceLoggedSeq?: number;
  directAckProbeAt?: number;
}

interface PendingInboundLinkOffer {
  requestId: string;
  capabilities?: readonly string[];
  transportStreamId?: string;
  transportBaseSeq?: number;
}

interface ReceiveAssembly {
  receivedAt: number;
  lastRelayProgressAt?: number;
  lastProgressAt?: number;
  kind: Envelope['kind'];
  id?: string;
  src?: string;
  dst?: string;
  total: number;
  totalBytes: number;
  readyDeadlineAt?: number;
  chunks: Map<number, string>;
  bytes: number;
}

interface ReadyReceiveEntry {
  env: Envelope;
  json: string;
  bytes: number;
  hasDecoded?: boolean;
  decodedPayload?: unknown;
  receivedAt: number;
  readyAt: number;
  readyDeadlineAt?: number;
}

interface ReceiveStreamState {
  lastDeliveredSeq: number;
  requestedBaseSeq: number;
  deliveringSeq: number | null;
  assemblies: Map<number, ReceiveAssembly>;
  ready: Map<number, ReadyReceiveEntry>;
  bufferedBytes: number;
  drain: Promise<void> | null;
  drainRequested: boolean;
  delayedAckTimer?: ReturnType<typeof setTimeout> | null;
  unackedMessages?: number;
  unackedBytes?: number;
  unackedNonPush?: boolean;
}

type InvokeAttempt =
  | { result: InvokeResultPayload; retry?: 'remaining-budget' }
  | { retry: 'full-timeout'; error: HistoryViewDeltaMiss };

export class DeviceLinkClient {
  private readonly stallDiagnostics = new StallDiagnostics(message => this.log.info(message));
  private readonly receivedDiagnosticBytes = new WeakMap<Envelope, number>();
  private readonly receivedPayloadBytes = new WeakMap<Envelope, number>();
  private readonly receivedReadExpiresAt = new WeakMap<Envelope, number>();
  private readonly recentOutboundLinkOpens = new Map<string, Map<string, number>>();
  private readonly invokeScheduler = new InvokeScheduler((id) => {
    const peer = this.peerTransport.get(id);
    return (this.ws?.bufferedAmount ?? 0) > SOCKET_DATA_LOW_WATER_BYTES
      || (peer?.pendingBytes ?? 0) > SOCKET_DATA_LOW_WATER_BYTES
      || (peer?.pending.size ?? 0) >= MAX_TRANSPORT_REASSEMBLIES / 2;
  }, {
    report: (dst, reason, snapshot) => this.stallDiagnostics.record('admission', { reason }, () => ({
      dst: diagnosticRef(dst), ...snapshot(), transport: this.transportDiagnostic(dst),
    })),
  }, () => this.monotonicNow());
  private readonly opts: DeviceLinkClientOptions;
  private readonly timing: DeviceLinkTiming;
  private readonly log: DeviceLinkLogger;

  private ws: WsLike | null = null;
  private status: DeviceLinkStatus = 'stopped';
  private stopped = true;
  private reconnectAttempt = 0;
  private congestionCloseStreak = 0;
  private duplicateIdentityCooldown = false;
  private replacedCloseStreak = 0;
  private replacedReconnectFloorMs = 0;
  private replacedCooldownUntil = 0;
  private serverRetryWallUntil = 0;
  private serverRetryMonotonicUntil = 0;
  private readonly congestionSendBudget = new CongestionSendBudget();
  private relayRestartRecovery: 'waiting' | 'handshake' | number | null = null;
  private localSendPressure = false;
  private readonly localSendBudget = new CongestionSendBudget();
  private readonly relayBurstBudget = new CongestionSendBudget(
    64, RELAY_BURST_INTERVAL_MS, false, () => this.maxRelayBurstHeadFrames(),
  );
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private systemSuspendHold: { timer: ReturnType<typeof setTimeout> | null } | null = null;
  private reconnectStableTimer: ReturnType<typeof setTimeout> | null = null;
  private congestionStableTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimeoutStreak = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongMisses = 0;
  private slowPongTimer: ReturnType<typeof setTimeout> | null = null;
  private slowPongDeadline: number | undefined;
  private slowPongBudget: { pingAt: number; timeoutMs: number } | undefined;
  private slowPongReconnectStreak = 0;
  private relayOnlineAt = 0;
  private statusOnlineAt: number | undefined;
  private lastSlowPongAt = 0;
  private relayHeartbeat: RelayHeartbeatMeasurements | null = null;
  private lastInboundAt = 0;
  private lastPeerInboundAt = 0;
  private networkChangeTimer: ReturnType<typeof setTimeout> | null = null;
  private networkProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private networkProbeStartedAt = 0;
  private networkChangeHintedAt = 0;
  private networkProbeNextAllowedAt = 0;
  private connectionStartedAt = 0;
  private connectAttemptDeadlineWallAt = 0;
  private connEpoch = 0;
  private lastSocketErrorMessage: string | null = null;
  private connectionIssue: DeviceLinkConnectionIssue | null = null;
  private onlineSinceAt: number | null = null;
  private shortLivedStreak = 0;
  private serverCapabilities: readonly string[] = [];
  private selfDeviceId: string | null = null;

  private readonly pending = new Map<string, PendingRequest>();
  private readonly relayChallenges = new Map<string, RelayChallengeQueue>();
  private relayChallengeBytes = 0;
  private relayChallengeFrames = 0;
  private readonly peerTransport = new Map<string, PeerTransportState>();
  private readonly supersededInboundPeers = new Set<string>();
  private readonly pendingInboundLinkOffers = new Map<string, PendingInboundLinkOffer>();
  private readonly timeoutCloseNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private legacyInboundChain: Promise<void> | null = null;
  private legacyInboundFrames = 0;
  private legacyInboundBytes = 0;
  private legacyInboundGeneration = 0;
  private pendingPresence: PresenceSetPayload | null = null;
  private presenceRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceBlockCode: 'CHANNEL_NOT_ALLOWED' | 'AGENT_NET_OWNER_CHANGED' | null = null;

  private statusHandlers = new Set<(s: DeviceLinkStatus) => void>();
  private staleLinkHandlers = new Set<(deviceId: string) => unknown>();
  private staleLinkNotifiedAt = new Map<string, number>();
  private presenceHandlers = new Set<(snap: PresenceSnapshot) => void>();
  private frameHandlers = new Set<InboundFrameHandler>();
  private peerStreamAcceptedHandlers = new Set<(peer: string, streamId: string) => void>();
  private peerSendProgressHandlers = new Set<(peer: string) => void>();
  private peerAckAdvancedHandlers = new Set<(peer: string) => void>();
  private inboundPeerReleasedHandlers = new Set<(peer: string) => void>();
  private issueHandlers = new Set<(issue: DeviceLinkConnectionIssue | null) => void>();
  private replacedHandlers = new Set<(event: DeviceLinkReplacedEvent) => void>();
  private peerRouteStateHandlers = new Set<
    (change: DeviceLinkPeerRouteStateChanged) => void
  >();
  private peerTransportResetHandlers = new Set<
    (change: DeviceLinkPeerTransportReset) => void
  >();
  private transportAttestationRejectedHandlers = new Set<
    (event: DeviceLinkTransportAttestationRejected) => void
  >();
  private transportAttestationLogState = new Map<
    string,
    { lastLoggedAt: number; suppressed: number }
  >();
  private readonly peerOfflineGate = new PeerOfflineGate(() => this.monotonicNow());
  private readonly largeBodyDigests = new LargeBodyDigests();
  private readonly deviceSignatureAnswers = new DeviceSignatureAnswerLimit();
  private readonly deviceSignatureOrders = new DeviceSignatureOrders();
  private readonly deviceSignatureCoverage = new DeviceSignatureCoverage({
    report: (line) => this.log.info(line), monotonicNow: () => this.monotonicNow(),
  });
  private peerOfflineNotifiedGeneration = new Map<
    string,
    { connectionEpoch: number; linkGeneration: number }
  >();
  private outboundRouteGenerationByPeer = new Map<
    string,
    Map<string, Array<{ linkGeneration: number; count: number }>>
  >();
  private settledOutboundRouteGenerationByPeer = new Map<
    string,
    Map<string, Array<{ linkGeneration: number; count: number }>>
  >();
  private readonly providerShareSignalRouteIds = new Map<string, { dst: string; expiresAt: number }>();
  private readonly directPaths = new Map<string, DeviceLinkDirectChannel>();
  private readonly directPeerSupport = new Set<string>();
  private readonly directDiagnostics = new Map<string, {
    logged: Partial<Record<DirectDiagnosticReason, number>>; hash: Promise<string>;
  }>();
  private readonly recoveryPresence = new Map<string, boolean>();
  private readonly presenceOnlineAt = new Map<string, number>();
  private readonly remoteControlDisabled = new Set<string>();
  private readonly sameAccountDirectGrace = new Map<string, {
    wallUntil: number; monotonicUntil: number; timer: ReturnType<typeof setTimeout>; peerOffline: boolean;
  }>();
  private readonly providerShareDirectLeases = new Map<string, {
    wallUntil: number; monotonicUntil: number; timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly providerShareLocalAddresses = new Map<string, string>();
  private readonly directNegotiator?: DirectLinkNegotiator;
  private peerPathHandlers = new Set<(change: DeviceLinkPeerPathChanged) => void>();

  constructor(opts: DeviceLinkClientOptions) {
    this.opts = opts;
    if (opts.directRuntime) this.directNegotiator = new DirectLinkNegotiator({
      runtime: opts.directRuntime,
      identity: () => this.selfDeviceId,
      peerDeviceId: (id) => parseProviderSharePeer(id)?.deviceId ?? (isScopedPeer(id) ? null : id),
      kind: (id) => isProviderSharePeer(id) ? 'share' : 'device',
      shareActivityTracked: true,
      isBusy: (id) => {
        const peer = this.peerTransport.get(id);
        return this.opts.isPeerBusy?.(id) === true || !!peer?.pending.size || [...this.pending.values()].some(p => p.dst === id)
          || !!peer && [...peer.receive.values()].some(s => s.deliveringSeq !== null || s.bufferedBytes > 0)
          || this.isOfflineRetainedDirectPath(id);
      },
      diagnostic: (id, event) => this.logDirectDiagnostic(id, event),
      canSignal: (peer) => this.opts.directRuntimeEnabled?.() !== false && this.status === 'online'
        && (!isProviderSharePeer(peer) || this.hasServerCapability(PROVIDER_SHARE_DIRECT_SIGNAL_CAPABILITY)),
      streams: (id) => {
        const peer = this.peerTransport.get(id);
        return this.opts.directRuntimeEnabled?.() !== false && !this.stopped && (!isScopedPeer(id) || this.hasProviderShareDirectLease(id))
          && this.directPeerSupport.has(id) && peer?.reliable && peer.receiveReady
          && this.isPeerSendReady(peer) && peer.remoteStreamId
          ? { local: peer.streamId, remote: peer.remoteStreamId } : null;
      },
      id: createRequestId,
      signal: (dst, payload) => {
        const scoped = isProviderSharePeer(dst);
        const now = performance.now();
        while (this.providerShareSignalRouteIds.size) {
          const first = this.providerShareSignalRouteIds.entries().next().value!;
          if (first[1].expiresAt > now) break;
          this.providerShareSignalRouteIds.delete(first[0]);
        }
        if (scoped && (!this.hasServerCapability(PROVIDER_SHARE_DIRECT_SIGNAL_CAPABILITY)
          || this.providerShareSignalRouteIds.size >= MAX_PROVIDER_SHARE_SIGNAL_ROUTE_IDS)) return;
        const id = scoped ? createRequestId() : undefined;
        if (id) this.providerShareSignalRouteIds.set(id, { dst, expiresAt: now + PROVIDER_SHARE_SIGNAL_ROUTE_TTL_MS });
        try {
          this.sendBestEffortRoutedEnvelope(this.withDeviceSignature({ v: PROTOCOL_VERSION, kind: 'push', id, dst,
            payload: { channel: DIRECT_LINK_SIGNAL, payload } }));
        } catch (err) {
          if (id) this.providerShareSignalRouteIds.delete(id);
          throw err;
        }
      },
      attach: (id, channel) => this.bindDirectPath(id, channel),
    });
    this.invokeResultCache = new InvokeResultCache(opts.transferCodec);
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.log = opts.logger ?? {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    };
  }

  private logDirectDiagnostic(peerId: string, event: DirectDiagnostic): void {
    const now = Date.now();
    let entry = this.directDiagnostics.get(peerId);
    const previous = entry?.logged[event.reason];
    if (previous !== undefined && now - previous < 60_000) return;
    if (!entry) {
      if (this.directDiagnostics.size >= 256) this.directDiagnostics.delete(this.directDiagnostics.keys().next().value!);
      const hash = Promise.resolve().then(async () => {
        if (!globalThis.crypto?.subtle) return 'unavailable';
        const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`cindy:direct-peer-v1:${peerId}`));
        return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
      }).catch(() => 'unavailable');
      entry = { logged: {}, hash };
      this.directDiagnostics.set(peerId, entry);
    }
    entry.logged[event.reason] = now;
    void entry.hash.then(hash => {
      this.log.info(`direct transport reason=${event.reason} peerHash=${hash} kind=${event.kind}`
        + ` active=${event.active} limit=${event.limit} queued=${event.queued}`
        + ` device=${event.device} share=${event.share} reserved=${event.reserved}`);
    }).catch(() => { });
  }

  private pendingDisconnects = 0;
  private unverifiedDisconnect = false;
  private unverifiedConnectAttempt = false;
  private connectAttempt = 0;
  private disconnectRevision = 0;
  private readonly disconnectListeners = new Set<() => void>();

  private beginDisconnectObligation() {
    this.pendingDisconnects++;
    return () => {
      this.pendingDisconnects--;
      for (const listener of this.disconnectListeners) listener();
    };
  }

  private hasUnverifiedDisconnect(): boolean {
    return this.unverifiedDisconnect || this.unverifiedConnectAttempt;
  }

  private trackCloseReceipt(receipt?: Promise<void>) {
    if (!receipt || typeof receipt.then !== 'function') {
      this.unverifiedDisconnect = true;
      return;
    }
    const done = this.beginDisconnectObligation();
    void receipt.then(done, () => { this.unverifiedDisconnect = true; done(); });
  }

  protected disconnectMembers(): DeviceLinkClient[] { return []; }

  private disconnectGroup(seen = new Set<DeviceLinkClient>()) {
    if (!seen.has(this)) {
      seen.add(this);
      for (const child of this.disconnectMembers()) child.disconnectGroup(seen);
    }
    return seen;
  }

  private awaitTransportDrain(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!this.hasUnverifiedDisconnect() && !signal?.aborted && this.pendingDisconnects) return;
        this.disconnectListeners.delete(check);
        signal?.removeEventListener('abort', check);
        if (signal?.aborted) reject(signal.reason);
        else if (this.hasUnverifiedDisconnect()) reject(new Error('DISCONNECT_UNVERIFIED'));
        else resolve();
      };
      this.disconnectListeners.add(check);
      signal?.addEventListener('abort', check, { once: true });
      check();
    });
  }

  private async executorStopped(): Promise<void> {
    const runtime = this.opts.directRuntime;
    if (!runtime) return;
    const proof = runtime.confirmExecutorStopped?.();
    if (!proof || typeof proof.then !== 'function') throw new Error('DISCONNECT_UNVERIFIED');
    return proof;
  }

  protected retainRetiredTransports(child: DeviceLinkClient): void {
    for (const member of child.disconnectGroup()) {
      this.trackCloseReceipt(member.awaitTransportDrain());
      this.trackCloseReceipt(member.executorStopped());
    }
  }

  async stopAndConfirmDisconnected(timeoutMs = 10_000): Promise<void> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 0x7fffffff) {
      throw new RangeError('Invalid disconnect confirmation timeout');
    }
    const deadline = performance.now() + timeoutMs;
    this.stop();
    const group = this.disconnectGroup();
    const controller = new AbortController();
    const timeout = () => new Error('DISCONNECT_TIMEOUT');
    const timer = setTimeout(() => controller.abort(timeout()), timeoutMs);
    try {
      const snapshots = [...group].map(client => ({
        client, epoch: client.connEpoch, revision: client.disconnectRevision,
      }));
      const interrupted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      await Promise.race([interrupted, Promise.all(snapshots.map(async ({ client }) => {
        await client.awaitTransportDrain(controller.signal);
        await client.executorStopped();
      }))]);
      if (performance.now() >= deadline) throw timeout();
      const current = this.disconnectGroup();
      for (const { client, epoch, revision } of snapshots) {
        if (!current.delete(client) || !client.stopped || client.connEpoch !== epoch ||
            client.disconnectRevision !== revision || client.pendingDisconnects || client.hasUnverifiedDisconnect()) {
          throw new Error('DISCONNECT_CHANGED');
        }
      }
      if (current.size) throw new Error('DISCONNECT_CHANGED');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.slowPongReconnectStreak = 0;
    this.congestionCloseStreak = 0;
    this.replacedCloseStreak = 0;
    void this.connect('start');
  }

  connectNow(
    reason = 'connect-now',
    opts?: { overrideCongestionCooldown?: boolean; keepInFlightAttempt?: boolean },
  ): void {
    const suspendHeld = this.systemSuspendHold !== null;
    this.clearSystemSuspendHold();
    if (this.connectionIssue?.kind === 'device-removed') return;
    if (this.status === 'online') return;
    if (
      opts?.keepInFlightAttempt
      && !suspendHeld
      && this.status === 'connecting'
      && !this.reconnectTimer
      && Date.now() < this.connectAttemptDeadlineWallAt
    ) {
      this.log.debug(`connectNow(${reason}) kept in-flight connect attempt`);
      return;
    }
    if (this.stopped) {
      this.slowPongReconnectStreak = 0;
      this.congestionCloseStreak = 0;
      this.replacedCloseStreak = 0;
    } else if (
      (this.congestionCloseStreak > 0 || this.relayRestartRecovery === 'waiting')
      && this.reconnectTimer
      && !opts?.overrideCongestionCooldown
    ) {
      this.log.debug(
        `connectNow(${reason}) parked: relay reconnect delay active (streak=${this.congestionCloseStreak})`,
      );
      return;
    } else if (
      this.reconnectTimer
      && Date.now() < this.replacedCooldownUntil
      && !opts?.overrideCongestionCooldown
    ) {
      this.log.debug(
        `connectNow(${reason}) parked: duplicate device identity cool-down (streak=${this.replacedCloseStreak})`,
      );
      return;
    }
    this.stopped = false;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    void this.connect(reason);
  }

  restartConnection(reason = 'restart-connection'): void {
    this.clearSystemSuspendHold();
    if (this.stopped) return;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.resetLinkStateForReconnect();
    void this.connect(reason);
  }

  restartConnections(reason?: string, options?: { keepPrimary?: boolean }): void {
    if (!options?.keepPrimary) this.restartConnection(reason);
  }

  suspendConnectionsForSystemSleep(
    reason?: string,
    onHoldExpired?: () => void,
    requiresSustainedWake?: () => Promise<boolean>,
  ): void {
    this.suspendForSystemSleep(reason, onHoldExpired, requiresSustainedWake);
  }

  endSystemSleepHold(reason = 'user-active'): void {
    if (this.systemSuspendHold) this.connectNow(reason);
  }

  suspendForSystemSleep(
    reason = 'system-suspend',
    onHoldExpired?: () => void,
    requiresSustainedWake?: () => Promise<boolean>,
  ): void {
    if (this.stopped) return;
    this.holdForSystemSleep(onHoldExpired, requiresSustainedWake);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.connEpoch++;
    if (ws) {
      try {
        ws.close(1001, reason);
      } catch {
        closeOrTerminate(ws);
      }
      this.handleDisconnect(1001, reason);
    } else {
      this.setStatus('connecting');
    }
  }

  private holdForSystemSleep(
    onHoldExpired?: () => void,
    requiresSustainedWake?: () => Promise<boolean>,
  ): void {
    this.clearSystemSuspendHold();
    const hold: NonNullable<typeof this.systemSuspendHold> = { timer: null };
    this.systemSuspendHold = hold;
    const release = () => {
      try {
        onHoldExpired?.();
      } catch {}
      this.log.info('system suspend hold expired without resume; reconnecting');
      this.connectNow('system-suspend-expired');
    };
    if (!requiresSustainedWake) {
      hold.timer = setTimeout(release, SYSTEM_SUSPEND_RECONNECT_HOLD_MS);
      return;
    }

    let checkedAt = this.monotonicNow();
    let expectedAt = checkedAt;
    const holdUntil = checkedAt + SYSTEM_SUSPEND_RECONNECT_HOLD_MS;
    let sustainedAt = holdUntil;
    let mustSustain = false;
    const noteSleep = () => {
      const now = this.monotonicNow();
      const slept = now - expectedAt > SYSTEM_SUSPEND_SLEEP_SLACK_MS;
      checkedAt = now;
      expectedAt = now;
      if (slept) {
        sustainedAt = now + SYSTEM_SUSPEND_RECONNECT_HOLD_MS;
        mustSustain = false;
      }
      return slept;
    };
    const schedule = () => {
      const dueIn = Math.ceil((mustSustain ? sustainedAt : holdUntil) - checkedAt);
      const delay = Math.min(SYSTEM_SUSPEND_WAKE_CHECK_MS, dueIn);
      expectedAt = checkedAt + delay;
      hold.timer = setTimeout(() => void check(), delay);
    };
    const check = async () => {
      noteSleep();
      while (checkedAt < sustainedAt) {
        if (mustSustain || checkedAt < holdUntil) return schedule();
        let required = false;
        try {
          required = await requiresSustainedWake();
        } catch {}
        if (this.systemSuspendHold !== hold) return;
        if (noteSleep()) continue;
        if (!required) break;
        mustSustain = true;
      }
      release();
    };
    schedule();
  }

  private clearSystemSuspendHold(): void {
    if (this.systemSuspendHold?.timer) clearTimeout(this.systemSuspendHold.timer);
    this.systemSuspendHold = null;
  }

  connectAllNow(reason?: string, opts?: Parameters<DeviceLinkClient['connectNow']>[1]): void {
    this.connectNow(reason, opts);
  }

  notifyNetworkChanged(options?: { urgent?: boolean }): void {
    if (!this.stopped) this.directNegotiator?.networkChanged();
    this.probeRelayAfterHint(options);
  }

  private probeRelayAfterHint(options?: { urgent?: boolean }): void {
    if (this.stopped || this.networkProbeTimer) return;
    this.networkChangeHintedAt = this.monotonicNow();
    if (this.networkChangeTimer) {
      if (!options?.urgent) return;
      clearTimeout(this.networkChangeTimer);
    }
    const delay = options?.urgent ? 0 : Math.max(
      500,
      this.networkProbeNextAllowedAt - this.networkChangeHintedAt,
    );
    this.networkChangeTimer = setTimeout(() => {
      this.networkChangeTimer = null;
      if (this.stopped) return;
      if (this.status !== 'online') {
        if (this.reconnectTimer) this.connectNow('network-change');
        return;
      }
      if (this.lastInboundAt > this.networkChangeHintedAt) return;
      const epoch = this.connEpoch;
      const socket = this.ws;
      const startedAt = this.monotonicNow();
      this.networkProbeStartedAt = startedAt;
      this.networkProbeTimer = setTimeout(() => {
        this.networkProbeTimer = null;
        if (this.stopped || this.connEpoch !== epoch || this.ws !== socket) return;
        this.log.info(`network probe timed out (elapsedMs=${this.monotonicNow() - startedAt})`);
        this.restartConnection('network-probe-timeout');
      }, Math.max(DEFAULT_TIMING.handshakeTimeoutMs, this.timing.handshakeTimeoutMs));
      try {
        this.sendHeartbeatPing(startedAt);
      } catch {
        this.log.debug('network probe send deferred; waiting for inbound activity');
      }
    }, delay);
  }

  confirmRelayForPeerTimeout(): boolean {
    if (this.status !== 'online') return false;
    if (this.monotonicNow() - this.lastInboundAt <= this.timing.pingIntervalMs) return true;
    this.probeRelayAfterHint({ urgent: true });
    return false;
  }

  private clearNetworkProbe(): void {
    if (this.networkChangeTimer) clearTimeout(this.networkChangeTimer);
    if (this.networkProbeTimer) clearTimeout(this.networkProbeTimer);
    this.networkChangeTimer = null;
    this.networkProbeTimer = null;
    this.networkProbeNextAllowedAt = 0;
  }

  waitUntilOnline(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.status === 'online') return Promise.resolve();
    if (this.stopped || this.opts.waitUntilOnlineAllowed?.() === false) {
      return Promise.reject(new DeviceLinkError('NOT_CONNECTED', this.stopped ? 'client stopped' : 'connect disabled'));
    }
    const timeout = timeoutMs ?? this.timing.requestTimeoutMs;
    return new Promise<void>((resolve, reject) => {
      let off: (() => void) | null = null;
      const onAbort = () => settle(() => reject(signal?.reason));
      const settle = (fn: () => void): void => {
        signal?.removeEventListener('abort', onAbort);
        if (off) {
          off();
          off = null;
        }
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        settle(() => reject(new DeviceLinkError('NOT_CONNECTED', `not online within ${timeout}ms`)));
      }, timeout);
      signal?.addEventListener('abort', onAbort, { once: true });
      off = this.onStatusChange((s) => {
        if (s === 'online') settle(resolve);
        else if (s === 'stopped') {
          settle(() => reject(new DeviceLinkError('NOT_CONNECTED', 'client stopped')));
        }
      });
    });
  }

  stop(options?: { retainResultCache?: boolean }): void {
    this.stopConnection(options?.retainResultCache === true);
    this.stallDiagnostics.flush();
  }

  protected stopConnection(retainResultCache = false): void {
    for (const [timer, stream] of this.delayedAckTimers) {
      clearTimeout(timer);
      if (stream.delayedAckTimer !== timer) continue;
      stream.delayedAckTimer = null;
      stream.unackedMessages = 0;
      stream.unackedBytes = 0;
      stream.unackedNonPush = false;
    }
    this.delayedAckTimers.clear();
    if (retainResultCache) {
      this.messageReuse.fence();
      this.historyViewDelta.fence();
      this.invokeResultCache.fence();
    } else {
      this.messageReuse.clear();
      this.historyViewDelta.clear();
      this.invokeResultCache.clear();
    }
    this.invokeDeltaBases.clear();
    this.inboundInvokeTransfer.clear();
    this.inboundInvokeChannels.clear();
    this.outboundLightweightShareInvokes.clear();
    this.inboundInvokeDeadlines.clear();
    this.retiredReadInvokes.clear();
    this.clearSystemSuspendHold();
    if (this.stopped) return;
    this.stopped = true;
    this.directDiagnostics.clear();
    this.clearTimers();
    this.handshakeTimeoutStreak = 0;
    this.failAllPending(new DeviceLinkError('NOT_CONNECTED', 'client stopped'));
    for (const [deviceId, channel] of this.directPaths) this.closeDirectChannel(deviceId, channel, 'stopped');
    this.directPaths.clear();
    this.clearPeerTransport();
    this.congestionSendBudget.reset();
    this.relayRestartRecovery = null;
    this.localSendPressure = false;
    this.localSendBudget.reset();
    this.relayBurstBudget.reset();
    this.pendingInboundLinkOffers.clear();
    this.staleLinkNotifiedAt.clear();
    this.transportAttestationLogState.clear();
    this.resetLegacyInboundQueue();
    this.clearPendingPresence();
    const ws = this.ws;
    this.ws = null;
    this.connEpoch++;
    if (ws) {
      try {
        ws.close(1000, 'client stopped');
      } catch {
        closeOrTerminate(ws);
      }
    }
    this.log.info(
      `device-link stopped by host (onlineForMs=${
        this.onlineSinceAt === null ? 'never-online' : Math.max(0, Date.now() - this.onlineSinceAt)
      })`,
    );
    this.onlineSinceAt = null;
    this.shortLivedStreak = 0;
    this.setConnectionIssue(null);
    this.setStatus('stopped');
  }

  getStatus(): DeviceLinkStatus {
    return this.status;
  }
  hasOnlineConnection(): boolean { return this.status === 'online'; }

  onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void {
    this.peerStreamAcceptedHandlers.add(cb);
    return () => this.peerStreamAcceptedHandlers.delete(cb);
  }

  isLinkReady(dst: string): boolean {
    const peer = this.peerTransport.get(dst);
    return !!peer && this.isPeerSendReady(peer) && peer.receiveReady;
  }

  hasActiveOutboundLink(dst: string): boolean {
    return this.peerTransport.get(dst)?.linkOpenedOutbound === true || this.hasPendingRequestsTo(dst);
  }

  needsLinkRecovery(dst: string): boolean {
    const peer = this.peerTransport.get(dst);
    return !!peer?.reliable && (!this.isPeerSendReady(peer) || (peer.relayPeerWentOffline === true && !peer.outboundExplicitlyClosed));
  }

  canSendPush(dst: string, hasStagedPush?: () => boolean): boolean {
    if (this.status !== 'online' && !this.hasOfflineDirectPath(dst)) return false;
    const peer = this.peerTransport.get(dst);
    if (peer?.explicitlyClosed && !this.isPeerSendReady(peer)) return false;
    if (hasStagedPush && peer?.reliable && peer.linkAcceptedInbound && !this.isPeerSendReady(peer)
      && (peer.stalledRecovery?.resets ?? 0) < STALLED_PEER_RESET_LIMIT && hasStagedPush()) {
      const recovery = peer.stalledRecovery ??= { resets: 0 };
      recovery.hasStagedPush = hasStagedPush;
      this.scheduleStalledPeerRecovery(dst, peer);
    }
    return !peer || !peer.reliable || this.isPeerSendReady(peer);
  }

  hasPendingRequestsTo(dst: string): boolean {
    if (this.invokeScheduler.hasQueued(dst)) return true;
    for (const request of this.pending.values()) {
      if (request.dst === dst && request.expectKind === 'invoke-result') return true;
    }
    return false;
  }

  isOutboundExplicitlyClosed(dst: string): boolean {
    return this.peerTransport.get(dst)?.outboundExplicitlyClosed === true;
  }

  onStatusChange(cb: (s: DeviceLinkStatus) => void): () => void {
    this.statusHandlers.add(cb);
    return () => this.statusHandlers.delete(cb);
  }

  getConnectionEpoch(): number {
    return this.connEpoch;
  }

  getPeerLinkGeneration(deviceId: string): number {
    return this.peerTransport.get(deviceId)?.linkGeneration ?? 0;
  }

  getInboundSessionToken(deviceId: string): symbol | undefined {
    const peer = this.peerTransport.get(deviceId);
    if (this.stopped || !peer?.linkAcceptedInbound) return undefined;
    if (peer.inboundSessionDirectPath) {
      if (this.sameAccountDirectGrace.has(deviceId)
        && (!this.hasSameAccountDirectGrace(deviceId) || !this.isLinkReady(deviceId))) return undefined;
      return peer.inboundSessionDirectPath === this.directPaths.get(deviceId) ? peer.inboundSessionToken : undefined;
    }
    return peer.inboundSessionRelayEpoch === this.connEpoch ? peer.inboundSessionToken : undefined;
  }

  hasDetachedInboundSession(deviceId: string, token: symbol): boolean {
    const peer = this.peerTransport.get(deviceId);
    return !this.stopped && peer?.linkAcceptedInbound === true
      && peer.inboundSessionToken === undefined && peer.detachedInboundSession === token;
  }

  onPeerRouteStateChanged(
    cb: (change: DeviceLinkPeerRouteStateChanged) => void,
  ): () => void {
    this.peerRouteStateHandlers.add(cb);
    return () => this.peerRouteStateHandlers.delete(cb);
  }

  onInboundPeerReleased(cb: (peer: string) => void): () => void {
    this.inboundPeerReleasedHandlers.add(cb);
    return () => this.inboundPeerReleasedHandlers.delete(cb);
  }

  private releaseInboundPeer(dst: string): void {
    this.invokeDeltaBases.forgetPeer(dst);
    const prefix = `${dst}\u0000`;
    for (const key of [...this.inboundInvokeDeadlines.keys()]) {
      if (key.startsWith(prefix)) this.inboundInvokeDeadlines.delete(key);
    }
    for (const cb of this.inboundPeerReleasedHandlers) {
      try { cb(dst); }
      catch (error) { this.log.error('inbound peer release handler threw', error); }
    }
  }

  onPeerTransportReset(
    cb: (change: DeviceLinkPeerTransportReset) => void,
  ): () => void {
    this.peerTransportResetHandlers.add(cb);
    return () => this.peerTransportResetHandlers.delete(cb);
  }

  onTransportAttestationRejected(
    cb: (event: DeviceLinkTransportAttestationRejected) => void,
  ): () => void {
    this.transportAttestationRejectedHandlers.add(cb);
    return () => this.transportAttestationRejectedHandlers.delete(cb);
  }

  getConnectionIssue(): DeviceLinkConnectionIssue | null {
    return this.connectionIssue;
  }

  onReplaced(cb: (event: DeviceLinkReplacedEvent) => void): () => void {
    this.replacedHandlers.add(cb);
    return () => this.replacedHandlers.delete(cb);
  }

  setDuplicateIdentityCooldown(active: boolean): void {
    if (this.duplicateIdentityCooldown === active) return;
    this.duplicateIdentityCooldown = active;
    if (!active) {
      this.replacedCloseStreak = 0;
      this.replacedReconnectFloorMs = 0;
      this.replacedCooldownUntil = 0;
    }
  }

  onConnectionIssue(cb: (issue: DeviceLinkConnectionIssue | null) => void): () => void {
    this.issueHandlers.add(cb);
    return () => this.issueHandlers.delete(cb);
  }

  onPresenceChanged(cb: (snap: PresenceSnapshot) => void): () => void {
    this.presenceHandlers.add(cb);
    return () => this.presenceHandlers.delete(cb);
  }

  attachDirectPath(deviceId: string, channel: DeviceLinkDirectChannel & Partial<TransportCloseReceipt>): DeviceLinkDirectPathHandle {
    this.disconnectRevision++;
    this.trackCloseReceipt(channel.executorClosed);
    return this.bindDirectPath(deviceId, channel);
  }

  private bindDirectPath(deviceId: string, channel: DeviceLinkDirectChannel): DeviceLinkDirectPathHandle {
    const isActive = (): boolean => this.directPaths.get(deviceId) === channel;
    const handle: DeviceLinkDirectPathHandle = {
      receive: (text) => {
        if (isActive()) this.handleDirectFrame(deviceId, text);
      },
      drained: () => {
        if (isActive()) this.retryPending(deviceId, { ignoreInterval: false, onlyUnsent: true });
      },
      closed: () => {
        if (isActive()) this.detachDirectPath(deviceId, 'channel-closed');
      },
      isActive,
    };
    if (this.stopped || !deviceId || deviceId === this.selfDeviceId
      || (isScopedPeer(deviceId) && !this.hasProviderShareDirectLease(deviceId))) {
      this.closeDirectChannel(deviceId, channel, 'not-eligible');
      return handle;
    }
    this.detachDirectPath(deviceId, 'replaced');
    this.directPaths.set(deviceId, channel);
    const moved = this.moveRelayPendingToDirect(deviceId);
    this.log.info(`device-link direct path attached dst=${shortDeviceRef(deviceId)}${moved > 0 ? ` resendViaDirect=${moved}` : ''}`);
    this.emitPeerPathChanged({ deviceId, path: 'direct' });
    return handle;
  }

  private moveRelayPendingToDirect(deviceId: string): number {
    const peer = this.peerTransport.get(deviceId);
    if (!peer?.reliable || !this.isPeerSendReady(peer)) return 0;
    const moving = [...peer.pending.values()].filter(
      pending => pending.sent && pending.path === 'relay' && !pending.sendGuard,
    );
    if (moving.length === 0) return 0;
    this.stallDiagnostics.record('send', { outcome: 'moved-to-direct', dst: diagnosticRef(deviceId),
      moved: moving.length, transport: this.transportDiagnostic(deviceId) });
    for (const pending of moving) {
      pending.path = undefined;
      pending.sent = false;
      resetReliableSendRound(pending);
    }
    const moved = moving.length;
    void Promise.resolve().then(() => {
      this.retryPending(deviceId, { ignoreInterval: false, onlyUnsent: true });
      const current = this.peerTransport.get(deviceId);
      if (current?.reliable && this.isPeerSendReady(current) && current.pending.size > 0) {
        this.ensureRetryTimer(deviceId);
      }
    });
    return moved;
  }

  getPeerPath(deviceId: string): DeviceLinkPeerPath {
    return this.usableDirectPath(deviceId) ? 'direct' : 'relay';
  }

  noteRemoteControlEnabled(deviceId: string): void {
    if (isScopedPeer(deviceId)) return;
    this.remoteControlDisabled.delete(deviceId);
    if (this.opts.backoffOfflineLinkOpen) this.peerOfflineGate.markReachable(deviceId);
  }

  noteRemoteControlDisabled(deviceId: string): void {
    if (!isScopedPeer(deviceId)) this.remoteControlDisabled.add(deviceId);
  }

  hasOfflineDirectPath(deviceId: string): boolean {
    return !!this.usableDirectPath(deviceId) && this.isLinkReady(deviceId)
      && (isProviderSharePeer(deviceId) || this.hasSameAccountDirectGrace(deviceId));
  }

  peekOfflineDirectPath(deviceId: string): boolean {
    return this.hasRetainedDirectPathReadOnly(deviceId);
  }

  private hasRetainedDirectPathReadOnly(deviceId: string): boolean {
    if (this.stopped || !this.directPaths.has(deviceId) || !this.isLinkReady(deviceId)) return false;
    if (isProviderSharePeer(deviceId)) {
      const lease = this.providerShareDirectLeases.get(deviceId);
      return !!lease && Date.now() < lease.wallUntil && this.monotonicNow() < lease.monotonicUntil;
    }
    const grace = this.sameAccountDirectGrace.get(deviceId);
    return !!grace && Date.now() < grace.wallUntil && this.monotonicNow() < grace.monotonicUntil;
  }

  private isOfflineRetainedDirectPath(deviceId: string): boolean {
    if (!this.hasRetainedDirectPathReadOnly(deviceId)) return false;
    if (isProviderSharePeer(deviceId)) return this.status !== 'online';
    const grace = this.sameAccountDirectGrace.get(deviceId);
    return !!grace && (this.status !== 'online' || grace.peerOffline);
  }

  private retainDirectPathOnSignalingLoss(deviceId: string, peerOffline = false): boolean {
    if (this.hasOfflineDirectPath(deviceId)) {
      const grace = this.sameAccountDirectGrace.get(deviceId);
      if (grace && peerOffline) grace.peerOffline = true;
      return true;
    }
    if (!this.opts.retainDirectPathsOnRelayLoss || isScopedPeer(deviceId) || this.stopped
      || !this.usableDirectPath(deviceId) || !this.isLinkReady(deviceId)) return false;
    const wallUntil = Date.now() + DIRECT_PATH_SIGNALING_GRACE_MS;
    const monotonicUntil = this.monotonicNow() + DIRECT_PATH_SIGNALING_GRACE_MS;
    const timer = setTimeout(() => this.expireSameAccountDirectGrace(deviceId), DIRECT_PATH_SIGNALING_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.sameAccountDirectGrace.set(deviceId, { wallUntil, monotonicUntil, timer, peerOffline });
    this.emitPeerPathChanged({ deviceId, path: 'direct' });
    return true;
  }

  private hasSameAccountDirectGrace(deviceId: string): boolean {
    const grace = this.sameAccountDirectGrace.get(deviceId);
    if (!grace) return false;
    if (Date.now() < grace.wallUntil && this.monotonicNow() < grace.monotonicUntil) return true;
    this.expireSameAccountDirectGrace(deviceId);
    return false;
  }

  private resumeDirectSignaling(deviceId: string): void {
    if (this.hasSameAccountDirectGrace(deviceId)) this.clearSameAccountDirectGrace(deviceId);
  }

  private clearSameAccountDirectGrace(deviceId: string): void {
    const grace = this.sameAccountDirectGrace.get(deviceId);
    if (grace) clearTimeout(grace.timer);
    this.sameAccountDirectGrace.delete(deviceId);
  }

  private expireSameAccountDirectGrace(deviceId: string): void {
    const grace = this.sameAccountDirectGrace.get(deviceId);
    if (!grace) return;
    if (this.directPaths.has(deviceId)) {
      this.detachDirectPath(deviceId, 'link-closed');
      return;
    }
    this.clearSameAccountDirectGrace(deviceId);
    if (this.status !== 'online' || grace.peerOffline) {
      const error = new DeviceLinkError('NOT_CONNECTED', 'direct signaling grace expired');
      this.invokeScheduler.cancel(deviceId, error);
      this.largeBodyDigests.abandon(deviceId, error);
      const peer = this.peerTransport.get(deviceId);
      if (peer) this.markPeerLinkDown(peer, 'direct-grace-expired');
      this.notifyPeerRouteOffline(deviceId, this.getPeerLinkGeneration(deviceId));
    }
  }

  private hasProviderShareDirectLease(deviceId: string): boolean {
    if (!isProviderSharePeer(deviceId)) return false;
    const lease = this.providerShareDirectLeases.get(deviceId);
    if (!lease) return false;
    if (Date.now() < lease.wallUntil && this.monotonicNow() < lease.monotonicUntil) return true;
    this.expireProviderShareDirectLease(deviceId);
    return false;
  }

  private usableDirectPath(deviceId: string): DeviceLinkDirectChannel | null {
    if (this.sameAccountDirectGrace.has(deviceId) && !this.hasSameAccountDirectGrace(deviceId)) return null;
    if (isScopedPeer(deviceId) && !this.hasProviderShareDirectLease(deviceId)) return null;
    return this.directPaths.get(deviceId) ?? null;
  }

  private issueProviderShareDirectLease(deviceId: string): void {
    if (!isProviderSharePeer(deviceId) || !this.directPeerSupport.has(deviceId)
      || !this.providerShareLocalAddresses.has(deviceId)) return;
    this.clearProviderShareDirectLease(deviceId);
    const wallUntil = Date.now() + PROVIDER_SHARE_DIRECT_LEASE_MS;
    const monotonicUntil = this.monotonicNow() + PROVIDER_SHARE_DIRECT_LEASE_MS;
    const timer = setTimeout(() => this.expireProviderShareDirectLease(deviceId), PROVIDER_SHARE_DIRECT_LEASE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.providerShareDirectLeases.set(deviceId, { wallUntil, monotonicUntil, timer });
  }

  private clearProviderShareDirectLease(deviceId: string): void {
    const lease = this.providerShareDirectLeases.get(deviceId);
    if (lease) clearTimeout(lease.timer);
    this.providerShareDirectLeases.delete(deviceId);
  }

  private expireProviderShareDirectLease(deviceId: string): void {
    this.clearProviderShareDirectLease(deviceId);
    this.detachDirectPath(deviceId, 'link-closed');
    if (this.status !== 'online') {
      const peer = this.peerTransport.get(deviceId);
      if (peer) this.markPeerLinkDown(peer, 'share-direct-lease-expired');
    }
  }

  onPeerPathChanged(cb: (change: DeviceLinkPeerPathChanged) => void): () => void {
    this.peerPathHandlers.add(cb);
    return () => this.peerPathHandlers.delete(cb);
  }

  getRelayRttMs(): number | null {
    return this.relayHeartbeat?.lastRelayRttMs ?? null;
  }

  getPeerLinkSnapshots(): DeviceLinkPeerLinkSnapshot[] {
    const out: DeviceLinkPeerLinkSnapshot[] = [];
    const now = this.monotonicNow();
    const ago = (at: number | null): number | null => (at === null ? null : Math.max(0, Math.round(now - at)));
    for (const [deviceId, peer] of this.peerTransport) {
      if (!peer.reliable) continue;
      out.push({
        deviceId,
        path: this.getPeerPath(deviceId),
        rttMs: peer.rtt.srttMs === null ? null : Math.round(peer.rtt.srttMs),
        open: this.isPeerLinkReady(peer),
        sentAgoMs: ago(peer.lastBusinessSentAt),
        receivedAgoMs: ago(peer.lastBusinessReceivedAt),
      });
    }
    return out;
  }

  private notifyPeerRouteOffline(deviceId: string, linkGeneration: number): void {
    if (!isScopedPeer(deviceId) && linkGeneration === this.getPeerLinkGeneration(deviceId)) {
      this.peerOfflineGate.markOffline(deviceId);
    }
    const notified = this.peerOfflineNotifiedGeneration.get(deviceId);
    if (
      notified?.connectionEpoch === this.connEpoch
      && notified.linkGeneration === linkGeneration
    ) {
      return;
    }
    this.peerOfflineNotifiedGeneration.set(deviceId, {
      connectionEpoch: this.connEpoch,
      linkGeneration,
    });
    if (this.peerRouteStateHandlers.size === 0) return;
    const change: DeviceLinkPeerRouteStateChanged = {
      deviceId,
      state: 'offline',
      connectionEpoch: this.connEpoch,
      linkGeneration,
    };
    for (const cb of this.peerRouteStateHandlers) {
      try {
        cb(change);
      } catch (err) {
        this.log.error('device-link peer route state handler failed', err);
      }
    }
  }

  private onlyInvokesPending(id: string, peer: PeerTransportState): boolean {
    for (const { envelope } of peer.pending.values()) {
      if (envelope.kind !== 'invoke' || envelope.dst !== id) return false;
    }
    return true;
  }

  private holdUnconfirmedWrites(peer: PeerTransportState): void {
    for (const [seq, entry] of peer.pending) {
      const { channel } = (entry.envelope.payload ?? {}) as Partial<InvokePayload>;
      if ((!entry.sent && !entry.writtenPreviously) || isTransportSkipPayload(entry.envelope.payload)
        || channel === DL_SUBSCRIBE_CHANNEL || isRetirableReadChannel(channel ?? '')) continue;
      (peer.heldWrites ??= new Set()).add(seq);
    }
  }

  private settleHeldWrites(id: string, peer: PeerTransportState): void {
    const held = peer.heldWrites;
    peer.heldWrites = undefined;
    if (!held || (peer.remoteStreamId !== null && peer.lastReplayRemoteStreamId === peer.remoteStreamId)) return;
    for (const seq of held) {
      const entry = peer.pending.get(seq);
      if (!entry || isTransportSkipPayload(entry.envelope.payload)) continue;
      const requestId = entry.envelope.id;
      this.replacePendingWithSkip(peer, seq, entry);
      const request = requestId ? this.pending.get(requestId) : undefined;
      if (!requestId || request?.dst !== id || request.expectKind !== 'invoke-result') continue;
      this.pending.delete(requestId);
      this.settleOutboundRouteAttemptsForId(id, requestId);
      request.reject(new DeviceLinkError('DEVICE_OFFLINE', 'peer reconnected before answering'));
    }
  }

  private notifyPeerTransportReset(
    deviceId: string,
    seq: number,
    linkGeneration: number,
    reason: DeviceLinkPeerTransportReset['reason'] = 'ack-timeout',
  ): void {
    if (this.peerTransportResetHandlers.size === 0) return;
    const change: DeviceLinkPeerTransportReset = {
      deviceId,
      reason,
      connectionEpoch: this.connEpoch,
      linkGeneration,
      seq,
    };
    for (const cb of this.peerTransportResetHandlers) {
      try {
        cb(change);
      } catch (err) {
        this.log.error('device-link peer transport reset handler failed', err);
      }
    }
  }

  private markPeerRouteOnline(deviceId: string, linkGeneration?: number): number {
    const peer = this.getPeerTransport(deviceId);
    peer.linkGeneration = linkGeneration ?? peer.linkGeneration + 1;
    this.peerOfflineNotifiedGeneration.delete(deviceId);
    return peer.linkGeneration;
  }

  onFrame(cb: InboundFrameHandler): () => void {
    this.frameHandlers.add(cb);
    return () => this.frameHandlers.delete(cb);
  }

  onReliableFrameBeforeLink(cb: (deviceId: string) => unknown): () => void {
    this.staleLinkHandlers.add(cb);
    return () => this.staleLinkHandlers.delete(cb);
  }

  private notifyReliableFrameBeforeLink(deviceId: string): void {
    if (this.staleLinkHandlers.size === 0) return;
    const now = this.monotonicNow();
    const last = this.staleLinkNotifiedAt.get(deviceId);
    if (last !== undefined && now - last < STALE_LINK_NOTIFY_THROTTLE_MS) return;
    let handled = false;
    for (const cb of this.staleLinkHandlers) {
      try {
        if (cb(deviceId) !== false) handled = true;
      } catch (err) {
        this.log.error('reliable-frame-before-link handler threw', err);
      }
    }
    if (handled) this.staleLinkNotifiedAt.set(deviceId, now);
  }

  sendPresence(patch: PresenceSetPayload): void {
    if (this.status !== 'online') return;
    this.pendingPresence = { ...this.pendingPresence, ...patch };
    this.flushPendingPresence();
  }

  private scopeSupport(): ScopeSupport {
    return {
      sharedTask: this.hasServerCapability(SHARED_TASK_RELAY_CAPABILITY),
      providerShare: this.hasServerCapability(PROVIDER_SHARE_RELAY_CAPABILITY),
      deviceShare: this.hasServerCapability(DEVICE_SHARE_RELAY_CAPABILITY),
    };
  }

  hasServerCapability(capability: string): boolean {
    return this.serverCapabilities.includes(capability);
  }

  connectionFor(_peer: string): DeviceLinkClient {
    return this;
  }

  crossAccountConnection(): DeviceLinkClient {
    return this;
  }

  onSeparateCrossAccountStatus(_cb: (status: DeviceLinkStatus) => void): () => void {
    return () => {};
  }

  onSeparateCrossAccountIssue(_cb: (issue: DeviceLinkConnectionIssue | null) => void): () => void {
    return () => {};
  }

  getSelfDeviceId(): string | null {
    return this.selfDeviceId;
  }

  sendNotify(payload: NotifyPayload): boolean {
    if (this.status !== 'online') return false;
    if (!this.serverCapabilities.includes(SERVER_CAPABILITY_NOTIFY)) return false;
    this.sendEnvelope({
      v: PROTOCOL_VERSION,
      kind: 'notify',
      id: createRequestId(),
      payload,
    });
    return true;
  }

  private admitPeerRequest(dst: string): void {
    if (this.peerOfflineGate.isGated(dst)) {
      if (this.directPaths.has(dst)) this.peerOfflineGate.markReachable(dst);
      else if (this.peerOfflineGate.admit(dst) === 'blocked') {
        throw new DeviceLinkError('DEVICE_OFFLINE', 'target device offline');
      }
    }
  }

  async openLink(
    dst: string,
    payload: unknown,
    timeoutMs?: number,
    options?: { preSend?: () => void; preSendAsync?: () => Promise<void>; beforeDispatch?: () => void; watchRecovery?: WatchLinkRecovery },
  ): Promise<LinkAcceptPayload> {
    options?.preSend?.();
    if (options?.preSendAsync) {
      await options.preSendAsync();
      options?.preSend?.();
    }
    options?.beforeDispatch?.();
    const peer = this.getPeerTransport(dst);
    peer.outboundExplicitlyClosed = false;
    if (this.opts.backoffOfflineLinkOpen) this.admitPeerRequest(dst);
    const linkPayload = this.addLocalCapabilities(dst, payload);
    const offer = this.opts.coalesceControllerOpens && !isScopedPeer(dst)
      && !options?.preSend && !options?.preSendAsync && timeoutMs === undefined
      && isRecord(linkPayload) && typeof linkPayload.controllerName === 'string'
      ? JSON.stringify(linkPayload) : undefined;
    const current = peer.controllerOpen;
    if (offer && current?.offer === offer && current.epoch === this.connEpoch
      && current.generation === peer.linkGeneration && this.pending.has(current.id)
      && this.status === 'online' && !this.remoteControlDisabled.has(dst)) {
      current.dispatchChecks.unshift(options?.beforeDispatch);
      return (await current.response).payload as LinkAcceptPayload;
    }
    peer.controllerOpen = undefined;
    const id = createRequestId();
    this.recordOutboundLinkOpen(dst, id);
    const attestation = this.opts.transportAttestation?.(dst, id);
    const dispatchChecks = [options?.beforeDispatch];
    const response = this.request(
      { v: PROTOCOL_VERSION, kind: 'link-open', id, dst, payload: attestation && isRecord(linkPayload) ? { ...linkPayload, transportAttestation: attestation } : linkPayload },
      'link-accept',
      timeoutMs,
      undefined,
      undefined,
      undefined,
      {
        beforeDispatch: () => {
          let refusal: unknown;
          for (const check of dispatchChecks) {
            try { check?.(); return; } catch (error) { refusal = error; }
          }
          throw refusal;
        },
        ...(options?.preSend ? { preSend: options.preSend } : {}),
        ...(options?.preSendAsync ? { preSendAsync: options.preSendAsync } : {}),
      },
    );
    const watch = options?.watchRecovery;
    if (offer && this.pending.has(id)) {
      peer.controllerOpen = { id, epoch: this.connEpoch, generation: peer.linkGeneration, offer, response, dispatchChecks };
    }
    let stopWatching: (() => void) | undefined;
    try {
      if (watch && !isScopedPeer(dst) && !options.preSendAsync && this.pending.has(id) && this.needsLinkRecovery(dst)) {
        const epoch = this.connEpoch;
        const generation = peer.linkGeneration;
        stopWatching = watch(open => {
          if (epoch !== this.connEpoch || this.peerTransport.get(dst) !== peer || generation !== peer.linkGeneration
            || peer.outboundExplicitlyClosed || this.remoteControlDisabled.has(dst) || !this.needsLinkRecovery(dst)) return;
          this.pending.get(id)?.linkOpenRetry?.handoff(open);
        });
      }
      return (await response).payload as LinkAcceptPayload;
    } finally {
      stopWatching?.();
      if (peer.controllerOpen?.id === id) peer.controllerOpen = undefined;
    }
  }

  closeLink(
    dst: string,
    reason: LinkCloseReason,
    direction?: 'outbound' | 'inbound',
    _requestId?: string,
  ): void {
    const peer = this.peerTransport.get(dst);
    if (direction !== 'inbound' && reason === 'user' && !isScopedPeer(dst) && peer
      && (direction === 'outbound' || peer.linkOpenedOutbound || peer.outboundExplicitlyClosed || this.recentOutboundLinkOpens.has(dst))
      && this.getInboundSessionToken(dst)) {
      this.closeOutboundOnSharedLink(dst, peer);
      return;
    }
    if (peer) peer.linkAcceptedInbound = false;
    this.cancelTimeoutCloseNotify(dst);
    this.pendingInboundLinkOffers.delete(dst);
    if (peer && reason !== 'transport-timeout') this.clearStalledPeerRecovery(peer);
    if (direction === 'inbound' && reason !== 'transport-timeout') {
      this.retireInboundPendingFrames(dst);
      this.releaseInboundPeer(dst);
    }
    if (direction === 'inbound') {
      if (isProviderSharePeer(dst)) {
        this.clearProviderShareDirectLease(dst);
        this.detachDirectPath(dst, 'link-closed');
      }
      if (peer) this.cancelPendingLinkConfirmation(dst, peer, true);
    } else {
      this.recentOutboundLinkOpens.delete(dst);
      const localCloseError = new DeviceLinkError('LINK_NOT_OPEN', `control link closed locally (${reason})`);
      this.listingReadCoalescer.cancelPeer(dst, localCloseError);
      this.retiredReadInvokes.clear(dst);
      this.cancelRelayQueuedControl(dst);
      this.rejectPendingLinkOpen(
        dst,
        'LINK_NOT_OPEN',
        `control link closed locally (${reason})`,
      );
      if (peer) {
        this.supersededInboundPeers.delete(dst);
        this.markPeerLinkDown(peer, 'local-close');
        peer.explicitlyClosed = true;
        peer.unlinkedLegacyResponses.clear();
        peer.linkOpenedOutbound = false;
        peer.outboundExplicitlyClosed = true;
        peer.reliable = false;
        peer.remoteStreamId = null;
        peer.remoteBaseSeq = 1;
        peer.receive.clear();
      }
      this.abandonReliablePending(dst, `control link closed locally (${reason})`);
    }
    if (direction !== 'inbound' || !this.hasActiveOutboundLink(dst)) {
      this.detachDirectPath(dst, 'link-closed');
    }
    this.notifyLinkClosed(dst, reason);
  }

  private closeOutboundOnSharedLink(dst: string, peer: PeerTransportState): void {
    const message = 'control link closed locally (user)';
    peer.linkOpenedOutbound = false;
    peer.outboundExplicitlyClosed = true;
    this.recentOutboundLinkOpens.delete(dst);
    this.listingReadCoalescer.cancelPeer(dst, new DeviceLinkError('LINK_NOT_OPEN', message));
    this.retiredReadInvokes.clear(dst);
    this.invokeScheduler.cancel(dst, new DeviceLinkError('NOT_CONNECTED', message));
    this.largeBodyDigests.abandon(dst, new DeviceLinkError('NOT_CONNECTED', message));
    this.cancelRelayQueuedControl(dst, true);
    this.rejectPendingLinkOpen(dst, 'LINK_NOT_OPEN', message);
    for (const [id, pending] of this.pending) {
      if (pending.dst !== dst || pending.expectKind !== 'invoke-result') continue;
      this.pending.delete(id);
      this.settleOutboundRouteAttemptsForId(dst, id);
      pending.reject(new DeviceLinkError('NOT_CONNECTED', message));
    }
    const skipped: PendingReliableMessage[] = [];
    for (const [seq, entry] of peer.pending) {
      if (entry.envelope.kind !== 'invoke' || isTransportSkipPayload(entry.envelope.payload)) continue;
      this.replacePendingWithSkip(peer, seq, entry);
      skipped.push(entry);
    }
    for (const entry of skipped) this.sendSkipPlaceholderNow(dst, peer, entry);
  }

  retireSupersededInboundPeer(dst: string): void {
    const peer = this.peerTransport.get(dst);
    if (!peer || !peer.linkAcceptedInbound) return;
    this.cancelTimeoutCloseNotify(dst);
    this.pendingInboundLinkOffers.delete(dst);
    this.clearStalledPeerRecovery(peer);
    peer.linkAcceptedInbound = false;
    if (this.hasPendingRequestsTo(dst)) {
      this.supersededInboundPeers.add(dst);
      return;
    }
    this.finishSupersededInboundPeerRetirement(dst, peer);
  }

  private finishSupersededInboundPeerRetirement(dst: string, peer: PeerTransportState): void {
    this.supersededInboundPeers.delete(dst);
    this.cancelPendingLinkConfirmation(dst, peer, true);
    peer.reliable = false;
    peer.remoteStreamId = null;
    peer.remoteBaseSeq = 1;
    peer.receive.clear();
    this.markPeerLinkDown(peer, 'superseded-session');
    this.abandonReliablePending(dst, 'superseded by Agent-Net session');
  }

  private maybeFinishSupersededInboundPeerRetirement(dst: string): void {
    if (!this.supersededInboundPeers.has(dst) || this.hasPendingRequestsTo(dst)) return;
    const peer = this.peerTransport.get(dst);
    if (!peer || peer.linkAcceptedInbound) {
      this.supersededInboundPeers.delete(dst);
      return;
    }
    this.finishSupersededInboundPeerRetirement(dst, peer);
  }

  private notifyLinkClosed(dst: string, reason: LinkCloseReason, sendGuard?: OutboundSendGuard): void {
    if (this.status !== 'online') return;
    try {
      this.sendBestEffortRoutedEnvelope(this.withDeviceSignature({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        dst,
        payload: { reason } satisfies LinkClosePayload,
      }), undefined, sendGuard);
    } catch (err) {
      this.log.debug(`link-close notification failed for ${shortDeviceRef(dst)}`, err);
    }
  }

  async invoke(
    dst: string,
    payload: InvokePayload,
    timeoutMs?: number,
    options?: { canRerouteBeforeWrite?: () => boolean; singleHistoryRead?: boolean; preSend?: () => void; preSendAsync?: () => Promise<void>; beforeDispatch?: () => void; noResultCache?: boolean; background?: boolean; diagnosticSource?: 'renderer' | 'main' | 'mobile';
      onRequestWritten?: () => void;
      requireConnected?: boolean;
      onRequestTiming?: (timing: InvokeRequestTiming) => void;
      cancelBeforeWrite?: AbortSignal;
      cancelWhileQueued?: AbortSignal;
      playbackDemand?: () => boolean;
      cancelWait?: AbortSignal;
      assertScheduledModelCurrent?: () => void;
      skipScheduledModelRetry?: true;
      allowClosedTargetTransport?: boolean },
  ): Promise<InvokeResultPayload> {
    if (payload.channel === DEVICE_SHARE_CHANNEL
      ? parseDeviceSharePeer(dst)?.role !== 'host' || !Array.isArray(payload.args) || payload.args.length !== 1 || payload.transfer !== undefined
      : isDeviceSharePeer(dst)) {
      throw new DeviceLinkError('BAD_REQUEST', 'Invalid device share channel');
    }
    const singleHistoryRead = options?.singleHistoryRead === true && isLatestHistoryRead(payload);
    options?.cancelWait?.throwIfAborted();
    assertViewPackageActive(options?.cancelBeforeWrite);
    if (this.status !== 'online' && !this.hasOfflineDirectPath(dst)) {
      throw new DeviceLinkError('NOT_CONNECTED', 'not connected to relay');
    }
    this.admitPeerRequest(dst);
    const packageBlock = isViewPackageBlockRequest(payload.channel, payload.args);
    const priority = resolveInvokePriority(payload.channel, packageBlock || options?.background, payload.args);
    const effectiveTimeoutMs = timeoutMs ?? this.effectiveRequestTimeoutMs(dst);
    const queuedAt = this.monotonicNow();
    const slotBudgetMs = Math.min(effectiveTimeoutMs, 30_000);
    const executeWire = async (
      wirePayload: InvokePayload,
      wireTimeoutMs: number | undefined,
      hooks: {
        checkBeforeSend: () => void;
        checkBeforeSendAsync?: () => Promise<void>;
        checkBeforeRetry: () => void;
        checkBeforeRetryAsync?: () => Promise<void>;
        checkCatalogHandoff?: () => void;
        canRerouteBeforeWrite?: () => boolean;
        setUnderlyingControls?: (controls: ListingUnderlyingControls) => void;
      },
    ): Promise<InvokeResultPayload> => {
      const requestId = createRequestId();
      const effectiveSlotBudgetMs = Math.min(wireTimeoutMs ?? this.effectiveRequestTimeoutMs(dst), 30_000);
      const remainingPackageMs = () => Math.floor(effectiveSlotBudgetMs - (this.monotonicNow() - queuedAt));
      if (packageBlock) {
        await waitForViewPackagePressure(() => this.hasBackgroundTransferPressure(dst), remainingPackageMs,
          options?.cancelBeforeWrite ?? new AbortController().signal);
      }
      const admissionMs = Math.round(this.monotonicNow() - queuedAt);
      hooks.checkBeforeSend();
      if (hooks.checkBeforeSendAsync) {
        await hooks.checkBeforeSendAsync();
        hooks.checkBeforeSend();
      }
      assertViewPackageActive(options?.cancelBeforeWrite);
      if (wirePayload.channel === 'git-context:github-read' && !this.getPeerTransport(dst).supportsGithubRead) {
        return { ok: false as const, error: { code: 'IPC_ERROR' as const, message: 'GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries' } };
      }
      if (resolveInvokePriority(wirePayload.channel, options?.background, wirePayload.args) === 'background'
        && (this.networkProbeTimer || (this.networkChangeTimer && this.lastInboundAt <= this.networkChangeHintedAt))) {
        throw new DeviceLinkError('BACKPRESSURE', 'background refresh paused while checking relay connectivity');
      }
      let decodeStarted = 0;
      let sentId = requestId;
      let requestWritten = false;
      const noteRequestWritten = () => {
        if (requestWritten) return;
        requestWritten = true;
        try { options?.onRequestWritten?.(); } catch (error) { this.log.debug('device-link onRequestWritten callback failed', error); }
      };
      const sentAt = this.monotonicNow();
      const sentWallAt = Date.now();
      const command = wirePayload.args?.[0] as { op?: string; method?: string } | undefined;
      const scheduledGuard = wirePayload.channel === REMOTE_AGENT_CHANNEL && command?.op === 'call' && command.method === 'setModel'
        ? options?.assertScheduledModelCurrent : undefined;
      const epoch = this.connEpoch;
      const transport = this.peerTransport.get(dst);
      const generation = transport?.linkGeneration;
      const checkModelRetry = () => {
        if (this.stopped || epoch !== this.connEpoch || !transport?.reliable
          || transport !== this.peerTransport.get(dst) || generation !== transport.linkGeneration) {
          throw new Error('Link changed during scheduled model selection');
        }
        options?.preSend?.();
        scheduledGuard?.();
      };
      const attempt = async (id: string, fullHistory: boolean, timeout: number | undefined): Promise<InvokeAttempt> => {
        const reuse = this.messageReuse.prepare(dst, wirePayload);
        const delta = isScopedPeer(dst) ? null : this.historyViewDelta.prepare(dst, reuse.payload, fullHistory);
        const tagged = requestSessionTagCatalog(delta?.payload ?? reuse.payload);
        const transfer = isScopedPeer(dst) ? null : this.invokeResultCache.prepare(dst, tagged, packageBlock || options?.noResultCache);
        const retired = isScopedPeer(dst) ? undefined : this.retiredReadInvokes.peek(dst);
        let outboundPayload = transfer?.payload ?? tagged;
        if (retired && retired.length > 0) {
          outboundPayload = {
            ...outboundPayload,
            transfer: { ...outboundPayload.transfer, retired },
          };
        }
        const preparing = isScopedPeer(dst) ? undefined
          : this.largeBodyDigests.enter(this.opts.deviceSigner?.(), dst, outboundPayload,
            [options?.cancelWait, options?.cancelBeforeWrite, options?.cancelWhileQueued]);
        let turn: LargeBodyTurn | undefined;
        if (preparing) {
          try { turn = await preparing; } catch (error) {
            assertViewPackageActive(options?.cancelBeforeWrite);
            throw error;
          }
        }
        let response: Promise<Envelope>;
        try {
          if (turn) {
            options?.cancelWait?.throwIfAborted();
            if (id === requestId) hooks.checkBeforeSend(); else hooks.checkBeforeRetry();
            assertViewPackageActive(options?.cancelBeforeWrite);
          }
          response = this.request(
            { v: PROTOCOL_VERSION, kind: 'invoke', dst, payload: outboundPayload },
            'invoke-result',
            timeout, true, { id, admissionMs, source: options?.diagnosticSource ?? 'client', operation: diagnosticOperation(wirePayload),
              onRequestTiming: options?.onRequestTiming },
            id === requestId ? hooks.canRerouteBeforeWrite : undefined,
            {
              onFirstWrite: (retired && retired.length > 0) || options?.onRequestWritten ? () => {
                if (retired && retired.length > 0) this.retiredReadInvokes.acknowledge(dst, retired);
                noteRequestWritten();
              } : undefined,
              onCreatedControls: hooks.setUnderlyingControls,
              canHandoffCatalogRead: id === requestId && !!hooks.checkCatalogHandoff,
              cancelBeforeWrite: options?.cancelBeforeWrite,
              ...(options?.preSend || packageBlock ? { preSend: hooks.checkBeforeSend } : {}),
              ...(hooks.checkBeforeSendAsync ? { preSendAsync: hooks.checkBeforeSendAsync } : {}),
              beforeFirstWrite: id === requestId ? scheduledGuard : scheduledGuard && checkModelRetry,
              allowClosedTargetTransport: options?.allowClosedTargetTransport === true,
              bodyDigest: turn?.digest,
            },
          );
        } finally {
          turn?.leave();
        }
        const env = await response;
        this.reportInvokeMetric(wirePayload, env.payload as InvokeResultPayload, this.receivedPayloadBytes.get(env));
        decodeStarted = this.monotonicNow();
        const result = transfer
          ? await transfer.decode(env.payload as InvokeResultPayload, (timing) => this.reportInvokeDecode(wirePayload, timing))
          : env.payload as InvokeResultPayload;
        if (transfer?.retryWithoutBase()) return { result, retry: 'remaining-budget' };
        if (!result.ok) return { result };
        const restored = reuse.decode(decodeModelSpeedPayload(wirePayload.channel, decodeSessionTagCatalog(wirePayload.channel, result.result)));
        try {
          return { result: { ...result, result: delta ? delta.decode(restored) : restored } };
        } catch (error) {
          if (!isHistoryViewDeltaMiss(error)) throw error;
          this.log.debug(`device-link history delta miss dst=${dst.slice(0, 8)}: ${error.message}`);
          return { retry: 'full-timeout', error };
        }
      };
      let outcome: InvokeAttempt;
      try {
        const attemptTimeout = packageBlock ? remainingPackageMs() : wireTimeoutMs;
        if (packageBlock && attemptTimeout !== undefined && attemptTimeout <= 0)
          throw new DeviceLinkError('BACKPRESSURE', 'view package block expired before write');
        outcome = await attempt(requestId, singleHistoryRead, attemptTimeout);
      } catch (error) {
        if (error instanceof CatalogReadHandoff && hooks.checkCatalogHandoff) {
          const recheck = hooks.checkCatalogHandoff;
          const remaining = () => Math.floor(effectiveSlotBudgetMs - Math.max(this.monotonicNow() - sentAt, Date.now() - sentWallAt));
          const check = () => {
            if (this.stopped || this.connEpoch !== epoch || transport !== this.peerTransport.get(dst)
              || transport?.linkGeneration !== generation || this.isOutboundExplicitlyClosed(dst) || this.remoteControlDisabled.has(dst)) {
              throw new DeviceLinkError('LINK_NOT_OPEN', 'catalog read superseded during handoff');
            }
            if (remaining() <= 0) throw new DeviceLinkError('BACKPRESSURE', 'catalog read expired during handoff');
            recheck();
          };
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          check();
          return error.resume(wirePayload, remaining(), check);
        }
        if (!(error instanceof RetiredUnwrittenRequest) || !scheduledGuard || options?.skipScheduledModelRetry) throw error;
        await new Promise<void>(resolve => setTimeout(resolve, SCHEDULED_MODEL_RETRY_DELAY_MS));
        const elapsed = Math.max(this.monotonicNow() - sentAt, Date.now() - sentWallAt);
        const remaining = Math.floor(effectiveSlotBudgetMs - elapsed);
        if (remaining <= 0) throw error;
        checkModelRetry();
        sentId = createRequestId();
        this.stallDiagnostics.record('send', {
          outcome: 'retry-retired-before-write', operation: 'call:setModel', dst: diagnosticRef(dst),
          previousRequest: diagnosticRef(requestId), request: diagnosticRef(sentId), backoffMs: SCHEDULED_MODEL_RETRY_DELAY_MS,
        });
        outcome = await attempt(sentId, false, remaining);
      }
      if (outcome.retry && !singleHistoryRead) {
        const remainingMs = effectiveSlotBudgetMs - Math.round(this.monotonicNow() - sentAt);
        const timeout = outcome.retry === 'full-timeout' ? wireTimeoutMs : remainingMs;
        if (outcome.retry === 'full-timeout' || remainingMs >= 100) {
          hooks.checkBeforeRetry();
          if (hooks.checkBeforeRetryAsync) {
            await hooks.checkBeforeRetryAsync();
            hooks.checkBeforeRetry();
          }
          sentId = createRequestId();
          outcome = await attempt(sentId, outcome.retry === 'full-timeout', timeout);
        }
      }
      const decodeMs = Math.round(this.monotonicNow() - decodeStarted);
      if (decodeMs >= 250) this.stallDiagnostics.record('decode', { request: diagnosticRef(sentId), channel: diagnosticChannel(wirePayload.channel), decodeMs });
      if (!('result' in outcome)) throw outcome.error;
      return outcome.result;
    };
    const logAdmissionError = (error: unknown): never => {
      if (error instanceof DeviceLinkError && error.code === 'BACKPRESSURE' && !error.inFlight) {
        this.log.debug(`device-link invoke admission failed dst=${shortDeviceRef(dst)} channel=${payload.channel} priority=${priority} elapsedMs=${Math.round(this.monotonicNow() - queuedAt)} reason=${error.message}`);
      }
      throw error;
    };
    if (!bypassInvokeScheduling(payload) && !options?.preSendAsync && !options?.cancelBeforeWrite && !options?.cancelWait) {
      const scopeKey = `${this.connEpoch}\u0000${this.opts.frameAuth?.(this.ws)?.peerChallenge ? 'signed' : 'plain'}`;
      const coalesced = this.listingReadCoalescer.run(
        scopeKey,
        dst,
        payload,
        priority,
        effectiveTimeoutMs,
        options,
        (flightPriority, flightSlotBudgetMs, exec) => this.invokeScheduler.run(
          dst,
          flightPriority,
          flightSlotBudgetMs,
          exec,
          { channel: payload.channel, request: createRequestId(), source: options?.diagnosticSource ?? 'client' },
        ),
        (ctx) => executeWire(ctx.payload, ctx.timeoutMs, {
          checkBeforeSend: () => {},
          checkBeforeRetry: () => ctx.recheckBeforeRetry(),
          checkCatalogHandoff: priority === 'background' && !ctx.canRerouteBeforeWrite
            && (ctx.payload.channel === 'maker:provider:list' || ctx.payload.channel === 'maker:get-capabilities')
            ? () => ctx.recheckBeforeRetry({ preSendOnly: true }) : undefined,
          canRerouteBeforeWrite: ctx.canRerouteBeforeWrite,
          setUnderlyingControls: (controls) => ctx.setUnderlyingControls(controls),
        }),
      );
      if (coalesced) {
        return coalesced
          .catch(logAdmissionError)
          .finally(() => this.maybeFinishSupersededInboundPeerRetirement(dst));
      }
    }
    const directGuards = () => {
      if (packageBlock && this.hasBackgroundTransferPressure(dst))
        throw new DeviceLinkError('BACKPRESSURE', 'view package block deferred for foreground traffic');
      options?.preSend?.();
      options?.beforeDispatch?.();
    };
    const send = (setUnderlyingControls?: (controls: ListingUnderlyingControls) => void) => executeWire(payload, timeoutMs, {
      setUnderlyingControls,
      checkBeforeSend: directGuards,
      ...(options?.preSendAsync ? { checkBeforeSendAsync: options.preSendAsync, checkBeforeRetryAsync: options.preSendAsync } : {}),
      checkBeforeRetry: directGuards,
      canRerouteBeforeWrite: options?.canRerouteBeforeWrite,
    });
    const signal = options?.cancelWait;
    const dispatch = !signal ? send : async () => {
      signal.throwIfAborted();
      let pending: ListingUnderlyingControls | undefined;
      const cancel = () => pending?.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await send((controls) => {
          pending = controls;
          if (signal.aborted) cancel();
        });
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    };
    return (bypassInvokeScheduling(payload) ? dispatch() : this.invokeScheduler.run(
      dst, priority,
      slotBudgetMs, dispatch, {
        channel: payload.channel,
        latestHistory: isLatestHistoryRead(payload),
        remoteAgentBulk: isRemoteAgentBulkInvoke(payload.channel, payload.args),
        request: createRequestId(),
        source: options?.diagnosticSource ?? 'client',
      },
      options?.cancelBeforeWrite ?? options?.cancelWhileQueued ?? signal,
      typeof payload.args?.[0] === 'string' ? payload.args[0] : undefined,
    ))
      .catch(logAdmissionError)
      .finally(() => {
        this.listingReadCoalescer.onInvokeSettled(dst, payload.channel, payload.args);
        this.maybeFinishSupersededInboundPeerRetirement(dst);
      });
  }

  sendInvokeResult(
    dst: string,
    requestId: string,
    payload: InvokeResultPayload,
    sendGuard?: OutboundSendGuard,
    allowClosedLegacyResponse?: boolean,
  ): void {
    if (this.isInboundReadInvokeRetired(dst, requestId)) {
      this.log.debug(
        `dropping retired read invoke-result before enqueue dst=${shortDeviceRef(dst)} request=${requestId.slice(0, 8)}`,
      );
      this.peerTransport.get(dst)?.unlinkedLegacyResponses.delete(requestId);
      return;
    }
    if (sendGuard && !sendGuard.isAuthorized()) {
      if (!sendGuard.revokedPayload) {
        this.peerTransport.get(dst)?.unlinkedLegacyResponses.delete(requestId);
        return;
      }
      payload = sendGuard.revokedPayload;
      sendGuard = { isAuthorized: () => true, handoffOnClose: true };
    }
    const encodeStarted = this.monotonicNow();
    const transfer = this.opts.transferCodec ? this.inboundInvokeTransfer.get(dst, requestId) : undefined;
    if (transfer) payload = encodeInvokeResultTransfer(transfer, payload, this.opts.transferCodec!, { src: dst, bases: this.invokeDeltaBases });
    const peer = this.peerTransport.get(dst);
    const encodeMs = Math.round(this.monotonicNow() - encodeStarted);
    if (encodeMs >= 250) this.stallDiagnostics.record('encode', { request: diagnosticRef(requestId), dst: diagnosticRef(dst), encodeMs });
    const env: Envelope = { v: PROTOCOL_VERSION, kind: 'invoke-result', id: requestId, dst, payload };
    if (peer?.reliable && peer.unlinkedLegacyResponses.get(requestId) === 'subscription') {
      this.sendBestEffortRoutedEnvelope(env, undefined, sendGuard);
      peer.unlinkedLegacyResponses.delete(requestId);
      return;
    }
    if (peer?.reliable && !this.isPeerSendReady(peer) && this.status === 'online') {
      try {
        this.sendPeerEnvelope(env, false, undefined, sendGuard);
      } catch (err) {
        if (!(err instanceof DeviceLinkError && err.code === 'BACKPRESSURE')) throw err;
        try {
          this.sendBestEffortRoutedEnvelope(env, undefined, sendGuard);
        } catch (directError) {
          if (directError instanceof DeviceLinkError && directError.code === 'PAYLOAD_TOO_LARGE') throw err;
          throw directError;
        }
        peer.unlinkedLegacyResponses.delete(requestId);
        return;
      }
      try {
        this.sendBestEffortRoutedEnvelope(env, undefined, sendGuard);
        peer.unlinkedLegacyResponses.delete(requestId);
      } catch (err) {
        if (!(err instanceof DeviceLinkError && err.code === 'PAYLOAD_TOO_LARGE')) {
          this.log.debug('unlinked result direct send failed; reliable copy retained', err);
        }
      }
      return;
    }
    const allowClosed = allowClosedLegacyResponse === true
      || peer?.unlinkedLegacyResponses.has(requestId) === true;
    this.sendPeerEnvelope(env, allowClosed, undefined, sendGuard);
    peer?.unlinkedLegacyResponses.delete(requestId);
  }

  retireInboundPendingFrames(dst: string): number {
    this.largeBodyDigests.dropPushes(dst, new DeviceLinkError('NOT_CONNECTED', 'inbound access ended'));
    const peer = this.peerTransport.get(dst);
    if (!peer) return 0;
    peer.acceptedInboundLinkOpen = null;
    if (peer.pending.size === 0) return 0;
    let retired = 0;
    for (const [seq, pending] of peer.pending) {
      if (
        (pending.envelope.kind !== 'invoke-result' && pending.envelope.kind !== 'push')
        || isTransportSkipPayload(pending.envelope.payload)
        || pending.sanitizedRevokedReply
      ) {
        continue;
      }
      if (pending.envelope.kind === 'invoke-result' && pending.sendGuard?.revokedPayload) {
        this.replacePendingInvokeResultPayload(peer, seq, pending, pending.sendGuard.revokedPayload);
        retired += 1;
        continue;
      }
      this.replacePendingWithSkip(peer, seq, pending);
      retired += 1;
    }
    if (retired > 0) {
      this.dropDiscardablePendingPrefix(dst, peer, false, 'after inbound authorization revocation');
    }
    return retired;
  }

  sendLinkAccept(dst: string, requestId: string, payload: LinkAcceptPayload): boolean {
    const accepted = this.peerTransport.get(dst);
    const previousAccept = accepted?.acceptedInboundLinkOpen;
    if (previousAccept?.requestId === requestId && this.getInboundSessionToken(dst)) {
      if (this.pendingInboundLinkOffers.get(dst)?.requestId === requestId) this.pendingInboundLinkOffers.delete(dst);
      this.sendBestEffortRoutedEnvelope(previousAccept.envelope);
      this.log.info(`device-link re-sent link-accept for a repeated link-open src=${shortDeviceRef(dst)} request=${requestId.slice(0, 8)}`);
      return true;
    }
    const offer = this.pendingInboundLinkOffers.get(dst);
    const matchingOffer = offer?.requestId === requestId ? offer : undefined;
    const peerSupportsReliable = (
      Array.isArray(matchingOffer?.capabilities)
      && matchingOffer.capabilities.includes(DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT)
    );
    const peerSupportsLinkConfirm = (
      peerSupportsReliable
      && matchingOffer!.capabilities!.includes(DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM)
    );
    const peer = this.getPeerTransport(dst);
    if (peerSupportsReliable) {
      this.retireExpiredInvokeResults(dst, peer, false);
      this.dropDiscardablePendingPrefix(dst, peer, false, 'before link re-establishment replay');
    }
    this.beginRecoveryTrace(dst, requestId);
    const linkGeneration = peer.linkGeneration + 1;
    const accept: Envelope = this.withDeviceSignature({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: requestId,
      dst,
      payload: {
        ...payload,
        ...(this.opts.transportAttestation ? { transportAttestation: this.opts.transportAttestation(dst, requestId) } : {}),
        ...(peerSupportsReliable
          ? {
              capabilities: this.mergeCapabilities(payload?.capabilities, [
                ...(this.opts.transportCapabilities?.() ?? []),
                DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
                ...(this.directNegotiator && this.opts.directRuntimeEnabled?.() !== false && (!isScopedPeer(dst)
                  || (isProviderSharePeer(dst) && matchingOffer?.capabilities?.includes(PROVIDER_SHARE_DIRECT_CAPABILITY)))
                  ? [DIRECT_LINK_CAPABILITY] : []),
                ...(this.directNegotiator && this.opts.directRuntimeEnabled?.() !== false && isProviderSharePeer(dst)
                  && matchingOffer?.capabilities?.includes(PROVIDER_SHARE_DIRECT_CAPABILITY)
                  ? [PROVIDER_SHARE_DIRECT_CAPABILITY] : []),
                ...(peerSupportsLinkConfirm
                  ? [DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM]
                  : []),
                ...(!isScopedPeer(dst) ? this.transportEncodingCapabilities() : []),
              ]),
              transportStreamId: peer.streamId,
              transportBaseSeq: this.getTransportBaseSeq(peer),
            }
          : {}),
      },
    });
    const linkAcceptId = this.sendRoutedEnvelope(accept, linkGeneration);
    this.markPeerRouteOnline(dst, linkGeneration);
    this.logRecoveryStage(dst, 'link-accept-sent');
    if (!peerSupportsLinkConfirm && linkAcceptId) {
      this.settleOutboundRouteAttemptsForId(dst, linkAcceptId);
    }
    if (matchingOffer) {
      this.pendingInboundLinkOffers.delete(dst);
      if (this.recoveryPresence.get(dst) === false) this.updateRecoveryPresence(dst, true);
      this.setPeerCapabilities(
        dst,
        matchingOffer.capabilities,
        matchingOffer.transportStreamId,
        matchingOffer.transportBaseSeq,
      );
      if (peerSupportsReliable) this.issueProviderShareDirectLease(dst);
    } else {
      peer.explicitlyClosed = false;
      this.setPeerPushDeflate(dst, peer, []);
    }
    this.supersededInboundPeers.delete(dst);
    peer.linkAcceptedInbound = true;
    peer.inboundSessionToken = Symbol();
    peer.detachedInboundSession = undefined;
    peer.inboundSessionRelayEpoch = this.connEpoch;
    peer.inboundSessionDirectPath = undefined;
    peer.duplicateOpenRepair = null;
    peer.acceptedInboundLinkOpen = { requestId, envelope: accept };
    if (peerSupportsReliable) {
      const resume = this.planReliableSendResume(peer);
      this.commitReliableReceiveReady(dst, peer);
      if (peerSupportsLinkConfirm) {
        this.beginReliableLinkConfirmation(dst, peer, requestId, resume);
      } else {
        this.commitReliableSendResume(dst, peer, resume);
      }
    }
    return false;
  }

  sendPush(
    dst: string,
    channel: string,
    payload: unknown,
    ownerStamp?: import('./protocol.js').PushOwnerStamp,
    sendGuard?: OutboundSendGuard,
    allowClosedLegacyResponse = false,
  ): void {
    const turn = isScopedPeer(dst) ? undefined : this.largeBodyDigests.enterPush(dst);
    if (!turn) { this.sendPushNow(dst, channel, payload, ownerStamp, sendGuard, allowClosedLegacyResponse); return; }
    void turn.then(({ leave }) => {
      try { this.sendPushNow(dst, channel, payload, ownerStamp, sendGuard, allowClosedLegacyResponse); } finally { leave(); }
    }).catch(error => this.log.debug(`waiting push not sent for ${shortDeviceRef(dst)}`, error));
  }

  private sendPushNow(
    dst: string,
    channel: string,
    payload: unknown,
    ownerStamp: import('./protocol.js').PushOwnerStamp | undefined,
    sendGuard: OutboundSendGuard | undefined,
    allowClosedLegacyResponse: boolean,
  ): void {
    if (sendGuard && !sendGuard.isAuthorized()) return;
    payload = encodeModelSpeedPayload(channel, payload);
    if (this.status !== 'online' && !this.hasOfflineDirectPath(dst)) return;
    let pushPayload: import('./protocol.js').PushPayload = {
      channel,
      payload,
      ...(ownerStamp ? { ownerStamp } : {}),
    };
    if (channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL) {
      this.sendBestEffortRoutedEnvelope({
        v: PROTOCOL_VERSION,
        kind: 'push',
        dst,
        payload: pushPayload,
      });
      return;
    }
    const codec = this.opts.transferCodec;
    const peer = this.peerTransport.get(dst);
    if (codec?.deflateRawBase64 && peer?.reliable && peer.pushDeflateDict !== undefined && !peer.explicitlyClosed
      && !isScopedPeer(dst)) {
      pushPayload = encodePushTransfer(pushPayload, codec, peer.pushDeflateDict);
    }
    const push: Envelope = { v: PROTOCOL_VERSION, kind: 'push', dst, payload: pushPayload };
    this.sendPeerEnvelope(
      pushCarriesDeviceSignature(channel) ? this.withDeviceSignature(push) : push,
      allowClosedLegacyResponse,
      undefined,
      sendGuard,
    );
  }

  hasBackgroundTransferPressure(dst: string): boolean {
    const direct = this.directPaths.get(dst);
    return Math.max(direct?.bufferedAmount ?? 0, this.ws?.bufferedAmount ?? 0) >= 64 * 1024 ||
      (this.peerTransport.get(dst)?.pendingBytes ?? 0) >= 64 * 1024 ||
      this.invokeScheduler.hasForegroundBacklog(dst);
  }

  hasPeerViewPackageSupport(dst: string): boolean {
    return this.isLinkReady(dst) && this.peerTransport.get(dst)?.supportsViewPackages === true;
  }

  hasPendingInvokeResult(dst: string, requestId: string): boolean {
    const peer = this.peerTransport.get(dst);
    if (!peer) return false;
    for (const { envelope } of peer.pending.values()) {
      if (envelope.kind === 'invoke-result' && envelope.id === requestId &&
          !isTransportSkipPayload(envelope.payload)) return true;
    }
    return false;
  }

  getReliableSendQueueDepth(dst: string): number {
    return this.peerTransport.get(dst)?.pending.size ?? 0;
  }

  hasOnlyUnwrittenInvokeSkips(dst: string): boolean {
    const peer = this.peerTransport.get(dst);
    if (!peer?.pending.size) return false;
    for (const pending of peer.pending.values()) {
      if (pending.sent || pending.writtenPreviously || pending.envelope.kind !== 'invoke'
        || !isTransportSkipPayload(pending.envelope.payload)) return false;
    }
    return true;
  }

  prepareCatalogHandoff(dst: string): ((resume: ResumeCatalogRead) => void) | undefined {
    const peer = this.peerTransport.get(dst);
    if (isScopedPeer(dst) || this.connectionFor(dst) !== this || !peer?.reliable || this.isPeerSendReady(peer)
      || peer.outboundExplicitlyClosed || this.invokeScheduler.hasQueued(dst) || !peer.pending.size) return;
    const reads = new Map<string, PendingRequest>();
    for (const entry of peer.pending.values()) {
      if (entry.sent || entry.writtenPreviously || entry.envelope.kind !== 'invoke') return;
      if (isTransportSkipPayload(entry.envelope.payload)) continue;
      const id = entry.envelope.id;
      if (!id) return;
      const request = this.pending.get(id);
      if (!request?.canHandoffCatalogRead || request.reliableDst !== dst || request.hasWritten()) return;
      reads.set(id, request);
    }
    if (!reads.size) return;
    for (const [id, request] of this.pending) {
      if (request.dst === dst && request.expectKind === 'invoke-result' && !reads.has(id)) return;
    }
    const epoch = this.connEpoch;
    const generation = peer.linkGeneration;
    return resume => {
      if (this.connEpoch !== epoch || this.peerTransport.get(dst) !== peer || peer.linkGeneration !== generation
        || peer.outboundExplicitlyClosed || this.isPeerSendReady(peer) || this.connectionFor(dst) !== this) return;
      for (const [id, request] of reads) {
        if (this.pending.get(id) !== request || request.hasWritten() || request.expireIfOverdue()) continue;
        this.rejectPendingPreSend(dst, id, request, new CatalogReadHandoff(resume));
      }
    };
  }

  hasReliableSendProgress(dst: string): boolean {
    if (this.status !== 'online' && !this.hasOfflineDirectPath(dst)) return true;
    const peer = this.peerTransport.get(dst);
    return !!peer && (peer.reliable || peer.explicitlyClosed);
  }

  onPeerSendProgress(cb: (peer: string) => void): () => void {
    this.peerSendProgressHandlers.add(cb);
    return () => {
      this.peerSendProgressHandlers.delete(cb);
    };
  }

  onPeerAckAdvanced(cb: (peer: string) => void): () => void {
    this.peerAckAdvancedHandlers.add(cb);
    return () => {
      this.peerAckAdvancedHandlers.delete(cb);
    };
  }

  private emitPeerAckAdvanced(peer: string): void {
    for (const cb of this.peerAckAdvancedHandlers) {
      try {
        cb(peer);
      } catch (err) {
        this.log.error('device-link peer ack handler threw', err);
      }
    }
  }

  private emitPeerSendProgress(peer: string): void {
    for (const cb of this.peerSendProgressHandlers) {
      try {
        cb(peer);
      } catch (err) {
        this.log.error('device-link peer send progress handler threw', err);
      }
    }
  }

  private invokeMetricChannel(payload: InvokePayload): string {
    return this.opts.invokeMetrics?.label?.(payload.channel, payload.args) ?? payload.channel;
  }

  private reportInvokeMetric(payload: InvokePayload, result?: InvokeResultPayload, knownBytes?: number): void {
    try {
      if (!this.opts.invokeMetrics?.enabled()) return;
      const channel = this.invokeMetricChannel(payload);
      const payloadBytes = result === undefined
        ? 0
        : knownBytes ?? (
          result.ok && result.result === null && typeof result.transfer?.gzipBase64 === 'string'
            ? byteLength(JSON.stringify({ ...result, transfer: { ...result.transfer, gzipBase64: '' } }))
              + result.transfer.gzipBase64.length
            : byteLength(JSON.stringify(result))
        );
      this.opts.invokeMetrics.record(result === undefined ? { channel, phase: 'sent' } : {
        channel, phase: 'result', payloadBytes,
        notModified: result.ok && result.transfer?.notModified === true,
        gzip: result.ok && typeof result.transfer?.gzipBase64 === 'string',
        delta: result.ok && result.transfer?.delta !== undefined,
      });
    } catch { }
  }

  private reportInvokeDecode(payload: InvokePayload, timing: { inflateMs: number; parseMs: number }): void {
    try {
      if (!this.opts.invokeMetrics?.enabled()) return;
      this.opts.invokeMetrics.record({ channel: this.invokeMetricChannel(payload), phase: 'decoded', ...timing });
    } catch { }
  }

  private withDeviceSignature<T extends Omit<Envelope, 'id'> & { id?: string }>(env: T, bodyDigest?: string): T {
    return isScopedPeer(env.dst) ? env : withDeviceSignature(this.opts.deviceSigner?.(), env, createRequestId, bodyDigest,
      at => this.deviceSignatureOrders.next(env.dst, at));
  }

  private answerDeviceSignatureRequest(env: Envelope): boolean {
    const nonce = env.src && !isScopedPeer(env.src) ? deviceSignatureRequestNonce(env) : null;
    if (!nonce) return false;
    if (!this.deviceSignatureAnswers.allow(env.src!, this.monotonicNow())) return true;
    this.deviceSignatureOrders.continueAfter(env.src!, env);
    const answer = this.withDeviceSignature(deviceSignatureResponse(env.src!, nonce));
    if (!carriesDeviceSignature(answer.payload)) return true;
    this.sendDeviceSignatureMessage(answer);
    return true;
  }

  private sendDeviceSignatureMessage(env: Envelope): void {
    try {
      if (this.status !== 'online' && env.dst && this.hasOfflineDirectPath(env.dst)) this.sendPeerEnvelope(env, true);
      else this.sendBestEffortRoutedEnvelope(env);
    } catch (error) { this.log.debug(`device signature message not sent for ${shortDeviceRef(env.dst)}`, error); }
  }

  private noteInboundRequest(env: Envelope): void {
    if (env.kind !== 'invoke' || !env.src || isScopedPeer(env.src) || !this.opts.deviceSigner?.()) return;
    this.deviceSignatureCoverage.note(env.src, carriesDeviceSignature(env.payload));
  }

  private request(
    unsigned: Omit<Envelope, 'id'> & { id?: string },
    expectKind: 'invoke-result' | 'link-accept',
    timeoutMs?: number,
    allowPeerResetRetry = true,
    diagnostic?: { id: string; admissionMs: number; source: string; operation: string; onRequestTiming?: (timing: InvokeRequestTiming) => void },
    canRerouteBeforeWrite?: () => boolean,
    lifecycle?: {
      cancelBeforeWrite?: AbortSignal;
      beforeFirstWrite?: () => void;
      onFirstWrite?: () => void;
      onCreatedControls?: (controls: ListingUnderlyingControls) => void;
      canHandoffCatalogRead?: boolean;
      beforeDispatch?: () => void;
      preSend?: () => void;
      preSendAsync?: () => Promise<void>;
      allowClosedTargetTransport?: boolean;
      bodyDigest?: string;
    },
  ): Promise<Envelope> {
    if (unsigned.dst && this.remoteControlDisabled.has(unsigned.dst)) {
      return Promise.reject(new DeviceLinkError('REMOTE_DISABLED', 'remote control is disabled by the target'));
    }
    if (this.status !== 'online' && !(unsigned.kind === 'invoke' && unsigned.dst && this.hasOfflineDirectPath(unsigned.dst))) {
      return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'not connected to relay'));
    }
    const id = diagnostic?.id ?? unsigned.id ?? createRequestId();
    const env = this.withDeviceSignature({ ...unsigned, id }, lifecycle?.bodyDigest);
    const timeout = timeoutMs ?? this.effectiveRequestTimeoutMs(env.dst);
    const startedAt = Date.now();
    const startedMonotonicAt = this.monotonicNow();
    let firstWriteAt: number | undefined;
    const reliableTiming: ReliableRequestTiming | undefined = diagnostic?.onRequestTiming ? {} : undefined;
    const sendWaitMs = env.kind === 'invoke' ? Math.min(timeout, REQUEST_SEND_WAIT_MAX_MS) : timeout;
    let deadlineMonotonicAt = startedMonotonicAt + sendWaitMs;
    let deadlineWallAt = startedAt + sendWaitMs;
    const requestDescription = `${this.describeRequest(env, expectKind)} request=${id.slice(0, 8)}`;
    const invokePayload = env.kind === 'invoke' ? env.payload as InvokePayload | undefined : undefined;
    const slowRequestMs = SLOW_REQUEST_WARN_MS
      + (invokePayload ? invokeIntendedHoldMs(invokePayload.channel, invokePayload.args) : 0);

    const logFinished = (outcome: 'ok' | 'timeout' | 'error', err?: DeviceLinkError, frame?: Envelope,
      transportSnapshot?: Record<string, unknown>): void => {
      const finishedAt = this.monotonicNow();
      const elapsedMs = Math.max(0, Math.round(finishedAt - startedMonotonicAt));
      const wallElapsedMs = Math.max(0, Date.now() - startedAt);
      const replyBytes = frame ? this.receivedDiagnosticBytes.get(frame) : undefined;
      const firstWriteWaitMs = firstWriteAt === undefined ? null : Math.round(firstWriteAt - startedMonotonicAt);
      const afterFirstWriteMs = firstWriteAt === undefined ? null : Math.round(finishedAt - firstWriteAt);
      if (diagnostic?.onRequestTiming) {
        try {
          diagnostic.onRequestTiming({ outcome, admissionMs: diagnostic.admissionMs, elapsedMs, firstWriteWaitMs, afterFirstWriteMs,
            firstWriteToAckMs: firstWriteAt === undefined || reliableTiming?.acknowledgedAt === undefined
              ? null : Math.round(reliableTiming.acknowledgedAt - firstWriteAt),
            lastWritePath: reliableTiming?.lastWritePath ?? null, writes: reliableTiming?.writes ?? null });
        } catch (error) {
          this.stallDiagnostics.record('request', { outcome: 'timing-observer-failed',
            reason: error instanceof TypeError ? 'type-error' : error instanceof Error ? 'error' : 'non-error' });
        }
      }
      if (outcome === 'timeout' || elapsedMs >= slowRequestMs || (replyBytes ?? 0) >= 256 * 1024) {
        this.stallDiagnostics.record('request', { request: diagnosticRef(id), dst: diagnosticRef(env.dst),
          channel: diagnosticChannel((env.payload as InvokePayload)?.channel ?? env.kind),
          operation: diagnostic?.operation, source: diagnostic?.source, outcome, elapsedMs, wallElapsedMs,
          admissionMs: diagnostic?.admissionMs ?? 0,
          firstWriteWaitMs, afterFirstWriteMs,
          replyBytes: replyBytes ?? null, transport: transportSnapshot ?? (env.dst ? this.transportDiagnostic(env.dst) : undefined),
          admission: env.dst ? this.invokeScheduler.snapshot(env.dst) : undefined });
      }
      const stages = firstWriteAt === undefined ? ' firstWrite=none'
        : ` firstWriteWaitMs=${firstWriteWaitMs} afterFirstWriteMs=${afterFirstWriteMs}`;
      if (outcome === 'timeout') {
        this.log.warn(`device-link request timeout ${requestDescription} elapsed=${elapsedMs}ms${stages} wallElapsedMs=${wallElapsedMs}`);
        return;
      }
      if (outcome === 'error') {
        if (err?.code !== 'NOT_CONNECTED' || elapsedMs >= SLOW_REQUEST_WARN_MS) {
          this.log.debug(
            `device-link request failed ${requestDescription} code=${err?.code ?? 'UNKNOWN'} elapsed=${elapsedMs}ms${stages}`,
          );
        }
        return;
      }
      if (elapsedMs >= slowRequestMs) {
        this.log.debug(`device-link request slow ${requestDescription} elapsed=${elapsedMs}ms${stages}`);
      }
    };

    return new Promise<Envelope>((resolve, reject) => {
      let linkOpenRetryTimer: ReturnType<typeof setTimeout> | null = null;
      const clearLinkOpenRetry = () => {
        if (linkOpenRetryTimer) {
          clearTimeout(linkOpenRetryTimer);
          linkOpenRetryTimer = null;
        }
      };
      const cancelSignal = lifecycle?.cancelBeforeWrite;
      const rejectUnwritten = () => {
        if (firstWriteAt !== undefined || !this.pending.delete(id)) return;
        detachCancel();
        clearTimeout(timer);
        clearLinkOpenRetry();
        if (env.dst) {
          this.settleOutboundRouteAttemptsForId(env.dst, id);
          if (env.kind === 'invoke') this.dropReliablePendingForRequest(env.dst, id);
        }
        reject(new DOMException('The request was cancelled before its first write.', 'AbortError'));
      };
      const detachCancel = () => cancelSignal?.removeEventListener('abort', rejectUnwritten);
      const expire = (cancelled = false) => {
        if (!this.pending.delete(id)) return;
        detachCancel();
        const transportSnapshot = env.dst ? this.transportDiagnostic(env.dst) : undefined;
        clearTimeout(timer);
        clearLinkOpenRetry();
        if (env.dst) this.settleOutboundRouteAttemptsForId(env.dst, id);
        if (!cancelled && env.kind === 'invoke' && firstWriteAt === undefined) {
          this.stallDiagnostics.countRelayTraffic(backlogLabel(env), 'beforeWriteTimeouts');
        }
        let retired: { seq: number; gate: string } | undefined;
        if (env.dst && env.kind === 'invoke') {
          retired = this.dropReliablePendingForRequest(env.dst, id);
          if (firstWriteAt !== undefined && !isScopedPeer(env.dst) && invokePayload && isRetirableReadChannel(invokePayload.channel)) {
            this.retiredReadInvokes.note(env.dst, id);
          }
        }
        if (retired && transportSnapshot) transportSnapshot.retired = retired;
        if (cancelled) {
          this.log.debug(
            `device-link request cancelled ${requestDescription} elapsed=${Math.max(0, Math.round(this.monotonicNow() - startedMonotonicAt))}ms`,
          );
        } else {
          logFinished('timeout', undefined, undefined, transportSnapshot);
        }
        const BeforeWriteError = retired && !cancelled ? RetiredUnwrittenRequest : DeviceLinkError;
        const err = firstWriteAt === undefined
          ? new BeforeWriteError('BACKPRESSURE', `request expired before socket write within ${sendWaitMs}ms`)
          : new DeviceLinkError('INVOKE_TIMEOUT', `no ${expectKind} within ${timeout}ms after first socket write`);
        err.inFlight = firstWriteAt !== undefined;
        const heldByPeerMs = retired && !cancelled ? this.sendWindowHeldByPeerMs(env.dst!, retired) : 0;
        if (heldByPeerMs >= timeout) err.awaitingPeerAckMs = heldByPeerMs;
        reject(err);
      };
      let timer = setTimeout(() => expire(false), sendWaitMs);
      const scheduleLinkOpenRetry = (stepIndex: number): void => {
        if (env.kind !== 'link-open' || !env.dst) return;
        const targetOffsetMs = LINK_OPEN_RETRY_DELAYS_MS[stepIndex];
        if (targetOffsetMs === undefined || targetOffsetMs >= timeout - 1_000) return;
        const prevOffsetMs = stepIndex === 0 ? 0 : LINK_OPEN_RETRY_DELAYS_MS[stepIndex - 1]!;
        const delayMs = Math.max(1, targetOffsetMs - prevOffsetMs);
        clearLinkOpenRetry();
        linkOpenRetryTimer = setTimeout(() => {
          linkOpenRetryTimer = null;
          if (this.pending.get(id) !== pendingRequest) return;
          this.resendPendingLinkOpen(id, env.dst!, 'retry');
          if (this.pending.get(id) === pendingRequest) scheduleLinkOpenRetry(stepIndex + 1);
        }, delayMs);
      };

      const pendingRequest: PendingRequest = {
        reliableTiming,
        expireIfOverdue: () => {
          if (firstWriteAt === undefined && lifecycle?.beforeFirstWrite) {
            try { lifecycle.beforeFirstWrite(); } catch (error) {
              if (this.pending.delete(id)) {
                detachCancel();
                clearTimeout(timer);
                clearLinkOpenRetry();
                if (env.dst) {
                  this.settleOutboundRouteAttemptsForId(env.dst, id);
                  this.dropReliablePendingForRequest(env.dst, id);
                }
                reject(error);
              }
              return true;
            }
          }
          if (this.monotonicNow() < deadlineMonotonicAt
            && Date.now() < deadlineWallAt) return false;
          expire();
          return true;
        },
        writtenFrames: 0,
        noteFirstWrite: () => {
          pendingRequest.writtenFrames += 1;
          if (firstWriteAt !== undefined) return;
          firstWriteAt = this.monotonicNow();
          pendingRequest.firstWriteSocket = this.ws;
          if (pendingRequest.linkOpenRetry) pendingRequest.linkOpenRetry.lastSentAt = firstWriteAt;
          detachCancel();
          lifecycle?.onFirstWrite?.();
          if (env.kind === 'invoke') this.reportInvokeMetric(env.payload as InvokePayload);
          deadlineMonotonicAt = Math.min(firstWriteAt + timeout, startedMonotonicAt + sendWaitMs + timeout);
          deadlineWallAt = Math.min(Date.now() + timeout, startedAt + sendWaitMs + timeout);
          clearTimeout(timer);
          timer = setTimeout(() => expire(false), Math.max(0, Math.min(
            deadlineMonotonicAt - this.monotonicNow(), deadlineWallAt - Date.now(),
          )));
          pendingRequest.timer = timer;
          if (env.kind === 'link-open' && env.dst) scheduleLinkOpenRetry(0);
        },
        hasWritten: () => firstWriteAt !== undefined,
        resolve: (frame) => {
          detachCancel();
          clearTimeout(timer);
          clearLinkOpenRetry();
          logFinished('ok', undefined, frame);
          resolve(frame);
        },
        reject: (err) => {
          detachCancel();
          clearTimeout(timer);
          clearLinkOpenRetry();
          const failure = new DeviceLinkError(err.code, err.message);
          failure.inFlight = firstWriteAt !== undefined;
          logFinished('error', failure);
          reject(failure);
        },
        beforeDispatch: lifecycle?.beforeDispatch,
        preSend: lifecycle?.preSend,
        preSendAsync: lifecycle?.preSendAsync,
        canHandoffCatalogRead: lifecycle?.canHandoffCatalogRead,
        failWith: (err) => {
          clearTimeout(timer);
          clearLinkOpenRetry();
          if (err instanceof DeviceLinkError) {
            const failure = new DeviceLinkError(err.code, err.message);
            failure.inFlight = firstWriteAt !== undefined;
            logFinished('error', failure);
            reject(failure);
            return;
          }
          if (!(err instanceof CatalogReadHandoff)) logFinished('error');
          reject(err);
        },
        timer,
        expectKind,
        dst: env.dst,
        channel: invokePayload?.channel,
        linkGeneration: env.dst ? this.getPeerLinkGeneration(env.dst) : undefined,
      };
      const relaySigningSession = this.opts.frameAuth?.(this.ws)?.peerChallenge?.session;
      if (env.kind === 'link-open' && relaySigningSession) {
        pendingRequest.relayLinkRetry = { envelope: { ...env, id }, session: relaySigningSession };
      }
      if (env.kind === 'link-open') {
        pendingRequest.lostLinkOpen = { envelope: { ...env, id }, resent: false };
        pendingRequest.linkOpenRetry = {
          envelope: { ...env, id },
          resends: 0,
          firstWriteMonotonicAt: () => firstWriteAt,
          handoff: (open) => {
            const dst = env.dst;
            if (!dst || firstWriteAt === undefined || pendingRequest.expireIfOverdue()) return;
            const remaining = Math.floor(Math.min(deadlineMonotonicAt - this.monotonicNow(), deadlineWallAt - Date.now()));
            if (remaining <= 0 || this.pending.get(id) !== pendingRequest) return;
            this.pending.delete(id);
            this.recentOutboundLinkOpens.get(dst)?.delete(id);
            this.settleOutboundRouteAttemptsForId(dst, id);
            clearTimeout(timer);
            clearLinkOpenRetry();
            resolve(open(remaining).then(payload => ({ v: PROTOCOL_VERSION, kind: 'link-accept', id, src: dst, payload })));
          },
        };
      }
      const roundedReadTimeoutMs = Number.isFinite(timeout) ? Math.ceil(timeout) : Number.POSITIVE_INFINITY;
      if (
        env.kind === 'invoke'
        && env.dst
        && !isScopedPeer(env.dst)
        && invokePayload
        && isRetirableReadChannel(invokePayload.channel)
        && roundedReadTimeoutMs > 0
        && roundedReadTimeoutMs <= MAX_TRANSPORT_READ_DEADLINE_MS
      ) {
        pendingRequest.readDeadlineAfterWriteMs = roundedReadTimeoutMs;
        pendingRequest.firstWrittenMonotonicAt = () => firstWriteAt;
      }
      this.pending.set(id, pendingRequest);
      if (cancelSignal?.aborted) { rejectUnwritten(); return; }
      cancelSignal?.addEventListener('abort', rejectUnwritten, { once: true });
      if (
        env.kind === 'invoke'
        && env.dst
        && isProviderSharePeer(env.dst)
        && invokePayload
        && SHARE_LIGHTWEIGHT_INVOKE_CHANNELS.has(invokePayload.channel)
      ) {
        this.rememberOutboundLightweightShareInvoke(env.dst, id);
      }
      lifecycle?.onCreatedControls?.({
        cancel: () => {
          if (this.pending.get(id) === pendingRequest) expire(true);
        },
        isInFlight: () => firstWriteAt !== undefined,
      });
      if (this.pending.get(id) !== pendingRequest) return;
      if (
        allowPeerResetRetry
        && this.opts.peerResetReadRetry === true
        && env.dst
        && isPeerResetRetryableRead(env)
      ) {
        pendingRequest.retryAfterPeerReset = () => {
          if (this.pending.get(id) !== pendingRequest) return;
          this.pending.delete(id);
          detachCancel();
          clearTimeout(timer);
          this.settleOutboundRouteAttemptsForId(env.dst!, id);
          this.dropReliablePendingForRequest(env.dst!, id);
          if (firstWriteAt !== undefined && !isScopedPeer(env.dst!) && invokePayload && isRetirableReadChannel(invokePayload.channel)) {
            this.retiredReadInvokes.note(env.dst!, id);
          }
          this.log.info(
            `device-link request peer-reset fast-fail ${requestDescription}`
            + ` action=host-retry-once previousRequest=${id.slice(0, 8)}`,
          );
          const err = new DeviceLinkError(
            'PEER_RESET',
            `peer link reset before ${expectKind}; host may retry this read once`,
          );
          pendingRequest.reject(err);
        };
      }

      try {
        const outbound = { ...env, id };
        if (outbound.kind === 'link-open' && outbound.dst) this.beginRecoveryTrace(outbound.dst, id);
        if (outbound.kind === 'invoke' && outbound.dst) {
          const reliable = this.sendPeerEnvelope(
            outbound,
            lifecycle?.allowClosedTargetTransport === true,
            canRerouteBeforeWrite,
          );
          if (reliable) {
            const pending = this.pending.get(id);
            if (pending) {
              pending.reliableDst = outbound.dst;
              if (!pending.hasWritten() && canRerouteBeforeWrite?.()) throw new DeviceLinkUnsentInvokeError();
            }
          } else if (invokePayload?.channel === DL_SUBSCRIBE_CHANNEL && !isScopedPeer(outbound.dst)
            && this.peerTransport.get(outbound.dst)?.explicitlyClosed) {
            const request = invokePayload.args[0];
            if (isRecord(request) && Array.isArray(request.topics)
              && request.topics.length === 1 && request.topics[0] === 'sessions') {
              pendingRequest.unlinkedSessionsProbe = true;
            }
          }
        } else {
          this.sendRoutedEnvelope(outbound);
          if (outbound.kind === 'link-open' && outbound.dst) this.logRecoveryStage(outbound.dst, 'link-open-sent');
        }
      } catch (err) {
        this.pending.delete(id);
        detachCancel();
        clearTimeout(timer);
        clearLinkOpenRetry();
        if (err instanceof DeviceLinkUnsentInvokeError && env.dst && !pendingRequest.hasWritten()) {
          this.settleOutboundRouteAttemptsForId(env.dst, id);
          if (pendingRequest.reliableDst) this.dropReliablePendingForRequest(env.dst, id);
          reject(err);
          return;
        }
        const deviceLinkErr =
          err instanceof DeviceLinkError
            ? err
            : new DeviceLinkError('INTERNAL', err instanceof Error ? err.message : String(err));
        pendingRequest.reject(deviceLinkErr);
      }
    }).finally(() => {
      if (env.dst && expectKind === 'invoke-result') {
        this.maybeFinishSupersededInboundPeerRetirement(env.dst);
      }
    });
  }

  private describeRequest(env: Omit<Envelope, 'id'>, expectKind: 'invoke-result' | 'link-accept'): string {
    const dst = diagnosticRef(env.dst);
    const channel = env.kind === 'invoke' ? (env.payload as InvokePayload | undefined)?.channel : env.kind;
    const operation = env.kind === 'invoke' ? ` operation=${diagnosticOperation(env.payload as InvokePayload)}` : '';
    return `kind=${env.kind} channel=${channel ?? 'unknown'} dst=${dst} expect=${expectKind}${operation}`;
  }

  private failAllPending(err: DeviceLinkError): void {
    this.listingReadCoalescer.clear(err);
    this.invokeScheduler.clear(err);
    this.largeBodyDigests.abandonAll(err);
    for (const pending of this.pending.values()) {
      pending.reject(err);
    }
    this.pending.clear();
  }

  private failNonReliablePending(err: DeviceLinkError): void {
    this.invokeScheduler.clear(err, dst => this.hasOfflineDirectPath(dst));
    this.largeBodyDigests.abandonAll(err, dst => this.hasOfflineDirectPath(dst));
    for (const [id, pending] of this.pending) {
      if (pending.reliableDst && (pending.hasWritten() || this.hasOfflineDirectPath(pending.reliableDst))) continue;
      this.pending.delete(id);
      if (pending.reliableDst) this.dropReliablePendingForRequest(pending.reliableDst, id);
      pending.reject(err);
    }
  }

  private retryReadRequestsAfterPeerReset(dst: string, seq: number): void {
    const candidates = [...this.pending.values()].filter((pending) => (
      pending.dst === dst
      && pending.expectKind === 'invoke-result'
      && pending.retryAfterPeerReset
    ));
    if (candidates.length === 0) {
      this.log.debug(
        `device-link peer-reset no retryable read request dst=${shortDeviceRef(dst)} seq=${seq}`,
      );
      return;
    }
    for (const pending of candidates) {
      this.log.info(
        `device-link peer-reset fast-fail read request dst=${shortDeviceRef(dst)}`
        + ` seq=${seq} action=retry-once`,
      );
      pending.retryAfterPeerReset?.();
    }
  }

  private setPeerPushDeflate(dst: string, peer: PeerTransportState, accepted: readonly number[]): void {
    const retired: PendingReliableMessage[] = [];
    if (peer.acceptsPushDeflate) {
      for (const [seq, pending] of peer.pending) {
        if (pending.envelope.kind === 'push' && isEncodedPushPayload(pending.envelope.payload)
          && !accepted.includes(encodedPushDictionary(pending.envelope.payload))) {
          this.replacePendingWithSkip(peer, seq, pending);
          retired.push(pending);
        }
      }
    }
    const dict = accepted.length > 0 ? Math.max(...accepted) : undefined;
    peer.acceptsPushDeflate = dict !== undefined;
    peer.pushDeflateDict = dict;
    for (const pending of retired) this.sendSkipPlaceholderNow(dst, peer, pending);
  }

  private replacePendingWithSkip(peer: PeerTransportState, seq: number, pending: PendingReliableMessage): void {
    this.swapPayloadForSkip(peer, seq, pending);
    resetReliableSendRound(pending);
    pending.sent = false;
  }

  private replaceAnsweredInvokeWithSkip(peer: PeerTransportState, pending: PendingReliableMessage): void {
    if (pending.envelope.kind !== 'invoke' || !pending.envelope.id || !pending.writtenPreviously
      || this.pending.has(pending.envelope.id) || isTransportSkipPayload(pending.envelope.payload)) return;
    this.swapPayloadForSkip(peer, pending.seq, pending);
    pending.ackTimingUnusable = true;
  }

  private swapPayloadForSkip(peer: PeerTransportState, seq: number, pending: PendingReliableMessage): void {
    const skipEnvelope: Envelope = { ...pending.envelope, payload: makeTransportSkipPayload() };
    const prepared = prepareReliablePayload(skipEnvelope.payload);
    const skipBytes = this.measureReservedReliableBytes(skipEnvelope, peer.streamId, seq, undefined, prepared);
    peer.pendingBytes += skipBytes - pending.bytes;
    pending.envelope = skipEnvelope;
    pending.reliableTiming = undefined;
    pending.preparedPayload = prepared;
    pending.bytes = skipBytes;
    pending.sendGuard = undefined;
    pending.expiresAt = undefined;
    pending.verifyingPreSend = false;
  }

  private replacePendingInvokeResultPayload(
    peer: PeerTransportState,
    seq: number,
    pending: PendingReliableMessage,
    payload: InvokeResultPayload,
  ): void {
    const nextEnvelope: Envelope = { ...pending.envelope, payload };
    const prepared = prepareReliablePayload(nextEnvelope.payload);
    const nextBytes = this.measureReservedReliableBytes(nextEnvelope, peer.streamId, seq, undefined, prepared);
    peer.pendingBytes += nextBytes - pending.bytes;
    pending.envelope = nextEnvelope;
    pending.preparedPayload = prepared;
    pending.bytes = nextBytes;
    pending.sendGuard = undefined;
    pending.sanitizedRevokedReply = true;
    pending.expiresAt = undefined;
    resetReliableSendRound(pending);
    pending.sent = false;
  }

  scrubUnauthorizedPending(): void {
    for (const [dst, peer] of this.peerTransport) {
      for (const [seq, pending] of peer.pending) {
        if (!pending.sendGuard || pending.sendGuard.isAuthorized()) continue;
        if (pending.envelope.kind === 'invoke-result' && pending.sendGuard.revokedPayload) {
          this.replacePendingInvokeResultPayload(peer, seq, pending, pending.sendGuard.revokedPayload);
        } else {
          this.replacePendingWithSkip(peer, seq, pending);
        }
        this.sendSkipPlaceholderNow(dst, peer, pending);
      }
    }
    for (const [dst, queue] of this.relayChallenges) {
      for (const [key, entry] of [...queue.frames.entries()]) {
        if (!entry.sendGuard || entry.sendGuard.isAuthorized()) continue;
        if (entry.env.kind === 'invoke-result' && entry.sendGuard.revokedPayload) {
          const nextEnv: Envelope = { ...entry.env, payload: entry.sendGuard.revokedPayload };
          const nextBytes = byteLength(JSON.stringify(encodeScopedEnvelope(nextEnv, this.scopeSupport())));
          this.relayChallengeBytes += nextBytes - entry.bytes;
          queue.frames.set(key, {
            env: nextEnv,
            bytes: nextBytes,
            pending: entry.pending,
            enqueuedAt: entry.enqueuedAt,
            enqueuedMonotonicAt: entry.enqueuedMonotonicAt,
            sendGuard: { isAuthorized: () => true, handoffOnClose: true },
          });
        } else {
          queue.frames.delete(key);
          this.relayChallengeBytes -= entry.bytes;
          this.relayChallengeFrames--;
        }
      }
      if (queue.frames.size === 0) this.clearRelayChallenge(dst);
    }
    this.ws?.scrubUnauthorizedPending?.();
  }

  private dropReliablePendingForRequest(dst: string, requestId: string): { seq: number; gate: string } | undefined {
    const peer = this.peerTransport.get(dst);
    if (!peer) return;
    for (const [seq, pending] of peer.pending) {
      if (pending.envelope.id !== requestId) continue;
      const retired = pending.writtenPreviously || pending.sent || isTransportSkipPayload(pending.envelope.payload)
        ? undefined : { seq, gate: pending.lastBlockedBy ?? 'none' };
      this.replacePendingWithSkip(peer, seq, pending);
      this.sendSkipPlaceholderNow(dst, peer, pending);
      if (retired && !this.isPeerSendReady(peer)) this.emitPeerSendProgress(dst);
      return retired;
    }
  }

  private socketPathTo(dst: string): 'direct' | 'relay' | null {
    try {
      return this.ws?.pathTo?.(dst) ?? null;
    } catch {
      return null;
    }
  }

  private sendWindowHeldByPeerMs(dst: string, { seq, gate }: { seq: number; gate: string }): number {
    const peer = this.peerTransport.get(dst);
    if (!peer) return 0;
    const stillHeld = (gate === 'receive-window' && this.isOutsideReceiveWindow(peer, seq))
      || (gate === 'recovery-ack' && this.shouldHoldRecoverySend(peer, 1));
    return stillHeld ? this.getReliableAckWaitMs(dst) : 0;
  }

  getReliableAckWaitMs(dst: string): number {
    const peer = this.peerTransport.get(dst);
    if (!peer || this.status !== 'online' || !this.isPeerSendReady(peer)
      || this.hasActiveRelayReassembly(dst, 'lastProgressAt')) return 0;
    const head = peer.pending.values().next().value;
    if (!head?.sent || head.ackWaitSince === undefined) return 0;
    if (head.path === 'relay' && head.ackWaitSocketPath !== this.socketPathTo(dst)) return 0;
    const carrier = head.path === 'direct' ? this.usableDirectPath(dst) : this.ws;
    if ((carrier?.bufferedAmount ?? Infinity) > SOCKET_DATA_LOW_WATER_BYTES) return 0;
    return this.monotonicNow() - Math.max(head.ackWaitSince, peer.sendPhaseSince, peer.ackAdvancedAt ?? 0);
  }

  private sendSkipPlaceholderNow(
    dst: string,
    peer: PeerTransportState,
    pending: PendingReliableMessage,
  ): void {
    if (!peer.reliable || !this.isPeerSendReady(peer) || this.stopped
      || (this.status !== 'online' && !this.hasOfflineDirectPath(dst))) return;
    try {
      this.sendReliableFrames(peer, pending);
    } catch (err) {
      this.log.debug(`reliable transport skip placeholder send failed for ${shortDeviceRef(dst)}`, err);
    }
  }

  private async connect(reason: string): Promise<void> {
    const done = this.beginDisconnectObligation();
    try { await this.openConnection(reason); } finally { done(); }
  }

  private async openConnection(reason: string): Promise<void> {
    if (this.stopped) return;
    if (this.deferUntilServerRetry(reason)) return;
    this.clearNetworkProbe();
    this.resetLegacyInboundQueue();
    this.connectionStartedAt = this.monotonicNow();
    this.connectAttemptDeadlineWallAt = Date.now() + this.timing.getTokenTimeoutMs + this.effectiveHandshakeTimeoutMs();
    if (this.relayRestartRecovery === 'waiting') this.relayRestartRecovery = 'handshake';
    this.setStatus('connecting');
    const epoch = ++this.connEpoch;
    this.lastSocketErrorMessage = null;
    this.log.debug(`connecting (reason=${reason})`);

    const prev = this.ws;
    this.ws = null;
    if (prev) {
      this.log.info(
        `discarding live socket for reconnect (reason=${reason}, pending=${this.pending.size}, onlineForMs=${
          this.onlineSinceAt === null ? 'never-online' : Math.max(0, Date.now() - this.onlineSinceAt)
        })`,
      );
      this.onlineSinceAt = null;
      try {
        prev.close(1000, 'reconnecting');
      } catch {
        closeOrTerminate(prev);
      }
      this.failNonReliablePending(
        new DeviceLinkError('NOT_CONNECTED', `connection restarted (${reason})`),
      );
    }

    let token: string | null = null;
    try {
      token = await withTimeout(
        this.opts.getToken(),
        this.timing.getTokenTimeoutMs,
        'getToken timed out',
      );
    } catch (err) {
      this.log.warn('getToken failed', err);
    }
    if (this.stopped || epoch !== this.connEpoch) return;
    if (!token) {
      this.scheduleReconnect();
      return;
    }

    let ws: WsLike;
    const attempt = ++this.connectAttempt;
    this.unverifiedConnectAttempt = false;
    try {
      const scheme = typeof this.opts.authorizationScheme === 'function'
        ? this.opts.authorizationScheme()
        : this.opts.authorizationScheme;
      ws = await this.opts.createWebSocket(this.opts.getWsUrl(), {
        authorization: `${scheme ?? 'Bearer'} ${token}`,
      });
    } catch (err) {
      if (attempt === this.connectAttempt) this.unverifiedConnectAttempt = true;
      if (this.stopped || epoch !== this.connEpoch) {
        this.log.debug?.('stale createWebSocket rejection ignored', err);
        return;
      }
      if (err instanceof DeviceLinkRegistrationRemovedError) {
        this.markRegistrationRemoved();
        return;
      }
      if ((err as { quietBackoff?: unknown } | null | undefined)?.quietBackoff === true) {
        this.log.debug('createWebSocket deferred by local backoff', err);
      } else {
        this.log.warn('createWebSocket failed', err);
      }
      const wallNow = Date.now();
      const serverWaitMs = serverRetryWaitFromError(err, wallNow);
      this.serverRetryWallUntil = serverWaitMs > 0 ? wallNow + serverWaitMs : 0;
      this.serverRetryMonotonicUntil = serverWaitMs > 0 ? this.monotonicNow() + serverWaitMs : 0;
      this.scheduleReconnect();
      return;
    }
    const receipt = ws.executorClosed;
    if (receipt && typeof receipt.then === 'function') {
      const socketClosed = new Promise<void>(resolve => ws.on('close', () => resolve()));
      this.trackCloseReceipt(Promise.all([receipt, socketClosed]).then(() => {}));
    } else this.unverifiedDisconnect = true;
    if (this.stopped || epoch !== this.connEpoch) {
      try {
        ws.on('error', () => {});
        ws.close();
      } catch (err) {
        this.log.debug?.('closing orphan websocket failed', err);
      }
      return;
    }
    this.ws = ws;
    this.localSendPressure = false;
    this.localSendBudget.reset();
    this.relayBurstBudget.reset();
    this.armHandshakeTimeout(epoch);

    ws.setControllerRedialHandler?.(id => {
      const peer = this.peerTransport.get(id);
      if (!peer) return;
      const generation = peer.linkGeneration;
      const allowed = () => epoch === this.connEpoch && ws === this.ws && !this.stopped && this.status === 'online'
        && this.peerTransport.get(id) === peer && peer.linkGeneration === generation && !isScopedPeer(id)
        && peer.linkOpenedOutbound && !peer.outboundExplicitlyClosed && !peer.linkAcceptedInbound && !peer.controllerOpen
        && !this.remoteControlDisabled.has(id) && this.isLinkReady(id)
        && this.peerTransportResetHandlers.size > 0 && this.getPeerPath(id) !== 'direct'
        && this.opts.transportAllowed?.() !== false && this.onlyInvokesPending(id, peer);
      if (!allowed()) return;
      return () => {
        if (!allowed()) return;
        this.holdUnconfirmedWrites(peer);
        peer.relayPeerWentOffline = true;
        this.notifyPeerTransportReset(id, 0, generation, 'peer-redial');
      };
    });

    ws.on('open', () => {
      if (epoch !== this.connEpoch) return;
      if (this.opts.transportAllowed?.() === false) {
        ws.close(1000, 'transport disabled by host policy');
        return;
      }
      this.armHandshakeTimeout(epoch);
      this.sendEnvelope({ v: PROTOCOL_VERSION, kind: 'hello', payload: this.opts.getHello() });
    });

    ws.on('message', (data) => {
      if (epoch !== this.connEpoch) return;
      try {
        this.handleMessage(data.toString());
      } catch (err) {
        this.log.error('device-link inbound frame failed', err);
      }
    });

    ws.on('close', (code, reason) => {
      if (epoch !== this.connEpoch) return;
      const reasonText = closeReasonToString(reason);
      this.handleDisconnect(code, reasonText);
    });

    ws.on('error', (err) => {
      if (epoch !== this.connEpoch) return;
      this.lastSocketErrorMessage = err.message;
      this.log.warn('relay connection error', err.message);
    });
  }

  private resetLinkStateForReconnect(allowOrdinaryDirectGrace = true): void {
    this.recoveryPresence.clear();
    this.presenceOnlineAt.clear();
    for (const peer of this.peerTransport.values()) this.clearStalledPeerRecovery(peer);
    this.peerOfflineGate.clear();
    this.clearPendingPresence();
    this.outboundRouteGenerationByPeer.clear();
    this.settledOutboundRouteGenerationByPeer.clear();
    this.providerShareSignalRouteIds.clear();
    for (const [deviceId, peer] of this.peerTransport) {
      if ((allowOrdinaryDirectGrace || isProviderSharePeer(deviceId))
        && this.retainDirectPathOnSignalingLoss(deviceId)) {
        if (peer.linkAcceptedInbound && peer.inboundSessionToken && !isScopedPeer(deviceId)) {
          peer.inboundSessionDirectPath = this.directPaths.get(deviceId);
        }
        continue;
      }
      peer.inboundSessionToken = undefined;
      peer.inboundSessionDirectPath = undefined;
      peer.detachedInboundSession = undefined;
      this.markPeerLinkDown(peer, 'relay-reconnect');
      peer.linkOpenedOutbound = false;
      peer.recoveryNeedsAck = true;
      peer.recoveryFramesSent = 0;
      if (peer.retryTimer) {
        clearInterval(peer.retryTimer);
        peer.retryTimer = null;
      }
    }
    this.pendingInboundLinkOffers.clear();
    this.resetLegacyInboundQueue();
  }

  private handleDisconnect(code?: number, reason?: string): void {
    const onlineForMs =
      this.onlineSinceAt === null ? null : Math.max(0, Date.now() - this.onlineSinceAt);
    this.log.info(
      `device-link disconnected (code=${code ?? 'n/a'}, reason=${reason || 'n/a'}, onlineForMs=${
        onlineForMs ?? 'never-online'
      })`,
    );
    this.trackShortLivedConnection(onlineForMs, code, reason);
    this.onlineSinceAt = null;
    this.clearTimers();
    this.ws = null;
    const kind = classifyConnectionIssue(code, reason, this.lastSocketErrorMessage);
    this.resetLinkStateForReconnect(kind !== 'auth-failed' && kind !== 'device-removed'
      && kind !== 'replaced' && kind !== 'version-mismatch');
    this.failNonReliablePending(new DeviceLinkError('NOT_CONNECTED', 'relay connection lost'));
    if (this.stopped) return;
    if (code === 4410) {
      this.markRegistrationRemoved();
      return;
    }
    if (code === DUPLICATE_CONNECTION_CLOSE_CODE) {
      this.log.warn(
        `relay replaced this device connection; keeping reconnect backoff warm${reason ? ` (${reason})` : ''}`,
      );
    }
    if (code === RELAY_TRY_AGAIN_LATER_CLOSE_CODE) {
      this.congestionCloseStreak++;
      this.log.warn(
        `relay signalled congestion (close=1013${reason ? `, ${reason}` : ''}); reconnect cool-down engaged (streak=${this.congestionCloseStreak})`,
      );
    }
    const serviceRestart = code === RELAY_RESTART_CLOSE_CODE && reason === RELAY_RESTART_CLOSE_REASON;
    if (serviceRestart) this.relayRestartRecovery = 'waiting';
    if (kind) {
      this.setConnectionIssue({
        kind,
        closeCode: code,
        detail: reason || this.lastSocketErrorMessage || undefined,
        at: Date.now(),
      });
    }
    if (code !== undefined && isReplacedByAnotherConnection(code, reason)) {
      this.noteReplacedClose(code, onlineForMs);
      if (this.stopped) return;
    }
    this.scheduleReconnect(serviceRestart);
  }

  private noteReplacedClose(closeCode: number, onlineForMs: number | null): void {
    const event: DeviceLinkReplacedEvent = { closeCode, onlineForMs, at: Date.now() };
    for (const cb of this.replacedHandlers) {
      try {
        cb(event);
      } catch (err) {
        this.log.error('replaced handler threw', err);
      }
    }
    if (!this.duplicateIdentityCooldown) return;
    if (onlineForMs !== null && onlineForMs >= this.timing.duplicateIdentityStreakResetMs) {
      this.replacedCloseStreak = 0;
    }
    this.replacedCloseStreak++;
    this.replacedReconnectFloorMs = computeDuplicateIdentityCooldownMs({
      streak: this.replacedCloseStreak,
      baseMs: this.timing.duplicateIdentityCooldownBaseMs,
      maxMs: this.timing.duplicateIdentityCooldownMaxMs,
    });
    this.log.warn(
      `another device uses this device identity; reconnect cool-down engaged (streak=${this.replacedCloseStreak}, floorMs=${this.replacedReconnectFloorMs})`,
    );
  }

  private armHandshakeTimeout(epoch: number): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    const timeoutMs = this.effectiveHandshakeTimeoutMs();
    this.connectAttemptDeadlineWallAt = Date.now() + timeoutMs;
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.stopped || epoch !== this.connEpoch || this.status === 'online') return;
      this.handshakeTimeoutStreak++;
      this.log.warn(
        `handshake not completed within ${timeoutMs}ms, forcing reconnect (streak=${this.handshakeTimeoutStreak})`,
      );
      const ws = this.ws;
      this.ws = null;
      this.connEpoch++;
      closeOrTerminate(ws);
      this.handleDisconnect(1006, 'handshake timeout');
    }, timeoutMs);
  }

  private effectiveHandshakeTimeoutMs(): number {
    return this.handshakeTimeoutStreak >= HANDSHAKE_TIMEOUT_WIDEN_AFTER
      ? this.timing.handshakeTimeoutMs * 2
      : this.timing.handshakeTimeoutMs;
  }

  private deferUntilServerRetry(reason: string): boolean {
    if (this.serverRetryWaitMs() <= 0) return false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.log.debug(`connect(${reason}) deferred until server retry deadline`);
    this.scheduleReconnect();
    return true;
  }

  private serverRetryWaitMs(): number {
    return Math.max(0, Math.min(
      this.serverRetryWallUntil - Date.now(),
      this.serverRetryMonotonicUntil - this.monotonicNow(),
    ));
  }

  private scheduleReconnect(serviceRestart = false): void {
    const replacedFloorMs = this.replacedReconnectFloorMs;
    this.replacedReconnectFloorMs = 0;
    if (this.stopped || this.reconnectTimer) return;
    if (this.systemSuspendHold) {
      this.setStatus('connecting');
      return;
    }
    const random = Math.random();
    const backoff = computeReconnectDelayMs({
      attempt: this.reconnectAttempt,
      congestionCloseStreak: this.congestionCloseStreak,
      reconnectBaseMs: this.timing.reconnectBaseMs,
      reconnectMaxMs: this.timing.reconnectMaxMs,
      congestionBackoffBaseMs: this.timing.congestionBackoffBaseMs,
      congestionBackoffMaxMs: this.timing.congestionBackoffMaxMs,
      random,
    });
    const paced = serviceRestart ? Math.max(backoff, Math.round(1_000 + random * 4_000)) : backoff;
    const cooled = replacedFloorMs > 0
      ? Math.max(paced, Math.round(replacedFloorMs * (0.7 + random * 0.3)))
      : paced;
    const serverWaitMs = this.serverRetryWaitMs();
    const delay = serverWaitMs > 0 ? Math.max(cooled, serverWaitMs + paced) : cooled;
    this.replacedCooldownUntil = replacedFloorMs > 0 ? Date.now() + delay : 0;
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect('backoff-reconnect');
    }, delay);
    this.log.debug(
      `scheduling device-link reconnect in ${delay}ms (attempt=${this.reconnectAttempt}, congestionStreak=${this.congestionCloseStreak}, serverWaitMs=${serverWaitMs})`,
    );
    this.setStatus('connecting');
  }

  private startHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.pongMisses = 0;
    const startedAt = this.monotonicNow();
    this.lastInboundAt = startedAt;
    let expectedNextTickAt = startedAt + this.timing.pingIntervalMs;
    let lastTickWallAt = Date.now();
    this.pingTimer = setInterval(() => {
      if (this.status !== 'online') return;
      const now = this.monotonicNow();
      const wallNow = Date.now();
      const intervalMs = this.timing.pingIntervalMs;
      const driftMs = Math.max(0, now - expectedNextTickAt);
      const wallDriftMs = Math.max(0, wallNow - lastTickWallAt - intervalMs);
      expectedNextTickAt = now + intervalMs;
      lastTickWallAt = wallNow;
      this.relayHeartbeat?.recordTimerDrift(driftMs, wallDriftMs, intervalMs);
      if (now - this.lastInboundAt <= intervalMs) {
        this.pongMisses = 0;
      }
      this.pongMisses++;
      const effectiveMissLimit = this.effectivePongMissLimit();
      const idleBudgetMs = intervalMs * (effectiveMissLimit + 1);
      if (this.pongMisses > effectiveMissLimit && now - this.lastInboundAt >= idleBudgetMs) {
        this.log.warn(
          `heartbeat lost, forcing reconnect (misses=${this.pongMisses}, limit=${effectiveMissLimit}, idleForMs=${now - this.lastInboundAt})`,
        );
        this.dropRelayConnection('heartbeat lost');
        return;
      }
      try {
        this.sendHeartbeatPing(now);
      } catch {
      }
    }, this.timing.pingIntervalMs);
  }

  private sendHeartbeatPing(sentAt: number): void {
    const measurement = this.relayHeartbeat;
    measurement?.sentPing(sentAt);
    let written = false;
    try {
      written = this.sendEnvelope({ v: PROTOCOL_VERSION, kind: 'ping' });
    } finally {
      if (!written) measurement?.cancelPing(sentAt);
    }
    this.updateSlowPongWatchdog();
  }

  private hasActiveRelayReassembly(dst?: string, progress: 'lastRelayProgressAt' | 'lastProgressAt' = 'lastRelayProgressAt'): boolean {
    const cutoff = this.monotonicNow() - 2 * this.timing.pingIntervalMs;
    const peers = dst === undefined ? this.peerTransport.values() : [this.peerTransport.get(dst)];
    for (const peer of peers) {
      if (!peer) continue;
      for (const stream of peer.receive.values()) {
        for (const assembly of stream.assemblies.values()) {
          const progressedAt = assembly[progress];
          if (progressedAt !== undefined && progressedAt > cutoff) return true;
        }
      }
    }
    return false;
  }

  private effectivePongMissLimit(): number {
    const base = this.timing.pongMissLimit;
    const weakNetCap = typeof this.timing.weakNetPongMissLimit === 'number'
      && Number.isFinite(this.timing.weakNetPongMissLimit)
      ? Math.max(base, Math.floor(this.timing.weakNetPongMissLimit))
      : base + HEARTBEAT_ADAPTIVE_MAX_EXTRA_MISSES;
    const maxExtra = weakNetCap - base;
    if (maxExtra <= 0) return base;
    const rttMs = this.getRelayRttMs();
    const streaming = this.hasActiveRelayReassembly();
    if (rttMs !== null && rttMs > HEARTBEAT_SEVERE_RTT_THRESHOLD_MS) {
      return base + maxExtra;
    }
    if (rttMs !== null && rttMs > HEARTBEAT_HIGH_RTT_THRESHOLD_MS) {
      return streaming ? base + maxExtra : base + Math.max(1, maxExtra - 1);
    }
    if (streaming) {
      return base + Math.min(maxExtra, 1);
    }
    return base;
  }

  private effectivePongTimeoutMs(): number | undefined {
    const base = this.timing.pongTimeoutMs;
    if (!base || !Number.isFinite(base) || base < 0) return undefined;
    const socketRttMs = this.getRelayRttMs();
    const streaming = this.hasActiveRelayReassembly();
    let multiplier = 1;
    if (socketRttMs !== null && socketRttMs > HEARTBEAT_SEVERE_RTT_THRESHOLD_MS) {
      multiplier = 2;
    } else if ((socketRttMs !== null && socketRttMs > HEARTBEAT_HIGH_RTT_THRESHOLD_MS) || streaming) {
      multiplier = 1.5;
    }
    if (streaming && socketRttMs !== null && socketRttMs > HEARTBEAT_HIGH_RTT_THRESHOLD_MS) {
      multiplier = 2;
    }
    return Math.round(base * multiplier);
  }

  private effectiveRequestTimeoutMs(dst: string | undefined): number {
    const base = this.timing.requestTimeoutMs;
    const weakNet = this.timing.weakNetRequestTimeoutMs;
    if (typeof weakNet !== 'number' || !Number.isFinite(weakNet) || weakNet <= base) return base;
    const peer = dst ? this.peerTransport.get(dst) : undefined;
    if (dst && peer?.lastInboundPath === 'direct' && this.usableDirectPath(dst)) return base;
    const rttMs = Math.max(this.getRelayRttMs() ?? 0, peer?.rtt.srttMs ?? 0);
    if (rttMs > HEARTBEAT_HIGH_RTT_THRESHOLD_MS || (dst !== undefined && this.hasActiveRelayReassembly(dst))) {
      return weakNet;
    }
    return base;
  }

  private updateSlowPongWatchdog(now = this.monotonicNow(), answeredPingAt?: number): void {
    const timeout = this.effectivePongTimeoutMs();
    const heartbeat = this.relayHeartbeat;
    if (!timeout || !Number.isFinite(timeout) || timeout < 0
      || !heartbeat || !this.ws || this.systemSuspendHold) return;

    const oldest = heartbeat.oldestPendingPingAt;
    const slowSince = answeredPingAt ?? oldest;
    if (slowSince !== undefined && now - slowSince >= timeout) {
      this.lastSlowPongAt = now;
    } else if (now - this.lastSlowPongAt >= SLOW_PONG_STABLE_MS) {
      this.slowPongReconnectStreak = 0;
    }

    const streak = this.slowPongReconnectStreak;
    const onlineMinimum = streak === 0 ? 0 : Math.min(
      SLOW_PONG_RECONNECT_BASE_ONLINE_MS * 2 ** (streak - 1), SLOW_PONG_STABLE_MS,
    );
    if (oldest === undefined) {
      this.clearSlowPongWatchdog();
      return;
    }
    const grantedTimeout = this.slowPongBudget?.pingAt === oldest
      ? Math.max(timeout, this.slowPongBudget.timeoutMs)
      : timeout;
    this.slowPongBudget = { pingAt: oldest, timeoutMs: grantedTimeout };
    const deadline = Math.max(oldest + grantedTimeout, this.relayOnlineAt + onlineMinimum);
    if (deadline === this.slowPongDeadline && this.slowPongTimer !== null) return;
    if (this.slowPongTimer !== null) clearTimeout(this.slowPongTimer);
    this.slowPongDeadline = deadline;
    const epoch = this.connEpoch;
    this.slowPongTimer = setTimeout(() => {
      if (this.connEpoch !== epoch || this.relayHeartbeat !== heartbeat) return;
      this.slowPongTimer = null;
      const checkedAt = this.monotonicNow();
      const oldestNow = heartbeat.oldestPendingPingAt;
      const currentTimeout = Math.max(this.effectivePongTimeoutMs() ?? timeout,
        this.slowPongBudget?.pingAt === oldestNow ? this.slowPongBudget?.timeoutMs ?? 0 : 0);
      if (checkedAt < deadline || oldestNow === undefined || checkedAt - oldestNow < currentTimeout) {
        this.updateSlowPongWatchdog(checkedAt);
        return;
      }
      this.slowPongReconnectStreak++;
      this.log.warn(
        `heartbeat slow, forcing reconnect (oldestWaitMs=${Math.round(checkedAt - oldestNow)}, recentRttMs=[${heartbeat.recentRelayRttMs.join(',')}], epoch=${epoch})`,
      );
      this.dropRelayConnection('heartbeat slow');
    }, Math.max(0, Math.ceil(deadline - now)));
  }

  private clearSlowPongWatchdog(): void {
    if (this.slowPongTimer !== null) clearTimeout(this.slowPongTimer);
    this.slowPongTimer = null;
    this.slowPongDeadline = undefined;
    this.slowPongBudget = undefined;
  }

  private clearTimers(): void {
    this.clearNetworkProbe();
    for (const peer of this.relayChallenges.keys()) this.clearRelayChallenge(peer);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconnectStableTimer) {
      clearTimeout(this.reconnectStableTimer);
      this.reconnectStableTimer = null;
    }
    if (this.congestionStableTimer) {
      clearTimeout(this.congestionStableTimer);
      this.congestionStableTimer = null;
    }
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.presenceRetryTimer) {
      clearTimeout(this.presenceRetryTimer);
      this.presenceRetryTimer = null;
    }
  }

  private flushPendingPresence(): void {
    if (!this.pendingPresence || this.status !== 'online') return;
    const patch = this.pendingPresence;
    try {
      this.sendEnvelope({ v: PROTOCOL_VERSION, kind: 'presence-set', payload: patch });
      if (this.pendingPresence === patch) this.pendingPresence = null;
      if (this.presenceBlockCode) {
        this.log.info(`presence-set resumed after code=${this.presenceBlockCode}`);
        this.presenceBlockCode = null;
      }
    } catch (err) {
      if (err instanceof TransportDisabledError || err instanceof PresenceOwnerChangedError) {
        this.clearPendingPresence();
        const code = err instanceof TransportDisabledError ? 'CHANNEL_NOT_ALLOWED' : 'AGENT_NET_OWNER_CHANGED';
        if (this.presenceBlockCode !== code) {
          this.presenceBlockCode = code;
          this.log.warn(`presence-set dropped code=${code}`);
        }
        return;
      }
      if (
        err instanceof DeviceLinkError
        && (err.code === 'BACKPRESSURE' || err.code === 'NOT_CONNECTED')
      ) {
        if (err.code === 'BACKPRESSURE') this.schedulePresenceRetry();
        else this.clearPendingPresence();
        return;
      }
      throw err;
    }
  }

  private schedulePresenceRetry(): void {
    if (this.presenceRetryTimer || !this.pendingPresence) return;
    this.presenceRetryTimer = setTimeout(() => {
      this.presenceRetryTimer = null;
      this.flushPendingPresence();
    }, this.timing.presenceRetryIntervalMs);
    (this.presenceRetryTimer as unknown as { unref?: () => void }).unref?.();
  }

  private clearPendingPresence(): void {
    this.pendingPresence = null;
    if (!this.presenceRetryTimer) return;
    clearTimeout(this.presenceRetryTimer);
    this.presenceRetryTimer = null;
  }

  private handleMessage(raw: string): void {
    if (this.opts.transportAllowed?.() === false) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      this.log.warn('dropping unparseable frame');
      return;
    }
    if (!isKnownInboundEnvelope(parsed)) {
      this.log.warn('dropping invalid device-link frame');
      return;
    }
    const frameAuth = this.opts.frameAuth?.(this.ws);
    if (typeof parsed.src === 'string' && ROUTED_KINDS.has(parsed.kind)) {
      if (frameAuth && !frameAuth.verify(parsed as unknown as Record<string, unknown>)) {
        this.noteRejectedSignature(parsed.src, parsed.kind);
        if (parsed.src.length > 0 && parsed.src.length <= 256 && frameAuth.peerChallenge
          && frameAuth.peerChallenge.state(parsed.src) !== 'ready') {
          try { this.probeRelayChallenge(parsed.src, this.ensureRelayChallenge(parsed.src, frameAuth, { standaloneProbe: true })); }
          catch { }
        }
        return;
      }
    }
    const env = decodeScopedEnvelope(parsed, this.scopeSupport());
    if (!env) { this.log.warn('dropping invalid device-link routing scope'); return; }
    if (this.opts.scopedPeersOnly && env.src && ROUTED_KINDS.has(env.kind) && !isScopedPeer(env.src)) {
      if (env.kind === 'link-open') {
        try {
          this.sendBestEffortRoutedEnvelope(this.withDeviceSignature({
            v: PROTOCOL_VERSION,
            kind: 'link-close',
            dst: env.src,
            payload: { reason: 'toggle-off' } satisfies LinkClosePayload,
          }));
        } catch (err) {
          this.log.debug('link-close for a same-account peer failed', err);
        }
      }
      return;
    }
    const validForHeartbeat = isValidInboundEnvelope(env);
    if (!validForHeartbeat && env.kind !== 'invoke' && env.kind !== 'link-close') {
      this.log.warn(`dropping invalid device-link frame kind=${env.kind}`);
      return;
    }
    if (validForHeartbeat) {
      this.lastInboundAt = this.monotonicNow();
      if (env.kind === 'pong' && this.relayHeartbeat) {
        const oldest = this.relayHeartbeat.oldestPendingPingAt;
        this.relayHeartbeat.receivedPong(this.lastInboundAt);
        this.updateSlowPongWatchdog(this.lastInboundAt, oldest);
      }
      if (env.src && ROUTED_KINDS.has(env.kind)) {
        this.lastPeerInboundAt = this.lastInboundAt;
        this.peerOfflineGate.markReachable(env.src);
        const sender = this.peerTransport.get(env.src);
        if (sender) sender.lastFrameReceivedAt = this.lastInboundAt;
      }
      if (this.networkProbeTimer) {
        clearTimeout(this.networkProbeTimer);
        this.networkProbeTimer = null;
        this.networkProbeNextAllowedAt = this.lastInboundAt + 3_000;
        this.log.debug(`network probe confirmed relay activity (elapsedMs=${Math.max(0, this.lastInboundAt - this.networkProbeStartedAt)})`);
      }
    }

    if (frameAuth?.peerChallenge && env.src && ROUTED_KINDS.has(env.kind)) {
      const handshake = relayAuthHandshake(env);
      if (handshake === 'request') {
        try {
          this.sendEnvelope({ v: PROTOCOL_VERSION, kind: 'push', id: env.id, dst: env.src,
            payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
        } catch { }
        this.recoverRelayLinkOpen(env.src, frameAuth);
        return;
      }
      if (handshake === 'response') {
        if (frameAuth.peerChallenge.state(env.src) === 'ready') this.flushRelayChallenge(env.src, frameAuth);
        return;
      }
    }

    const ack = parseTransportAck(env);
    if (ack) {
      if (env.src) {
        this.handleTransportAck(env.src, ack.streamId, ack.ackSeq, ack.linkRequestId, ack.streamPrefix, ack.delayed);
      }
      return;
    }

    const transport = this.ingestTransportEnvelope(env);
    if (transport.handled) {
      void transport.result?.catch((err) => {
        this.log.error('device-link reliable frame failed', err);
      });
      return;
    }

    if (env.kind === 'invoke-result') this.receivedDiagnosticBytes.set(env, byteLength(raw));
    if (isLegacyBusinessFrame(env.kind)) {
      this.enqueueLegacyEnvelope(env);
      return;
    }

    const result = this.dispatchEnvelope(env);
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch((err) => {
        this.log.error('device-link control frame failed', err);
      });
    }
  }

  private enqueueLegacyEnvelope(env: Envelope): void {
    const frameBytes = byteLength(JSON.stringify(env));
    if (
      this.legacyInboundFrames >= MAX_LEGACY_INBOUND_FRAMES
      || this.legacyInboundBytes + frameBytes > MAX_LEGACY_INBOUND_BYTES
    ) {
      this.log.warn(
        `dropping legacy device-link frame under backpressure kind=${env.kind} queued=${this.legacyInboundFrames}`,
      );
      return;
    }
    const epoch = this.connEpoch;
    const generation = this.legacyInboundGeneration;
    const run = async (): Promise<void> => {
      if (
        this.stopped
        || epoch !== this.connEpoch
        || generation !== this.legacyInboundGeneration
      ) return;
      await this.dispatchEnvelope(env);
    };
    this.legacyInboundFrames++;
    this.legacyInboundBytes += frameBytes;
    if (this.legacyInboundChain) {
      this.trackLegacyInbound(this.legacyInboundChain.then(run, run), frameBytes, generation);
      return;
    }
    try {
      const result = this.dispatchEnvelope(env);
      if (isPromiseLike(result)) {
        this.trackLegacyInbound(
          Promise.resolve(result).then(() => undefined),
          frameBytes,
          generation,
        );
      } else if (generation === this.legacyInboundGeneration) {
        this.legacyInboundFrames--;
        this.legacyInboundBytes -= frameBytes;
      }
    } catch (err) {
      if (generation === this.legacyInboundGeneration) {
        this.legacyInboundFrames--;
        this.legacyInboundBytes -= frameBytes;
      }
      this.log.error('device-link legacy frame failed', err);
    }
  }

  private trackLegacyInbound(
    task: Promise<void>,
    frameBytes: number,
    generation: number,
  ): void {
    const tracked = task
      .catch((err) => {
        this.log.error('device-link legacy frame failed', err);
      })
      .finally(() => {
        if (generation !== this.legacyInboundGeneration) return;
        this.legacyInboundFrames--;
        this.legacyInboundBytes -= frameBytes;
        if (this.legacyInboundChain === tracked) this.legacyInboundChain = null;
      });
    this.legacyInboundChain = tracked;
  }

  private resetLegacyInboundQueue(): void {
    this.legacyInboundGeneration++;
    this.legacyInboundChain = null;
    this.legacyInboundFrames = 0;
    this.legacyInboundBytes = 0;
  }

  private dispatchEnvelope(env: Envelope, reliable = false): boolean | Promise<boolean> {
    if (this.opts.transportAllowed?.() === false) return false;
    if (this.answerDeviceSignatureRequest(env)) return true;
    this.noteInboundRequest(env);
    if ((env.kind === 'link-open' || env.kind === 'link-accept') && env.src && env.id && this.opts.verifyTransportAttestation) {
      const pending = env.kind === 'link-accept' ? this.pending.get(env.id) : undefined;
      const matchesPendingAccept = pending?.expectKind === 'link-accept' && pending.dst === env.src;
      const matchesRecentAccept = env.kind === 'link-accept' && this.isRecentOutboundLinkOpen(env.src, env.id);
      if (env.kind === 'link-accept' && !matchesPendingAccept && !matchesRecentAccept) return true;
      const proof = (env.payload as { transportAttestation?: unknown } | null)?.transportAttestation;
      const logKey = `${env.src}\u0000${env.kind}`;
      if (!this.opts.verifyTransportAttestation(env.src, env.id, proof)) {
        const hasProof = proof !== undefined && proof !== null;
        const enabled = (proof as { enabled?: unknown } | null)?.enabled;
        const proofEnabled = typeof enabled === 'boolean' ? enabled : null;
        const now = this.monotonicNow();
        const prev = this.transportAttestationLogState.get(logKey);
        if (!prev || now - prev.lastLoggedAt >= TRANSPORT_ATTESTATION_LOG_THROTTLE_MS) {
          const suppressed = prev?.suppressed ?? 0;
          if (this.transportAttestationLogState.size >= 256 && !prev) {
            const oldest = this.transportAttestationLogState.keys().next().value;
            if (oldest !== undefined) this.transportAttestationLogState.delete(oldest);
          }
          this.transportAttestationLogState.set(logKey, { lastLoggedAt: now, suppressed: 0 });
          this.log.warn(
            `device-link transport attestation rejected kind=${env.kind} peer=${shortDeviceRef(env.src)}`
            + ` request=${env.id.slice(0, 8)} hasProof=${hasProof}`
            + ` proofEnabled=${proofEnabled === null ? 'none' : String(proofEnabled)}`
            + (suppressed > 0 ? ` suppressed=${suppressed}` : ''),
          );
        } else {
          prev.suppressed += 1;
        }
        const event: DeviceLinkTransportAttestationRejected = {
          deviceId: env.src,
          kind: env.kind,
          requestId: env.id,
          hasProof,
          proofEnabled,
        };
        for (const cb of this.transportAttestationRejectedHandlers) {
          try { cb(event); } catch (error) { this.log.error('transport attestation rejected handler threw', error); }
        }
        if (matchesPendingAccept && pending) {
          this.pending.delete(env.id); pending.reject(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Untrusted transport mode'));
        }
        return true;
      }
      this.transportAttestationLogState.delete(logKey);
    }
    if (env.src && isBusinessTraffic(env)) {
      const peer = this.peerTransport.get(env.src);
      if (peer) peer.lastBusinessReceivedAt = this.monotonicNow();
    }
    if ((env.kind === 'link-open' || env.kind === 'link-accept') && env.src && env.dst) {
      const remote = parseProviderSharePeer(env.src);
      const local = parseProviderSharePeer(env.dst);
      if (remote && local && remote.shareId === local.shareId && remote.role !== local.role
        && local.deviceId === this.selfDeviceId) this.providerShareLocalAddresses.set(env.src, env.dst);
    }
    switch (env.kind) {
      case 'hello-ack': {
        const ack = env.payload as HelloAckPayload;
        if (
          typeof ack?.serverProtocolVersion === 'number' &&
          ack.serverProtocolVersion !== PROTOCOL_VERSION
        ) {
          this.log.error(
            `device-link protocol mismatch: server v${ack.serverProtocolVersion}, client v${PROTOCOL_VERSION}; staying offline`,
          );
          this.setConnectionIssue({
            kind: 'version-mismatch',
            detail: `server v${ack.serverProtocolVersion}, client v${PROTOCOL_VERSION}`,
            at: Date.now(),
          });
          this.ws?.close(4400, 'protocol version mismatch');
          return true;
        }
        if (this.connectionIssue?.kind !== 'unstable') this.setConnectionIssue(null);
        this.serverCapabilities = Array.isArray(ack?.capabilities)
          ? ack.capabilities.filter((c): c is string => typeof c === 'string')
          : [];
        if (typeof ack?.deviceId === 'string' && ack.deviceId) {
          this.selfDeviceId = ack.deviceId;
        }
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        this.handshakeTimeoutStreak = 0;
        const wasOnline = this.status === 'online';
        if (this.relayRestartRecovery === 'handshake') {
          this.relayRestartRecovery = this.monotonicNow() + RELAY_RESTART_PACING_MS;
        }
        this.setStatus('online');
        if (!wasOnline) this.onlineSinceAt = Date.now();
        this.armReconnectStableReset();
        this.armCongestionStableReset();
        this.startHeartbeat();
        if (wasOnline) {
          this.log.info(`duplicate hello-ack while already online (protocol=v${ack.serverProtocolVersion})`);
        } else {
          this.log.info(`device-link online (protocol=v${ack.serverProtocolVersion}, elapsedMs=${Math.max(0, this.monotonicNow() - this.connectionStartedAt)})`);
        }
        return true;
      }
      case 'pong':
        this.pongMisses = 0;
        return true;
      case 'presence-changed': {
        const snap = env.payload as PresenceSnapshot;
        if (!isScopedPeer(snap.deviceId)) this.deviceSignatureCoverage.describe(snap.deviceId, snap.platform, snap.appVersion);
        if (!isScopedPeer(snap.deviceId) && snap.online === true) {
          if (snap.remoteControlEnabled === false) this.remoteControlDisabled.add(snap.deviceId);
          else this.remoteControlDisabled.delete(snap.deviceId);
        }
        if (!isScopedPeer(snap.deviceId)) {
          if (snap.online === true) this.presenceOnlineAt.set(snap.deviceId, this.monotonicNow());
          else this.presenceOnlineAt.delete(snap.deviceId);
        }
        if (snap.online === false) {
          for (const pending of this.pending.values()) {
            if (pending.expectKind === 'link-accept' && pending.dst === snap.deviceId && pending.linkOpenRetry) {
              pending.linkOpenRetry.sawOffline = true;
            }
          }
          if (!this.retainDirectPathOnSignalingLoss(snap.deviceId, true)) {
            this.detachDirectPath(snap.deviceId, 'peer-offline');
            if (!isScopedPeer(snap.deviceId)) {
              this.peerOfflineGate.markOffline(snap.deviceId);
              const peer = this.peerTransport.get(snap.deviceId);
              if (peer?.reliable && !this.opts.reliablePeerTransport?.()) peer.relayPeerWentOffline = true;
            }
          }
        } else {
          const wasOffline = this.peerOfflineGate.isGated(snap.deviceId)
            || this.recoveryPresence.get(snap.deviceId) === false;
          this.resumeDirectSignaling(snap.deviceId);
          this.peerOfflineGate.markReachable(snap.deviceId);
          if (isScopedPeer(snap.deviceId) || snap.remoteControlEnabled !== false) {
            this.resendPendingLinkOpensOnPresence(snap.deviceId, wasOffline);
          }
        }
        if (!isScopedPeer(snap.deviceId)) {
          this.updateRecoveryPresence(snap.deviceId, snap.online);
        }
        for (const cb of this.presenceHandlers) {
          try {
            cb(snap);
          } catch (err) {
            this.log.error('presence handler threw', err);
          }
        }
        return true;
      }
      case 'invoke-result':
      case 'link-accept': {
        const p = env.id ? this.pending.get(env.id) : undefined;
        if (p?.dst && env.src !== p.dst) return true;
        if (p && p.expectKind === env.kind) {
          if (env.kind === 'link-accept' && env.src) {
            const accepted = env.payload as LinkAcceptPayload | undefined;
            try { p.preSend?.(); } catch (error) {
              this.rejectPendingPreSend(env.src, env.id!, p, error);
              if (this.opts.shouldCloseRevokedLinkAccept?.(accepted)) this.notifyAbandonedLinkAccept(env.src);
              return true;
            }
            this.supersededInboundPeers.delete(env.src);
            this.setPeerCapabilities(
              env.src,
              accepted?.capabilities,
              accepted?.transportStreamId,
              accepted?.transportBaseSeq,
              'outbound-accept',
            );
            this.issueProviderShareDirectLease(env.src);
            const peer = this.getPeerTransport(env.src);
            const acceptedLinkGeneration = this.markPeerRouteOnline(env.src);
            this.logRecoveryStage(env.src, 'link-accept-received', ` baseSeq=${peer.remoteBaseSeq} acceptedRequest=${diagnosticRef(env.id)}`);
            this.discardOutboundRouteAttemptsBeforeGeneration(
              env.src,
              acceptedLinkGeneration,
            );
            peer.outboundExplicitlyClosed = false;
            peer.linkOpenedOutbound = true;
            if (peer.reliable) {
              if (env.src === p.dst && peer.remoteStreamId) {
                for (const cb of this.peerStreamAcceptedHandlers) {
                  try { cb(env.src, peer.remoteStreamId); }
                  catch (error) { this.log.error('peer stream accepted handler threw', error); }
                }
              }
              const resume = this.planReliableSendResume(peer);
              this.commitReliableReceiveReady(env.src, peer);
              this.commitReliableSendResume(env.src, peer, resume);
              if (resume.duplicateOpen) {
                this.markPendingOvertakenByReopen(peer, p.linkOpenRetry?.firstWriteMonotonicAt());
              }
              if (
                Array.isArray(accepted?.capabilities)
                && accepted.capabilities.includes(DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM)
                && env.id
              ) {
                this.sendReliableLinkConfirmation(env.src, env.id, peer);
              }
            }
          }
          if (p.dst && env.id) this.discardOutboundRouteAttemptsForId(p.dst, env.id);
          this.pending.delete(env.id!);
          if (env.kind === 'invoke-result' && env.src) {
            if (isProviderSharePeer(env.src) && this.isDirectActivityEnvelope(env, env.src, p.channel)) {
              this.directNegotiator?.activity(env.src);
            }
            this.logRecoveryStage(env.src, 'first-response-received');
          }
          p.resolve(env);
          return true;
        }
        if (!p && env.kind === 'link-accept' && env.src && env.id && this.isRecentOutboundLinkOpen(env.src, env.id)) {
          const accepted = env.payload as LinkAcceptPayload | undefined;
          const peer = this.peerTransport.get(env.src);
          if (
            peer
            && !peer.outboundExplicitlyClosed
            && peer.linkOpenedOutbound
            && peer.reliable
            && peer.receiveReady
            && peer.remoteStreamId
            && accepted?.transportStreamId === peer.remoteStreamId
            && Array.isArray(accepted.capabilities)
            && accepted.capabilities.includes(DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM)
            && !this.opts.shouldCloseRevokedLinkAccept?.(accepted)
          ) {
            const stream = this.getReceiveStream(peer, peer.remoteStreamId, peer.remoteBaseSeq);
            this.sendTransportAck(env.src, peer.remoteStreamId, stream.lastDeliveredSeq, env.id);
            return true;
          }
        }
        if (!p && env.kind === 'invoke-result') {
          this.log.debug(`device-link late invoke-result src=${shortDeviceRef(env.src)}`
            + ` request=${typeof env.id === 'string' ? env.id.slice(0, 8) : 'none'}`);
        }
        return this.emitFrame(env);
      }
      case 'relay-error': {
        const payload = env.payload as RelayErrorPayload;
        if ((payload?.code as string) === LINK_OPEN_LOST) {
          if (env.id && !env.src && payload.dst) this.resendLostLinkOpen(env.id, payload.dst);
          return true;
        }
        const unreachable = (payload?.code as string) === PEER_UNREACHABLE;
        if (unreachable && env.src) return true;
        const peerRouteLost = unreachable || payload.code === 'DEVICE_OFFLINE';
        if (env.id && env.providerShare !== undefined && payload.dst
          && this.providerShareSignalRouteIds.get(env.id)?.dst === payload.dst) {
          this.providerShareSignalRouteIds.delete(env.id);
          this.discardOutboundRouteAttemptsForId(payload.dst, env.id);
          return true;
        }
        const pending = env.id ? this.pending.get(env.id) : undefined;
        if (pending && ((payload.dst !== undefined && payload.dst !== pending.dst)
          || (isSharedTaskPeer(pending.dst) && env.sharedTask === undefined)
          || (isDeviceSharePeer(pending.dst) && env.deviceShare === undefined)
          || (isProviderSharePeer(pending.dst) && env.providerShare === undefined))) return true;
        const routeDeviceId = payload.dst ?? pending?.dst;
        const neverWritten = env.src ? undefined : (payload as { neverWritten?: Record<string, number> }).neverWritten;
        const rememberedGeneration = env.id
          ? this.consumeOutboundRouteGeneration(env.id, routeDeviceId)
          : undefined;
        const releasedOrSettledRouteError = !!env.id
          && rememberedGeneration === undefined
          && (pending?.reliableDst !== undefined || pending?.linkGeneration === undefined);
        const routeLinkGeneration = rememberedGeneration
          ?? (pending?.reliableDst ? undefined : pending?.linkGeneration)
          ?? (routeDeviceId ? this.getPeerLinkGeneration(routeDeviceId) : 0);
        const stalePeerRouteError = !!routeDeviceId
          && (
            releasedOrSettledRouteError
            || routeLinkGeneration < this.getPeerLinkGeneration(routeDeviceId)
          );
        const retainedDirectRoute = peerRouteLost && !!routeDeviceId
          && !isScopedPeer(routeDeviceId) && !stalePeerRouteError && this.retainDirectPathOnSignalingLoss(routeDeviceId, true);
        const terminalRouteFailure = payload.code === 'REMOTE_DISABLED'
          || (peerRouteLost && !retainedDirectRoute);
        if (peerRouteLost && routeDeviceId && !stalePeerRouteError && this.recoveryPresence.has(routeDeviceId)) {
          this.updateRecoveryPresence(routeDeviceId, false);
        }
        if (unreachable && routeDeviceId && !stalePeerRouteError) this.peerOfflineGate.markReachable(routeDeviceId);
        if (payload.code === 'DEVICE_OFFLINE' && routeDeviceId && !releasedOrSettledRouteError && !retainedDirectRoute) {
          this.notifyPeerRouteOffline(routeDeviceId, routeLinkGeneration);
        }
        if (pending?.reliableDst && terminalRouteFailure && stalePeerRouteError) {
          return true;
        }
        if (env.id && pending) {
          const p = pending;
          const notSent = p.expectKind === 'link-accept' ? isSharedTaskPeer(p.dst) : this.wasNeverWritten(env.id, p, neverWritten);
          const offlineUnconfirmed = payload.code === 'DEVICE_OFFLINE' && p.expectKind === 'invoke-result' && isSharedTaskPeer(p.dst)
            && !notSent && !(env.src === undefined && neverWritten === undefined && this.wasOnlyCopyReturned(p));
          this.pending.delete(env.id);
          if (routeDeviceId) this.discardOutboundRouteAttemptsForId(routeDeviceId, env.id);
          if (p.reliableDst) {
            if (terminalRouteFailure && !stalePeerRouteError) {
              this.markPeerLinkDown(this.getPeerTransport(p.reliableDst), 'route-failure');
              this.abandonReliablePending(
                p.reliableDst,
                `relay rejected reliable link (${payload.code})`,
                peerRouteLost && isSharedTaskPeer(p.reliableDst) ? {
                  error: unreachable ? new DeviceLinkError('NOT_CONNECTED', PEER_NOT_REACHED_UNSENT_MESSAGE)
                    : new DeviceLinkError(payload.code, payload.message),
                  neverWritten,
                } : undefined,
              );
            } else {
              this.dropReliablePendingForRequest(p.reliableDst, env.id);
            }
          }
          p.reject(unreachable
            ? new DeviceLinkError('NOT_CONNECTED', notSent ? PEER_NOT_REACHED_UNSENT_MESSAGE : PEER_NOT_REACHED_MESSAGE)
            : offlineUnconfirmed ? new DeviceLinkError('NOT_CONNECTED', PEER_OFFLINE_UNCONFIRMED_MESSAGE)
              : new DeviceLinkError(payload.code, payload.message));
          return true;
        }
        if (payload.dst && terminalRouteFailure && !stalePeerRouteError) {
          const peer = this.getPeerTransport(payload.dst);
          this.markPeerLinkDown(peer, 'route-failure');
          peer.linkOpenedOutbound = false;
          peer.recoveryNeedsAck = true;
          peer.recoveryFramesSent = 0;
          if (peer.retryTimer) {
            clearInterval(peer.retryTimer);
            peer.retryTimer = null;
          }
        } else if (
          env.id
          && payload.dst
          && (payload.code === 'BAD_REQUEST' || payload.code === 'PAYLOAD_TOO_LARGE')
        ) {
          this.dropReliablePendingForRequest(payload.dst, env.id);
        }
        if (payload.code === 'VERSION_MISMATCH') {
          this.setConnectionIssue({
            kind: 'version-mismatch',
            detail: payload.message,
            at: Date.now(),
          });
        }
        this.log.warn(
          `relay-error: [${payload.code}] ${payload.message}`
          + (payload.dst ? ` dst=${shortDeviceRef(payload.dst)}` : ''),
        );
        return unreachable ? true : this.emitFrame(env);
      }
      default:
        if (env.kind === 'link-open' && env.src) {
          const open = env.payload as LinkOpenPayload | undefined;
          if (env.id) {
            this.rememberInboundLinkOffer(env.src, {
              requestId: env.id,
              capabilities: open?.capabilities,
              transportStreamId: open?.transportStreamId,
              transportBaseSeq: open?.transportBaseSeq,
            });
          }
        } else if (env.kind === 'link-close' && env.src) {
          const close = env.payload as LinkClosePayload | undefined;
          if (close?.openId !== undefined) {
            this.endUnansweredLinkOpen(env.src, close.openId);
            return true;
          }
          if (close?.reason === 'transport-timeout') {
            const existing = this.peerTransport.get(env.src);
            if (existing?.outboundExplicitlyClosed) {
              this.log.debug(
                `ignoring late transport-timeout from ${shortDeviceRef(env.src)} after local outbound close`,
              );
              return true;
            }
            const peer = this.getPeerTransport(env.src);
            this.markPeerLinkDown(peer, 'peer-transport-timeout', isScopedPeer(env.src) ? 'full' : 'crossed-timeout');
            this.retryReadRequestsAfterPeerReset(env.src, 0);
            if (peer.retryTimer) {
              clearInterval(peer.retryTimer);
              peer.retryTimer = null;
            }
            return this.emitFrame(env);
          }
          this.pendingInboundLinkOffers.delete(env.src);
          const toggleOffDisabled = close?.reason === 'toggle-off' && !isScopedPeer(env.src);
          this.rejectPendingLinkOpen(
            env.src,
            close?.reason === 'revoked'
              ? 'ACCESS_REVOKED'
              : toggleOffDisabled
                ? 'REMOTE_DISABLED'
                : 'LINK_NOT_OPEN',
            close?.reason === 'revoked'
              ? 'access revoked by target device'
              : toggleOffDisabled
                ? 'remote control disabled on target device'
                : 'control link closed by peer',
          );
          const peer = this.getPeerTransport(env.src);
          peer.linkAcceptedInbound = false;
          this.markPeerLinkDown(peer, 'peer-close');
          this.clearStalledPeerRecovery(peer);
          peer.explicitlyClosed = true;
          peer.unlinkedLegacyResponses.clear();
          this.cancelTimeoutCloseNotify(env.src);
          this.supersededInboundPeers.delete(env.src);
          peer.linkOpenedOutbound = false;
          peer.reliable = false;
          peer.remoteStreamId = null;
          peer.remoteBaseSeq = 1;
          peer.receive.clear();
          this.abandonReliablePending(env.src, 'control link closed by peer');
          this.detachDirectPath(env.src, 'link-closed');
        } else if (
          env.kind === 'invoke'
          && env.src
          && env.id
          && isUnlinkedLegacyEnvelope(env)
        ) {
          const peer = this.getPeerTransport(env.src);
          const unlinkedSubscription = !reliable && !peer.linkAcceptedInbound && !isScopedPeer(env.src)
            && (env.payload as InvokePayload).channel === DL_SUBSCRIBE_CHANNEL;
          if (unlinkedSubscription || (peer.explicitlyClosed && !this.isPeerLinkReady(peer))) {
            this.rememberUnlinkedLegacyResponse(peer, env.id, unlinkedSubscription ? 'subscription' : 'other');
          }
        }
        return this.emitFrame(env);
    }
  }

  private ingestTransportEnvelope(
    env: Envelope,
    path: DeviceLinkPeerPath = 'relay',
  ): { handled: false } | { handled: true; result?: Promise<void> } {
    const parsed = parseTransportPayload(env.payload);
    if (!parsed || !env.src || !isReliableKind(env.kind)) return { handled: false };

    const peer = this.getPeerTransport(env.src);
    if (!peer.reliable || !peer.receiveReady) {
      if (!peer.reliable && peer.explicitlyClosed && path === 'relay' && !parsed.meta.segment
        && env.kind === 'invoke-result' && env.id) {
        const pending = this.pending.get(env.id);
        if (pending?.unlinkedSessionsProbe && pending.dst === env.src && pending.hasWritten()
          && pending.linkGeneration === peer.linkGeneration && !pending.expireIfOverdue()) {
          const payload = decodeLegacySessionsReply(parsed.data);
          if (payload) this.enqueueLegacyEnvelope({ ...env, payload });
          return { handled: true };
        }
      }
      this.log.debug(`dropping reliable payload before link is ready from ${shortDeviceRef(env.src)}`);
      this.notifyReliableFrameBeforeLink(env.src);
      return { handled: true };
    }
    if (peer.remoteStreamId && peer.remoteStreamId !== parsed.meta.streamId) {
      this.log.debug(
        `dropping stale reliable stream from ${shortDeviceRef(env.src)} expected=${peer.remoteStreamId.slice(0, 8)} got=${parsed.meta.streamId.slice(0, 8)}`,
      );
      return { handled: true };
    }
    if (!peer.remoteStreamId) peer.remoteStreamId = parsed.meta.streamId;
    peer.lastInboundPath = path;
    const { meta } = parsed;
    this.logRecoveryStage(env.src, 'first-reliable-receive', ` seq=${meta.seq} baseSeq=${meta.baseSeq ?? 1}`);
    const stream = this.getReceiveStream(
      peer,
      meta.streamId,
      Math.max(peer.remoteBaseSeq, meta.baseSeq ?? 1),
    );
    const describeRejectedFrame = (): string =>
      `src=${shortDeviceRef(env.src)} stream=${meta.streamId.slice(0, 8)} seq=${meta.seq}`
      + ` request=${typeof env.id === 'string' ? env.id.slice(0, 8) : 'none'} kind=${env.kind}`
      + ` next=${stream.lastDeliveredSeq + 1} delivering=${stream.deliveringSeq ?? 'none'}`
      + ` ready=${stream.ready.size} assemblies=${stream.assemblies.size} bufferedBytes=${stream.bufferedBytes}`;
    if (meta.seq <= stream.lastDeliveredSeq) {
      this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
      return { handled: true };
    }
    if (meta.seq > stream.lastDeliveredSeq + MAX_TRANSPORT_SEQUENCE_WINDOW) {
      this.log.warn(`dropping reliable payload reason=receive_window ${describeRejectedFrame()}`);
      this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
      return { handled: true };
    }

    let decodedCache: { ok: true; value: unknown } | { ok: false } | null = null;
    const decodeNonSegmentPayload = (): { ok: true; value: unknown } | { ok: false } => {
      if (decodedCache !== null) return decodedCache;
      try {
        decodedCache = { ok: true, value: decodeTransportJson(parsed.data) };
      } catch {
        decodedCache = { ok: false };
      }
      return decodedCache;
    };
    const isSkipPayload = (): boolean => {
      if (meta.segment) return false;
      const decoded = decodeNonSegmentPayload();
      return decoded.ok && isTransportSkipPayload(decoded.value);
    };

    if (stream.ready.has(meta.seq) && !isSkipPayload()) {
      this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
      const result = this.drainTransportStream(env.src, meta.streamId, stream);
      return { handled: true, result };
    }

    const segment = meta.segment;
    if (!segment) {
      const bytes = byteLength(parsed.data);
      const existingAssembly = stream.assemblies.get(meta.seq);
      const isSkip = (stream.ready.has(meta.seq) || existingAssembly) ? isSkipPayload() : false;
      if (isSkip) {
        this.removeReceiveEntry(stream, meta.seq);
      } else if (existingAssembly) {
        let allowErrorSupersede = false;
        if (
          env.kind === 'invoke-result'
          && existingAssembly.kind === 'invoke-result'
          && env.id
          && existingAssembly.id === env.id
          && existingAssembly.src === env.src
          && existingAssembly.dst === env.dst
        ) {
          const decoded = decodeNonSegmentPayload();
          allowErrorSupersede = decoded.ok && isRecord(decoded.value) && decoded.value.ok === false;
        }
        if (allowErrorSupersede) {
          this.removeReceiveEntry(stream, meta.seq);
        } else {
          this.log.warn(`dropping reliable payload with changed segment shape seq=${meta.seq}`);
          this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
          return { handled: true };
        }
      }
      const rejection = bytes > MAX_TRANSPORT_CHUNK_BYTES ? 'chunk_too_large'
        : !this.ensureReceiveCapacity(stream, meta.seq, bytes) ? 'receive_capacity_exceeded' : null;
      if (rejection) {
        this.log.warn(`dropping reliable payload reason=${rejection} ${describeRejectedFrame()} incomingBytes=${bytes}`);
        this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
        return { handled: true };
      }
      const decoded = decodeNonSegmentPayload();
      if (!decoded.ok) {
        this.log.warn(`dropping invalid reliable payload seq=${meta.seq}`);
        return { handled: true };
      }
      const decodedPayload = decoded.value;
      const resolvedIsSkip = isSkip || isTransportSkipPayload(decodedPayload);
      const receivedAt = this.monotonicNow();
      const readyDeadlineAt = resolvedIsSkip
        ? undefined
        : this.resolveInboundInvokeDeadlineAt(peer, env, meta, receivedAt);
      stream.ready.set(meta.seq, {
        env,
        json: '',
        bytes,
        hasDecoded: true,
        decodedPayload,
        receivedAt,
        readyAt: receivedAt,
        ...(readyDeadlineAt !== undefined ? { readyDeadlineAt } : {}),
      });
      stream.bufferedBytes += bytes;
    } else {
      if (segment.totalBytes > MAX_TRANSPORT_REASSEMBLY_BYTES) {
        this.log.warn(`dropping oversized reliable reassembly seq=${meta.seq}`);
        return { handled: true };
      }
      const frameReceivedAt = this.monotonicNow();
      const current = stream.assemblies.get(meta.seq);
      const assembly: ReceiveAssembly = current ?? {
        receivedAt: frameReceivedAt,
        kind: env.kind,
        id: env.id,
        src: env.src,
        dst: env.dst,
        total: segment.total,
        totalBytes: segment.totalBytes,
        chunks: new Map<number, string>(),
        bytes: 0,
      };
      if (
        assembly.kind !== env.kind ||
        assembly.id !== env.id ||
        assembly.src !== env.src ||
        assembly.dst !== env.dst ||
        assembly.total !== segment.total ||
        assembly.totalBytes !== segment.totalBytes
      ) {
        stream.bufferedBytes -= assembly.bytes;
        stream.assemblies.delete(meta.seq);
        this.log.warn(`dropping reliable payload with changed segment metadata seq=${meta.seq}`);
        this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
        return { handled: true };
      }
      if (segment.index === 0) {
        const frameDeadlineAt = this.resolveInboundInvokeDeadlineAt(peer, env, meta, frameReceivedAt);
        if (frameDeadlineAt !== undefined) {
          assembly.readyDeadlineAt =
            assembly.readyDeadlineAt === undefined
              ? frameDeadlineAt
              : Math.max(assembly.readyDeadlineAt, frameDeadlineAt);
        }
      }
      let relayProgress = false;
      if (!assembly.chunks.has(segment.index)) {
        const bytes = byteLength(parsed.data);
        const rejection = bytes > MAX_TRANSPORT_CHUNK_BYTES ? 'chunk_too_large'
          : assembly.bytes + bytes > assembly.totalBytes ? 'declared_size_exceeded'
            : !this.ensureReceiveCapacity(stream, meta.seq, bytes, true) ? 'receive_capacity_exceeded' : null;
        if (rejection) {
          this.log.warn(`dropping reliable payload reason=${rejection} ${describeRejectedFrame()}`
            + ` incomingBytes=${bytes} assembledBytes=${assembly.bytes} declaredBytes=${assembly.totalBytes}`
            + ` segment=${segment.index}/${segment.total}`);
          this.removeReceiveEntry(stream, meta.seq);
          return { handled: true };
        }
        assembly.chunks.set(segment.index, parsed.data);
        if (bytes > 0) assembly.lastProgressAt = frameReceivedAt;
        relayProgress = path === 'relay' && bytes > 0;
        if (relayProgress) assembly.lastRelayProgressAt = frameReceivedAt;
        assembly.bytes += bytes;
        stream.bufferedBytes += bytes;
        if (isBusinessTraffic(env)) peer.lastBusinessReceivedAt = this.monotonicNow();
      }
      stream.assemblies.set(meta.seq, assembly);
      if (assembly.chunks.size === assembly.total) {
        const json = Array.from({ length: assembly.total }, (_, index) => assembly.chunks.get(index) ?? '').join('');
        stream.assemblies.delete(meta.seq);
        let decodedPayload: unknown;
        try {
          decodedPayload = decodeTransportJson(json, assembly.totalBytes);
        } catch {
          stream.bufferedBytes -= assembly.bytes;
          this.log.warn(`dropping invalid reliable reassembly seq=${meta.seq}`);
          this.sendTransportAck(env.src, meta.streamId, stream.lastDeliveredSeq);
          return { handled: true };
        }
        stream.ready.set(meta.seq, {
          env,
          json: '',
          bytes: assembly.bytes,
          hasDecoded: true,
          decodedPayload,
          receivedAt: assembly.receivedAt,
          readyAt: frameReceivedAt,
          ...(assembly.readyDeadlineAt !== undefined ? { readyDeadlineAt: assembly.readyDeadlineAt } : {}),
        });
      } else if (relayProgress && this.timing.pongTimeoutMs) {
        this.updateSlowPongWatchdog(frameReceivedAt);
      }
    }

    const result = this.drainTransportStream(env.src, meta.streamId, stream);
    return { handled: true, result };
  }

  private resolveInboundInvokeDeadlineAt(
    peer: PeerTransportState,
    env: Envelope,
    meta: ReliableTransportMeta,
    frameReceivedAt: number,
  ): number | undefined {
    if (
      peer.acceptsReadDeadline !== true
      || env.kind !== 'invoke'
      || !env.src
      || isScopedPeer(env.src)
      || meta.deadlineMs === undefined
    ) {
      return undefined;
    }
    return Math.max(1, frameReceivedAt + meta.deadlineMs);
  }

  private drainTransportStream(
    src: string,
    streamId: string,
    stream: ReceiveStreamState,
  ): Promise<void> {
    if (stream.drain) {
      stream.drainRequested = true;
      return stream.drain;
    }
    const delayAck = this.peerTransport.get(src)?.acceptsAckV2 === true;
    const drain = async (): Promise<void> => {
      let deliveredSinceAck = 0;
      let deliveredBytesSinceAck = 0;
      let lastAckSentSeq = stream.lastDeliveredSeq;
      let sentAck = false;
      do {
        stream.drainRequested = false;
        this.applyReceiveStreamBase(stream);
        while (stream.ready.has(stream.lastDeliveredSeq + 1)) {
          if (!this.isReceiveStreamActive(src, streamId, stream)) break;
          const nextSeq = stream.lastDeliveredSeq + 1;
          const ready = stream.ready.get(nextSeq)!;
          const deliveredBytes = ready.bytes;
          let logical: Envelope;
          try {
            const payload = ready.hasDecoded ? ready.decodedPayload : decodeTransportJson(ready.json);
            logical = { ...ready.env, payload };
            if (logical.kind === 'invoke-result') {
              this.receivedDiagnosticBytes.set(logical, deliveredBytes);
              this.receivedPayloadBytes.set(logical, deliveredBytes);
            }
            if (logical.kind === 'invoke' && ready.readyDeadlineAt !== undefined) {
              this.receivedReadExpiresAt.set(logical, ready.readyDeadlineAt);
            }
          } catch {
            this.log.warn(`dropping reliable payload decode failure seq=${nextSeq}`);
            break;
          }

          stream.deliveringSeq = nextSeq;
          const assemblyMs = Math.round(ready.readyAt - ready.receivedAt);
          const orderedWaitMs = Math.round(this.monotonicNow() - ready.readyAt);
          if ((logical.kind === 'invoke' || logical.kind === 'invoke-result')
            && (assemblyMs >= 250 || orderedWaitMs >= 250)) {
            this.stallDiagnostics.record('receive', { request: diagnosticRef(logical.id), src: diagnosticRef(src), seq: nextSeq,
              assemblyMs, orderedWaitMs, bytes: deliveredBytes });
            this.log.debug(`device-link receive timing kind=${logical.kind} request=${logical.id?.slice(0, 8) ?? 'none'}`
              + ` src=${shortDeviceRef(src)} seq=${nextSeq}`
              + ` assemblyMs=${assemblyMs} orderedWaitMs=${orderedWaitMs}`);
          }
          let handled: boolean;
          try {
            handled = isTransportSkipPayload(logical.payload)
              ? true
              : await this.dispatchEnvelope(logical, true);
          } finally {
            stream.deliveringSeq = null;
          }
          if (!handled) {
            this.applyReceiveStreamBase(stream);
            if (stream.lastDeliveredSeq >= nextSeq) continue;
            this.log.warn(`reliable payload handler failed seq=${nextSeq}; waiting for retry`);
            break;
          }
          this.removeReceiveEntry(stream, nextSeq);
          stream.lastDeliveredSeq = nextSeq;
          this.applyReceiveStreamBase(stream);
          deliveredSinceAck += 1;
          deliveredBytesSinceAck += deliveredBytes;
          stream.unackedMessages = (stream.unackedMessages ?? 0) + 1;
          stream.unackedBytes = (stream.unackedBytes ?? 0) + deliveredBytes;
          if (logical.kind !== 'push') stream.unackedNonPush = true;
          const delayThisAck = delayAck && !stream.unackedNonPush;
          if (
            (delayThisAck
              ? stream.unackedMessages >= TRANSPORT_DELAYED_ACK_MESSAGES || stream.unackedBytes >= TRANSPORT_DELAYED_ACK_BYTES
              : deliveredSinceAck >= RELIABLE_ACK_BATCH_MESSAGES || deliveredBytesSinceAck >= RELIABLE_ACK_BATCH_BYTES)
            && this.isReceiveStreamActive(src, streamId, stream)
          ) {
            if (this.sendTransportAck(src, streamId, stream.lastDeliveredSeq)) {
              lastAckSentSeq = stream.lastDeliveredSeq;
              sentAck = true;
            }
            deliveredSinceAck = 0;
            deliveredBytesSinceAck = 0;
          }
        }
      } while (stream.drainRequested);
      if (
        this.isReceiveStreamActive(src, streamId, stream)
        && (!sentAck || stream.lastDeliveredSeq !== lastAckSentSeq)
      ) {
        if (delayAck && !stream.unackedNonPush && (stream.unackedMessages ?? 0) > 0) {
          this.scheduleDelayedAck(src, streamId, stream);
        } else {
          this.sendTransportAck(src, streamId, stream.lastDeliveredSeq);
        }
      }
    };
    const task = Promise.resolve().then(drain).finally(() => {
      if (stream.drain === task) stream.drain = null;
    });
    stream.drain = task;
    return task;
  }

  private readonly messageReuse = new SessionMessageReuse();
  private readonly historyViewDelta = new HistoryViewDeltaCache();
  private readonly listingReadCoalescer = new RemoteListingReadCoalescer(() => this.monotonicNow());
  private readonly retiredReadInvokes = new RetiredInvokeTracker();
  private readonly invokeResultCache: InvokeResultCache;
  private readonly inboundInvokeTransfer = new InboundInvokeTransferOptions();
  private readonly invokeDeltaBases = new InvokeDeltaBases();
  private readonly inboundInvokeChannels = new Map<string, string>();
  private readonly outboundLightweightShareInvokes = new Set<string>();
  private readonly inboundInvokeDeadlines = new Map<string, number>();

  private rememberOutboundLightweightShareInvoke(dst: string, id: string): void {
    const key = `${dst}\u0000${id}`;
    this.outboundLightweightShareInvokes.delete(key);
    this.outboundLightweightShareInvokes.add(key);
    while (this.outboundLightweightShareInvokes.size > 512) {
      this.outboundLightweightShareInvokes.delete(this.outboundLightweightShareInvokes.values().next().value!);
    }
  }
  private readonly backlogWarnings = new BacklogWarnLimiter();
  private readonly pushDecodeWarnings = new BacklogWarnLimiter();
  private readonly delayedAckTimers = new Map<ReturnType<typeof setTimeout>, ReceiveStreamState>();
  private readonly pushDeflateRejectedPeers = new Map<string, number>();

  private rememberInboundInvokeChannel(env: Envelope): void {
    const channel = (env.payload as { channel?: unknown } | undefined)?.channel;
    if ((!isBacklogChannel(channel) && !(typeof channel === 'string' && SHARE_LIGHTWEIGHT_INVOKE_CHANNELS.has(channel)))
      || !env.src || !env.id || env.id.length > 128) return;
    const key = `${env.src}\u0000${env.id}`;
    this.inboundInvokeChannels.delete(key);
    this.inboundInvokeChannels.set(key, channel);
    while (this.inboundInvokeChannels.size > 512) {
      const oldest = this.inboundInvokeChannels.keys().next().value!;
      this.inboundInvokeChannels.delete(oldest);
      this.inboundInvokeDeadlines.delete(oldest);
    }
    this.inboundInvokeDeadlines.delete(key);
    const negotiatedExpiresAt = this.receivedReadExpiresAt.get(env);
    if (
      negotiatedExpiresAt !== undefined
      && !isScopedPeer(env.src)
      && this.peerTransport.get(env.src)?.acceptsReadDeadline === true
      && isRetirableReadChannel(channel)
    ) {
      this.inboundInvokeDeadlines.set(key, negotiatedExpiresAt);
    }
  }

  private isInboundReadInvokeRetired(dst: string, requestId: string | undefined): boolean {
    if (!requestId) return false;
    const key = `${dst}\u0000${requestId}`;
    const expiresAt = this.inboundInvokeDeadlines.get(key);
    if (expiresAt === undefined) return false;
    return expiresAt === 0
      || (isMakerSessionListRead(this.inboundInvokeChannels.get(key)) && this.monotonicNow() >= expiresAt);
  }

  private retireInboundReadResults(dst: string, requestIds: readonly string[]): number {
    const eligible = new Set<string>();
    for (const requestId of requestIds) {
      if (!requestId || requestId.length > 128) continue;
      const key = `${dst}\u0000${requestId}`;
      const channel = this.inboundInvokeChannels.get(key);
      if (channel && isRetirableReadChannel(channel)) {
        eligible.add(requestId);
        this.inboundInvokeDeadlines.set(key, 0);
      }
    }
    if (eligible.size === 0) return 0;
    const peer = this.peerTransport.get(dst);
    if (!peer || peer.pending.size === 0) return 0;
    const replaced: PendingReliableMessage[] = [];
    for (const [seq, pending] of peer.pending) {
      if (
        pending.envelope.kind !== 'invoke-result'
        || isTransportSkipPayload(pending.envelope.payload)
        || !pending.envelope.id
        || !eligible.has(pending.envelope.id)
      ) continue;
      this.replacePendingWithSkip(peer, seq, pending);
      replaced.push(pending);
    }
    for (const pending of replaced) {
      this.sendSkipPlaceholderNow(dst, peer, pending);
    }
    return replaced.length;
  }

  private retireExpiredInvokeResults(dst: string, peer: PeerTransportState, sendNow = true): number {
    if (peer.pending.size === 0) return 0;
    const now = this.monotonicNow();
    const replaced: PendingReliableMessage[] = [];
    for (const [seq, pending] of peer.pending) {
      if (
        pending.envelope.kind !== 'invoke-result'
        || isTransportSkipPayload(pending.envelope.payload)
        || pending.expiresAt === undefined
        || now < pending.expiresAt
      ) continue;
      this.replacePendingWithSkip(peer, seq, pending);
      replaced.push(pending);
    }
    if (replaced.length > 0) {
      this.log.debug(
        `retired ${replaced.length} expired read invoke-result(s) into transport-skip for peer ${shortDeviceRef(dst)}`,
      );
      if (sendNow) {
        for (const pending of replaced) {
          this.sendSkipPlaceholderNow(dst, peer, pending);
        }
      }
    }
    return replaced.length;
  }

  private trimStalledReliableQueue(dst: string, peer: PeerTransportState, trigger: string): void {
    this.retireExpiredInvokeResults(dst, peer);
    if (peer.sendPhase === 'ready') return;
    const oldest = peer.pending.values().next().value;
    const cutoff = this.monotonicNow() - this.timing.stalledLinkPendingMaxAgeMs;
    if (!oldest || oldest.enqueuedAt >= cutoff) return;

    const context = () => `trigger=${trigger} sendPhase=${peer.sendPhase}`
      + ` queue=[${summarizeQueuedChannels(peer.pending.values())}]`;
    if (this.isDiscardablePending(oldest)) {
      this.dropDiscardablePendingPrefix(dst, peer, false, `from stalled queue ${context()}`);
    }

    if (peer.sendPhase !== 'down' || peer.pending.size === 0) return;
    for (const pending of peer.pending.values()) {
      if (pending.enqueuedAt >= cutoff
        || (pending.envelope.kind === 'invoke-result' && !isTransportSkipPayload(pending.envelope.payload))) return;
    }
    this.log.warn(
      `abandoning ${peer.pending.size} stalled reliable frame(s) for peer ${shortDeviceRef(dst)}`
      + ` (link down > ${this.timing.stalledLinkPendingMaxAgeMs}ms) ${context()}`,
    );
    this.abandonReliablePending(dst, 'reliable link stalled; pending abandoned');
  }

  private warnSendBacklog(dst: string, peer: PeerTransportState, reason: 'high' | 'full'): void {
    if (reason === 'high' && peer.pending.size < BACKLOG_WARN_MESSAGES && peer.pendingBytes < BACKLOG_WARN_BYTES) return;
    if (!this.backlogWarnings.shouldWarn(`${reason}\u0000${dst}`, this.monotonicNow())) return;
    this.log.warn(summarizeBacklog(dst, this.peerTransport, reason));
  }

  private emitFrame(env: Envelope): boolean | Promise<boolean> {
    if (env.kind === 'invoke') {
      const payload = env.payload as InvokePayload | undefined;
      if (payload?.channel === DEVICE_SHARE_CHANNEL) {
        if (parseDeviceSharePeer(env.src)?.role !== 'guest' || !Array.isArray(payload.args) || payload.args.length !== 1
          || payload.transfer !== undefined) return false;
      } else if (isDeviceSharePeer(env.src)) return false;
    }
    if (env.kind === 'push' && env.src && !isScopedPeer(env.src) && isEncodedPushPayload(env.payload)) {
      const decoded = decodePushTransfer(env.payload, this.opts.transferCodec);
      if (!decoded.ok) {
        const failures = (this.pushDeflateRejectedPeers.get(env.src) ?? 0) + 1;
        this.pushDeflateRejectedPeers.delete(env.src);
        this.pushDeflateRejectedPeers.set(env.src, failures);
        if (this.pushDeflateRejectedPeers.size > 256) {
          this.pushDeflateRejectedPeers.delete(this.pushDeflateRejectedPeers.keys().next().value!);
        }
        if (this.pushDecodeWarnings.shouldWarn(env.src, this.monotonicNow())) {
          this.log.warn(`device-link undecodable push src=${env.src.slice(0, 8)} channel=${diagnosticChannel(env.payload.channel)} failures=${failures} reason=${decoded.reason}; push-deflate disabled for this peer`);
        }
        return false;
      }
      env = { ...env, payload: decoded.push };
    }
    if (env.kind === 'push' && (env.payload as { channel?: string })?.channel === DIRECT_LINK_SIGNAL) {
      const signal = parseDirectSignal((env.payload as { payload?: unknown }).payload);
      if (signal && env.src && (!isScopedPeer(env.src) || this.hasProviderShareDirectLease(env.src))) {
        this.directNegotiator?.receive(env.src, signal);
      }
      return true;
    }
    if (env.kind === 'invoke') this.rememberInboundInvokeChannel(env);
    if (env.src && this.isDirectActivityEnvelope(env, env.src)) this.directNegotiator?.activity(env.src);
    if (env.kind === 'invoke' && env.src && env.id && !isScopedPeer(env.src)) {
      this.inboundInvokeTransfer.record(env.src, env.id, env.payload);
      const inboundTransfer = this.inboundInvokeTransfer.get(env.src, env.id);
      if (inboundTransfer?.retired) {
        this.retireInboundReadResults(
          env.src,
          inboundTransfer.retired.filter((retiredId) => retiredId !== env.id),
        );
      }
    }
    if (env.kind === 'push' && env.src) {
      const push = env.payload as { channel: string; payload: unknown };
      const decoded = decodeModelSpeedPayload(push.channel, push.payload);
      if (decoded !== push.payload) env = { ...env, payload: { ...push, payload: decoded } };
      this.messageReuse.receive(env.src!, push.channel, decoded);
      this.historyViewDelta.receive(env.src!, push.channel, decoded);
      this.listingReadCoalescer.onSourcePush(env.src!, push.channel);
    }
    let ok = true;
    let chain: Promise<void> | null = null;
    for (const cb of this.frameHandlers) {
      const run = (): void | Promise<void> => {
        try {
          const result = cb(env);
          if (isPromiseLike(result)) {
            return Promise.resolve(result).then(
              () => undefined,
              (err) => {
                this.log.error('frame handler threw', err);
                ok = false;
              },
            );
          }
        } catch (err) {
          this.log.error('frame handler threw', err);
          ok = false;
        }
      };
      if (chain) {
        chain = chain.then(run);
      } else {
        const result = run();
        if (isPromiseLike(result)) chain = result;
      }
    }
    return chain ? chain.then(() => ok) : ok;
  }

  private ensureReceiveCapacity(
    stream: ReceiveStreamState,
    seq: number,
    additionalBytes: number,
    assembling = false,
  ): boolean {
    const fits = (): boolean => {
      const hasSlot = stream.ready.has(seq) || stream.assemblies.has(seq);
      const slots = stream.ready.size + stream.assemblies.size + (hasSlot ? 0 : 1);
      const assemblies = stream.assemblies.size
        + (assembling && !stream.assemblies.has(seq) ? 1 : 0);
      return (
        slots <= MAX_TRANSPORT_SEQUENCE_WINDOW
        && assemblies <= MAX_TRANSPORT_REASSEMBLIES
        && stream.bufferedBytes + additionalBytes <= MAX_TRANSPORT_REASSEMBLY_BYTES
      );
    };
    if (fits()) return true;
    if (seq !== stream.lastDeliveredSeq + 1) return false;

    while (!fits()) {
      const futureSeqs = [
        ...stream.ready.keys(),
        ...stream.assemblies.keys(),
      ].filter((bufferedSeq) => bufferedSeq > seq);
      if (futureSeqs.length === 0) return false;
      this.removeReceiveEntry(stream, Math.max(...futureSeqs));
    }
    return true;
  }

  private removeReceiveEntry(stream: ReceiveStreamState, seq: number): void {
    const assembly = stream.assemblies.get(seq);
    if (assembly) {
      stream.assemblies.delete(seq);
      stream.bufferedBytes -= assembly.bytes;
    }
    const ready = stream.ready.get(seq);
    if (ready) {
      stream.ready.delete(seq);
      stream.bufferedBytes -= ready.bytes;
    }
  }

  private isReceiveStreamActive(
    src: string,
    streamId: string,
    stream: ReceiveStreamState,
  ): boolean {
    const peer = this.peerTransport.get(src);
    return (
      !!peer
      && peer.reliable
      && peer.receiveReady
      && peer.remoteStreamId === streamId
      && peer.receive.get(streamId) === stream
      && (!this.sameAccountDirectGrace.has(src) || this.hasSameAccountDirectGrace(src))
    );
  }

  private isDirectActivityEnvelope(env: Envelope, peerId: string, knownChannel?: string): boolean {
    if (!isProviderSharePeer(peerId)) return true;
    if (env.kind === 'invoke') {
      const channel = knownChannel ?? (env.payload as { channel?: unknown } | undefined)?.channel;
      return typeof channel !== 'string' || !SHARE_LIGHTWEIGHT_INVOKE_CHANNELS.has(channel);
    }
    if (env.kind === 'push') {
      const channel = knownChannel ?? (env.payload as { channel?: unknown } | undefined)?.channel;
      return typeof channel !== 'string' || !SHARE_LIGHTWEIGHT_PUSH_CHANNELS.has(channel);
    }
    if (env.kind === 'invoke-result') {
      const key = env.id ? `${peerId}\u0000${env.id}` : undefined;
      if (key && this.outboundLightweightShareInvokes.has(key)) return false;
      const channel = knownChannel ?? (key ? this.inboundInvokeChannels.get(key) : undefined);
      return typeof channel !== 'string' || !SHARE_LIGHTWEIGHT_INVOKE_CHANNELS.has(channel);
    }
    return true;
  }

  private sendPeerEnvelope(
    env: Envelope,
    allowClosedLegacyResponse = false,
    canRerouteBeforeWrite?: () => boolean,
    sendGuard?: OutboundSendGuard,
  ): boolean {
    if (env.dst && this.isDirectActivityEnvelope(env, env.dst)) this.directNegotiator?.activity(env.dst);
    if (!env.dst || !isReliableKind(env.kind)) {
      this.sendBestEffortRoutedEnvelope(env, undefined, sendGuard);
      return false;
    }
    const routedEnv: Envelope = env.id ? env : { ...env, id: createRequestId() };
    const peer = this.getPeerTransport(env.dst);
    if (
      ((env.kind === 'invoke' && peer.outboundExplicitlyClosed)
        || (peer.explicitlyClosed && !this.isPeerSendReady(peer)))
      && !isUnlinkedLegacyEnvelope(env)
      && !allowClosedLegacyResponse
    ) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'control link is closed');
    }
    if (!peer.reliable) {
      this.sendRoutedEnvelope(routedEnv, undefined, false, sendGuard);
      if (!this.pending.has(routedEnv.id!)) {
        this.settleOutboundRouteAttemptsForId(env.dst, routedEnv.id!);
      }
      return false;
    }

    const replyKey = routedEnv.kind === 'invoke-result' && env.id ? `${env.dst}\u0000${env.id}` : undefined;
    const diagChannel = backlogLabel(routedEnv, replyKey ? this.inboundInvokeChannels.get(replyKey) : undefined);
    this.trimStalledReliableQueue(env.dst, peer, diagChannel);

    let seq = peer.nextSeq;
    let baseSeq = this.getTransportBaseSeq(peer);
    let prepared: PreparedReliablePayload;
    let frames!: Envelope[];
    let serialized!: SerializedReliableFrames;
    let reservedBytes!: number;
    const encodeCurrent = (): void => {
      frames = buildReliableFrames(
        routedEnv,
        prepared,
        peer.streamId,
        seq,
        baseSeq,
      );
      serialized = this.serializeReliableFrames(frames);
      reservedBytes = this.measurePendingReservation(
        routedEnv,
        peer.streamId,
        seq,
        frames,
        serialized,
      );
    };
    try {
      prepared = prepareReliablePayload(routedEnv.payload);
      encodeCurrent();
    } catch (err) {
      throw new DeviceLinkError(
        'PAYLOAD_TOO_LARGE',
        err instanceof Error ? err.message : String(err),
      );
    }
    const hasPendingCapacity = (): boolean => (
      peer.pending.size < MAX_TRANSPORT_PENDING_MESSAGES
      && peer.pendingBytes + reservedBytes <= MAX_TRANSPORT_PENDING_BYTES
    );
    const additionalFrames = Math.max(1, frames.length);
    const previousBaseSeq = baseSeq;
    const viaDirect = this.directChannelForSend(env.dst, peer, sendGuard) !== null;
    const burstBudget = this.relayBurstBudgetForSend();
    const burstAllowed = viaDirect || !burstBudget || burstBudget.canTake(
      env.dst, additionalFrames, this.getRelayBurstPeers(env.dst), this.monotonicNow(),
    );
    let willSendNow = this.isPeerSendReady(peer)
      && (!this.isOutsideReceiveWindow(peer, seq) || !hasPendingCapacity())
      && !this.shouldHoldRecoverySend(peer, additionalFrames)
      && burstAllowed
      && (viaDirect || !this.isRelaySendPaced() || this.congestionSendBudget.canTake(
        env.dst, additionalFrames, this.getReadyReliablePeers(env.dst), this.monotonicNow(),
      ));
    if (canRerouteBeforeWrite && (!willSendNow || !hasPendingCapacity()) && canRerouteBeforeWrite()) {
      throw new DeviceLinkUnsentInvokeError();
    }
    if (willSendNow && !viaDirect) {
      const bytes = serialized.totalBytes;
      if (canRerouteBeforeWrite && !this.canWriteReliableBytes(bytes) && canRerouteBeforeWrite()) throw new DeviceLinkUnsentInvokeError();
      this.assertWebSocketCapacity(bytes);
    }
    let droppedUnwritten = 0;
    if (!hasPendingCapacity()) {
      if (routedEnv.kind === 'invoke-result') {
        this.dropDiscardablePendingPrefix(env.dst, peer, false, 'to make room for invoke-result');
        if (!hasPendingCapacity() || this.isOutsideReceiveWindow(peer, seq)) {
          droppedUnwritten = this.dropUnwrittenDiscardablePending(
            env.dst,
            peer,
            'to make room for invoke-result',
          );
          if (droppedUnwritten > 0) {
            seq = peer.nextSeq;
            baseSeq = this.getTransportBaseSeq(peer);
            encodeCurrent();
            const hasEarlierUnsent = [...peer.pending.values()].some((item) => !item.sent);
            if (willSendNow && (this.isOutsideReceiveWindow(peer, seq) || hasEarlierUnsent)) {
              willSendNow = false;
            }
          }
        }
      } else if (routedEnv.kind === 'push' && isCoalesciblePushEnvelope(routedEnv)) {
        this.dropOldestDiscardableForPushAdmission(env.dst, peer, reservedBytes);
      } else {
        this.dropDiscardablePendingPrefix(env.dst, peer, true, 'after pending push TTL expiry');
      }
    }
    const currentHead = peer.pending.values().next().value ?? null;
    if (peer.stalledBypassHead && peer.stalledBypassHead !== currentHead) {
      peer.stalledBypassHead = null;
    }
    const continueStalledBypass = currentHead !== null && peer.stalledBypassHead === currentHead;
    if (
      (droppedUnwritten > 0 || continueStalledBypass)
      && routedEnv.kind === 'invoke-result'
      && this.isOutsideReceiveWindow(peer, seq)
      && this.trySendResultPastStalledWindow(routedEnv, peer, sendGuard)
    ) {
      peer.stalledBypassHead = currentHead;
      if (this.isPeerSendReady(peer) && (this.getTransportBaseSeq(peer) !== previousBaseSeq || droppedUnwritten > 0)) {
        this.retryPending(env.dst, { ignoreInterval: false, onlyUnsent: true });
      }
      return false;
    }
    if (!hasPendingCapacity()) {
      this.warnSendBacklog(env.dst, peer, 'full');
      if (routedEnv.kind === 'invoke-result' && this.trySendResultPastStalledWindow(routedEnv, peer, sendGuard)) {
        return false;
      }
      throw new DeviceLinkError(
        'BACKPRESSURE',
        `reliable transport buffer is full for peer ${shortDeviceRef(env.dst)}`,
      );
    }
    const pending: PendingReliableMessage = {
      reliableTiming: routedEnv.kind === 'invoke' ? this.pending.get(routedEnv.id!)?.reliableTiming : undefined,
      seq,
      envelope: routedEnv,
      preparedPayload: prepared,
      bytes: reservedBytes,
      attempts: 0,
      lastSentAt: 0,
      sent: false,
      enqueuedAt: this.monotonicNow(),
      relaySigningSession: this.opts.frameAuth?.(this.ws)?.peerChallenge?.session,
      lastBlockedBy: willSendNow ? undefined : !this.isPeerSendReady(peer) ? 'link'
        : this.isOutsideReceiveWindow(peer, seq) ? 'receive-window'
        : this.shouldHoldRecoverySend(peer, additionalFrames) ? 'recovery-ack' : 'relay-budget',
      diagChannel,
      expiresAt: replyKey ? this.inboundInvokeDeadlines.get(replyKey) : undefined,
      ...(sendGuard ? { sendGuard } : {}),
    };
    peer.pending.set(seq, pending);
    this.scheduleStalledPeerRecovery(env.dst, peer);
    peer.pendingBytes += reservedBytes;
    peer.nextSeq = seq + 1;
    this.warnSendBacklog(env.dst, peer, 'high');
    if (reservedBytes >= 256 * 1024) this.stallDiagnostics.record('send', { outcome: 'queued', request: diagnosticRef(routedEnv.id),
      dst: diagnosticRef(env.dst), channel: pending.diagChannel, seq, bytes: reservedBytes, transport: this.transportDiagnostic(env.dst) });
    if (!burstAllowed && pending.lastBlockedBy === 'relay-budget') {
      pending.lastBlockedBy = 'relay-burst';
      this.accelerateRelayBurstDrain(env.dst, peer);
    }
    if (willSendNow) {
      try {
        const sentFrames = this.sendReliableFrames(peer, pending, {
          preSendVerified: true,
          initialEncoded: { baseSeq, deadlineMs: undefined, frames, serialized },
        });
        this.noteRecoveryFrames(peer, sentFrames);
      } catch (err) {
        if (!pending.sent) {
          peer.pending.delete(seq);
          peer.pendingBytes -= pending.bytes;
          if (peer.nextSeq === seq + 1) peer.nextSeq = seq;
          throw err;
        }
        this.log.debug(`reliable transport initial send interrupted for ${shortDeviceRef(env.dst)}`, err);
      }
    }
    if (isBusinessTraffic(env)) peer.lastBusinessSentAt = this.monotonicNow();
    if (this.isPeerSendReady(peer)) {
      if (this.getTransportBaseSeq(peer) !== previousBaseSeq || droppedUnwritten > 0) {
        this.retryPending(env.dst, { ignoreInterval: false, onlyUnsent: true });
      }
      this.ensureRetryTimer(env.dst);
    }
    return true;
  }

  private trySendResultPastStalledWindow(
    env: Envelope,
    peer: PeerTransportState,
    sendGuard?: OutboundSendGuard,
  ): boolean {
    const head = peer.pending.values().next().value;
    if (this.status !== 'online' || !this.isPeerSendReady(peer)
      || !head?.sent || head.firstSentAt === undefined || head.attempts < 2) return false;
    if (sendGuard && !sendGuard.isAuthorized()) {
      if (!sendGuard.revokedPayload) return false;
      env = { ...env, payload: sendGuard.revokedPayload };
      sendGuard = { isAuthorized: () => true, handoffOnClose: true };
    }

    const dst = env.dst!;
    const bytes = this.measureReliableFrames([env]);
    if (bytes > MAX_FRAME_BYTES || !this.canWriteReliableBytes(bytes)) return false;
    const peers = this.getReadyReliablePeers(dst);
    const now = this.monotonicNow();
    const congestionBudget = this.isRelaySendPaced() ? this.congestionSendBudget : null;
    const localBudget = this.localSendPressure ? this.localSendBudget : null;
    const credits = Math.ceil(bytes / SOCKET_SEND_CREDIT_BYTES);
    const burstBudget = this.relayBurstBudgetForSend();
    if (burstBudget && !burstBudget.canTake(dst, 1, this.getRelayBurstPeers(dst), now)) return false;
    if (congestionBudget && !congestionBudget.canTake(dst, 1, peers, now)) return false;
    if (localBudget && !localBudget.canTake(dst, credits, peers, now)) return false;
    if (congestionBudget && !congestionBudget.take(dst, 1, peers, now)) return false;
    if (localBudget && !localBudget.take(dst, credits, peers, now)) {
      congestionBudget?.refund(dst, 1);
      return false;
    }
    let written = false;
    if (burstBudget && !burstBudget.take(dst, 1, this.getRelayBurstPeers(dst), now)) {
      congestionBudget?.refund(dst, 1);
      localBudget?.refund(dst, credits);
      return false;
    }
    try {
      const id = this.sendRoutedEnvelope(env, peer.linkGeneration, true, sendGuard);
      written = true;
      if (id) this.settleOutboundRouteAttemptsForId(dst, id);
      peer.lastBusinessSentAt = this.monotonicNow();
      return true;
    } catch (error) {
      if (error instanceof DeviceLinkError && error.code === 'PAYLOAD_TOO_LARGE') return false;
      throw error;
    } finally {
      if (!written) {
        burstBudget?.refund(dst, 1);
        congestionBudget?.refund(dst, 1);
        localBudget?.refund(dst, credits);
      }
    }
  }

  private ensureReliableFirstWritePreSend(
    dst: string,
    pending: PendingReliableMessage,
    opts?: { preSendVerified?: boolean },
  ): boolean {
    if (
      opts?.preSendVerified
      || pending.sent
      || pending.writtenPreviously
      || pending.envelope.kind !== 'invoke'
      || !pending.envelope.id
      || isTransportSkipPayload(pending.envelope.payload)
    ) {
      return true;
    }
    const id = pending.envelope.id;
    const req = this.pending.get(id);
    if (!req || !req.preSendAsync) return true;
    if (pending.verifyingPreSend) return false;
    pending.verifyingPreSend = true;
    void req.preSendAsync().then(
      () => {
        pending.verifyingPreSend = false;
        if (this.stopped) return;
        const livePeer = this.peerTransport.get(dst);
        if (!livePeer || livePeer.pending.get(pending.seq) !== pending) return;
        if (pending.sent || pending.writtenPreviously || isTransportSkipPayload(pending.envelope.payload)) return;
        if (this.pending.get(id) !== req || req.expireIfOverdue()) return;
        const currentSession = this.opts.frameAuth?.(this.ws)?.peerChallenge?.session;
        if (pending.relaySigningSession !== currentSession) {
          this.rejectPendingPreSend(
            dst,
            id,
            req,
            new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'),
          );
          this.retryPending(dst, { ignoreInterval: false, onlyUnsent: true });
          return;
        }
        if (req.preSend) {
          try {
            req.preSend();
          } catch (error) {
            this.rejectPendingPreSend(dst, id, req, error);
            this.retryPending(dst, { ignoreInterval: false, onlyUnsent: true });
            return;
          }
        }
        this.retryPending(dst, { ignoreInterval: false, onlyUnsent: true, verifiedSeq: pending.seq });
      },
      (error) => {
        pending.verifyingPreSend = false;
        this.rejectPendingPreSend(dst, id, req, error);
        this.retryPending(dst, { ignoreInterval: false, onlyUnsent: true });
      },
    );
    return false;
  }

  private sendReliableFrames(
    peer: PeerTransportState,
    pending: PendingReliableMessage,
    opts?: { preSendVerified?: boolean; initialEncoded?: InitialReliableSend },
  ): number {
    if (peer.heldWrites?.has(pending.seq) && !isTransportSkipPayload(pending.envelope.payload)) return 0;
    const frameAuth = this.opts.frameAuth?.(this.ws);
    if (pending.relaySigningSession !== frameAuth?.peerChallenge?.session) {
      pending.relaySigningSession = frameAuth?.peerChallenge?.session;
      const id = pending.envelope.id!;
      const request = this.pending.get(id);
      if (request) {
        this.pending.delete(id);
        request.reject(new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
      }
      this.dropReliablePendingForRequest(pending.envelope.dst!, id);
      return 0;
    }
    if (pending.envelope.kind === 'invoke' && pending.envelope.id
      && this.pending.get(pending.envelope.id)?.expireIfOverdue()) return 0;
    this.replaceAnsweredInvokeWithSkip(peer, pending);
    if (
      !opts?.preSendVerified
      && !pending.sent
      && !pending.writtenPreviously
      && pending.envelope.kind === 'invoke'
      && pending.envelope.id
      && !isTransportSkipPayload(pending.envelope.payload)
    ) {
      const req = this.pending.get(pending.envelope.id);
      if (req?.preSend) {
        try {
          req.preSend();
        } catch (error) {
          this.rejectPendingPreSend(pending.envelope.dst!, pending.envelope.id, req, error);
          return 0;
        }
      }
    }
    if (!pending.sent && this.isOutsideReceiveWindow(peer, pending.seq)) {
      pending.lastBlockedBy = 'receive-window';
      return 0;
    }
    let outboundDeadlineMs: number | undefined;
    if (
      peer.acceptsReadDeadline === true
      && pending.envelope.kind === 'invoke'
      && pending.envelope.id
      && !isTransportSkipPayload(pending.envelope.payload)
    ) {
      const req = this.pending.get(pending.envelope.id);
      const afterWriteMs = req?.readDeadlineAfterWriteMs;
      if (afterWriteMs !== undefined) {
        const writtenAt = req?.firstWrittenMonotonicAt?.();
        const remaining = writtenAt === undefined
          ? afterWriteMs
          : Math.ceil(writtenAt + afterWriteMs - this.monotonicNow());
        outboundDeadlineMs = Math.min(MAX_TRANSPORT_READ_DEADLINE_MS, Math.max(1, remaining));
      }
    }
    let envelopeReplaced = false;
    if (pending.sendGuard && !pending.sendGuard.isAuthorized()) {
      envelopeReplaced = true;
      if (pending.envelope.kind === 'invoke-result' && pending.sendGuard.revokedPayload) {
        this.replacePendingInvokeResultPayload(peer, pending.seq, pending, pending.sendGuard.revokedPayload);
      } else {
        this.replacePendingWithSkip(peer, pending.seq, pending);
      }
    }
    const baseSeq = this.getTransportBaseSeq(peer);
    const reusable =
      !envelopeReplaced
      && opts?.initialEncoded
      && opts.initialEncoded.baseSeq === baseSeq
      && opts.initialEncoded.deadlineMs === outboundDeadlineMs
        ? opts.initialEncoded
        : undefined;
    const frames = reusable
      ? reusable.frames
      : buildReliableFrames(
        pending.envelope,
        pending.preparedPayload ??= prepareReliablePayload(pending.envelope.payload),
        peer.streamId,
        pending.seq,
        baseSeq,
        outboundDeadlineMs,
      );
    let reliableReplacementFrame: Envelope | null | undefined;
    if (pending.sendGuard) {
      const replacementLogicalEnv: Envelope =
        pending.envelope.kind === 'invoke-result' && pending.sendGuard.revokedPayload
          ? { ...pending.envelope, payload: pending.sendGuard.revokedPayload }
          : { ...pending.envelope, payload: makeTransportSkipPayload() };
      const encodedReplacement = encodeReliableFrames(
        replacementLogicalEnv,
        peer.streamId,
        pending.seq,
        baseSeq,
      );
      reliableReplacementFrame = encodedReplacement.length === 1 ? encodedReplacement[0] : null;
    }
    const serialized = reusable ? reusable.serialized : this.serializeReliableFrames(frames);
    const wireBytes = serialized.totalBytes;
    const direct = this.directChannelForSend(pending.envelope.dst!, peer, pending.sendGuard);
    if (direct) {
      const sentDirect = this.sendReliableFramesDirect(peer, pending, frames, serialized, direct, opts);
      if (sentDirect !== null) return sentDirect;
      const head = peer.pending.values().next().value;
      if (head && head !== pending && !head.sent) return 0;
    }
    if (this.status !== 'online') {
      pending.lastBlockedBy = 'socket';
      return 0;
    }
    if (frameAuth?.peerChallenge && frameAuth.peerChallenge.state(pending.envelope.dst!) !== 'ready') {
      const dst = pending.envelope.dst!;
      this.probeRelayChallenge(dst, this.ensureRelayChallenge(dst, frameAuth, { standaloneProbe: true }));
      pending.lastBlockedBy = 'link';
      return 0;
    }
    const peers = this.getReadyReliablePeers(pending.envelope.dst!);
    const budgetNow = this.monotonicNow();
    const congestionBudget = this.isRelaySendPaced() ? this.congestionSendBudget : null;
    const burstBudget = this.relayBurstBudgetForSend();
    const burstPeers = burstBudget ? this.getRelayBurstPeers(pending.envelope.dst!) : [];
    if (burstBudget && !burstBudget.canTake(pending.envelope.dst!, frames.length, burstPeers, budgetNow)) {
      pending.lastBlockedBy = 'relay-burst';
      if (!pending.sent) this.accelerateRelayBurstDrain(pending.envelope.dst!, peer);
      return 0;
    }
    if (congestionBudget && !congestionBudget.canTake(
      pending.envelope.dst!, frames.length, peers, budgetNow,
    )) { pending.lastBlockedBy = 'relay-budget'; return 0; }
    this.assertWebSocketCapacity(wireBytes);
    if (!this.canWriteReliableBytes(wireBytes)) { pending.lastBlockedBy = 'socket'; return 0; }
    const localBudget = this.localSendPressure ? this.localSendBudget : null;
    const byteCredits = Math.ceil(wireBytes / SOCKET_SEND_CREDIT_BYTES);
    if (localBudget && !localBudget.canTake(
      pending.envelope.dst!, byteCredits, peers, budgetNow,
    )) { pending.lastBlockedBy = 'socket-budget'; return 0; }
    if (!this.ensureReliableFirstWritePreSend(pending.envelope.dst!, pending, opts)) {
      return 0;
    }
    if (congestionBudget) {
      if (!congestionBudget.take(
        pending.envelope.dst!, frames.length, peers, budgetNow,
      )) { pending.lastBlockedBy = 'relay-budget'; return 0; }
    }
    if (localBudget && !localBudget.take(pending.envelope.dst!, byteCredits, peers, budgetNow)) {
      congestionBudget?.refund(pending.envelope.dst!, frames.length);
      pending.lastBlockedBy = 'socket-budget';
      return 0;
    }
    if (burstBudget && !burstBudget.take(pending.envelope.dst!, frames.length, burstPeers, budgetNow)) {
      congestionBudget?.refund(pending.envelope.dst!, frames.length);
      localBudget?.refund(pending.envelope.dst!, byteCredits);
      pending.lastBlockedBy = 'relay-burst';
      if (!pending.sent) this.accelerateRelayBurstDrain(pending.envelope.dst!, peer);
      return 0;
    }
    let sent = 0;
    let writtenBytes = 0;
    try {
      this.assertWebSocketCapacity(wireBytes);
      for (let i = 0; i < frames.length; i++) {
        const frame = frames[i]!;
        const frameSendGuard: WireFrameSendGuard | undefined = pending.sendGuard
          ? {
              isAuthorized: pending.sendGuard.isAuthorized,
              ...(pending.sendGuard.wireEpochs ? { wireEpochs: pending.sendGuard.wireEpochs } : {}),
              replacementEnvelope: i === 0 ? (reliableReplacementFrame ?? null) : null,
            }
          : undefined;
        const frameBytes = serialized.frameBytes[i]!;
        this.sendRoutedEnvelope(frame, peer.linkGeneration, true, frameSendGuard, {
          scope: ALL_SCOPES,
          sameAsRaw: serialized.encodedUnchanged[i]!,
          text: serialized.texts[i]!,
          bytes: frameBytes,
        });
        writtenBytes += frameBytes;
        pending.sent = true;
        sent += 1;
      }
    } catch (err) {
      if (sent === 0) throw err;
      this.log.debug(
        `reliable transport send interrupted after ${sent} frame(s) for seq=${pending.seq}`,
        err,
      );
    } finally {
      burstBudget?.refund(pending.envelope.dst!, frames.length - sent);
      congestionBudget?.refund(pending.envelope.dst!, frames.length - sent);
      localBudget?.refund(pending.envelope.dst!, byteCredits - Math.ceil(writtenBytes / SOCKET_SEND_CREDIT_BYTES));
      this.noteReliableWrite(peer, pending, sent, 'relay');
    }
    return sent;
  }

  private noteReliableWrite(
    peer: PeerTransportState,
    pending: PendingReliableMessage,
    sent: number,
    path: DeviceLinkPeerPath,
  ): void {
    if (sent <= 0) return;
    if (path === 'relay') this.stallDiagnostics.countRelayTraffic(
      pending.diagChannel ?? 'unknown', pending.writtenPreviously ? 'replayFrames' : 'firstFrames', sent,
    );
    pending.writtenPreviously = true;
    const ageMs = Math.round(this.monotonicNow() - pending.enqueuedAt);
    if ((pending.envelope.kind === 'invoke' || pending.envelope.kind === 'invoke-result')
      && (ageMs >= 250 || pending.attempts > 0)) {
      this.log.debug(`device-link send timing kind=${pending.envelope.kind} request=${pending.envelope.id?.slice(0, 8) ?? 'none'}`
        + ` dst=${shortDeviceRef(pending.envelope.dst)} seq=${pending.seq} path=${path}`
        + ` ${pending.attempts === 0 ? 'queueMs' : 'ageMs'}=${ageMs}`
        + ` attempt=${pending.attempts + 1} frames=${sent} bytes=${pending.bytes}`
        + ` pending=${peer.pending.size} congestion=${this.congestionCloseStreak}`
        + ` lastBlockedBy=${pending.lastBlockedBy ?? 'none'} socketBufferedBytes=${this.ws?.bufferedAmount ?? 0}`);
    }
    pending.lastBlockedBy = undefined;
    pending.sent = true;
    const socketPath = path === 'relay' ? this.socketPathTo(pending.envelope.dst!) : null;
    if (pending.path !== path || pending.ackWaitSocketPath !== socketPath || pending.ackWaitSince === undefined) {
      pending.ackWaitSince = this.monotonicNow();
      pending.ackWaitSocketPath = socketPath;
    }
    pending.path = path;
    if (pending.attempts === 0) {
      pending.firstSentAt = this.monotonicNow();
      pending.firstWireAt ??= pending.firstSentAt;
    }
    pending.totalAttempts = (pending.totalAttempts ?? 0) + 1;
    if (pending.reliableTiming) {
      pending.reliableTiming.lastWritePath = path;
      pending.reliableTiming.writes = pending.totalAttempts;
    }
    pending.attempts++;
    pending.lastSentAt = Date.now();
    pending.lastWriteMonotonicAt = this.monotonicNow();
    if (pending.attempts === 1 && pending === peer.pending.values().next().value) {
      this.checkDirectAckProgress(pending.envelope.dst!, peer, pending);
    }
    this.logRecoveryStage(pending.envelope.dst!, 'first-reliable-write', ` seq=${pending.seq} frames=${sent}`);
    if (pending.envelope.kind === 'invoke-result') {
      this.logRecoveryStage(pending.envelope.dst!, 'first-response-write', ` seq=${pending.seq} frames=${sent}`);
    }
  }

  private directChannelForSend(
    dst: string,
    peer: PeerTransportState,
    sendGuard?: OutboundSendGuard,
  ): DeviceLinkDirectChannel | null {
    if (sendGuard) return null;
    if (!peer.reliable || !this.isPeerSendReady(peer)) return null;
    return this.usableDirectPath(dst);
  }

  private sendReliableFramesDirect(
    peer: PeerTransportState,
    pending: PendingReliableMessage,
    frames: readonly Envelope[],
    serialized: SerializedReliableFrames,
    channel: DeviceLinkDirectChannel,
    opts?: { preSendVerified?: boolean },
  ): number | null {
    this.assertTransportAllowed();
    const dst = pending.envelope.dst!;
    const wireBytes = serialized.totalBytes;
    const buffered = channel.bufferedAmount ?? 0;
    if (buffered > 0 && buffered + wireBytes > DIRECT_PATH_HIGH_WATER_BYTES) {
      const now = this.monotonicNow();
      const waiting = peer.directBufferWait;
      if (!waiting || waiting.channel !== channel || buffered < waiting.bytes) {
        peer.directBufferWait = { channel, bytes: buffered, since: now };
      } else {
        waiting.bytes = buffered;
        if (now - waiting.since >= retransmitBaseMs(peer.rtt, this.timing.transportRetryIntervalMs)) {
          this.detachDirectPath(dst, 'buffer-timeout');
          return null;
        }
      }
      pending.lastBlockedBy = 'direct-buffer';
      return 0;
    }
    peer.directBufferWait = undefined;
    if (!this.ensureReliableFirstWritePreSend(dst, pending, opts)) {
      return 0;
    }
    let sent = 0;
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i]!;
      try {
        this.assertTransportAllowed();
        channel.send(serialized.encodedUnchanged[i] ? serialized.texts[i]! : JSON.stringify(frame));
      } catch (err) {
        this.log.debug(`device-link direct send failed dst=${shortDeviceRef(dst)} seq=${pending.seq} frames=${sent}`, err);
        break;
      }
      sent += 1;
    }
    if (sent === 0) {
      this.detachDirectPath(dst, 'send-failed');
      return null;
    }
    if (pending.envelope.id) this.pending.get(pending.envelope.id)?.noteFirstWrite?.();
    this.noteReliableWrite(peer, pending, sent, 'direct');
    if (sent < frames.length) {
      this.detachDirectPath(dst, 'send-failed');
      return 0;
    }
    return sent;
  }

  private detachDirectPath(deviceId: string, reason: DeviceLinkDirectCloseReason): void {
    const forgetPeer = reason === 'link-closed' || reason === 'peer-offline' || reason === 'stopped';
    const channel = this.directPaths.get(deviceId);
    if (!channel) {
      if (forgetPeer) this.directNegotiator?.forget(deviceId);
      return;
    }
    if (reason === 'ack-timeout' || reason === 'buffer-timeout' || reason === 'send-failed') {
      this.stallDiagnostics.record('path', { dst: diagnosticRef(deviceId), reason, transport: this.transportDiagnostic(deviceId) });
    }
    this.directPaths.delete(deviceId);
    const grace = this.sameAccountDirectGrace.get(deviceId);
    const signalingLost = !!grace && (this.status !== 'online' || grace.peerOffline);
    this.clearSameAccountDirectGrace(deviceId);
    const peer = this.peerTransport.get(deviceId);
    if (peer?.inboundSessionDirectPath === channel) {
      peer.detachedInboundSession = peer.inboundSessionToken;
      peer.inboundSessionToken = undefined;
      peer.inboundSessionDirectPath = undefined;
    }
    if (forgetPeer) this.directNegotiator?.forget(deviceId);
    this.closeDirectChannel(deviceId, channel, reason);
    let resent = 0;
    if (peer) {
      peer.directBufferWait = undefined;
      peer.lastInboundPath = 'relay';
      for (const pending of peer.pending.values()) {
        if (pending.path !== 'direct') continue;
        pending.path = undefined;
        pending.sent = false;
        resetReliableSendRound(pending);
        resent += 1;
      }
      if (resent > 0) {
        peer.recoveryNeedsAck = true;
        peer.recoveryFramesSent = 0;
      }
    }
    const message = `device-link direct path closed dst=${shortDeviceRef(deviceId)} reason=${reason} resendViaRelay=${resent}`;
    if (reason === 'ack-timeout' || reason === 'buffer-timeout' || reason === 'send-failed') this.log.warn(message);
    else this.log.info(message);
    this.emitPeerPathChanged({ deviceId, path: 'relay', reason, ...(resent > 0 ? { resent } : {}) });
    if (signalingLost) {
      const error = new DeviceLinkError('NOT_CONNECTED', 'direct path lost during signaling outage');
      this.invokeScheduler.cancel(deviceId, error);
      this.largeBodyDigests.abandon(deviceId, error);
      if (peer) this.markPeerLinkDown(peer, 'direct-signaling-lost');
      this.notifyPeerRouteOffline(deviceId, this.getPeerLinkGeneration(deviceId));
    }
    if (resent === 0) return;
    void Promise.resolve().then(() => {
      this.retryPending(deviceId, { ignoreInterval: false, onlyUnsent: true });
      const current = this.peerTransport.get(deviceId);
      if (current?.reliable && this.isPeerSendReady(current) && current.pending.size > 0) {
        this.ensureRetryTimer(deviceId);
      }
    });
  }

  private closeDirectChannel(
    deviceId: string,
    channel: DeviceLinkDirectChannel,
    reason: DeviceLinkDirectCloseReason,
  ): void {
    try {
      channel.close(reason);
    } catch (err) {
      this.log.debug(`device-link direct path close failed dst=${shortDeviceRef(deviceId)}`, err);
    }
  }

  private emitPeerPathChanged(change: DeviceLinkPeerPathChanged): void {
    for (const cb of this.peerPathHandlers) {
      try {
        cb(change);
      } catch (err) {
        this.log.error('device-link peer path handler failed', err);
      }
    }
  }

  private handleDirectFrame(deviceId: string, text: string): void {
    if (this.opts.transportAllowed?.() === false) return;
    if (this.stopped) return;
    if (this.sameAccountDirectGrace.has(deviceId) && !this.hasSameAccountDirectGrace(deviceId)) return;
    const self = this.selfDeviceId;
    const sharePeer = parseProviderSharePeer(deviceId);
    const localAddress = sharePeer && this.hasProviderShareDirectLease(deviceId)
      ? this.providerShareLocalAddresses.get(deviceId) : undefined;
    if (isScopedPeer(deviceId) && !localAddress) return;
    let parsed: unknown;
    try {
      if (byteLength(text) > MAX_FRAME_BYTES) throw new Error('direct frame too large');
      parsed = JSON.parse(text) as unknown;
    } catch {
      this.log.warn(`dropping invalid direct frame from ${shortDeviceRef(deviceId)}`);
      return;
    }
    if (
      !isRecord(parsed)
      || parsed.v !== PROTOCOL_VERSION
      || typeof parsed.kind !== 'string'
      || !isReliableKind(parsed.kind as Envelope['kind'])
      || parsed.sharedTask !== undefined
      || parsed.providerShare !== undefined
      || parsed.deviceShare !== undefined
      || !self
      || parsed.dst !== (localAddress ?? self)
      || (parsed.id !== undefined && typeof parsed.id !== 'string')
    ) {
      this.log.warn(`dropping disallowed direct frame from ${shortDeviceRef(deviceId)}`);
      return;
    }
    const env: Envelope = {
      v: PROTOCOL_VERSION,
      kind: parsed.kind as Envelope['kind'],
      ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
      src: deviceId,
      dst: localAddress ?? self,
      payload: parsed.payload,
    };
    if (!isValidInboundEnvelope(env)) {
      this.log.warn(`dropping invalid direct frame kind=${env.kind} from ${shortDeviceRef(deviceId)}`);
      return;
    }
    const ack = parseTransportAck(env);
    if (ack) {
      this.handleTransportAck(deviceId, ack.streamId, ack.ackSeq, undefined, ack.streamPrefix, ack.delayed);
      return;
    }
    if (sharePeer && !(sharePeer.role === 'guest' ? env.kind === 'invoke'
      : env.kind === 'invoke-result' || env.kind === 'push')) return;
    if (!parseTransportPayload(env.payload)) {
      this.log.warn(`dropping non-reliable direct frame kind=${env.kind} from ${shortDeviceRef(deviceId)}`);
      return;
    }
    const transport = this.ingestTransportEnvelope(env, 'direct');
    if (transport.handled) {
      void transport.result?.catch((err) => {
        this.log.error('device-link reliable frame failed', err);
      });
    }
  }

  private canWriteReliableBytes(bytes: number): boolean {
    const buffered = this.ws?.bufferedAmount ?? 0;
    const pressured = buffered > SOCKET_DATA_LOW_WATER_BYTES
      && (this.localSendPressure || buffered + bytes > SOCKET_DATA_HIGH_WATER_BYTES);
    if (pressured !== this.localSendPressure) {
      this.localSendPressure = pressured;
      if (!pressured) this.localSendBudget.reset();
      for (const [id, state] of this.peerTransport) {
        if (!state.retryTimer) continue;
        clearInterval(state.retryTimer);
        state.retryTimer = null;
        this.ensureRetryTimer(id);
      }
    }
    return buffered + bytes <= SOCKET_DATA_HIGH_WATER_BYTES
      || (buffered <= SOCKET_DATA_LOW_WATER_BYTES
        && buffered + bytes <= MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES - SOCKET_CONTROL_RESERVE_BYTES);
  }

  private isOutsideReceiveWindow(peer: PeerTransportState, seq: number): boolean {
    return seq - this.getTransportBaseSeq(peer) >= MAX_TRANSPORT_REASSEMBLIES;
  }

  private getReadyReliablePeers(target: string): string[] {
    return [...this.peerTransport.entries()]
      .filter(([id, peer]) => peer.reliable && this.isPeerSendReady(peer)
        && (id === target || peer.pending.size > 0))
      .map(([id]) => id);
  }

  private relayBurstBudgetForSend(): CongestionSendBudget | null {
    return this.opts.reliablePeerTransport?.() === true ? null : this.relayBurstBudget;
  }

  private getRelayBurstPeers(target: string): string[] {
    const peers = this.getReadyReliablePeers(target).filter(id =>
      id === target || !this.directChannelForSend(id, this.peerTransport.get(id)!));
    if (!peers.includes(target)) peers.push(target);
    const challenge = this.opts.frameAuth?.(this.ws)?.peerChallenge;
    for (const [dst, queue] of this.relayChallenges) {
      if (queue.frames.size > 0 && challenge?.state(dst) === 'ready' && !peers.includes(dst)) peers.push(dst);
    }
    return peers;
  }

  private maxRelayBurstHeadFrames(): number {
    let largest = 1;
    for (const [dst, peer] of this.peerTransport) {
      if (!peer.reliable || !this.isPeerSendReady(peer)) continue;
      const head = peer.pending.values().next().value;
      for (const pending of peer.pending.values()) {
        if (this.directChannelForSend(dst, peer, pending.sendGuard)) continue;
        const frames = this.estimateReliableFrameCount(pending);
        if (pending.sent) {
          if (pending.lastBlockedBy === 'relay-burst') largest = Math.max(largest, frames);
          continue;
        }
        if (!this.isOutsideReceiveWindow(peer, pending.seq)
          && (pending === head || !this.shouldHoldRecoverySend(peer, frames))) {
          largest = Math.max(largest, frames);
        }
        break;
      }
    }
    return largest;
  }

  private accelerateRelayBurstDrain(dst: string, peer: PeerTransportState): void {
    if (peer.retryTimer && peer.retryIntervalMs !== undefined && peer.retryIntervalMs <= RELAY_BURST_INTERVAL_MS) return;
    if (peer.retryTimer) clearInterval(peer.retryTimer);
    peer.retryTimer = null;
    this.ensureRetryTimer(dst);
  }

  private serializeReliableFrames(frames: readonly Envelope[]): SerializedReliableFrames {
    const texts: string[] = new Array(frames.length);
    const frameBytes: number[] = new Array(frames.length);
    const encodedUnchanged: boolean[] = new Array(frames.length);
    let totalBytes = 0;
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i]!;
      const wire = encodeScopedEnvelope(frame, ALL_SCOPES);
      const text = JSON.stringify(wire);
      const bytes = byteLength(text);
      texts[i] = text;
      frameBytes[i] = bytes;
      encodedUnchanged[i] = wire === frame;
      totalBytes += bytes;
    }
    return { totalBytes, frameBytes, texts, encodedUnchanged };
  }

  private measureReliableFrames(frames: readonly Envelope[]): number {
    return frames.reduce((sum, frame) => sum + byteLength(JSON.stringify(encodeScopedEnvelope(frame, ALL_SCOPES))), 0);
  }

  private measureReservedReliableBytes(
    env: Envelope,
    streamId: string,
    seq: number,
    deadlineMs?: number,
    prepared?: PreparedReliablePayload,
  ): number {
    const frames = prepared
      ? buildReliableFrames(env, prepared, streamId, seq, seq, deadlineMs)
      : encodeReliableFrames(env, streamId, seq, seq, deadlineMs);
    return this.measureReliableFrames(frames);
  }

  private measurePendingReservation(
    env: Envelope,
    streamId: string,
    seq: number,
    actualFrames: readonly Envelope[],
    actualSerialized: SerializedReliableFrames,
  ): number {
    const hasReadDeadline =
      env.kind === 'invoke'
      && typeof env.id === 'string'
      && this.pending.get(env.id)?.readDeadlineAfterWriteMs !== undefined;
    const meta0 = (actualFrames[0]!.payload as ReliableTransportPayload).__cindyDeviceLinkTransport;
    const reservedMeta0: ReliableTransportMeta = {
      ...meta0,
      ...(seq > 1 ? { baseSeq: seq } : {}),
      ...(hasReadDeadline ? { deadlineMs: MAX_TRANSPORT_READ_DEADLINE_MS } : {}),
    };
    let deltaBytes = byteLength(JSON.stringify(reservedMeta0)) - byteLength(JSON.stringify(meta0));
    if (actualFrames.length > 1) {
      const meta1 = (actualFrames[1]!.payload as ReliableTransportPayload).__cindyDeviceLinkTransport;
      const reservedMeta1: ReliableTransportMeta = {
        ...meta1,
        ...(seq > 1 ? { baseSeq: seq } : {}),
      };
      deltaBytes += (byteLength(JSON.stringify(reservedMeta1)) - byteLength(JSON.stringify(meta1)))
        * (actualFrames.length - 1);
    }
    const originalBytes = actualSerialized.totalBytes + deltaBytes;
    if (env.kind !== 'invoke' || !env.id || !env.dst) return originalBytes;
    const skipBytes = this.measureReservedReliableBytes({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: env.id,
      dst: env.dst,
      payload: makeTransportSkipPayload(),
    }, streamId, seq);
    return Math.max(originalBytes, skipBytes);
  }

  private rejectedSignatureLogAt = 0;
  private rejectedSignatureCount = 0;

  private noteRejectedSignature(src: string, kind: string): void {
    this.rejectedSignatureCount++;
    const now = Date.now();
    if (now - this.rejectedSignatureLogAt < 60_000) return;
    this.log.warn(
      `dropping device-link frame without a valid device signature src=${shortDeviceRef(src)} kind=${kind} count=${this.rejectedSignatureCount}`,
    );
    this.rejectedSignatureLogAt = now;
    this.rejectedSignatureCount = 0;
  }

  private notifyAbandonedLinkAccept(dst: string): void {
    const isUnclaimed = () => !this.isPeerLinkHeld(dst);
    if (isUnclaimed()) this.notifyLinkClosed(dst, 'user', { isAuthorized: isUnclaimed });
  }

  private isPeerLinkHeld(dst: string): boolean {
    if (this.pendingInboundLinkOffers.has(dst) || this.hasPendingRequestsTo(dst)) return true;
    for (const pending of this.pending.values()) {
      if (pending.dst === dst && pending.expectKind === 'link-accept') return true;
    }
    const peer = this.peerTransport.get(dst);
    if (!peer || peer.explicitlyClosed || peer.linkGeneration === 0) return false;
    if (peer.reliable) {
      return peer.sendPhase !== 'down' || peer.receiveReady || peer.linkAcceptedInbound
        || peer.pendingLinkConfirmation !== null || peer.pending.size > 0;
    }
    return this.peerOfflineNotifiedGeneration.get(dst)?.linkGeneration !== peer.linkGeneration;
  }

  private rejectPendingPreSend(dst: string, id: string, pending: PendingRequest, error: unknown): void {
    if (this.pending.get(id) !== pending) return;
    this.pending.delete(id);
    this.settleOutboundRouteAttemptsForId(dst, id);
    this.dropReliablePendingForRequest(dst, id);
    if (pending.failWith) {
      pending.failWith(error);
      return;
    }
    pending.reject(
      error instanceof DeviceLinkError
        ? error
        : new DeviceLinkError('LINK_NOT_OPEN', error instanceof Error ? error.message : String(error)),
    );
  }

  private isRelayQueuedOneWayExpired(
    entry: { enqueuedAt: number; enqueuedMonotonicAt: number },
    now = Date.now(),
    monoNow = this.monotonicNow(),
  ): boolean {
    return now - entry.enqueuedAt >= this.timing.requestTimeoutMs
      || monoNow - entry.enqueuedMonotonicAt >= this.timing.requestTimeoutMs;
  }

  private pruneRelayChallengeQueue(dst: string, queue: RelayChallengeQueue, ready = false): boolean {
    const now = Date.now();
    const monoNow = this.monotonicNow();
    for (const [key, entry] of queue.frames) {
      const { env, bytes, pending } = entry;
      if (pending && env.id) {
        if (this.pending.get(env.id) !== pending || pending.expireIfOverdue?.()) {
          if (queue.frames.delete(key)) {
            this.relayChallengeBytes -= bytes;
            this.relayChallengeFrames--;
          }
          continue;
        }
        if (pending.preSend) {
          try {
            pending.preSend();
          } catch (error) {
            if (queue.frames.delete(key)) {
              this.relayChallengeBytes -= bytes;
              this.relayChallengeFrames--;
            }
            this.rejectPendingPreSend(dst, env.id, pending, error);
          }
        }
        continue;
      }
      if (ready && this.isRelayQueuedOneWayExpired(entry, now, monoNow)) {
        if (queue.frames.delete(key)) {
          this.relayChallengeBytes -= bytes;
          this.relayChallengeFrames--;
        }
      }
    }
    if ((!queue.standaloneProbe || ready) && queue.frames.size === 0 && this.relayChallenges.get(dst) === queue) {
      this.clearRelayChallenge(dst);
      return false;
    }
    return this.relayChallenges.get(dst) === queue;
  }

  private resendLostLinkOpen(id: string, dst: string): void {
    const pending = this.pending.get(id);
    const lost = pending?.lostLinkOpen;
    if (!pending || !lost || lost.resent || pending.dst !== dst || !pending.hasWritten() || pending.expireIfOverdue()) return;
    if (pending.preSend) {
      try {
        pending.preSend();
      } catch (error) {
        this.rejectPendingPreSend(dst, id, pending, error);
        return;
      }
    }
    lost.resent = true;
    const dispatchResend = () => {
      if (this.pending.get(id) !== pending || pending.expireIfOverdue()) return;
      if (pending.preSend) {
        try {
          pending.preSend();
        } catch (error) {
          this.rejectPendingPreSend(dst, id, pending, error);
          return;
        }
      }
      this.log.info(`device-link re-sending link-open lost with a replaced connection dst=${shortDeviceRef(dst)} request=${id.slice(0, 8)}`);
      try {
        this.sendRoutedEnvelope(lost.envelope, pending.linkGeneration);
        if (pending.linkOpenRetry) pending.linkOpenRetry.lastSentAt = this.monotonicNow();
      } catch { }
    };
    if (pending.preSendAsync) {
      void pending.preSendAsync().then(
        () => dispatchResend(),
        (error) => this.rejectPendingPreSend(dst, id, pending, error),
      );
      return;
    }
    dispatchResend();
  }

  private resendPendingLinkOpen(id: string, dst: string, reason: 'retry' | 'presence', wasOffline = false): void {
    const pending = this.pending.get(id);
    const retry = pending?.linkOpenRetry;
    if (!pending || !retry || pending.dst !== dst || !pending.hasWritten() || pending.expireIfOverdue()) return;
    if (retry.resends >= LINK_OPEN_RETRY_DELAYS_MS.length) return;
    if (this.status !== 'online' || pending.relayLinkRetryVerifying) return;
    if (!isScopedPeer(dst) && this.remoteControlDisabled.has(dst)) return;
    const peerWasOffline = wasOffline || retry.sawOffline === true;
    const minIntervalMs = reason === 'presence' && peerWasOffline
      ? (retry.resends === 0 ? 0 : LINK_OPEN_PRESENCE_RESEND_MIN_AGE_MS)
      : LINK_OPEN_RESEND_MIN_INTERVAL_MS;
    const lastSentAt = retry.lastSentAt ?? retry.firstWriteMonotonicAt();
    if (lastSentAt !== undefined && this.monotonicNow() - lastSentAt < minIntervalMs) return;
    if (reason === 'presence') retry.sawOffline = false;
    const expectedSession = pending.relayLinkRetry?.session;
    if (expectedSession && this.opts.frameAuth?.(this.ws)?.peerChallenge?.session !== expectedSession) {
      this.pending.delete(id);
      this.settleOutboundRouteAttemptsForId(dst, id);
      pending.reject(new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
      return;
    }
    if (pending.preSend) {
      try {
        pending.preSend();
      } catch (error) {
        this.rejectPendingPreSend(dst, id, pending, error);
        return;
      }
    }
    const dispatchResend = () => {
      if (this.pending.get(id) !== pending || pending.expireIfOverdue() || this.status !== 'online') return;
      if (retry.resends >= LINK_OPEN_RETRY_DELAYS_MS.length) return;
      if (!isScopedPeer(dst) && this.remoteControlDisabled.has(dst)) return;
      if (expectedSession && this.opts.frameAuth?.(this.ws)?.peerChallenge?.session !== expectedSession) {
        this.pending.delete(id);
        this.settleOutboundRouteAttemptsForId(dst, id);
        pending.reject(new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
        return;
      }
      if (pending.preSend) {
        try {
          pending.preSend();
        } catch (error) {
          this.rejectPendingPreSend(dst, id, pending, error);
          return;
        }
      }
      try {
        this.sendRoutedEnvelope(retry.envelope, pending.linkGeneration);
        retry.resends += 1;
        retry.lastSentAt = this.monotonicNow();
        this.log.info(`device-link re-sending link-open (${reason}) dst=${shortDeviceRef(dst)} request=${id.slice(0, 8)} attempt=${retry.resends}`);
      } catch { }
    };
    if (pending.preSendAsync) {
      pending.relayLinkRetryVerifying = true;
      void pending.preSendAsync().then(
        () => {
          pending.relayLinkRetryVerifying = false;
          dispatchResend();
        },
        (error) => {
          pending.relayLinkRetryVerifying = false;
          this.rejectPendingPreSend(dst, id, pending, error);
        },
      );
      return;
    }
    dispatchResend();
  }

  private resendPendingLinkOpensOnPresence(dst: string, wasOffline: boolean): void {
    const candidates: Array<[string, PendingRequest]> = [];
    for (const [id, pending] of this.pending) {
      if (pending.expectKind !== 'link-accept' || pending.dst !== dst || !pending.linkOpenRetry) continue;
      candidates.push([id, pending]);
    }
    if (candidates.length === 0) return;
    for (const [id] of candidates) {
      this.resendPendingLinkOpen(id, dst, 'presence', wasOffline);
    }
  }

  private recoverRelayLinkOpen(dst: string, auth: DeviceLinkFrameAuth): void {
    const challenge = auth.peerChallenge;
    if (!challenge || challenge.state(dst) === 'ready') return;
    for (const [id, pending] of this.pending) {
      const retry = pending.relayLinkRetry;
      if (!retry || pending.dst !== dst || !pending.hasWritten() || pending.expireIfOverdue()) continue;
      if (retry.session !== challenge.session) {
        this.pending.delete(id);
        this.settleOutboundRouteAttemptsForId(dst, id);
        pending.reject(new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
        continue;
      }
      if (pending.preSend) {
        try {
          pending.preSend();
        } catch (error) {
          this.rejectPendingPreSend(dst, id, pending, error);
          continue;
        }
      }
      const dispatchRecovery = () => {
        if (this.pending.get(id) !== pending || pending.expireIfOverdue()) return;
        const liveChallenge = this.opts.frameAuth?.(this.ws)?.peerChallenge;
        if (!liveChallenge || retry.session !== liveChallenge.session) {
          this.pending.delete(id);
          this.settleOutboundRouteAttemptsForId(dst, id);
          pending.reject(new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
          return;
        }
        if (pending.preSend) {
          try {
            pending.preSend();
          } catch (error) {
            this.rejectPendingPreSend(dst, id, pending, error);
            return;
          }
        }
        try {
          this.sendRoutedEnvelope(retry.envelope, pending.linkGeneration);
          if (pending.linkOpenRetry) pending.linkOpenRetry.lastSentAt = this.monotonicNow();
        } catch { }
      };
      if (pending.preSendAsync) {
        if (pending.relayLinkRetryVerifying) continue;
        pending.relayLinkRetryVerifying = true;
        void pending.preSendAsync().then(
          () => {
            pending.relayLinkRetryVerifying = false;
            dispatchRecovery();
          },
          (error) => {
            pending.relayLinkRetryVerifying = false;
            this.rejectPendingPreSend(dst, id, pending, error);
          },
        );
        continue;
      }
      dispatchRecovery();
    }
  }

  private ensureRelayChallenge(
    dst: string,
    auth: DeviceLinkFrameAuth,
    options?: { standaloneProbe?: boolean },
  ): RelayChallengeQueue {
    const session = auth.peerChallenge!.session;
    let queue = this.relayChallenges.get(dst);
    if (queue && queue.session !== session) {
      this.clearRelayChallenge(dst, new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
      queue = undefined;
    }
    if (queue) {
      if (options?.standaloneProbe) queue.standaloneProbe = true;
      return queue;
    }
    if (this.relayChallenges.size >= 32) throw new DeviceLinkError('BACKPRESSURE', 'relay authentication queue is full');
    const readyDrainDelay = () => Math.min(RELAY_BURST_INTERVAL_MS, this.timing.transportRetryIntervalMs);
    const retry = () => {
      queue!.timer = null;
      if (this.relayChallenges.get(dst) !== queue) return;
      const current = this.opts.frameAuth?.(this.ws);
      if (current?.peerChallenge?.session !== session) {
        this.clearRelayChallenge(dst, new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
        return;
      }
      const ready = current.peerChallenge?.state(dst) === 'ready';
      if (!ready
        && (Date.now() - queue!.startedAt >= this.timing.requestTimeoutMs
          || this.monotonicNow() - queue!.startedMonotonicAt >= this.timing.requestTimeoutMs)) {
        this.clearRelayChallenge(dst, new DeviceLinkError('BACKPRESSURE', 'relay authentication timed out before socket write'));
        return;
      }
      if (!this.pruneRelayChallengeQueue(dst, queue!, ready)) return;
      try {
        if (ready) this.flushRelayChallenge(dst, current);
        else this.probeRelayChallenge(dst, queue!);
      } catch { }
      if (this.relayChallenges.get(dst) !== queue) return;
      const delay = current.peerChallenge?.state(dst) === 'ready'
        ? readyDrainDelay()
        : Math.min(1_000, Math.max(100, this.timing.transportRetryIntervalMs));
      if (queue!.timer) clearTimeout(queue!.timer);
      queue!.timer = setTimeout(retry, delay);
    };
    const rescheduleReadyDrain = () => {
      if (this.relayChallenges.get(dst) !== queue) return;
      if (this.opts.frameAuth?.(this.ws)?.peerChallenge?.state(dst) !== 'ready') return;
      if (queue!.timer) clearTimeout(queue!.timer);
      queue!.timer = setTimeout(retry, readyDrainDelay());
    };
    queue = {
      session,
      id: createRequestId(),
      startedAt: Date.now(),
      startedMonotonicAt: this.monotonicNow(),
      lastProbeAt: -Infinity,
      timer: null,
      standaloneProbe: options?.standaloneProbe === true,
      rescheduleReadyDrain,
      frames: new Map(),
    };
    this.relayChallenges.set(dst, queue);
    queue.timer = setTimeout(retry, Math.min(1_000, Math.max(100, this.timing.transportRetryIntervalMs)));
    return queue;
  }

  private probeRelayChallenge(dst: string, queue: RelayChallengeQueue): void {
    if (this.monotonicNow() - queue.lastProbeAt < 100) return;
    queue.lastProbeAt = this.monotonicNow();
    this.sendEnvelope({ v: PROTOCOL_VERSION, kind: 'push', id: queue.id, dst,
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'request' } } });
  }

  private clearRelayChallenge(dst: string, error?: DeviceLinkError): RelayChallengeQueue | undefined {
    const queue = this.relayChallenges.get(dst);
    if (!queue) return;
    this.relayChallenges.delete(dst);
    if (queue.timer) clearTimeout(queue.timer);
    for (const { env, bytes, pending } of queue.frames.values()) {
      this.relayChallengeBytes -= bytes;
      this.relayChallengeFrames--;
      if (error && pending && env.id && this.pending.get(env.id) === pending) {
        this.pending.delete(env.id);
        this.settleOutboundRouteAttemptsForId(dst, env.id);
        this.dropReliablePendingForRequest(dst, env.id);
        pending.reject(error);
      }
    }
    return queue;
  }

  private cancelRelayQueuedControl(dst: string, outboundOnly = false): void {
    const queue = this.relayChallenges.get(dst);
    if (!queue) return;
    for (const [key, { env, bytes, pending }] of queue.frames) {
      if (outboundOnly ? env.kind !== 'invoke' && env.kind !== 'link-open' : isUnlinkedLegacyEnvelope(env)) continue;
      queue.frames.delete(key);
      this.relayChallengeBytes -= bytes;
      this.relayChallengeFrames--;
      if (env.id) this.settleOutboundRouteAttemptsForId(dst, env.id);
      if (pending && env.id && this.pending.get(env.id) === pending) {
        this.pending.delete(env.id);
        pending.reject(new DeviceLinkError('LINK_NOT_OPEN', 'control link closed before socket write'));
      }
    }
  }

  private flushRelayChallenge(dst: string, auth: DeviceLinkFrameAuth): void {
    const queue = this.relayChallenges.get(dst);
    if (!queue) return;
    if (queue.session !== auth.peerChallenge?.session) {
      this.clearRelayChallenge(dst, new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
      return;
    }
    const remove = (key: string, bytes: number) => {
      if (!queue.frames.delete(key)) return;
      this.relayChallengeBytes -= bytes;
      this.relayChallengeFrames--;
    };
    const cleanupQueueIfEmpty = () => {
      if (this.relayChallenges.get(dst) !== queue || queue.frames.size > 0) return;
      const currentState = this.opts.frameAuth?.(this.ws)?.peerChallenge?.state(dst);
      if (!queue.standaloneProbe || currentState === 'ready') {
        this.clearRelayChallenge(dst);
      }
    };
    const checkBeforeWrite = (pending: PendingRequest) => {
      if (!pending.hasWritten()) pending.beforeDispatch?.();
      pending.preSend?.();
    };
    for (const [key, entry] of queue.frames) {
      const { env, bytes, pending, sendGuard } = entry;
      if (this.relayChallenges.get(dst) !== queue) return;
      if (this.opts.frameAuth?.(this.ws)?.peerChallenge?.session !== queue.session) {
        this.clearRelayChallenge(dst, new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'));
        return;
      }
      if (pending && (this.pending.get(env.id!) !== pending || pending.expireIfOverdue?.())) {
        remove(key, bytes);
        continue;
      }
      if (!pending && this.isRelayQueuedOneWayExpired(entry)) {
        remove(key, bytes);
        continue;
      }
      if (sendGuard && !sendGuard.isAuthorized()) {
        remove(key, bytes);
        if (env.kind === 'invoke-result' && sendGuard.revokedPayload) {
          try {
            this.sendEnvelope({ ...env, payload: sendGuard.revokedPayload });
          } catch {
          }
        }
        continue;
      }
      if (pending) {
        try {
          checkBeforeWrite(pending);
        } catch (error) {
          remove(key, bytes);
          if (env.id) this.rejectPendingPreSend(dst, env.id, pending, error);
          continue;
        }
      }
      if (pending?.preSendAsync) {
        if (entry.verifying) continue;
        entry.verifying = true;
        const queuedSession = queue.session;
        void (async () => {
          try {
            await pending.preSendAsync!();
          } catch (error) {
            entry.verifying = false;
            if (this.relayChallenges.get(dst) === queue && queue.frames.get(key) === entry) {
              remove(key, bytes);
              cleanupQueueIfEmpty();
            }
            if (env.id) this.rejectPendingPreSend(dst, env.id, pending, error);
            return;
          }
          entry.verifying = false;
          if (this.relayChallenges.get(dst) !== queue || queue.frames.get(key) !== entry) return;
          if (this.pending.get(env.id!) !== pending || pending.expireIfOverdue?.()) {
            remove(key, bytes);
            cleanupQueueIfEmpty();
            return;
          }
          if (this.opts.frameAuth?.(this.ws)?.peerChallenge?.session !== queuedSession) {
            remove(key, bytes);
            cleanupQueueIfEmpty();
            if (env.id) {
              this.rejectPendingPreSend(
                dst,
                env.id,
                pending,
                new DeviceLinkError('NOT_CONNECTED', 'relay signing identity changed'),
              );
            }
            return;
          }
          try {
            checkBeforeWrite(pending);
          } catch (error) {
            remove(key, bytes);
            cleanupQueueIfEmpty();
            if (env.id) this.rejectPendingPreSend(dst, env.id, pending, error);
            return;
          }
          try {
            if (this.sendEnvelope(env, true, sendGuard)) {
              remove(key, bytes);
              pending.noteFirstWrite?.();
              cleanupQueueIfEmpty();
            }
          } catch (error) {
            if (error instanceof DeviceLinkError && error.code === 'BACKPRESSURE') {
              queue.rescheduleReadyDrain();
              return;
            }
            remove(key, bytes);
            cleanupQueueIfEmpty();
            if (this.pending.get(env.id!) === pending) {
              this.pending.delete(env.id!);
              this.settleOutboundRouteAttemptsForId(dst, env.id!);
              this.dropReliablePendingForRequest(dst, env.id!);
              pending.reject(
                error instanceof DeviceLinkError
                  ? error
                  : new DeviceLinkError('NOT_CONNECTED', 'socket write failed'),
              );
            }
          }
        })();
        continue;
      }
      try {
        if (this.sendEnvelope(env, true, sendGuard)) {
          remove(key, bytes);
          pending?.noteFirstWrite?.();
        }
      } catch (error) {
        if (error instanceof DeviceLinkError && error.code === 'BACKPRESSURE') {
          queue.rescheduleReadyDrain();
          continue;
        }
        remove(key, bytes);
        if (pending && this.pending.get(env.id!) === pending) {
          this.pending.delete(env.id!);
          this.settleOutboundRouteAttemptsForId(dst, env.id!);
          this.dropReliablePendingForRequest(dst, env.id!);
          pending.reject(error instanceof DeviceLinkError ? error : new DeviceLinkError('NOT_CONNECTED', 'socket write failed'));
        }
      }
    }
    if (queue.frames.size === 0) this.clearRelayChallenge(dst);
    this.retryPending(dst, { ignoreInterval: false, onlyUnsent: true });
  }

  private assertTransportAllowed(): void {
    if (this.opts.transportAllowed?.() === false) {
      throw new TransportDisabledError('CHANNEL_NOT_ALLOWED', 'Transport disabled by current host policy');
    }
  }

  private sendEnvelope(
    env: Envelope,
    allowAuthenticationQueue = true,
    sendGuard?: WireFrameSendGuard,
    preSerialized?: PreSerializedWireFrame,
  ): boolean {
    this.assertTransportAllowed();
    const resolveReplacementEnvelope = (guard: WireFrameSendGuard): Envelope | null => {
      if (guard.replacementEnvelope !== undefined) return guard.replacementEnvelope;
      if (env.kind === 'invoke-result' && guard.revokedPayload) {
        return { ...env, payload: guard.revokedPayload };
      }
      return null;
    };
    let handoffOnClose = sendGuard?.handoffOnClose === true;
    let envReplaced = false;
    if (sendGuard && !sendGuard.isAuthorized()) {
      const replacementEnv = resolveReplacementEnvelope(sendGuard);
      if (replacementEnv) {
        env = replacementEnv;
        sendGuard = undefined;
        handoffOnClose = true;
        envReplaced = true;
      } else {
        return false;
      }
    }
    const ws = this.ws;
    if (!ws) throw new DeviceLinkError('NOT_CONNECTED', 'no active connection');
    const support = this.scopeSupport();
    let wire = encodeScopedEnvelope(env, support);
    let canReusePreSerialized = Boolean(
      preSerialized
      && !envReplaced
      && (
        (wire === env && preSerialized.sameAsRaw)
        || (preSerialized.scope.sharedTask === support.sharedTask
          && preSerialized.scope.providerShare === support.providerShare
          && preSerialized.scope.deviceShare === support.deviceShare)
      ),
    );
    let frameAuthForReplacement: DeviceLinkFrameAuth | null | undefined;
    if (wire.dst && ROUTED_KINDS.has(wire.kind)) {
      const frameAuth = this.opts.frameAuth?.(ws);
      frameAuthForReplacement = frameAuth;
      if (frameAuth?.peerChallenge && !relayAuthHandshake(wire) && frameAuth.peerChallenge.state(wire.dst) !== 'ready') {
        const bytes = canReusePreSerialized ? preSerialized!.bytes : byteLength(JSON.stringify(wire));
        if (bytes > MAX_FRAME_BYTES) throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'frame exceeds relay authentication budget');
        const queue = this.ensureRelayChallenge(wire.dst, frameAuth, !allowAuthenticationQueue ? { standaloneProbe: true } : undefined);
        if (!allowAuthenticationQueue) {
          this.probeRelayChallenge(wire.dst, queue);
          return false;
        }
        const key = `${wire.kind}:${wire.id ?? ''}`;
        if (!queue.frames.has(key)) {
          if (this.relayChallengeFrames >= 256 || this.relayChallengeBytes + bytes > 2 * MAX_FRAME_BYTES) {
            throw new DeviceLinkError('BACKPRESSURE', 'relay authentication queue is full');
          }
          queue.frames.set(key, {
            env,
            bytes,
            pending: env.id ? this.pending.get(env.id) : undefined,
            enqueuedAt: Date.now(),
            enqueuedMonotonicAt: this.monotonicNow(),
            ...(sendGuard
              ? { sendGuard }
              : handoffOnClose
                ? { sendGuard: { isAuthorized: () => true, handoffOnClose: true } }
                : {}),
          });
          this.relayChallengeFrames++;
          this.relayChallengeBytes += bytes;
        }
        this.probeRelayChallenge(wire.dst, queue);
        return false;
      }
      const auth = frameAuth?.sign(wire);
      if (auth !== undefined) {
        wire = { ...wire, auth } as Envelope;
        canReusePreSerialized = false;
      }
    }
    const text = canReusePreSerialized ? preSerialized!.text : JSON.stringify(wire);
    const frameBytes = canReusePreSerialized ? preSerialized!.bytes : byteLength(text);
    if (frameBytes > MAX_FRAME_BYTES) {
      throw new DeviceLinkError('PAYLOAD_TOO_LARGE', `frame exceeds ${MAX_FRAME_BYTES} bytes`);
    }
    this.assertWebSocketCapacity(frameBytes);
    this.assertTransportAllowed();
    const data = isBusinessTraffic(env) && !parseTransportAck(env) && !relayAuthHandshake(env);
    const burstBudget = data ? this.relayBurstBudgetForSend() : null;
    const legacyData = allowAuthenticationQueue && data;
    const peerId = env.dst ?? '';
    if (legacyData && burstBudget && !burstBudget.take(peerId, 1, this.getRelayBurstPeers(peerId), this.monotonicNow())) {
      throw new DeviceLinkError('BACKPRESSURE', 'relay frame burst budget is full');
    }
    let wireGuard: WsWireGuard | undefined;
    if (sendGuard && !sendGuard.handoffOnClose) {
      let replacementText: string | null = null;
      const replacementEnv = resolveReplacementEnvelope(sendGuard);
      if (replacementEnv) {
        let replacementWire = encodeScopedEnvelope(replacementEnv, this.scopeSupport());
        if (replacementWire.dst && ROUTED_KINDS.has(replacementWire.kind)) {
          const auth = frameAuthForReplacement?.sign(replacementWire);
          if (auth !== undefined) replacementWire = { ...replacementWire, auth } as Envelope;
        }
        const candidate = JSON.stringify(replacementWire);
        if (byteLength(candidate) <= MAX_FRAME_BYTES) {
          replacementText = candidate;
        }
      }
      wireGuard = {
        isAuthorized: sendGuard.isAuthorized,
        ...(sendGuard.wireEpochs?.length ? { epochs: sendGuard.wireEpochs } : {}),
        replacement: replacementText,
      };
    }
    try {
      if (wireGuard && ws.sendGuarded) ws.sendGuarded(text, wireGuard);
      else if (handoffOnClose && ws.sendGuarded) ws.sendGuarded(text, { isAuthorized: () => false, replacement: text });
      else ws.send(text);
    }
    catch (error) {
      if (legacyData) burstBudget?.refund(peerId, 1);
      if (env.kind === 'presence-set' && error instanceof Error && error.constructor === Error
        && error.message === 'AGENT_NET_OWNER_CHANGED') {
        throw new PresenceOwnerChangedError('AGENT_NET_OWNER_CHANGED', { cause: error });
      }
      throw error;
    }
    if (data) burstBudget?.noteWrite(peerId, this.monotonicNow());
    return true;
  }

  private sendRoutedEnvelope(
    env: Envelope,
    linkGeneration?: number,
    requirePhysicalWrite = false,
    sendGuard?: WireFrameSendGuard,
    preSerialized?: PreSerializedWireFrame,
  ): string | undefined {
    if (!env.dst) {
      this.sendEnvelope(env, true, sendGuard, preSerialized);
      return env.id;
    }
    const routed: Envelope = env.id ? env : { ...env, id: createRequestId() };
    const generation = linkGeneration ?? this.getPeerLinkGeneration(env.dst);
    this.rememberOutboundRouteGeneration(routed.id!, env.dst, generation);
    try {
      const written = this.sendEnvelope(routed, !requirePhysicalWrite, sendGuard, env.id ? preSerialized : undefined);
      if (written) this.pending.get(routed.id!)?.noteFirstWrite?.();
      else if (requirePhysicalWrite) throw new DeviceLinkError('BACKPRESSURE', 'awaiting relay authentication');
    } catch (err) {
      const request = this.pending.get(routed.id!);
      if (request && !(err instanceof DeviceLinkError)) request.writeFailed = true;
      this.rollbackOutboundRouteGeneration(routed.id!, env.dst, generation);
      throw err;
    }
    return routed.id;
  }

  private sendBestEffortRoutedEnvelope(
    env: Envelope,
    linkGeneration?: number,
    sendGuard?: OutboundSendGuard,
  ): void {
    const routedId = this.sendRoutedEnvelope(env, linkGeneration, false, sendGuard);
    if (env.dst && routedId) this.settleOutboundRouteAttemptsForId(env.dst, routedId);
  }

  private rememberOutboundRouteGeneration(
    id: string,
    deviceId: string,
    linkGeneration: number,
  ): void {
    let peerAttempts = this.outboundRouteGenerationByPeer.get(deviceId);
    const generationRuns = peerAttempts?.get(id);
    if (!generationRuns) {
      let totalIds = 0;
      for (const attempts of this.outboundRouteGenerationByPeer.values()) {
        totalIds += attempts.size;
      }
      if (
        (peerAttempts?.size ?? 0) >= MAX_OUTBOUND_ROUTE_IDS_PER_PEER
        || totalIds >= MAX_OUTBOUND_ROUTE_IDS_TOTAL
      ) {
        throw new DeviceLinkError(
          'BACKPRESSURE',
          `route attempt history is full for peer ${shortDeviceRef(deviceId)}`,
        );
      }
      if (!peerAttempts) {
        peerAttempts = new Map();
        this.outboundRouteGenerationByPeer.set(deviceId, peerAttempts);
      }
      peerAttempts.set(id, [{ linkGeneration, count: 1 }]);
      return;
    }
    const latest = generationRuns.at(-1);
    if (latest?.linkGeneration === linkGeneration) {
      latest.count += 1;
      return;
    }
    if (generationRuns.length >= MAX_OUTBOUND_ROUTE_GENERATION_RUNS_PER_ID) {
      throw new DeviceLinkError(
        'BACKPRESSURE',
        `route generation history is full for peer ${shortDeviceRef(deviceId)}`,
      );
    }
    generationRuns.push({ linkGeneration, count: 1 });
  }

  private consumeOutboundRouteGeneration(id: string, deviceId?: string): number | undefined {
    const ledgers = [
      this.settledOutboundRouteGenerationByPeer,
      this.outboundRouteGenerationByPeer,
    ];
    let resolvedDeviceId = deviceId;
    let owningLedger: typeof this.outboundRouteGenerationByPeer | undefined;
    let peerAttempts: Map<string, Array<{ linkGeneration: number; count: number }>> | undefined;
    for (const ledger of ledgers) {
      if (resolvedDeviceId) {
        const candidate = ledger.get(resolvedDeviceId);
        if (candidate?.has(id)) {
          owningLedger = ledger;
          peerAttempts = candidate;
          break;
        }
        continue;
      }
      for (const [candidateDeviceId, candidateAttempts] of ledger) {
        if (!candidateAttempts.has(id)) continue;
        resolvedDeviceId = candidateDeviceId;
        owningLedger = ledger;
        peerAttempts = candidateAttempts;
        break;
      }
      if (peerAttempts) break;
    }
    const generationRuns = peerAttempts?.get(id);
    const first = generationRuns?.[0];
    if (
      !owningLedger
      || !peerAttempts
      || !generationRuns
      || !first
      || !resolvedDeviceId
    ) return undefined;
    const linkGeneration = first.linkGeneration;
    first.count -= 1;
    if (first.count === 0) generationRuns.shift();
    if (generationRuns.length === 0) peerAttempts.delete(id);
    if (peerAttempts.size === 0) owningLedger.delete(resolvedDeviceId);
    return linkGeneration;
  }

  private discardOutboundRouteAttemptsBeforeGeneration(
    deviceId: string,
    minimumGeneration: number,
  ): void {
    for (const ledger of [
      this.outboundRouteGenerationByPeer,
      this.settledOutboundRouteGenerationByPeer,
    ]) {
      const peerAttempts = ledger.get(deviceId);
      if (!peerAttempts) continue;
      for (const [id, generationRuns] of peerAttempts) {
        const retained = generationRuns.filter(
          (run) => run.linkGeneration >= minimumGeneration,
        );
        if (retained.length === 0) {
          peerAttempts.delete(id);
        } else if (retained.length !== generationRuns.length) {
          peerAttempts.set(id, retained);
        }
      }
      if (peerAttempts.size === 0) ledger.delete(deviceId);
    }
  }

  private discardOutboundRouteAttemptsForId(deviceId: string, id: string): void {
    for (const ledger of [
      this.outboundRouteGenerationByPeer,
      this.settledOutboundRouteGenerationByPeer,
    ]) {
      const peerAttempts = ledger.get(deviceId);
      if (!peerAttempts) continue;
      peerAttempts.delete(id);
      if (peerAttempts.size === 0) ledger.delete(deviceId);
    }
  }

  private settleOutboundRouteAttemptsForId(deviceId: string, id: string): void {
    const activePeerAttempts = this.outboundRouteGenerationByPeer.get(deviceId);
    const activeRuns = activePeerAttempts?.get(id);
    if (!activePeerAttempts || !activeRuns) return;
    activePeerAttempts.delete(id);
    if (activePeerAttempts.size === 0) this.outboundRouteGenerationByPeer.delete(deviceId);

    let settledPeerAttempts = this.settledOutboundRouteGenerationByPeer.get(deviceId);
    if (!settledPeerAttempts) {
      settledPeerAttempts = new Map();
      this.settledOutboundRouteGenerationByPeer.set(deviceId, settledPeerAttempts);
    }
    const settledRuns = settledPeerAttempts.get(id) ?? [];
    for (const run of activeRuns) {
      const latest = settledRuns.at(-1);
      if (latest?.linkGeneration === run.linkGeneration) {
        latest.count += run.count;
      } else {
        settledRuns.push({ ...run });
      }
    }
    while (settledRuns.length > MAX_OUTBOUND_ROUTE_GENERATION_RUNS_PER_ID) {
      settledRuns.shift();
    }
    settledPeerAttempts.delete(id);
    settledPeerAttempts.set(id, settledRuns);
    this.trimSettledOutboundRouteHistory();
  }

  private trimSettledOutboundRouteHistory(): void {
    for (const [deviceId, peerAttempts] of this.settledOutboundRouteGenerationByPeer) {
      while (peerAttempts.size > MAX_SETTLED_OUTBOUND_ROUTE_IDS_PER_PEER) {
        const oldestId = peerAttempts.keys().next().value as string | undefined;
        if (!oldestId) break;
        peerAttempts.delete(oldestId);
      }
      if (peerAttempts.size === 0) this.settledOutboundRouteGenerationByPeer.delete(deviceId);
    }
    let totalIds = 0;
    for (const attempts of this.settledOutboundRouteGenerationByPeer.values()) {
      totalIds += attempts.size;
    }
    if (totalIds <= MAX_SETTLED_OUTBOUND_ROUTE_IDS_TOTAL) return;
    for (const [deviceId, peerAttempts] of this.settledOutboundRouteGenerationByPeer) {
      while (peerAttempts.size > 0 && totalIds > MAX_SETTLED_OUTBOUND_ROUTE_IDS_TOTAL) {
        const oldestId = peerAttempts.keys().next().value as string | undefined;
        if (!oldestId) break;
        peerAttempts.delete(oldestId);
        totalIds -= 1;
      }
      if (peerAttempts.size === 0) this.settledOutboundRouteGenerationByPeer.delete(deviceId);
      if (totalIds <= MAX_SETTLED_OUTBOUND_ROUTE_IDS_TOTAL) break;
    }
  }

  private rollbackOutboundRouteGeneration(
    id: string,
    deviceId: string,
    linkGeneration: number,
  ): void {
    const peerAttempts = this.outboundRouteGenerationByPeer.get(deviceId);
    const generationRuns = peerAttempts?.get(id);
    const latest = generationRuns?.at(-1);
    if (!peerAttempts || !generationRuns || latest?.linkGeneration !== linkGeneration) return;
    latest.count -= 1;
    if (latest.count === 0) generationRuns.pop();
    if (generationRuns.length === 0) peerAttempts.delete(id);
    if (peerAttempts.size === 0) this.outboundRouteGenerationByPeer.delete(deviceId);
  }

  private assertWebSocketCapacity(additionalBytes: number): void {
    const ws = this.ws;
    if (!ws) throw new DeviceLinkError('NOT_CONNECTED', 'no active connection');
    if (
      typeof ws.bufferedAmount === 'number'
      && ws.bufferedAmount + additionalBytes > MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES
    ) {
      throw new DeviceLinkError('BACKPRESSURE', 'websocket send buffer is full');
    }
  }

  private isPeerSendReady(peer: PeerTransportState): boolean {
    return peer.sendPhase === 'ready';
  }

  private isPeerLinkReady(peer: PeerTransportState): boolean {
    return this.isPeerSendReady(peer) && peer.receiveReady;
  }

  private setSendPhase(peer: PeerTransportState, phase: ReliableSendPhase): void {
    if (peer.sendPhase !== phase) {
      peer.sendPhaseSince = phase === 'down' && peer.linkDown ? peer.linkDown.since : this.monotonicNow();
    }
    if (phase === 'ready') peer.linkDown = undefined;
    peer.sendPhase = phase;
  }

  private markPeerLinkDown(peer: PeerTransportState, reason: LinkDownReason,
    mode: 'full' | 'crossed-timeout' = 'full'): void {
    peer.linkDown ??= { reason, since: this.monotonicNow() };
    peer.controllerOpen = undefined;
    if (peer.sendPhase !== 'down') this.cancelStalledPeerTimer(peer);
    let dst: string | undefined;
    for (const [id, state] of this.peerTransport) if (state === peer) {
      dst = id;
      this.clearSameAccountDirectGrace(id);
      this.detachDirectPath(id, 'link-closed');
      this.clearProviderShareDirectLease(id);
      this.providerShareLocalAddresses.delete(id);
      break;
    }
    const crossedConfirmation = mode === 'crossed-timeout' ? peer.pendingLinkConfirmation : null;
    peer.duplicateOpenRepair = null;
    if (!crossedConfirmation) peer.acceptedInboundLinkOpen = null;
    peer.confirmedGapRepair = null;
    if (!crossedConfirmation && peer.pendingLinkConfirmation?.timer) {
      clearTimeout(peer.pendingLinkConfirmation.timer);
    }
    if (peer.outboundLinkConfirmationAck?.timer) {
      clearTimeout(peer.outboundLinkConfirmationAck.timer);
    }
    if (crossedConfirmation) crossedConfirmation.previousSendPhase = 'down';
    this.setSendPhase(peer, crossedConfirmation ? 'awaiting-confirm' : 'down');
    peer.receiveReady = false;
    peer.pendingLinkConfirmation = crossedConfirmation;
    peer.outboundLinkConfirmationAck = null;
    peer.directBufferWait = undefined;
    peer.lastInboundPath = 'relay';
    if (dst) this.scheduleStalledPeerRecovery(dst, peer);
  }

  private getPeerTransport(dst: string): PeerTransportState {
    let peer = this.peerTransport.get(dst);
    if (!peer) {
      peer = {
        streamId: createRequestId(),
        remoteStreamId: null,
        remoteBaseSeq: 1,
        nextSeq: 1,
        reliable: false,
        sendPhase: 'down',
        sendPhaseSince: this.monotonicNow(),
        linkDown: { reason: 'new', since: this.monotonicNow() },
        receiveReady: false,
        pendingLinkConfirmation: null,
        outboundLinkConfirmationAck: null,
        explicitlyClosed: false,
        linkAcceptedInbound: false,
        linkOpenedOutbound: false,
        outboundExplicitlyClosed: false,
        supportsTransportTimeoutClose: false,
        unlinkedLegacyResponses: new Map(),
        pending: new Map(),
        pendingBytes: 0,
        retryTimer: null,
        receive: new Map(),
        highestAckSeq: 0,
        lastReplayEpoch: this.connEpoch,
        lastReplayRemoteStreamId: null,
        duplicateOpenRepair: null,
        acceptedInboundLinkOpen: null,
        confirmedGapRepair: null,
        lastDuplicateOpenRepairSeq: 0,
        lastDuplicateOpenRepairAt: Number.NEGATIVE_INFINITY,
        recoveryNeedsAck: false,
        recoveryFramesSent: 0,
        rtt: { srttMs: null, rttVarMs: 0 },
        recoveryTrace: null,
        stalledBypassHead: null,
        pushAdmissionDropCount: 0,
        pushAdmissionDropLogAt: 0,
        linkGeneration: 0,
        lastInboundPath: 'relay',
        lastBusinessSentAt: null,
        lastBusinessReceivedAt: null,
        lastFrameReceivedAt: Number.NEGATIVE_INFINITY,
      };
      this.peerTransport.set(dst, peer);
    }
    return peer;
  }

  private rememberUnlinkedLegacyResponse(
    peer: PeerTransportState, requestId: string, kind: 'subscription' | 'other',
  ): void {
    peer.unlinkedLegacyResponses.delete(requestId);
    peer.unlinkedLegacyResponses.set(requestId, kind);
    while (peer.unlinkedLegacyResponses.size > MAX_UNLINKED_LEGACY_RESPONSE_IDS) {
      const oldest = peer.unlinkedLegacyResponses.keys().next().value as string | undefined;
      if (!oldest) break;
      peer.unlinkedLegacyResponses.delete(oldest);
    }
  }

  private getReceiveStream(
    peer: PeerTransportState,
    streamId: string,
    baseSeq = 1,
  ): ReceiveStreamState {
    let stream = peer.receive.get(streamId);
    if (!stream) {
      if (peer.receive.size >= MAX_TRANSPORT_REASSEMBLIES) {
        const oldest = peer.receive.keys().next().value as string | undefined;
        if (oldest) peer.receive.delete(oldest);
      }
      stream = {
        lastDeliveredSeq: Math.max(0, baseSeq - 1),
        requestedBaseSeq: baseSeq,
        deliveringSeq: null,
        assemblies: new Map(),
        ready: new Map(),
        bufferedBytes: 0,
        drain: null,
        drainRequested: false,
      };
      peer.receive.set(streamId, stream);
    } else {
      this.advanceReceiveStreamBase(stream, baseSeq);
    }
    return stream;
  }

  private advanceReceiveStreamBase(stream: ReceiveStreamState, baseSeq: number): void {
    stream.requestedBaseSeq = Math.max(stream.requestedBaseSeq, baseSeq);
    this.applyReceiveStreamBase(stream);
  }

  private applyReceiveStreamBase(stream: ReceiveStreamState): void {
    const baseSeq = stream.requestedBaseSeq;
    const target = Math.max(0, baseSeq - 1);
    if (target <= stream.lastDeliveredSeq) return;
    if (stream.deliveringSeq !== null && stream.deliveringSeq < baseSeq) return;
    for (const [seq, assembly] of stream.assemblies) {
      if (seq >= baseSeq) continue;
      stream.assemblies.delete(seq);
      stream.bufferedBytes -= assembly.bytes;
    }
    for (const [seq, ready] of stream.ready) {
      if (seq >= baseSeq) continue;
      stream.ready.delete(seq);
      stream.bufferedBytes -= ready.bytes;
    }
    stream.lastDeliveredSeq = target;
  }

  private resumeReceiveStreams(src: string, peer: PeerTransportState): void {
    for (const [streamId, stream] of peer.receive) {
      this.applyReceiveStreamBase(stream);
      if (!stream.ready.has(stream.lastDeliveredSeq + 1)) continue;
      void this.drainTransportStream(src, streamId, stream).catch((err) => {
        this.log.error('device-link reliable stream resume failed', err);
      });
    }
  }

  private setPeerCapabilities(
    dst: string,
    capabilities?: readonly string[],
    remoteStreamId?: string,
    remoteBaseSeq?: number,
    source: 'inbound-open' | 'outbound-accept' = 'inbound-open',
  ): void {
    const peer = this.getPeerTransport(dst);
    this.resumeDirectSignaling(dst);
    if (source === 'outbound-accept') {
      peer.supportsGithubRead = capabilities?.includes(DEVICE_LINK_CAPABILITY_GITHUB_READ_V1) === true;
      peer.supportsViewPackages = capabilities?.includes('view-package-v1') === true;
    } else if (remoteStreamId && remoteStreamId !== peer.remoteStreamId) {
      peer.supportsViewPackages = false;
    }
    if (this.directNegotiator && this.opts.directRuntimeEnabled?.() !== false && capabilities?.includes(DIRECT_LINK_CAPABILITY)
      && (!isScopedPeer(dst) || (isProviderSharePeer(dst)
        && capabilities.includes(PROVIDER_SHARE_DIRECT_CAPABILITY)))) {
      this.directPeerSupport.add(dst);
    } else {
      this.directPeerSupport.delete(dst);
      this.directNegotiator?.forget(dst);
      if (isProviderSharePeer(dst)) this.clearProviderShareDirectLease(dst);
      this.detachDirectPath(dst, 'not-eligible');
    }
    const reliable = (
      Array.isArray(capabilities)
      && capabilities.includes(DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT)
    );
    if (source === 'inbound-open') {
      peer.supportsTransportTimeoutClose = (
        Array.isArray(capabilities)
        && capabilities.includes(DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE)
      );
    }
    const nextRemoteStreamId = reliable && typeof remoteStreamId === 'string' && remoteStreamId
      ? remoteStreamId
      : null;
    peer.acceptsAckV2 = reliable && !isScopedPeer(dst)
      && capabilities!.includes(DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2);
    peer.acceptsReadDeadline = reliable && !isScopedPeer(dst)
      && capabilities!.includes(DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1);
    if (source === 'inbound-open') {
      this.setPeerPushDeflate(dst, peer, !isScopedPeer(dst) && reliable
        ? acceptedPushDeflateDictionaries(capabilities!) : []);
    } else if (peer.remoteStreamId !== nextRemoteStreamId) {
      this.setPeerPushDeflate(dst, peer, []);
    }
    const nextRemoteBaseSeq = reliable && Number.isSafeInteger(remoteBaseSeq) && remoteBaseSeq! > 0
      ? remoteBaseSeq!
      : 1;
    if (peer.remoteStreamId !== nextRemoteStreamId) {
      this.directNegotiator?.forget(dst);
      this.detachDirectPath(dst, 'link-closed');
      peer.receive.clear();
      peer.duplicateOpenRepair = null;
      peer.confirmedGapRepair = null;
    }
    if (peer.reliable && !reliable) {
      this.abandonReliablePending(dst, 'peer no longer supports reliable transport');
    }
    if (!reliable) {
      this.markPeerLinkDown(peer, 'renegotiated');
    } else {
      peer.receiveReady = false;
    }
    peer.reliable = reliable;
    peer.explicitlyClosed = false;
    peer.remoteStreamId = nextRemoteStreamId;
    peer.remoteBaseSeq = nextRemoteBaseSeq;
    if (nextRemoteStreamId) {
      this.getReceiveStream(peer, nextRemoteStreamId, nextRemoteBaseSeq);
    }
  }

  private addLocalCapabilities(dst: string, payload: unknown): unknown {
    if (!isRecord(payload)) return payload;
    if (!('controllerName' in payload) && !('protocolVersion' in payload)) return payload;
    return {
      ...payload,
      capabilities: this.mergeCapabilities(payload.capabilities, [
        ...(this.opts.transportCapabilities?.() ?? []),
        DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
        ...(this.directNegotiator && this.opts.directRuntimeEnabled?.() !== false && (!isScopedPeer(dst) || isProviderSharePeer(dst))
          ? [DIRECT_LINK_CAPABILITY] : []),
        ...(this.directNegotiator && this.opts.directRuntimeEnabled?.() !== false && isProviderSharePeer(dst) ? [PROVIDER_SHARE_DIRECT_CAPABILITY] : []),
        ...(this.opts.transferCodec?.inflateRawBase64 && !isScopedPeer(dst) && !this.pushDeflateRejectedPeers.has(dst)
          ? pushDeflateCapabilities() : []),
        ...(!isScopedPeer(dst) ? this.transportEncodingCapabilities() : []),
      ]),
      transportStreamId: typeof payload.transportStreamId === 'string'
        ? payload.transportStreamId
        : this.getPeerTransport(dst).streamId,
      transportBaseSeq: this.getTransportBaseSeq(this.getPeerTransport(dst)),
    };
  }

  private getTransportBaseSeq(peer: PeerTransportState): number {
    return peer.pending.keys().next().value as number | undefined
      ?? peer.nextSeq;
  }

  private mergeCapabilities(
    current: unknown,
    additions: readonly string[],
  ): string[] {
    const result = Array.isArray(current)
      ? current.filter((value): value is string => typeof value === 'string')
      : [];
    for (const addition of additions) {
      if (!result.includes(addition)) result.push(addition);
    }
    return result;
  }

  private static sameLinkRequest(expected: string, received: string | undefined, prefix?: boolean): boolean {
    return received !== undefined && (received === expected || (prefix === true && received.length >= 8 && expected.startsWith(received)));
  }

  private transportEncodingCapabilities(): string[] {
    return [DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2, DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1];
  }

  private scheduleDelayedAck(src: string, streamId: string, stream: ReceiveStreamState): void {
    if (stream.delayedAckTimer) return;
    const timer = setTimeout(() => {
      this.delayedAckTimers.delete(timer);
      if (stream.delayedAckTimer !== timer) return;
      stream.delayedAckTimer = null;
      if (this.stopped || !this.isReceiveStreamActive(src, streamId, stream)) return;
      this.sendTransportAck(src, streamId, stream.lastDeliveredSeq, undefined, true);
    }, TRANSPORT_DELAYED_ACK_MS);
    stream.delayedAckTimer = timer;
    this.delayedAckTimers.set(timer, stream);
  }

  private sendTransportAck(
    dst: string,
    streamId: string,
    ackSeq: number,
    linkRequestId?: string,
    fromDelayTimer = false,
  ): boolean {
    if (this.opts.transportAllowed?.() === false) return false;
    const peer = this.peerTransport.get(dst);
    const direct = !linkRequestId && peer?.lastInboundPath === 'direct'
      ? this.usableDirectPath(dst)
      : undefined;
    const pendingConfirmation = peer?.outboundLinkConfirmationAck;
    const effectiveLinkRequestId = linkRequestId ?? (
      !direct && pendingConfirmation?.streamId === streamId
        ? pendingConfirmation.requestId
        : undefined
    );
    const settleDelayed = (): void => {
      const stream = peer?.receive.get(streamId);
      if (!stream || ackSeq < stream.lastDeliveredSeq) return;
      if (stream.delayedAckTimer) {
        clearTimeout(stream.delayedAckTimer);
        this.delayedAckTimers.delete(stream.delayedAckTimer);
        stream.delayedAckTimer = null;
      }
      stream.unackedMessages = 0;
      stream.unackedBytes = 0;
      stream.unackedNonPush = false;
    };
    const coversDelayed = !!peer?.receive.get(streamId)?.delayedAckTimer || fromDelayTimer;
    const ack = makeTransportAck(dst, streamId, ackSeq, effectiveLinkRequestId,
      !linkRequestId && peer?.acceptsAckV2 === true, coversDelayed);
    if (direct) {
      try {
        direct.send(JSON.stringify(ack));
        this.logRecoveryStage(dst, 'ack-sent', ` receiveStream=${streamId.slice(0, 8)} ack=${ackSeq}`
        + (effectiveLinkRequestId ? ` confirmedRequest=${diagnosticRef(effectiveLinkRequestId)}` : ''), false);
        settleDelayed();
        return true;
      } catch (err) {
        this.log.debug(`reliable transport direct ACK send failed dst=${shortDeviceRef(dst)}`, err);
        this.detachDirectPath(dst, 'send-failed');
      }
    }
    try {
      this.sendBestEffortRoutedEnvelope(ack);
      this.logRecoveryStage(dst, 'ack-sent', ` receiveStream=${streamId.slice(0, 8)} ack=${ackSeq}`
        + (effectiveLinkRequestId ? ` confirmedRequest=${diagnosticRef(effectiveLinkRequestId)}` : ''), false);
      settleDelayed();
      return true;
    } catch (err) {
      this.log.debug(
        `reliable transport ACK send failed dst=${shortDeviceRef(dst)}`
        + ` stream=${streamId.slice(0, 8)} ack=${ackSeq} conn=${this.connEpoch}`,
        err,
      );
      return false;
    }
  }

  private sendReliableLinkConfirmation(
    dst: string,
    requestId: string,
    peer: PeerTransportState,
  ): void {
    if (!peer.receiveReady || !peer.remoteStreamId) return;
    this.getReceiveStream(peer, peer.remoteStreamId, peer.remoteBaseSeq);
    if (peer.outboundLinkConfirmationAck?.timer) {
      clearTimeout(peer.outboundLinkConfirmationAck.timer);
    }
    peer.outboundLinkConfirmationAck = {
      requestId,
      streamId: peer.remoteStreamId,
      attempts: 0,
      timer: null,
    };
    this.retryReliableLinkConfirmation(dst, peer);
  }

  private retryReliableLinkConfirmation(dst: string, peer: PeerTransportState): void {
    const confirmation = peer.outboundLinkConfirmationAck;
    if (
      !confirmation
      || this.stopped
      || this.status !== 'online'
      || !peer.receiveReady
      || peer.remoteStreamId !== confirmation.streamId
    ) {
      return;
    }
    const stream = this.getReceiveStream(peer, confirmation.streamId, peer.remoteBaseSeq);
    confirmation.attempts += 1;
    this.sendTransportAck(
      dst,
      confirmation.streamId,
      stream.lastDeliveredSeq,
      confirmation.requestId,
    );
    if (confirmation.attempts >= normalizeTransportRetryAttempts(this.timing.transportMaxRetryAttempts)) {
      confirmation.timer = null;
      return;
    }
    confirmation.timer = setTimeout(() => {
      confirmation.timer = null;
      if (peer.outboundLinkConfirmationAck !== confirmation) return;
      this.retryReliableLinkConfirmation(dst, peer);
    }, normalizeTransportRetryInterval(this.timing.transportRetryIntervalMs));
  }

  private handleTransportAck(
    src: string,
    streamId: string,
    ackSeq: number,
    linkRequestId?: string,
    streamPrefix?: boolean,
    delayed?: boolean,
  ): void {
    const peer = this.peerTransport.get(src);
    if (!peer || !peer.reliable) return;
    if (streamPrefix && !peer.acceptsAckV2) return;
    if (peer.streamId !== streamId && !(streamPrefix && peer.streamId.startsWith(streamId))) return;
    const confirmation = peer.pendingLinkConfirmation;
    if (
      peer.sendPhase === 'awaiting-confirm'
      && confirmation
      && DeviceLinkClient.sameLinkRequest(confirmation.requestId, linkRequestId, streamPrefix)
      && ackSeq >= confirmation.minimumAckSeq
      && ackSeq <= peer.nextSeq - 1
    ) {
      this.log.info(
        `device-link recovery dst=${shortDeviceRef(src)} trigger=link-confirm-ack`
        + ` stream=${peer.streamId.slice(0, 8)} request=${confirmation.requestId.slice(0, 8)}`
        + ` ack=${ackSeq} conn=${this.connEpoch}`,
      );
      this.logRecoveryStage(src, 'link-confirm-received', ` ack=${ackSeq}`);
      this.discardOutboundRouteAttemptsBeforeGeneration(src, peer.linkGeneration);
      this.discardOutboundRouteAttemptsForId(src, confirmation.requestId);
      this.clearStalledPeerRecovery(peer);
      if (!peer.receiveReady) this.commitReliableReceiveReady(src, peer);
      this.commitReliableSendResume(src, peer, confirmation.resume);
    }
    if (!this.isPeerSendReady(peer)) return;
    this.repairConfirmedReceiveGap(src, peer, ackSeq, linkRequestId, streamPrefix);
    if (ackSeq > peer.nextSeq - 1 || ackSeq <= peer.highestAckSeq) return;
    peer.highestAckSeq = ackSeq;
    peer.ackAdvancedAt = this.monotonicNow();
    this.logRecoveryStage(src, 'ack-received', ` ack=${ackSeq}`, false);
    let rttSample: number | null = null;
    const acknowledgedAt = this.monotonicNow();
    let deliveryStartedAt = acknowledgedAt;
    let deliveryBytes = 0;
    let deliveryMaxAttempts = 0;
    let deliverySampleValid = true;
    for (const [seq, pending] of peer.pending) {
      if (seq > ackSeq) break;
      if (pending.reliableTiming) pending.reliableTiming.acknowledgedAt = acknowledgedAt;
      if (peer.stalledRecovery && pending.sent && !isTransportSkipPayload(pending.envelope.payload)) {
        this.clearStalledPeerRecovery(peer);
      }
      if (pending.envelope.id) {
        this.discardOutboundRouteAttemptsForId(src, pending.envelope.id);
      }
      if (!delayed && !pending.ackTimingUnusable && pending.firstSentAt !== undefined
        && pending.bytes <= RELIABLE_RETRY_BYTES_PER_INTERVAL) {
        rttSample = this.monotonicNow() - pending.firstSentAt;
      }
      if (!pending.ackTimingUnusable && pending.firstSentAt !== undefined && pending.attempts >= 1) {
        deliveryStartedAt = Math.min(deliveryStartedAt, pending.firstSentAt);
        deliveryBytes += pending.bytes;
        deliveryMaxAttempts = Math.max(deliveryMaxAttempts, pending.attempts);
      } else {
        deliverySampleValid = false;
      }
      if (pending.bytes >= 256 * 1024 || acknowledgedAt - pending.enqueuedAt >= 1_000) {
        this.stallDiagnostics.record('send', { outcome: 'acked', request: diagnosticRef(pending.envelope.id), dst: diagnosticRef(src),
          channel: pending.diagChannel, seq, bytes: pending.bytes, path: pending.path ?? 'unsent', attempts: pending.attempts,
          queueToAckMs: Math.round(acknowledgedAt - pending.enqueuedAt),
          totalAttempts: pending.totalAttempts ?? 0,
          queueToFirstWriteMs: pending.firstWireAt === undefined ? null : Math.round(pending.firstWireAt - pending.enqueuedAt),
          firstWriteToAckMs: pending.firstWireAt === undefined ? null : Math.round(acknowledgedAt - pending.firstWireAt),
          currentAttemptToAckMs: pending.firstSentAt === undefined ? null : Math.round(acknowledgedAt - pending.firstSentAt) });
      }
      peer.pending.delete(seq);
      peer.heldWrites?.delete(seq);
      peer.pendingBytes -= pending.bytes;
      if (peer.stalledBypassHead === pending) peer.stalledBypassHead = null;
    }
    if (deliverySampleValid && deliveryMaxAttempts >= 1 && !delayed) {
      updateDeliveryEstimate(peer.rtt, deliveryBytes, acknowledgedAt - deliveryStartedAt, deliveryMaxAttempts);
    }
    if (rttSample !== null) {
      updateRetransmitEstimate(peer.rtt, rttSample);
    }
    if (peer.recoveryNeedsAck) {
      peer.confirmedGapRepair = null;
      peer.recoveryNeedsAck = false;
      peer.recoveryFramesSent = 0;
      this.logRecoveryStage(src, 'recovery-probe-acked', ` ack=${ackSeq}`);
      this.retryPending(src, { ignoreInterval: false });
    } else {
      const repair = peer.confirmedGapRepair;
      if (repair && ackSeq >= repair.awaitingSeq) {
        this.sendConfirmedGapHead(src, peer, repair.throughSeq);
      }
      this.retryPending(src, { ignoreInterval: false, onlyUnsent: true });
    }
    if (peer.recoveryTrace?.replayThroughSeq !== null
      && peer.recoveryTrace?.replayThroughSeq !== undefined
      && ackSeq >= peer.recoveryTrace.replayThroughSeq) {
      this.logRecoveryStage(src, 'replay-backlog-acked', ` ack=${ackSeq}`);
    }
    if (peer.pending.size === 0 && peer.retryTimer) {
      clearInterval(peer.retryTimer);
      peer.retryTimer = null;
    }
    this.emitPeerSendProgress(src);
    this.emitPeerAckAdvanced(src);
  }

  private repairConfirmedReceiveGap(
    dst: string,
    peer: PeerTransportState,
    ackSeq: number,
    linkRequestId?: string,
    prefix?: boolean,
  ): void {
    const repair = peer.duplicateOpenRepair;
    if (!repair || !DeviceLinkClient.sameLinkRequest(repair.requestId, linkRequestId, prefix)) return;
    peer.duplicateOpenRepair = null;
    if (peer.confirmedGapRepair) return;
    const head = peer.pending.values().next().value;
    const now = this.monotonicNow();
    if (!head?.sent || head.seq !== repair.headSeq
      || ackSeq !== head.seq - 1 || ackSeq < peer.highestAckSeq
      || now - peer.lastDuplicateOpenRepairAt < normalizeTransportRetryInterval(this.timing.transportRetryIntervalMs)) return;
    this.sendConfirmedGapHead(dst, peer, repair.throughSeq);
  }

  private markPendingOvertakenByReopen(peer: PeerTransportState, openWrittenAt: number | undefined): void {
    if (openWrittenAt === undefined || this.timing.transportMaxRetryAttempts <= 1) return;
    for (const pending of peer.pending.values()) {
      if (pending.sent && pending.path === 'relay' && pending.attempts === 1
        && pending.lastWriteMonotonicAt !== undefined && pending.lastWriteMonotonicAt <= openWrittenAt) {
        pending.overtakenByReopen = true;
      }
    }
  }

  private sendConfirmedGapHead(dst: string, peer: PeerTransportState, throughSeq: number): void {
    peer.confirmedGapRepair = null;
    const head = peer.pending.values().next().value;
    const frameCount = head ? this.estimateReliableFrameCount(head) : 0;
    if (!head?.sent || head.seq > throughSeq
      || peer.lastDuplicateOpenRepairSeq >= head.seq
      || head.attempts >= this.timing.transportMaxRetryAttempts
      || frameCount > this.recoveryPassBudget()
      || this.shouldHoldRecoverySend(peer, frameCount)) return;
    try {
      const frames = this.sendReliableFrames(peer, head);
      if (frames === 0) return;
      peer.lastDuplicateOpenRepairSeq = head.seq;
      peer.lastDuplicateOpenRepairAt = this.monotonicNow();
      if (head.seq < throughSeq) peer.confirmedGapRepair = { awaitingSeq: head.seq, throughSeq };
      this.noteRecoveryFrames(peer, frames);
      this.log.debug(`device-link confirmed gap repair dst=${shortDeviceRef(dst)} seq=${head.seq} frames=${frames}`);
    } catch (err) {
      this.log.debug(`device-link confirmed gap repair deferred dst=${shortDeviceRef(dst)}`, err);
    }
  }

  private monotonicNow(): number {
    return performance.now();
  }

  private beginRecoveryTrace(dst: string, requestId: string): void {
    this.getPeerTransport(dst).recoveryTrace = {
      startedAt: this.monotonicNow(),
      connectionEpoch: this.connEpoch,
      requestId,
      stages: new Set(),
      ackProgressLogs: 0,
      replayThroughSeq: null,
    };
  }

  private logRecoveryStage(dst: string, stage: string, detail = '', once = true): void {
    const peer = this.peerTransport.get(dst);
    const trace = peer?.recoveryTrace;
    if (!peer || !trace) return;
    const elapsedMs = Math.max(0, this.monotonicNow() - trace.startedAt);
    if (trace.connectionEpoch !== this.connEpoch || elapsedMs > RECOVERY_TRACE_WINDOW_MS) {
      peer.recoveryTrace = null;
      return;
    }
    if (once) {
      if (trace.stages.has(stage)) return;
      trace.stages.add(stage);
    } else {
      if (trace.ackProgressLogs >= 8) return;
      trace.ackProgressLogs++;
    }
    this.log.debug(
      `device-link recovery-stage dst=${shortDeviceRef(dst)} stage=${stage}`
      + ` elapsedMs=${elapsedMs.toFixed(1)} request=${trace.requestId.slice(0, 8)}`
      + ` conn=${this.connEpoch} link=${peer.linkGeneration}`
      + ` pending=${peer.pending.size}/${peer.pendingBytes}${detail}`,
    );
  }

  private isDiscardablePending(pending: PendingReliableMessage): boolean {
    return (
      pending.envelope.kind === 'push'
      || isTransportSkipPayload(pending.envelope.payload)
    );
  }

  private dropDiscardablePendingPrefix(
    dst: string,
    peer: PeerTransportState,
    expiredOnly: boolean,
    reason: string,
  ): number {
    const now = this.monotonicNow();
    let dropped = 0;
    for (const [seq, pending] of peer.pending) {
      if (!this.isDiscardablePending(pending)) break;
      if (
        expiredOnly
        && pending.envelope.kind === 'push'
        && now - pending.enqueuedAt < TRANSPORT_PENDING_PUSH_MAX_AGE_MS
      ) break;
      this.removePendingEntry(peer, seq, pending);
      dropped += 1;
    }
    if (dropped > 0) {
      this.log.warn(
        `dropped ${dropped} discardable pending frame(s) (best-effort push / transport-skip) for peer ${shortDeviceRef(dst)} ${reason}`,
      );
    }
    return dropped;
  }

  private dropUnwrittenDiscardablePending(
    dst: string,
    peer: PeerTransportState,
    reason: string,
  ): number {
    let immutableEndSeq = Math.max(
      this.getTransportBaseSeq(peer) - 1,
      peer.highestAckSeq,
      peer.pendingLinkConfirmation?.minimumAckSeq ?? 0,
      peer.lastDuplicateOpenRepairSeq,
      peer.confirmedGapRepair?.throughSeq ?? 0,
    );
    for (const [seq, pending] of peer.pending) {
      if (pending.sent || pending.writtenPreviously || pending.verifyingPreSend) {
        if (seq > immutableEndSeq) immutableEndSeq = seq;
      }
    }
    const tail: PendingReliableMessage[] = [];
    let hasDiscardable = false;
    for (const [seq, pending] of peer.pending) {
      if (seq <= immutableEndSeq) continue;
      tail.push(pending);
      if (this.isDiscardablePending(pending)) hasDiscardable = true;
    }
    if (!hasDiscardable) return 0;

    for (const pending of tail) {
      peer.pending.delete(pending.seq);
    }
    const droppedIds: string[] = [];
    let dropped = 0;
    let nextSeq = immutableEndSeq + 1;
    for (const pending of tail) {
      if (this.isDiscardablePending(pending)) {
        peer.pendingBytes -= pending.bytes;
        dropped += 1;
        if (pending.envelope.id) droppedIds.push(pending.envelope.id);
        continue;
      }
      pending.seq = nextSeq;
      peer.pending.set(nextSeq, pending);
      nextSeq += 1;
    }
    peer.nextSeq = nextSeq;
    if (
      peer.recoveryTrace?.replayThroughSeq !== null
      && peer.recoveryTrace?.replayThroughSeq !== undefined
      && peer.recoveryTrace.replayThroughSeq > peer.nextSeq - 1
    ) {
      peer.recoveryTrace.replayThroughSeq = peer.nextSeq - 1;
    }
    if (peer.pending.size === 0 && peer.retryTimer) {
      clearInterval(peer.retryTimer);
      peer.retryTimer = null;
    }
    for (const id of droppedIds) {
      this.settleOutboundRouteAttemptsForId(dst, id);
    }
    this.log.warn(
      `dropped ${dropped} unwritten discardable pending frame(s) (best-effort push / transport-skip) for peer ${shortDeviceRef(dst)} ${reason}`,
    );
    this.emitPeerSendProgress(dst);
    return dropped;
  }

  private removePendingEntry(
    peer: PeerTransportState,
    seq: number,
    pending: PendingReliableMessage,
  ): void {
    if (pending.envelope.dst && pending.envelope.id) {
      this.settleOutboundRouteAttemptsForId(pending.envelope.dst, pending.envelope.id);
    }
    peer.pending.delete(seq);
    peer.pendingBytes -= pending.bytes;
    if (peer.stalledBypassHead === pending) peer.stalledBypassHead = null;
    if (peer.pending.size === 0 && peer.retryTimer) {
      clearInterval(peer.retryTimer);
      peer.retryTimer = null;
    }
    if (pending.envelope.dst) this.emitPeerSendProgress(pending.envelope.dst);
  }

  private dropOldestDiscardableForPushAdmission(
    dst: string,
    peer: PeerTransportState,
    reservedBytes: number,
  ): number {
    let dropped = 0;
    while (
      peer.pending.size >= MAX_TRANSPORT_PENDING_MESSAGES
      || peer.pendingBytes + reservedBytes > MAX_TRANSPORT_PENDING_BYTES
    ) {
      const head = peer.pending.entries().next();
      if (head.done) break;
      const [seq, pending] = head.value;
      if (
        !isTransportSkipPayload(pending.envelope.payload)
        && !isCoalesciblePushEnvelope(pending.envelope)
      ) break;
      this.removePendingEntry(peer, seq, pending);
      dropped += 1;
    }
    if (dropped > 0) {
      peer.pushAdmissionDropCount += dropped;
      const now = this.monotonicNow();
      if (
        peer.pushAdmissionDropLogAt === 0
        || now - peer.pushAdmissionDropLogAt >= PUSH_ADMISSION_DROP_LOG_INTERVAL_MS
      ) {
        this.log.warn(
          `dropped ${peer.pushAdmissionDropCount} oldest discardable pending frame(s) for peer ${shortDeviceRef(dst)} latest-wins push admission (aggregated since last report)`,
        );
        peer.pushAdmissionDropCount = 0;
        peer.pushAdmissionDropLogAt = now;
      }
    }
    return dropped;
  }

  private ensureRetryTimer(dst: string): void {
    const peer = this.getPeerTransport(dst);
    if (peer.retryTimer) return;
    const fasterForRestart = this.congestionCloseStreak === 0 && this.isRelaySendPaced();
    const burstDrain = [...peer.pending.values()].some(p => !p.sent && p.lastBlockedBy === 'relay-burst');
    peer.retryIntervalMs = burstDrain ? Math.min(RELAY_BURST_INTERVAL_MS, this.timing.transportRetryIntervalMs)
      : this.isRelaySendPaced() || this.localSendPressure
        ? Math.min(250, this.timing.transportRetryIntervalMs)
        : this.timing.transportRetryIntervalMs;
    peer.retryTimer = setInterval(
      () => {
        this.retryPending(dst, { ignoreInterval: false });
        const burstDrainPending = burstDrain && [...peer.pending.values()].some(p => !p.sent
          && (p.lastBlockedBy === 'relay-burst' || p.lastBlockedBy === 'pass-budget'));
        if (((fasterForRestart && !this.isRelaySendPaced())
          || (burstDrain && !burstDrainPending)) && peer.retryTimer) {
          clearInterval(peer.retryTimer);
          peer.retryTimer = null;
          this.ensureRetryTimer(dst);
        }
      },
      peer.retryIntervalMs,
    );
  }

  private checkDirectAckProgress(dst: string, peer: PeerTransportState, head: PendingReliableMessage): void {
    const socket = this.ws;
    if (!socket?.directStalled || !socket.pathTo || !head.sent || head.path !== 'relay'
      || head.bytes > RELIABLE_RETRY_BYTES_PER_INTERVAL || head.directAckWatch?.reported
      || !this.opts.reliablePeerTransport?.() || isScopedPeer(dst) || peer.explicitlyClosed
      || this.status !== 'online' || this.opts.transportAllowed?.() === false) return;
    const now = this.monotonicNow();
    const interval = this.timing.transportRetryIntervalMs;
    const threshold = Math.max(DIRECT_ACK_STALL_MS, 2 * retransmitBaseMs(peer.rtt, interval));
    try {
      if (socket.pathTo(dst) !== 'direct') {
        head.directAckWatch = undefined;
        return;
      }
      const watch = head.directAckWatch;
      if (!watch || now - watch.checkedAt >= threshold + interval) {
        head.directAckWatch = { since: now, checkedAt: now, reported: false };
        return;
      }
      watch.checkedAt = now;
      if (now - watch.since < threshold || head.attempts < 2
        || now - (peer.directAckProbeAt ?? -Infinity) < DIRECT_ACK_PROBE_COOLDOWN_MS) return;
      let waiting = false;
      for (const pending of peer.pending.values()) {
        if (pending.bytes > RELIABLE_RETRY_BYTES_PER_INTERVAL) break;
        if ((pending.envelope.kind === 'invoke' || pending.envelope.kind === 'invoke-result')
          && !isTransportSkipPayload(pending.envelope.payload)
          && (pending.expiresAt === undefined || pending.expiresAt > now)) {
          waiting = true;
          break;
        }
      }
      if (!waiting) return;
      watch.reported = true;
      peer.directAckProbeAt = now;
      for (const pending of peer.pending.values()) {
        if (pending.sent) pending.ackTimingUnusable = true;
      }
      this.stallDiagnostics.record('send', { outcome: 'direct-ack-stall', dst: diagnosticRef(dst),
        seq: head.seq, attempts: head.attempts, idleMs: Math.round(now - watch.since), pending: peer.pending.size });
      socket.directStalled(dst);
    } catch (error) {
      this.log.debug('direct path stall check failed', error);
    }
  }

  private retryPending(
    dst: string,
    opts: { ignoreInterval: boolean; onlyUnsent?: boolean; verifiedSeq?: number },
  ): void {
    const peer = this.peerTransport.get(dst);
    if (
      !peer
      || !peer.reliable
      || !this.isPeerSendReady(peer)
      || this.stopped
      || (this.status !== 'online' && !this.hasOfflineDirectPath(dst))
    ) return;
    this.retireExpiredInvokeResults(dst, peer);
    if (peer.pending.size === 0) return;
    const now = Date.now();
    const budget = this.recoveryPassBudget();
    let framesSpent = 0;
    const head = peer.pending.values().next().value;
    if (head && !opts.onlyUnsent && !opts.ignoreInterval) this.checkDirectAckProgress(dst, peer, head);
    const guardedRelayHeadPending = head?.sent && head.path === 'relay' && head.sendGuard !== undefined;
    const headCoolingOnOrderedRelay = Boolean(
      !opts.ignoreInterval
      && head?.sent
      && head.path === 'relay'
      && !isTransportSkipPayload(head.envelope.payload)
      && head.bytes > RELIABLE_RETRY_BYTES_PER_INTERVAL
      && now - head.lastSentAt < this.reliableMessageRetryDelayMs(peer, head),
    );
    for (const pending of peer.pending.values()) {
      if (pending.envelope.kind === 'invoke' && pending.envelope.id
        && this.pending.get(pending.envelope.id)?.expireIfOverdue()) continue;
      if (opts.onlyUnsent && pending.sent) continue;
      if (
        headCoolingOnOrderedRelay
        && pending !== head
        && pending.sent
        && pending.path === 'relay'
      ) continue;
      if (
        !opts.ignoreInterval
        && head
        && pending !== head
        && (head.bytes > RELIABLE_RETRY_BYTES_PER_INTERVAL
          || (pending.path === 'relay' && head.path === 'relay' && pending.envelope.kind === 'push'))
        && pending.attempts >= Math.min(2, this.timing.transportMaxRetryAttempts)
      ) continue;
      const retryDelayMs = this.reliableMessageRetryDelayMs(peer, pending);
      if (pending.sent && !opts.ignoreInterval && now - pending.lastSentAt < retryDelayMs) {
        continue;
      }
      if (pending.path === 'direct' && pending.sent && !opts.ignoreInterval) {
        if (guardedRelayHeadPending) continue;
        this.detachDirectPath(dst, 'ack-timeout');
        return;
      }
      if (pending.attempts >= this.timing.transportMaxRetryAttempts) {
        this.handleReliableRetryExhausted(dst, pending.seq);
        return;
      }
      const admittingNew = !pending.sent;
      if (admittingNew && pending !== head
        && this.shouldHoldRecoverySend(peer, this.estimateReliableFrameCount(pending))) {
        pending.lastBlockedBy = 'recovery-ack';
        break;
      }
      if (framesSpent > 0 && framesSpent + this.estimateReliableFrameCount(pending) > budget) {
        pending.lastBlockedBy = 'pass-budget';
        break;
      }
      let sentFrames = 0;
      try {
        const previousAttempts = pending.attempts;
        const sinceSendMs = now - pending.lastSentAt;
        sentFrames = this.sendReliableFrames(
          peer,
          pending,
          opts.verifiedSeq === pending.seq ? { preSendVerified: true } : undefined,
        );
        if (sentFrames > 0 && pending === head && previousAttempts > 0 && pending.bytes > RELIABLE_RETRY_BYTES_PER_INTERVAL) {
          this.log.debug(`reliable head retry dst=${shortDeviceRef(dst)} seq=${pending.seq}`
            + ` request=${pending.envelope.id?.slice(0, 8) ?? 'none'} bytes=${pending.bytes}`
            + ` attempts=${previousAttempts} sinceSendMs=${sinceSendMs} frames=${sentFrames}`
            + ` pending=${peer.pending.size} ack=${peer.highestAckSeq}`);
        }
      } catch (err) {
        this.log.debug(`reliable transport retry failed for ${shortDeviceRef(dst)}`, err);
        break;
      }
      if (sentFrames === 0) {
        if (isTransportSkipPayload(pending.envelope.payload) && pending.sent) continue;
        break;
      }
      framesSpent += sentFrames;
      if (admittingNew || (peer.recoveryNeedsAck && opts.ignoreInterval)) {
        this.noteRecoveryFrames(peer, sentFrames);
      }
      if (framesSpent >= budget) break;
    }
  }

  private reliableMessageRetryDelayMs(peer: PeerTransportState, pending: PendingReliableMessage): number {
    const scaledBytes = pending.overtakenByReopen && pending.attempts === 1 ? 1 : pending.bytes;
    const sizeIntervals = Math.min(
      RELIABLE_RETRY_MAX_SIZE_INTERVALS,
      Math.ceil(scaledBytes / RELIABLE_RETRY_BYTES_PER_INTERVAL),
    );
    return pending.path === 'direct'
      ? retransmitBaseMs(peer.rtt, this.timing.transportRetryIntervalMs)
      : reliableRetryDelayMs(
        peer.rtt,
        this.timing.transportRetryIntervalMs,
        sizeIntervals,
        pending.attempts,
        scaledBytes,
      );
  }

  private estimateReliableFrameCount(pending: PendingReliableMessage): number {
    return Math.max(1, Math.ceil(pending.bytes / MAX_TRANSPORT_CHUNK_BYTES));
  }

  private recoveryPassBudget(): number {
    return normalizeRetryPassBudget(this.timing.transportRetryPassBudget);
  }

  private remainingRecoveryBudget(peer: PeerTransportState): number {
    const budget = this.recoveryPassBudget();
    if (!peer.recoveryNeedsAck) return budget;
    return Math.max(0, budget - peer.recoveryFramesSent);
  }

  private hasOutstandingRecoveryProbe(peer: PeerTransportState): boolean {
    for (const pending of peer.pending.values()) {
      if (pending.sent) return true;
    }
    return false;
  }

  private shouldHoldRecoverySend(peer: PeerTransportState, additionalFrames = 1): boolean {
    if (!peer.recoveryNeedsAck) return false;
    if (!this.hasOutstandingRecoveryProbe(peer)) return false;
    const remaining = this.remainingRecoveryBudget(peer);
    if (remaining <= 0) return true;
    return additionalFrames > remaining;
  }

  private noteRecoveryFrames(peer: PeerTransportState, frames: number): void {
    if (!peer.recoveryNeedsAck || frames <= 0) return;
    peer.recoveryFramesSent += frames;
  }

  private planReliableSendResume(peer: PeerTransportState): ReliableResumePlan {
    const wasReady = this.isPeerSendReady(peer) && peer.relayPeerWentOffline !== true;
    const streamChanged = peer.lastReplayRemoteStreamId !== peer.remoteStreamId;
    const duplicateOpen = wasReady && !streamChanged && peer.lastReplayEpoch === this.connEpoch;
    const hadPriorResume = peer.lastReplayRemoteStreamId !== null;
    const resumedLink = !wasReady || streamChanged;
    return {
      duplicateOpen,
      resumedLink,
      enterRecovery: resumedLink
        && (hadPriorResume || peer.pending.size > 0 || peer.recoveryNeedsAck),
    };
  }

  private commitReliableReceiveReady(dst: string, peer: PeerTransportState): void {
    peer.receiveReady = true;
    this.logRecoveryStage(dst, 'receive-ready', ` baseSeq=${peer.remoteBaseSeq}`);
    this.staleLinkNotifiedAt.delete(dst);
    this.resumeReceiveStreams(dst, peer);
  }

  private beginReliableLinkConfirmation(
    dst: string,
    peer: PeerTransportState,
    requestId: string,
    resume: ReliableResumePlan,
  ): void {
    this.cancelStalledPeerTimer(peer);
    const previousConfirmation = peer.pendingLinkConfirmation;
    if (resume.duplicateOpen && this.isPeerSendReady(peer)) {
      const head = peer.pending.values().next().value;
      let throughSeq = 0;
      for (const pending of peer.pending.values()) {
        if (!pending.sent) break;
        throughSeq = pending.seq;
      }
      peer.duplicateOpenRepair = head?.sent ? { requestId, headSeq: head.seq, throughSeq } : null;
      this.settleOutboundRouteAttemptsForId(dst, requestId);
      if (peer.pending.size > 0) this.ensureRetryTimer(dst);
      this.logRecoverySend(dst, peer, 'link-replay', true);
      return;
    }
    if (previousConfirmation?.timer) {
      clearTimeout(previousConfirmation.timer);
    }
    const previousSendPhase: 'down' | 'ready' = previousConfirmation?.previousSendPhase
      ?? (peer.sendPhase === 'ready' ? 'ready' : 'down');
    this.setSendPhase(peer, 'awaiting-confirm');
    const confirmation: PendingLinkConfirmation = {
      requestId,
      minimumAckSeq: this.getTransportBaseSeq(peer) - 1,
      resume,
      previousSendPhase,
      timer: null,
    };
    peer.pendingLinkConfirmation = confirmation;
    if (peer.retryTimer) {
      clearInterval(peer.retryTimer);
      peer.retryTimer = null;
    }
    this.log.info(
      `device-link recovery dst=${shortDeviceRef(dst)} trigger=await-link-confirm`
      + ` pending=${peer.pending.size}/${peer.pendingBytes}`
      + ` stream=${peer.streamId.slice(0, 8)} request=${requestId.slice(0, 8)}`
      + ` conn=${this.connEpoch}`,
    );
    const attempts = normalizeTransportRetryAttempts(this.timing.transportMaxRetryAttempts);
    const confirmationTimeoutMs = Math.max(
      this.timing.handshakeTimeoutMs * 2,
      retransmitBaseMs(peer.rtt, normalizeTransportRetryInterval(this.timing.transportRetryIntervalMs)) * attempts,
    );
    const onConfirmationTimeout = () => {
      confirmation.timer = null;
      if (
        peer.pendingLinkConfirmation !== confirmation
        || peer.sendPhase !== 'awaiting-confirm'
        || this.stopped
        || this.status !== 'online'
      ) {
        return;
      }
      if (this.opts.reliablePeerTransport?.() === true && this.peerStillDelivering(dst, peer, confirmation.minimumAckSeq)) {
        confirmation.timer = setTimeout(onConfirmationTimeout, confirmationTimeoutMs);
        return;
      }
      this.log.warn(
        `device-link link confirmation timeout for ${shortDeviceRef(dst)}`
        + ` request=${requestId.slice(0, 8)}`,
      );
      if (this.recoveryPresence.has(dst) && peer.linkAcceptedInbound && peer.supportsTransportTimeoutClose
        && !this.isRelayWideReliableStall(dst, peer)) {
        if (!this.canRecoverStalledPeer(dst, peer)) return;
        if (peer.stalledRecovery?.resets) {
          this.scheduleStalledPeerRecovery(dst, peer);
          return;
        }
        const recovery = peer.stalledRecovery ??= { resets: 0 };
        recovery.resets = 1;
      }
      this.handleReliableRetryExhausted(dst, confirmation.minimumAckSeq);
    };
    confirmation.timer = setTimeout(onConfirmationTimeout, confirmationTimeoutMs);
  }

  private commitReliableSendResume(
    dst: string,
    peer: PeerTransportState,
    resume: ReliableResumePlan,
  ): void {
    if (peer.pendingLinkConfirmation?.timer) {
      clearTimeout(peer.pendingLinkConfirmation.timer);
    }
    this.cancelStalledPeerTimer(peer);
    if (peer.stalledRecovery) peer.stalledRecovery.hasStagedPush = undefined;
    this.settleHeldWrites(dst, peer);
    this.setSendPhase(peer, 'ready');
    peer.relayPeerWentOffline = false;
    peer.pendingLinkConfirmation = null;
    this.emitPeerSendProgress(dst);
    void Promise.resolve().then(() => this.directNegotiator?.ready(dst));
    this.logRecoveryStage(dst, 'send-ready');
    this.cancelTimeoutCloseNotify(dst);
    if (resume.duplicateOpen) {
      if (peer.pending.size > 0) this.ensureRetryTimer(dst);
      this.logRecoverySend(dst, peer, 'link-replay', true);
      return;
    }
    peer.lastReplayEpoch = this.connEpoch;
    peer.lastReplayRemoteStreamId = peer.remoteStreamId;
    peer.confirmedGapRepair = null;
    if (resume.enterRecovery) {
      peer.recoveryNeedsAck = true;
      peer.recoveryFramesSent = 0;
    }
    this.replayPending(dst, resume.resumedLink);
  }

  private logRecoverySend(
    dst: string,
    peer: PeerTransportState,
    trigger: 'link-replay',
    duplicateOpen: boolean,
  ): void {
    this.log.info(
      `device-link recovery dst=${shortDeviceRef(dst)} trigger=${trigger}`
      + ` pending=${peer.pending.size}/${peer.pendingBytes}`
      + ` recoveryFrames=${peer.recoveryFramesSent}/${this.recoveryPassBudget()}`
      + ` needsAck=${peer.recoveryNeedsAck} duplicateOpen=${duplicateOpen}`
      + ` stream=${peer.streamId.slice(0, 8)} conn=${this.connEpoch}`,
    );
  }

  private replayPending(dst: string, resumedLink = false): void {
    const peer = this.peerTransport.get(dst);
    if (!peer || !peer.reliable || !this.isPeerSendReady(peer) || peer.pending.size === 0) return;
    this.retireExpiredInvokeResults(dst, peer, false);
    this.dropDiscardablePendingPrefix(dst, peer, false, 'before link re-establishment replay');
    if (peer.pending.size === 0) return;
    if (resumedLink || peer.lastReplayEpoch !== this.connEpoch) {
      peer.lastReplayEpoch = this.connEpoch;
      for (const pending of peer.pending.values()) {
        resetReliableSendRound(pending);
        pending.ackWaitSince = undefined;
      }
    }
    if (peer.recoveryTrace) peer.recoveryTrace.replayThroughSeq = peer.nextSeq - 1;
    this.retryPending(dst, { ignoreInterval: true });
    this.logRecoveryStage(dst, 'first-replay-pass', ` frames=${peer.recoveryFramesSent}`);
    this.ensureRetryTimer(dst);
    this.logRecoverySend(dst, peer, 'link-replay', false);
  }

  private handleReliableRetryExhausted(dst: string, seq: number): void {
    if (this.stopped || this.status !== 'online') return;
    const peer = this.peerTransport.get(dst);
    const reliableUnderlay = this.opts.reliablePeerTransport?.() === true;
    if (!peer) {
      if ((!this.opts.peerFailurePolicy || this.opts.peerFailurePolicy === 'legacy') && !reliableUnderlay) {
        this.forceReconnectForReliableTimeout(dst, seq);
      }
      return;
    }
    if (reliableUnderlay && this.peerStillDelivering(dst, peer, seq)) return;
    const isolatePeer = this.opts.peerFailurePolicy === 'isolate-peer'
      || (this.opts.peerFailurePolicy === 'isolate-outbound' && !peer.linkAcceptedInbound);
    if (
      (!peer.linkAcceptedInbound || !peer.supportsTransportTimeoutClose)
      && !isolatePeer
      && !reliableUnderlay
    ) {
      this.forceReconnectForReliableTimeout(dst, seq);
      return;
    }
    if (this.isRelayWideReliableStall(dst, peer)) {
      this.log.warn(
        `reliable transport ACK timeout on multiple silent peers; relay connection looks stalled, forcing reconnect`
        + ` ${this.describeReliableTimeout(dst, seq, peer)}`
        + ` peerSilenceMs=${Math.round(this.monotonicNow() - this.lastPeerInboundAt)}`,
      );
      this.dropRelayConnection('reliable transport stalled on all peers');
      return;
    }
    this.resetReliablePeer(dst, peer, seq);
  }

  private cancelStalledPeerTimer(peer: PeerTransportState): void {
    if (peer.stalledRecovery?.timer) {
      clearTimeout(peer.stalledRecovery.timer);
      peer.stalledRecovery.timer = undefined;
    }
  }

  private clearStalledPeerRecovery(peer: PeerTransportState): void {
    this.cancelStalledPeerTimer(peer);
    peer.stalledRecovery = undefined;
  }

  private canRecoverStalledPeer(dst: string, peer: PeerTransportState): boolean {
    if (this.stopped || this.status !== 'online' || this.recoveryPresence.get(dst) !== true
      || !peer.reliable || !peer.linkAcceptedInbound || !peer.supportsTransportTimeoutClose
      || peer.explicitlyClosed || this.peerOfflineGate.isGated(dst)
      || this.opts.transportAllowed?.() === false) return false;
    const outboundAllowed = !peer.outboundExplicitlyClosed && !this.remoteControlDisabled.has(dst);
    const now = this.monotonicNow();
    for (const pending of peer.pending.values()) {
      if ((outboundAllowed || pending.envelope.kind !== 'invoke') && !isTransportSkipPayload(pending.envelope.payload)
        && (pending.expiresAt === undefined || now < pending.expiresAt)) return true;
    }
    if (outboundAllowed && this.hasPendingRequestsTo(dst)) return true;
    if (peer.stalledRecovery?.hasStagedPush?.()) return true;
    if (peer.stalledRecovery) peer.stalledRecovery.hasStagedPush = undefined;
    return false;
  }

  private updateRecoveryPresence(dst: string, online: boolean): void {
    this.recoveryPresence.set(dst, online);
    const peer = this.peerTransport.get(dst);
    if (!peer) return;
    if (online) this.scheduleStalledPeerRecovery(dst, peer);
    else this.cancelStalledPeerTimer(peer);
  }

  private scheduleStalledPeerRecovery(dst: string, peer: PeerTransportState): void {
    const phase = peer.sendPhase;
    const confirmation = peer.pendingLinkConfirmation;
    if (phase !== 'down' && !(phase === 'awaiting-confirm' && confirmation && !confirmation.timer)) return;
    if (peer.stalledRecovery?.timer || (peer.stalledRecovery?.resets ?? 0) >= STALLED_PEER_RESET_LIMIT
      || !this.canRecoverStalledPeer(dst, peer)) return;
    const recovery = peer.stalledRecovery ??= { resets: 0 };
    const epoch = this.connEpoch;
    const generation = peer.linkGeneration;
    const delay = phase === 'down' ? this.timing.stalledLinkPendingMaxAgeMs : STALLED_PEER_BACKOFF_MS;
    recovery.timer = setTimeout(() => {
      recovery.timer = undefined;
      if (peer.stalledRecovery !== recovery || this.connEpoch !== epoch || generation !== peer.linkGeneration
        || peer.sendPhase !== phase || peer.pendingLinkConfirmation !== confirmation || !this.canRecoverStalledPeer(dst, peer)) return;
      const seq = confirmation?.minimumAckSeq ?? this.getTransportBaseSeq(peer) - 1;
      if (this.opts.reliablePeerTransport?.() === true && this.peerStillDelivering(dst, peer, seq)) {
        this.scheduleStalledPeerRecovery(dst, peer);
        return;
      }
      for (const pending of this.pending.values()) {
        if (pending.dst === dst && pending.expectKind === 'link-accept') {
          this.scheduleStalledPeerRecovery(dst, peer);
          return;
        }
      }
      recovery.resets++;
      if (recovery.resets >= STALLED_PEER_RESET_LIMIT) recovery.hasStagedPush = undefined;
      this.log.info(`device-link stalled peer recovery dst=${shortDeviceRef(dst)} phase=${phase} attempt=${recovery.resets}`);
      this.resetReliablePeer(dst, peer, seq);
    }, Math.max(1, delay) * 2 ** Math.max(0, recovery.resets - 1));
  }

  private resetReliablePeer(dst: string, peer: PeerTransportState, seq: number): void {
    this.log.warn(
      `reliable transport ACK timeout; resetting peer link (relay connection kept alive)`
      + ` ${this.describeReliableTimeout(dst, seq, peer)}`,
    );
    this.markPeerLinkDown(peer, 'ack-timeout');
    this.retryReadRequestsAfterPeerReset(dst, seq);
    if (peer.retryTimer) {
      clearInterval(peer.retryTimer);
      peer.retryTimer = null;
    }
    if (peer.linkAcceptedInbound && peer.supportsTransportTimeoutClose) {
      this.notifyTransportTimeoutClose(dst, 1);
    }
    this.notifyPeerTransportReset(dst, seq, peer.linkGeneration);
  }

  private notifyTransportTimeoutClose(dst: string, attempt: number): void {
    try {
      this.sendBestEffortRoutedEnvelope(this.withDeviceSignature({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        dst,
        payload: { reason: 'transport-timeout' } satisfies LinkClosePayload,
      }));
      this.cancelTimeoutCloseNotify(dst);
    } catch (err) {
      this.log.debug(
        `transport-timeout link-close notification failed for ${shortDeviceRef(dst)} (attempt ${attempt})`,
        err,
      );
      if (attempt >= this.timing.transportMaxRetryAttempts) {
        this.cancelTimeoutCloseNotify(dst);
        return;
      }
      this.scheduleTimeoutCloseNotifyRetry(dst, attempt + 1);
    }
  }

  private scheduleTimeoutCloseNotifyRetry(dst: string, attempt: number): void {
    this.cancelTimeoutCloseNotify(dst);
    const timer = setTimeout(() => {
      this.timeoutCloseNotifyTimers.delete(dst);
      if (this.stopped || this.status !== 'online') return;
      const peer = this.peerTransport.get(dst);
      if (
        !peer
        || this.isPeerSendReady(peer)
        || peer.explicitlyClosed
        || !peer.linkAcceptedInbound
        || !peer.supportsTransportTimeoutClose
      ) {
        return;
      }
      this.notifyTransportTimeoutClose(dst, attempt);
    }, this.timing.transportRetryIntervalMs);
    this.timeoutCloseNotifyTimers.set(dst, timer);
  }

  private cancelTimeoutCloseNotify(dst: string): void {
    const timer = this.timeoutCloseNotifyTimers.get(dst);
    if (timer) {
      clearTimeout(timer);
      this.timeoutCloseNotifyTimers.delete(dst);
    }
  }

  private cancelPendingLinkConfirmation(
    dst: string,
    peer: PeerTransportState,
    restorePreviousSendPhase: boolean,
  ): void {
    const confirmation = peer.pendingLinkConfirmation;
    if (!confirmation) return;
    if (confirmation.timer) clearTimeout(confirmation.timer);
    peer.pendingLinkConfirmation = null;
    if (restorePreviousSendPhase && peer.sendPhase === 'awaiting-confirm') {
      this.setSendPhase(peer, confirmation.previousSendPhase);
      if (confirmation.previousSendPhase === 'ready' && peer.pending.size > 0) {
        this.ensureRetryTimer(dst);
      }
    }
  }

  private peerStillDelivering(dst: string, peer: PeerTransportState, seq: number): boolean {
    const head = peer.pending.get(seq) ?? (peer.pending.values().next().value as PendingReliableMessage | undefined);
    const firstSentAt = head?.firstSentAt;
    if (firstSentAt === undefined) return false;
    const now = this.monotonicNow();
    if (peer.lastFrameReceivedAt <= firstSentAt || now - peer.lastFrameReceivedAt > RELIABLE_UNDERLAY_ALIVE_WINDOW_MS) return false;
    if (now - firstSentAt > RELIABLE_UNDERLAY_ACK_PATIENCE_MS) return false;
    if (peer.ackPatienceLoggedSeq !== seq) {
      peer.ackPatienceLoggedSeq = seq;
      this.log.info(
        `reliable transport ACK delayed behind peer traffic; keeping link`
        + ` ${this.describeReliableTimeout(dst, seq, peer)}`
        + ` receivedAgoMs=${Math.round(now - peer.lastFrameReceivedAt)}`,
      );
    }
    return true;
  }

  private forceReconnectForReliableTimeout(dst: string, seq: number): void {
    if (this.stopped || this.status !== 'online') return;
    const peer = this.peerTransport.get(dst);
    this.log.warn(
      `reliable transport ACK timeout; forcing reconnect`
      + ` ${this.describeReliableTimeout(dst, seq, peer)}`,
    );
    this.dropRelayConnection('reliable transport retry exhausted');
  }

  private dropRelayConnection(reason: string): void {
    const ws = this.ws;
    this.ws = null;
    this.connEpoch++;
    closeOrTerminate(ws);
    this.handleDisconnect(1006, reason);
  }

  private isRelayWideReliableStall(dst: string, peer: PeerTransportState): boolean {
    const silentSince = (head: PendingReliableMessage | undefined): boolean => (
      head?.sent === true
      && head.path !== 'direct'
      && head.firstSentAt !== undefined
      && this.lastPeerInboundAt <= head.firstSentAt
    );
    const ownHead = peer.pending.values().next().value as PendingReliableMessage | undefined;
    if (!silentSince(ownHead)) return false;
    const minAttempts = Math.min(3, this.timing.transportMaxRetryAttempts);
    let stalledOthers = 0;
    for (const [otherId, other] of this.peerTransport) {
      if (otherId === dst) continue;
      if (!other.reliable) {
        if (other.linkAcceptedInbound) return false;
        continue;
      }
      if (!this.isPeerSendReady(other)) continue;
      const head = other.pending.values().next().value as PendingReliableMessage | undefined;
      if (!silentSince(head) || head!.attempts < minAttempts) return false;
      stalledOthers += 1;
    }
    return stalledOthers > 0;
  }

  private transportDiagnostic(dst: string): Record<string, unknown> {
    const peer = this.peerTransport.get(dst);
    const now = this.monotonicNow();
    const others = [...this.peerTransport].filter(([id, p]) => id !== dst && p.pendingBytes > 0)
      .map(([id, p]) => ({ peer: diagnosticRef(id), pending: p.pending.size, bytes: p.pendingBytes,
        relayBytes: [...p.pending.values()].reduce((sum, frame) => sum + (frame.path === 'direct' ? 0 : frame.bytes), 0) }))
      .sort((a, b) => b.relayBytes - a.relayBytes || b.bytes - a.bytes);
    const ageMs = (at: number | undefined) => at === undefined || !Number.isFinite(at) ? null : Math.round(Math.max(0, now - at));
    const peerDevice = parseProviderSharePeer(dst)?.deviceId ?? parseSharedTaskPeer(dst)?.deviceId ?? parseDeviceSharePeer(dst)?.deviceId ?? dst;
    return { stream: diagnosticRef(peer?.streamId), relay: this.status, relayRttMs: this.getRelayRttMs(), socketBytes: this.ws?.bufferedAmount ?? 0, directBytes: this.directPaths.get(dst)?.bufferedAmount ?? null,
      peerKind: isDeviceSharePeer(dst) ? 'device-share' : isProviderSharePeer(dst) ? 'provider-share' : isSharedTaskPeer(dst) ? 'shared-task' : 'device',
      sendPhase: peer?.sendPhase ?? 'absent', phaseMs: ageMs(peer?.sendPhaseSince),
      ...(peer?.linkDown ? { downReason: peer.linkDown.reason } : {}),
      relayInboundMs: ageMs(peer?.lastFrameReceivedAt), presenceAgeMs: ageMs(this.presenceOnlineAt.get(peerDevice)),
      relayOnlineMs: ageMs(this.statusOnlineAt),
      ack: peer?.highestAckSeq ?? null, next: peer?.nextSeq ?? null,
      pending: peer?.pending.size ?? 0, bytes: peer?.pendingBytes ?? 0,
      head: [...(peer?.pending.values() ?? [])].slice(0, 3).map(p => ({ seq: p.seq, request: diagnosticRef(p.envelope.id),
        channel: p.diagChannel ?? 'unknown', bytes: p.bytes, path: p.path ?? 'unsent', sent: p.sent,
        ageMs: Math.round(Math.max(0, now - p.enqueuedAt)), attempts: p.attempts, gate: p.lastBlockedBy ?? 'none' })),
      receive: [...(peer?.receive.entries() ?? [])].slice(0, 2).map(([stream, r]) => ({ stream: diagnosticRef(stream), delivered: r.lastDeliveredSeq, delivering: r.deliveringSeq,
        firstReady: r.ready.size ? Math.min(...r.ready.keys()) : null, firstAssembly: r.assemblies.size ? Math.min(...r.assemblies.keys()) : null,
        ready: r.ready.size, assembling: r.assemblies.size, bytes: r.bufferedBytes })),
      otherPeers: others.slice(0, 3),
      omittedPeers: Math.max(0, others.length - 3),
    };
  }

  private describeReliableTimeout(
    dst: string,
    seq: number,
    peer: PeerTransportState | undefined,
  ): string {
    this.stallDiagnostics.record('ack', { dst: diagnosticRef(dst), seq, transport: this.transportDiagnostic(dst) });
    if (!peer) {
      return `dst=${shortDeviceRef(dst)} seq=${seq} peer=missing conn=${this.connEpoch}`;
    }
    const pending = peer.pending.get(seq)
      ?? (peer.pending.values().next().value as PendingReliableMessage | undefined);
    const ageMs = pending
      ? Math.max(0, Math.round(this.monotonicNow() - pending.enqueuedAt))
      : -1;
    const rawChannel = (pending?.envelope.payload as { channel?: unknown } | undefined)?.channel;
    const channel = typeof rawChannel === 'string'
      && (PUSH_FORWARD_ALLOWLIST.has(rawChannel) || REMOTE_INVOKE_ALLOWLIST.has(rawChannel))
      ? rawChannel : 'unknown';
    return `dst=${shortDeviceRef(dst)} seq=${seq}`
      + ` kind=${pending?.envelope.kind ?? 'missing'}`
      + ` channel=${channel}`
      + ` request=${pending?.envelope.id?.slice(0, 8) ?? 'none'}`
      + ` attempts=${pending?.attempts ?? -1} sent=${pending?.sent ?? false} ageMs=${ageMs}`
      + ` pending=${peer.pending.size}/${peer.pendingBytes}`
      + ` ack=${peer.highestAckSeq} next=${peer.nextSeq}`
      + ` send=${peer.sendPhase} receive=${peer.receiveReady}`
      + ` stream=${peer.streamId.slice(0, 8)}`
      + ` remoteStream=${peer.remoteStreamId?.slice(0, 8) ?? 'none'}`
      + ` recovery=${peer.recoveryNeedsAck}/${peer.recoveryFramesSent}`
      + ` conn=${this.connEpoch}`;
  }

  private wasNeverWritten(id: string, pending: PendingRequest, neverWritten?: Record<string, number>): boolean {
    if (!isSharedTaskPeer(pending.dst) || pending.writeFailed) return false;
    return !pending.hasWritten()
      || (pending.firstWriteSocket === this.ws && neverWritten?.[id] === pending.writtenFrames);
  }

  private wasOnlyCopyReturned(pending: PendingRequest): boolean {
    return !pending.writeFailed && pending.writtenFrames === 1 && pending.firstWriteSocket === this.ws;
  }

  private abandonReliablePending(
    dst: string,
    message: string,
    unsent?: { error: DeviceLinkError; neverWritten?: Record<string, number> },
  ): void {
    const err = new DeviceLinkError('NOT_CONNECTED', message);
    this.invokeScheduler.cancel(dst, unsent?.error ?? err);
    this.largeBodyDigests.abandon(dst, unsent?.error ?? err);
    const peer = this.peerTransport.get(dst);
    if (peer) {
      if (peer.retryTimer) {
        clearInterval(peer.retryTimer);
        peer.retryTimer = null;
      }
      for (const pending of peer.pending.values()) {
        if (pending.envelope.id) {
          this.settleOutboundRouteAttemptsForId(dst, pending.envelope.id);
        }
      }
      peer.pending.clear();
      peer.heldWrites = undefined;
      peer.pendingBytes = 0;
      peer.stalledBypassHead = null;
    }
    for (const [id, pending] of this.pending) {
      if (pending.reliableDst !== dst) continue;
      this.pending.delete(id);
      pending.reject(unsent && this.wasNeverWritten(id, pending, unsent.neverWritten) ? unsent.error : err);
    }
  }

  private rejectPendingLinkOpen(
    dst: string,
    code: 'LINK_NOT_OPEN' | 'ACCESS_REVOKED' | 'REMOTE_DISABLED',
    message: string,
  ): void {
    for (const [id, pending] of this.pending) {
      if (pending.expectKind !== 'link-accept' || pending.dst !== dst) continue;
      this.pending.delete(id);
      this.settleOutboundRouteAttemptsForId(dst, id);
      pending.reject(new DeviceLinkError(code, message));
    }
  }

  private endUnansweredLinkOpen(dst: string, id: unknown): void {
    const pending = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (pending?.expectKind !== 'link-accept' || pending.dst !== dst) return;
    this.pending.delete(id as string);
    this.settleOutboundRouteAttemptsForId(dst, id as string);
    pending.reject(new DeviceLinkError('INVOKE_TIMEOUT', 'the other device could not open the link now'));
  }

  private clearPeerTransport(): void {
    this.presenceOnlineAt.clear();
    this.recentOutboundLinkOpens.clear();
    this.recoveryPresence.clear();
    for (const peer of this.peerTransport.values()) this.clearStalledPeerRecovery(peer);
    this.remoteControlDisabled.clear();
    for (const id of this.sameAccountDirectGrace.keys()) this.clearSameAccountDirectGrace(id);
    this.directNegotiator?.clear();
    this.directPeerSupport.clear();
    for (const id of this.providerShareDirectLeases.keys()) this.clearProviderShareDirectLease(id);
    this.providerShareLocalAddresses.clear();
    this.opts.directRuntime?.suspend?.();
    for (const peer of this.peerTransport.values()) {
      if (peer.retryTimer) clearInterval(peer.retryTimer);
      if (peer.pendingLinkConfirmation?.timer) clearTimeout(peer.pendingLinkConfirmation.timer);
      if (peer.outboundLinkConfirmationAck?.timer) {
        clearTimeout(peer.outboundLinkConfirmationAck.timer);
      }
    }
    this.peerTransport.clear();
    this.supersededInboundPeers.clear();
    this.peerOfflineNotifiedGeneration.clear();
    this.outboundRouteGenerationByPeer.clear();
    this.settledOutboundRouteGenerationByPeer.clear();
    this.providerShareSignalRouteIds.clear();
    for (const timer of this.timeoutCloseNotifyTimers.values()) clearTimeout(timer);
    this.timeoutCloseNotifyTimers.clear();
  }

  private recordOutboundLinkOpen(dst: string, requestId: string): void {
    let entries = this.recentOutboundLinkOpens.get(dst);
    if (!entries) {
      if (this.recentOutboundLinkOpens.size >= 256) {
        const oldestPeer = this.recentOutboundLinkOpens.keys().next().value as string | undefined;
        if (oldestPeer !== undefined) this.recentOutboundLinkOpens.delete(oldestPeer);
      }
      entries = new Map<string, number>();
      this.recentOutboundLinkOpens.set(dst, entries);
    }
    entries.delete(requestId);
    entries.set(requestId, this.connEpoch);
    while (entries.size > 8) {
      const oldestId = entries.keys().next().value as string | undefined;
      if (oldestId === undefined) break;
      entries.delete(oldestId);
    }
  }

  private isRecentOutboundLinkOpen(dst: string, requestId: string): boolean {
    const entries = this.recentOutboundLinkOpens.get(dst);
    return entries?.get(requestId) === this.connEpoch;
  }

  private rememberInboundLinkOffer(src: string, offer: PendingInboundLinkOffer): void {
    this.pendingInboundLinkOffers.delete(src);
    this.pendingInboundLinkOffers.set(src, offer);
    while (this.pendingInboundLinkOffers.size > MAX_PENDING_INBOUND_LINK_OFFERS) {
      const oldest = this.pendingInboundLinkOffers.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pendingInboundLinkOffers.delete(oldest);
    }
  }

  private markRegistrationRemoved(): void {
    this.stopConnection();
    this.setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });
  }

  private setConnectionIssue(issue: DeviceLinkConnectionIssue | null): void {
    const prev = this.connectionIssue;
    if (prev === issue) return;
    if (prev && issue && prev.kind === issue.kind) {
      this.connectionIssue = issue;
      return;
    }
    this.connectionIssue = issue;
    for (const cb of this.issueHandlers) {
      try {
        cb(issue);
      } catch (err) {
        this.log.error('connection issue handler threw', err);
      }
    }
  }

  private setStatus(s: DeviceLinkStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.statusOnlineAt = s === 'online' ? this.monotonicNow() : undefined;
    this.clearSlowPongWatchdog();
    this.relayHeartbeat?.stop();
    this.relayHeartbeat = s === 'online' ? new RelayHeartbeatMeasurements(this.stallDiagnostics) : null;
    if (s === 'online' && this.timing.pongTimeoutMs) {
      this.relayOnlineAt = this.lastSlowPongAt = this.monotonicNow();
    }
    for (const cb of this.statusHandlers) {
      try {
        cb(s);
      } catch (err) {
        this.log.error('status handler threw', err);
      }
    }
  }

  private trackShortLivedConnection(
    onlineForMs: number | null,
    code?: number,
    reason?: string,
  ): void {
    if (this.stopped || onlineForMs === null) return;
    if (onlineForMs >= this.timing.reconnectStableResetMs) {
      this.shortLivedStreak = 0;
      return;
    }
    this.shortLivedStreak++;
    if (this.shortLivedStreak < SHORT_LIVED_STREAK_LIMIT) return;
    this.log.warn(
      `device-link keeps dropping after handshake (${this.shortLivedStreak} in a row, lastOnlineForMs=${onlineForMs}, code=${
        code ?? 'n/a'
      })`,
    );
    this.setConnectionIssue({
      kind: 'unstable',
      closeCode: code,
      detail: `${this.shortLivedStreak} short-lived connections; last ${onlineForMs}ms${
        reason ? ` (${reason})` : ''
      }`,
      at: Date.now(),
    });
  }

  private armReconnectStableReset(): void {
    if (this.reconnectStableTimer) clearTimeout(this.reconnectStableTimer);
    this.reconnectStableTimer = setTimeout(() => {
      this.reconnectStableTimer = null;
      if (this.stopped || this.status !== 'online') return;
      this.reconnectAttempt = 0;
      this.shortLivedStreak = 0;
      if (this.connectionIssue?.kind === 'unstable') this.setConnectionIssue(null);
    }, this.timing.reconnectStableResetMs);
  }

  private armCongestionStableReset(delayMs = normalizeCongestionStableResetMs(this.timing.congestionStableResetMs)): void {
    if (this.congestionStableTimer) clearTimeout(this.congestionStableTimer);
    if (this.congestionCloseStreak <= 0) {
      this.congestionStableTimer = null;
      return;
    }
    this.congestionStableTimer = setTimeout(() => {
      this.congestionStableTimer = null;
      if (this.stopped || this.status !== 'online') return;
      const lastBlockedAt = this.congestionSendBudget.lastBlockedAt;
      const quietRemainingMs = lastBlockedAt === null ? 0
        : normalizeCongestionStableResetMs(this.timing.congestionStableResetMs) - (this.monotonicNow() - lastBlockedAt);
      const relayPending = [...this.peerTransport.values()].some(peer =>
        this.isPeerSendReady(peer)
        && [...peer.pending.values()].some(pending => pending.path !== 'direct'));
      if (relayPending || (this.ws?.bufferedAmount ?? 0) > SOCKET_DATA_LOW_WATER_BYTES) {
        this.armCongestionStableReset();
        return;
      }
      if (quietRemainingMs > 0) {
        this.armCongestionStableReset(quietRemainingMs);
        return;
      }
      this.congestionCloseStreak = 0;
      this.congestionSendBudget.reset();
    }, delayMs);
  }

  private isRelaySendPaced(): boolean {
    return this.congestionCloseStreak > 0 || (typeof this.relayRestartRecovery === 'number'
      && this.monotonicNow() < this.relayRestartRecovery);
  }
}

function closeReasonToString(reason: unknown): string {
  if (!reason) return '';
  if (typeof reason === 'string') return reason;
  const text = String(reason);
  return text === '[object Object]' ? '' : text;
}

const DEVICE_LINK_ENVELOPE_KINDS: ReadonlySet<string> = new Set([
  'hello',
  'hello-ack',
  'presence-set',
  'presence-changed',
  'ping',
  'pong',
  'notify',
  'link-open',
  'link-accept',
  'link-close',
  'invoke',
  'invoke-result',
  'push',
  'relay-error',
]);

function isKnownInboundEnvelope(value: unknown): value is Envelope {
  if (!isRecord(value) || value.v !== PROTOCOL_VERSION || typeof value.kind !== 'string') {
    return false;
  }
  return DEVICE_LINK_ENVELOPE_KINDS.has(value.kind);
}

function isValidInboundEnvelope(value: Envelope): boolean {
  const payload = value.payload;
  if (isReliableKind(value.kind)) {
    const parsed = parseTransportPayload(payload);
    if (parsed !== null) {
      if (value.kind !== 'invoke') return true;
      if (
        typeof value.src !== 'string'
        || value.src.length === 0
        || typeof value.id !== 'string'
        || value.id.length === 0
      ) return false;
      if (parsed.meta.segment) return true;
      try {
        const inner = decodeTransportJson(parsed.data);
        return isTransportSkipPayload(inner) || (isRecord(inner)
          && typeof inner.channel === 'string'
          && Array.isArray(inner.args));
      } catch {
        return false;
      }
    }
  }
  switch (value.kind as string) {
    case 'ping':
    case 'pong':
      return payload === undefined || payload === null;
    case 'hello-ack':
      return isRecord(payload)
        && typeof payload.serverProtocolVersion === 'number'
        && Number.isFinite(payload.serverProtocolVersion)
        && typeof payload.deviceId === 'string'
        && payload.deviceId.length > 0
        && typeof payload.userId === 'string'
        && payload.userId.length > 0;
    case 'presence-changed':
      return isRecord(payload)
        && typeof payload.deviceId === 'string'
        && payload.deviceId.length > 0
        && typeof payload.online === 'boolean';
    case 'relay-error':
      return isRecord(payload)
        && typeof payload.code === 'string'
        && typeof payload.message === 'string';
    case 'invoke':
      return typeof value.src === 'string'
        && value.src.length > 0
        && typeof value.id === 'string'
        && value.id.length > 0
        && isRecord(payload)
        && typeof payload.channel === 'string'
        && Array.isArray(payload.args);
    case 'invoke-result':
      if (!isRecord(payload) || typeof payload.ok !== 'boolean') return false;
      if (payload.ok) return true;
      return isRecord(payload.error)
        && typeof payload.error.code === 'string'
        && typeof payload.error.message === 'string';
    case 'push':
      return isRecord(payload)
        && typeof payload.channel === 'string'
        && Object.prototype.hasOwnProperty.call(payload, 'payload');
    case 'link-open':
      return isRecord(payload)
        && typeof payload.controllerName === 'string'
        && typeof payload.protocolVersion === 'number'
        && Number.isFinite(payload.protocolVersion)
        && typeof payload.appVersion === 'string';
    case 'link-accept':
      return isRecord(payload)
        && typeof payload.appVersion === 'string'
        && typeof payload.allowlistHash === 'string';
    case 'link-close':
      return isRecord(payload) && typeof payload.reason === 'string';
    case 'presence-set':
      return isRecord(payload)
        && (payload.remoteControlEnabled === undefined
          || typeof payload.remoteControlEnabled === 'boolean')
        && (payload.remoteDesktopEnabled === undefined
          || typeof payload.remoteDesktopEnabled === 'boolean')
        && (payload.busy === undefined || typeof payload.busy === 'boolean');
    case 'notify':
      return isRecord(payload)
        && typeof payload.category === 'string'
        && typeof payload.title === 'string'
        && typeof payload.deepLink === 'string'
        && typeof payload.collapseId === 'string';
    case 'hello':
      return isRecord(payload);
    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resetReliableSendRound(pending: PendingReliableMessage): void {
  pending.attempts = 0;
  pending.lastSentAt = 0;
  pending.overtakenByReopen = undefined;
  pending.firstSentAt = undefined;
  pending.directAckWatch = undefined;
  pending.ackTimingUnusable = undefined;
}

function isReliableKind(kind: Envelope['kind']): kind is 'invoke' | 'invoke-result' | 'push' {
  return kind === 'invoke' || kind === 'invoke-result' || kind === 'push';
}

function isBusinessTraffic(env: Envelope): boolean {
  if (!isReliableKind(env.kind)) return false;
  return !(env.kind === 'push' && (env.payload as { channel?: string } | undefined)?.channel === DIRECT_LINK_SIGNAL);
}

const SHARE_LIGHTWEIGHT_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:agent:status',
  'maker:list-plugin-engines',
  'maker:refresh-plugin-engines',
  'provider-share:insights:v1',
  'provider-share:agent-net-link:v1',
]);
const SHARE_LIGHTWEIGHT_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:changed',
]);

const UNLINKED_LEGACY_INVOKE_CHANNELS = new Set([
  DL_SUBSCRIBE_CHANNEL,
  'device-link:unsubscribe',
  'device-link:voice:dictionary:get',
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:get-new-maker-defaults',
  'maker:list-active',
  'maker:list-available-agents',
  'maker:list-agent-commands',
  'maker:list-agent-skills',
  'local-db:sessions:list',
  'local-db:sessions:get',
  'local-db:history:messages',
  'local-db:messages:list',
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:view-intent',
  'local-db:messages:around',
  'local-db:messages:around-client-id',
  'local-db:messages:estimatedSessionValue',
  'local-db:recent-workdirs:list',
  'local-db:sessions:interrupted-pending',
  'maker:git-safety:get',
]);
const UNLINKED_LEGACY_PUSH_CHANNELS = new Set([
  'device-link:remote-control-consent',
  PLUGIN_SYNC_CHANNEL,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  'device-link:voice:dictionary:snapshot',
  SSH_ACCESS_ANNOUNCE_CHANNEL,
]);

export function isUnlinkedPushChannel(channel: string): boolean {
  return UNLINKED_LEGACY_PUSH_CHANNELS.has(channel);
}

function decodeLegacySessionsReply(data: string): InvokeResultPayload | undefined {
  let payload: unknown;
  try {
    payload = decodeTransportJson(data);
  } catch {
    return undefined;
  }
  if (!isRecord(payload)) return undefined;
  if (payload.ok === true && isSessionsSubscriptionAccepted(payload.result)) {
    return { ok: true, result: payload.result };
  }
  if (payload.ok === false && isRecord(payload.error) && typeof payload.error.message === 'string') {
    const { code, message } = payload.error;
    if (code === 'ACCESS_REVOKED' || (code === 'NOT_CONNECTED' && message === DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING)) {
      return { ok: false, error: { code, message } };
    }
  }
  return undefined;
}

function isUnlinkedLegacyEnvelope(env: Envelope): boolean {
  const payload = env.payload as { channel?: unknown; args?: unknown[] } | undefined;
  if (typeof payload?.channel !== 'string') return false;
  if (env.kind === 'invoke') {
    if (UNLINKED_LEGACY_INVOKE_CHANNELS.has(payload.channel)) return true;
    if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL) {
      const op = (payload.args?.[0] as { op?: unknown } | undefined)?.op;
      return op === 'status';
    }
    return false;
  }
  if (env.kind === 'push') return UNLINKED_LEGACY_PUSH_CHANNELS.has(payload.channel);
  return false;
}

function isLegacyBusinessFrame(kind: Envelope['kind']): boolean {
  return (
    kind === 'invoke'
    || kind === 'push'
    || kind === 'link-open'
    || kind === 'link-close'
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object'
    && value !== null
    && 'then' in value
    && typeof (value as { then?: unknown }).then === 'function'
  );
}

function closeOrTerminate(ws: WsLike | null): void {
  if (!ws) return;
  try {
    if (ws.terminate) ws.terminate();
    else ws.close();
  } catch {
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
