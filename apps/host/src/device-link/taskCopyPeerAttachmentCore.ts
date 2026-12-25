import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DeviceLinkError, FILE_PEER_CHANNEL, FILE_PEER_MAX_CONNECTIONS, FILE_PEER_VERSION,
  RPC_BODY_MAX_BYTES, buildPeerAttachmentRef, createFileReadQueue, isAttachmentOssRef,
  isProviderSharePeer, isScopedPeer, isSharedTaskMediaKey, isSharedTaskPeer,
  parseFilePeerRequest, parsePeerAttachmentRef, peerAttachmentFinishTimeoutMs,
  type FilePeerRequest, type InvokePayload, type InvokeResultPayload, type PeerAttachment,
} from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveAppSession, getDataOwnerLifetime, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { isAgentNetMediaReference } from '../../../desktop/src/main/device-link/agentNetMediaRouting.js';
import { createPeerAttachmentStore } from '../../../desktop/src/main/device-link/peerAttachmentStoreCore.js';
import { openTransferStage, pinTransferEntry } from '../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import type { ProfileHold } from '../agent/profile-hold.js';
import {
  inspectSelfHostedRelayPolicy, isValidTaskCopyHandoffId,
  type SelfHostedRelayConfigState,
} from './taskCopyRelayPolicyCore.ts';
import {
  isValidTaskMigrationDeviceId, type TaskCopyConnectionIdentity, type TaskCopyTimeoutSchedule,
} from './taskCopyTransportCore.ts';
import type {
  TaskCopyPrivateRelayConnection, TaskCopyPrivateRelayInspection, TaskCopyPrivateRelayPort,
} from './taskCopyPrivateRelayChannelCore.ts';

export const TASK_COPY_PEER_ATTACHMENT_MAX_BYTES = 72 * 1024 * 1024;
export const TASK_COPY_PEER_ATTACHMENT_IDLE_MS = 60_000;
const PEER_ATTACHMENT_INBOX_DIR = 'peer-attachment-inbox';
const HANDOFF_ID_PATTERN = /^[a-f0-9-]{36}$/;
const UUID_PATTERN = /^[a-f0-9-]{36}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MIME_TYPE_PATTERN = /^[\w.+-]+\/[\w.+-]+$/;
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_DISCARD_TIMEOUT_MS = 30_000;
const CONTROL_RPC_TIMEOUT_MS = 20_000;
const WRITE_RPC_TIMEOUT_MS = 30_000;
const CLOSE_RPC_TIMEOUT_MS = 5_000;
const STREAM_RPC_MAX_PAYLOAD = 4 * 1024 * 1024;
const STREAM_RPC_MAX_BODY_BASE64 = Math.ceil(RPC_BODY_MAX_BYTES / 3) * 4;
const MAX_INBOUND_CONNECTIONS_PER_PEER = 2;

export type TaskCopyPeerAttachmentPolicyBlockReason =
  | 'settings-unavailable'
  | 'private-relay-active'
  | 'private-relay-target-offline'
  | 'private-relay-unreadable'
  | 'encrypted-only-required'
  | 'direct-path-preferred';

export interface TaskCopyPeerAttachmentPolicySnapshot {
  allowed: boolean;
  blockedReason?: TaskCopyPeerAttachmentPolicyBlockReason;
  selfHostedRelay: SelfHostedRelayConfigState;
  agentNetEnabled: boolean;
  agentNetOnlyEncrypted: boolean;
  encryptedTransportActive: boolean;
  directTransportActive: boolean;
  peerPathPreference: 'direct' | 'relay' | null;
}

export interface TaskMigrationUploadOptions {
  preSend(): void;
  signal: AbortSignal;
  beforeFinish?(ref: string): void;
  handoffId?: string;
  mimeType?: string;
  originalName?: string;
  onProgress?: (bytes: number) => void;
  timeoutMs?: number;
}

export interface TaskMigrationDiscardOptions {
  preSend(): void;
  signal?: AbortSignal;
  handoffId?: string;
  timeoutMs?: number;
}

export interface TaskCopyPeerDiscardReceipt {
  confirmed: true;
  status: 'deleted' | 'absent';
  peerDeviceId: string;
  ref: string;
  ticket: string;
  sha256: string;
  size: number;
  handoffId?: string;
}

export interface TaskCopyPeerAttachmentCaps {
  version: number;
  streaming: true;
  attachments: true;
  streamAttachments: true;
  streamTransport: true;
  verifiedDiscard: true;
  purpose: 'task-copy';
  maxBytes: number;
  taskAttachmentMaxBytes: number;
  idleMs: number;
}

export class TaskCopyPeerUploadError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly uncertainRemote: boolean;
  readonly peerDeviceId: string;
  readonly ref?: string;
  readonly ticket?: string;
  readonly sha256?: string;
  readonly size?: number;
  readonly handoffId?: string;

  constructor(params: {
    code: string;
    detail: string;
    retryable: boolean;
    uncertainRemote: boolean;
    peerDeviceId: string;
    ref?: string;
    ticket?: string;
    sha256?: string;
    size?: number;
    handoffId?: string;
    cause?: unknown;
  }) {
    super(`${params.code}: ${params.detail}`);
    this.name = 'TaskCopyPeerUploadError';
    this.code = params.code;
    this.retryable = params.retryable;
    this.uncertainRemote = params.uncertainRemote;
    this.peerDeviceId = params.peerDeviceId;
    if (params.ref !== undefined) this.ref = params.ref;
    if (params.ticket !== undefined) this.ticket = params.ticket;
    if (params.sha256 !== undefined) this.sha256 = params.sha256;
    if (params.size !== undefined) this.size = params.size;
    if (params.handoffId !== undefined) this.handoffId = params.handoffId;
    if (params.cause !== undefined) (this as Error & { cause?: unknown }).cause = params.cause;
  }
}

export class TaskCopyPeerDiscardError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly peerExpires: boolean;
  readonly outcome: 'failed' | 'unknown';
  readonly peerDeviceId: string;
  readonly ref: string;
  readonly ticket: string | null;
  readonly sha256: string | null;
  readonly size: number | null;
  readonly handoffId?: string;

  constructor(params: {
    code: string;
    detail: string;
    retryable: boolean;
    peerExpires?: boolean;
    outcome: 'failed' | 'unknown';
    peerDeviceId: string;
    ref: string;
    ticket: string | null;
    sha256: string | null;
    size: number | null;
    handoffId?: string;
    cause?: unknown;
  }) {
    super(`${params.code}: ${params.detail}`);
    this.name = 'TaskCopyPeerDiscardError';
    this.code = params.code;
    this.retryable = params.retryable;
    this.peerExpires = params.peerExpires === true;
    this.outcome = params.outcome;
    this.peerDeviceId = params.peerDeviceId;
    this.ref = params.ref;
    this.ticket = params.ticket;
    this.sha256 = params.sha256;
    this.size = params.size;
    if (params.handoffId !== undefined) this.handoffId = params.handoffId;
    if (params.cause !== undefined) (this as Error & { cause?: unknown }).cause = params.cause;
  }
}

export interface TaskCopyPeerAttachmentDeps {
  current: () => boolean;
  canRegister: () => boolean;
  profileDir: string;
  selfDeviceId: () => string | null | undefined;
  settingsReady: () => boolean;
  readSettings: () => {
    remoteControlEnabled: boolean;
    agentNetEnabled?: boolean;
    agentNetOnlyEncrypted?: boolean;
    disabledControlDeviceIds: string[];
    peerPathPreferences?: Record<string, 'direct' | 'relay'>;
  };
  isControllerAllowed: (peer: string) => boolean;
  remoteControlAccessGeneration: () => number;
  deviceAccessGeneration: (peer: string) => number;
  captureRevocation?: (peer: string) => () => void;
  businessWriteHold: () => ProfileHold | null | undefined;
  profileHoldGeneration: () => number;
  isEncryptedPeerTransport: (peer: string) => boolean;
  isDirectPeerTransport: (peer: string) => boolean;
  isPeerOffline: (peer: string) => boolean;
  isConnectionOnline: (peer: string) => boolean;
  isLinkReady: (peer: string) => boolean;
  needsLinkRecovery: (peer: string) => boolean;
  isOutboundExplicitlyClosed: (peer: string) => boolean;
  captureInboundController: (peer: string) => () => boolean;
  connectionIdentity: (peer: string, inbound: boolean) => TaskCopyConnectionIdentity;
  openLink: (peer: string, preSend: () => void) => Promise<unknown>;
  invokeRaw: (
    deviceId: string,
    payload: InvokePayload,
    timeoutMs: number,
    options: {
      preSend?: () => void;
      onRequestWritten?: () => void;
      cancelWait?: AbortSignal;
      noResultCache?: boolean;
      background?: boolean;
      diagnosticSource?: 'main' | 'mobile' | 'renderer';
    },
  ) => Promise<InvokeResultPayload>;
  onAccessChanged: (listener: (scope: 'all' | { deviceId: string }) => void) => () => void;
  onSettingsChanged: (listener: () => void) => () => void;
  onInboundPeerReleased: (listener: (peer: string) => void) => () => void;
  onPeerOffline: (listener: (peer: string) => void) => () => void;
  onRemoteLinkClosed: (listener: (peer: string) => void) => () => void;
  onClientOffline: (listener: () => void) => () => void;
  scheduleTimeout?: TaskCopyTimeoutSchedule;
  maxAttachmentBytes?: number;
  idleMs?: number;
  privateRelay?: TaskCopyPrivateRelayPort;
}

export type TaskCopyPeerAttachmentInboundRoute =
  | { kind: 'official' }
  | { kind: 'private-relay'; relayId: string; generation: number };

interface StoredInboxEntry extends PeerAttachment {
  peer: string;
  createdAt: number;
  complete: boolean;
  handoffId?: string;
}

interface InboundLease {
  readonly id: string;
  readonly peer: string;
  readonly route: TaskCopyPeerAttachmentInboundRoute;
  readonly ownerId: string;
  readonly ownerScopeKey: string;
  readonly ownerLifetime: number;
  readonly inboxRoot: string;
  readonly controlGeneration: number;
  readonly deviceGeneration: number;
  readonly holdGeneration: number;
  readonly connection: TaskCopyConnectionIdentity;
  readonly boundToAcceptedLink: boolean;
  readonly inboundActive: () => boolean;
  readonly verifyRevocation: () => void;
  readonly uncommittedTickets: Set<string>;
  readonly ticketHandoffs: Map<string, string>;
  inFlightOps: number;
  completedTerminalOp: boolean;
  timer: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface InnerAttachmentRpcError {
  ok: false;
  code: string;
  retryable: boolean;
  detail: string;
}

const ticketQueue = createFileReadQueue();

function migrationError(code: string, detail: string, cause?: unknown): Error {
  const error = new Error(`${code}: ${detail}`);
  if (cause !== undefined) (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

function defaultScheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => { clearTimeout(timer); };
}

function normalizePositiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback;
}

function classifyHold(hold: ProfileHold | null | undefined): 'none' | 'pure-hold' | 'owner-drain' {
  if (!hold) return 'none';
  return typeof hold === 'object' && 'reason' in hold && hold.reason === 'HOST_OWNER_WRITE_DRAINING'
    ? 'owner-drain'
    : 'pure-hold';
}

function sameConnectionIdentity(a: TaskCopyConnectionIdentity, b: TaskCopyConnectionIdentity): boolean {
  return a.connection === b.connection
    && a.connectionEpoch === b.connectionEpoch
    && a.peerLinkGeneration === b.peerLinkGeneration
    && a.inboundLinkEpoch === b.inboundLinkEpoch
    && a.closeEpoch === b.closeEpoch;
}

export function selectTaskCopyFilePeerRequest(
  raw: unknown,
  ownsConnection: (connectionId: string) => boolean,
): FilePeerRequest | null {
  let request: FilePeerRequest;
  try { request = parseFilePeerRequest(raw); } catch { return null; }
  if (request.action === 'caps' || request.action === 'stream-open') return request.purpose === 'task-copy' ? request : null;
  if (request.action === 'stream-rpc' || request.action === 'attachment' || request.action === 'close') {
    return ownsConnection(request.connection) ? request : null;
  }
  return null;
}

function isOrdinarySameAccountPeer(peer: unknown): peer is string {
  return typeof peer === 'string'
    && isValidTaskMigrationDeviceId(peer)
    && !isScopedPeer(peer)
    && !isSharedTaskPeer(peer)
    && !isProviderSharePeer(peer);
}

function captureRevocationGuard(
  factory: ((peer: string) => () => void) | undefined,
  peer: string,
): () => void {
  if (!factory) return () => {};
  try {
    return factory(peer);
  } catch (error) {
    throw migrationError('MIGRATION_ACCESS_REVOKED', 'Committed revocation state is unavailable', error);
  }
}

function extractMigrationCode(error: unknown, fallback: string): string {
  if (error instanceof TaskCopyPeerUploadError || error instanceof TaskCopyPeerDiscardError) {
    return error.code;
  }
  if (error instanceof DeviceLinkError) {
    if (error.code === 'ACCESS_REVOKED' || error.code === 'REMOTE_DISABLED') return 'MIGRATION_ACCESS_REVOKED';
    if (error.code === 'INVOKE_TIMEOUT') return 'MIGRATION_TIMEOUT';
    if (error.code === 'CHANNEL_NOT_ALLOWED') return 'MIGRATION_UNSUPPORTED';
    if (['DEVICE_OFFLINE', 'NOT_CONNECTED', 'LINK_NOT_OPEN', 'PEER_RESET'].includes(error.code)) return 'MIGRATION_TARGET_UNREACHABLE';
    return fallback;
  }
  if (error instanceof Error) {
    const match = /\b(?:MIGRATION_[A-Z_]+|FILE_PEER_[A-Z_]+)\b/.exec(error.message);
    if (match) return match[0];
  }
  return fallback;
}

function isNonRetryableCode(code: string): boolean {
  return code === 'MIGRATION_ACCESS_REVOKED'
    || code === 'MIGRATION_UNSUPPORTED'
    || code === 'MIGRATION_RELAY_BLOCKED'
    || code === 'MIGRATION_INVALID_REQUEST'
    || code === 'MIGRATION_TARGET_INVALID'
    || code === 'MIGRATION_OWNER_CHANGED'
    || code === 'FILE_PEER_DENIED'
    || code === 'FILE_PEER_INTEGRITY'
    || code === 'FILE_PEER_BLOCK'
    || code === 'INVALID_PEER_ATTACHMENT';
}

export function evaluateTaskCopyPeerAttachmentPolicy(input: {
  profileDir: string;
  ownerId: string;
  peerDeviceId: string | null;
  settingsReady: boolean;
  settings: {
    agentNetEnabled?: boolean;
    agentNetOnlyEncrypted?: boolean;
    peerPathPreferences?: Record<string, 'direct' | 'relay'>;
  };
  encryptedTransportActive: boolean;
  directTransportActive: boolean;
  selfHostedRelay?: SelfHostedRelayConfigState;
  privateRelay?: { available: boolean; targetOnline: boolean | null };
}): TaskCopyPeerAttachmentPolicySnapshot {
  const selfHostedRelay = input.selfHostedRelay
    ?? inspectSelfHostedRelayPolicy(input.profileDir, input.ownerId);
  const agentNetEnabled = input.settings.agentNetEnabled === true;
  const agentNetOnlyEncrypted = input.settings.agentNetOnlyEncrypted === true;
  const peerPathPreference = input.peerDeviceId ? (input.settings.peerPathPreferences?.[input.peerDeviceId] ?? null) : null;
  const privateReady = selfHostedRelay.state === 'active' && input.privateRelay?.available === true;

  let blockedReason: TaskCopyPeerAttachmentPolicyBlockReason | undefined;
  if (!input.settingsReady) blockedReason = 'settings-unavailable';
  else if (selfHostedRelay.state === 'unreadable') blockedReason = 'private-relay-unreadable';
  else if (selfHostedRelay.state === 'active') {
    if (peerPathPreference === 'direct') blockedReason = 'direct-path-preferred';
    else if (!privateReady) blockedReason = 'private-relay-active';
    else if (input.peerDeviceId && input.privateRelay?.targetOnline === false) blockedReason = 'private-relay-target-offline';
  } else if (agentNetEnabled && agentNetOnlyEncrypted && !input.encryptedTransportActive && !privateReady) {
    blockedReason = 'encrypted-only-required';
  } else if (peerPathPreference === 'direct' && !input.directTransportActive) {
    blockedReason = 'direct-path-preferred';
  }

  return {
    allowed: blockedReason === undefined,
    ...(blockedReason ? { blockedReason } : {}),
    selfHostedRelay,
    agentNetEnabled,
    agentNetOnlyEncrypted,
    encryptedTransportActive: input.encryptedTransportActive || privateReady,
    directTransportActive: input.directTransportActive,
    peerPathPreference,
  };
}

function assertPeerAttachmentPolicyAllowed(snapshot: TaskCopyPeerAttachmentPolicySnapshot): void {
  if (snapshot.allowed) return;
  const map: Record<TaskCopyPeerAttachmentPolicyBlockReason, [string, string]> = {
    'settings-unavailable': ['MIGRATION_HOST_NOT_READY', 'Device Link settings are unavailable for peer attachment policy'],
    'private-relay-active': ['MIGRATION_RELAY_BLOCKED', 'Private self-hosted relay is active and its encrypted channel is unavailable'],
    'private-relay-target-offline': ['MIGRATION_TARGET_UNREACHABLE', 'Private self-hosted relay channel is online but the target device is offline'],
    'private-relay-unreadable': ['MIGRATION_RELAY_BLOCKED', 'Private self-hosted relay configuration is unreadable; peer attachment is blocked fail-closed'],
    'encrypted-only-required': ['MIGRATION_UNSUPPORTED', 'Agent-Net encrypted-only mode is enabled and this peer lacks an active encrypted Agent-Net session'],
    'direct-path-preferred': ['MIGRATION_UNSUPPORTED', 'Peer prefers direct path; Host has no non-plugin WebRTC DataChannel transport and no direct Agent-Net route for this peer'],
  };
  const [code, detail] = map[snapshot.blockedReason!];
  throw migrationError(code, detail);
}

async function readManifestFileStrict(manifestPath: string): Promise<StoredInboxEntry | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > 64 * 1024) {
      throw migrationError('FILE_PEER_DENIED', 'Peer attachment manifest file identity is invalid');
    }
    const raw = await handle.readFile('utf8');
    const parsed = JSON.parse(raw) as StoredInboxEntry;
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.ticket !== 'string'
      || typeof parsed.peer !== 'string'
      || typeof parsed.sha256 !== 'string'
      || !Number.isSafeInteger(parsed.size)
      || typeof parsed.complete !== 'boolean'
    ) {
      throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', 'Peer attachment manifest schema is corrupt');
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    if (error instanceof Error && /\b(?:FILE_PEER_DENIED|MIGRATION_CLEANUP_UNCONFIRMED)\b/.test(error.message)) {
      throw error;
    }
    throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', 'Peer attachment manifest could not be read', error);
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function completeInboxAttachment(params: {
  inboxRoot: string;
  peer: string;
  ticket: string;
  handoffId?: string;
  assertWritable: () => void;
  assertDelivery: () => void;
}): Promise<{ ok: true }> {
  const { inboxRoot, peer, ticket, handoffId, assertWritable, assertDelivery } = params;
  assertWritable();
  const pinInbox = pinTransferEntry(inboxRoot, true);
  pinInbox();
  const filePath = path.join(inboxRoot, ticket);
  const manifestPath = `${filePath}.json`;
  const existing = await readManifestFileStrict(manifestPath);
  if (
    !existing
    || existing.ticket !== ticket
    || existing.peer !== peer
    || existing.complete
    || Date.now() - existing.createdAt > 60 * 60_000
  ) {
    throw migrationError('FILE_PEER_DENIED', 'Cannot finish missing, foreign, expired, or already completed attachment');
  }
  const handle = await fs.open(filePath, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  const hash = createHash('sha256');
  let readBytes = 0;
  try {
    assertWritable();
    pinInbox();
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== existing.size) {
      throw migrationError('FILE_PEER_INTEGRITY', 'Attachment file identity or size mismatch on finish');
    }
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      assertWritable();
      pinInbox();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      readBytes += buf.length;
      if (readBytes > existing.size) {
        throw migrationError('FILE_PEER_INTEGRITY', 'Attachment stream exceeded declared size');
      }
      hash.update(buf);
    }
    await handle.datasync();
  } finally {
    await handle.close().catch(() => {});
  }
  if (readBytes !== existing.size || hash.digest('hex') !== existing.sha256) {
    throw migrationError('FILE_PEER_INTEGRITY', 'Attachment digest or size mismatch on finish');
  }
  const completed: StoredInboxEntry = {
    ...existing,
    complete: true,
    createdAt: Date.now(),
    ...(handoffId !== undefined ? { handoffId } : {}),
  };
  const tmpPath = `${manifestPath}.finish-${randomUUID()}.tmp`;
  assertWritable();
  pinInbox();
  const stage = await openTransferStage(tmpPath, pinInbox);
  try {
    assertWritable();
    await stage.handle.writeFile(JSON.stringify(completed), 'utf8');
    await stage.handle.datasync();
    await stage.handle.close();
    assertWritable();
    await stage.publish(manifestPath, { replace: true });
    assertDelivery();
    return { ok: true };
  } catch (error) {
    await stage.discard();
    throw error;
  }
}

async function assertPathAbsent(targetPath: string): Promise<void> {
  try {
    await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', `Cannot confirm absence of ${path.basename(targetPath)}`, error);
  }
  throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', `Target file still exists after unlink: ${path.basename(targetPath)}`);
}

async function unlinkIfPresentStrict(targetPath: string): Promise<boolean> {
  try {
    const stat = lstatSync(targetPath);
    if (!stat.isFile()) {
      throw migrationError('FILE_PEER_DENIED', `Refusing to unlink non-regular entry: ${path.basename(targetPath)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    if (error instanceof Error && error.message.includes('FILE_PEER_DENIED')) throw error;
    throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', `Cannot inspect entry before unlink: ${path.basename(targetPath)}`, error);
  }
  try {
    await fs.unlink(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', `Failed to unlink ${path.basename(targetPath)}`, error);
  }
}

async function verifyAndDiscardInboxAttachment(params: {
  profileDir: string;
  inboxRoot: string;
  peer: string;
  ticket: string;
  sha256: string;
  size: number;
  handoffId?: string;
  assertWritable: () => void;
  assertDelivery: () => void;
}): Promise<{ confirmed: true; ticket: string; status: 'deleted' | 'absent' }> {
  const { profileDir, inboxRoot, peer, ticket, sha256, size, handoffId, assertWritable, assertDelivery } = params;
  if (
    !UUID_PATTERN.test(ticket)
    || !SHA256_PATTERN.test(sha256)
    || !Number.isSafeInteger(size)
    || size <= 0
    || (handoffId !== undefined && !HANDOFF_ID_PATTERN.test(handoffId))
  ) {
    throw migrationError('INVALID_PEER_ATTACHMENT', 'Invalid discard attachment descriptor');
  }
  assertWritable();
  return ticketQueue(`${inboxRoot}:${ticket}`, async () => {
    assertWritable();
    let pinInbox: (() => void) | undefined;
    try {
      pinInbox = pinTransferEntry(inboxRoot, true);
      pinInbox();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        try {
          pinTransferEntry(path.dirname(inboxRoot), true)();
        } catch (ownerDirErr) {
          if ((ownerDirErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', 'Owner directory is inaccessible', ownerDirErr);
          }
          pinTransferEntry(profileDir, true)();
        }
        assertDelivery();
        return { confirmed: true as const, ticket, status: 'absent' as const };
      }
      throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', 'Peer attachment inbox directory is inaccessible', error);
    }

    const filePath = path.join(inboxRoot, ticket);
    const manifestPath = `${filePath}.json`;
    const entry = await readManifestFileStrict(manifestPath);
    if (!entry) {
      try {
        await fs.lstat(filePath);
        throw migrationError(
          'MIGRATION_CLEANUP_UNCONFIRMED',
          'Orphan attachment data exists without an authoritative ownership manifest',
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          pinInbox();
          assertDelivery();
          return { confirmed: true as const, ticket, status: 'absent' as const };
        }
        if (error instanceof Error && error.message.includes('MIGRATION_CLEANUP_UNCONFIRMED')) throw error;
        throw migrationError('MIGRATION_CLEANUP_UNCONFIRMED', 'Cannot verify absence of attachment data file', error);
      }
    }

    if (
      entry.ticket !== ticket
      || entry.peer !== peer
      || entry.sha256 !== sha256
      || entry.size !== size
      || (entry.handoffId !== undefined && entry.handoffId !== handoffId)
    ) {
      throw migrationError('FILE_PEER_DENIED', 'Peer attachment ownership or integrity mismatch on discard');
    }

    assertWritable();
    pinInbox();
    await unlinkIfPresentStrict(filePath);
    await assertPathAbsent(filePath);
    await unlinkIfPresentStrict(manifestPath);
    await assertPathAbsent(manifestPath);
    pinInbox();
    assertDelivery();
    return { confirmed: true as const, ticket, status: 'deleted' as const };
  });
}

async function cleanupUncommittedTickets(inboxRoot: string, peer: string, tickets: readonly string[]): Promise<void> {
  if (!tickets.length) return;
  let pinInbox: (() => void) | undefined;
  try {
    pinInbox = pinTransferEntry(inboxRoot, true);
    pinInbox();
  } catch {
    return;
  }
  for (const ticket of tickets) {
    if (!UUID_PATTERN.test(ticket)) continue;
    await ticketQueue(`${inboxRoot}:${ticket}`, async () => {
      try {
        pinInbox!();
        const filePath = path.join(inboxRoot, ticket);
        const manifestPath = `${filePath}.json`;
        const entry = await readManifestFileStrict(manifestPath);
        if (!entry || entry.complete || entry.peer !== peer || entry.ticket !== ticket) return;
        await unlinkIfPresentStrict(filePath);
        await unlinkIfPresentStrict(manifestPath);
      } catch {
      }
    }).catch(() => {});
  }
}

function parseStreamRpcInnerRequest(
  connectionId: string,
  payloadText: string,
  bodyBase64: string | undefined,
): Record<string, unknown> {
  if (typeof payloadText !== 'string' || !payloadText.length || payloadText.length > STREAM_RPC_MAX_PAYLOAD) {
    throw migrationError('FILE_PEER_DENIED', 'Invalid stream-rpc payload length');
  }
  let bodyBytes: Uint8Array | undefined;
  if (bodyBase64 !== undefined) {
    if (typeof bodyBase64 !== 'string' || !bodyBase64.length || bodyBase64.length > STREAM_RPC_MAX_BODY_BASE64) {
      throw migrationError('FILE_PEER_DENIED', 'Invalid stream-rpc body length');
    }
    const buf = Buffer.from(bodyBase64, 'base64');
    if (!buf.length || buf.length > RPC_BODY_MAX_BYTES || buf.toString('base64') !== bodyBase64) {
      throw migrationError('FILE_PEER_DENIED', 'Malformed stream-rpc base64 body');
    }
    bodyBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    throw migrationError('FILE_PEER_DENIED', 'Malformed stream-rpc JSON payload');
  }
  const envelope = parsed as { channel?: unknown; args?: unknown } | null;
  if (
    !envelope
    || envelope.channel !== FILE_PEER_CHANNEL
    || !Array.isArray(envelope.args)
    || envelope.args.length !== 1
  ) {
    throw migrationError('FILE_PEER_DENIED', 'stream-rpc only permits FILE_PEER_CHANNEL attachment requests');
  }
  const inner = parseFilePeerRequest(envelope.args[0]);
  if (inner.action !== 'attachment' || inner.connection !== connectionId) {
    throw migrationError('FILE_PEER_DENIED', 'stream-rpc only permits attachment actions on the active connection');
  }
  const request = { ...inner.request };
  if (bodyBytes !== undefined) {
    if (request.op !== 'write' || request.data !== undefined) {
      throw migrationError('FILE_PEER_DENIED', 'Binary stream-rpc body is only permitted for write without inline data');
    }
    request.data = Buffer.from(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength);
  }
  return request;
}

export function createHostTaskCopyPeerAttachmentTransport(deps: TaskCopyPeerAttachmentDeps) {
  const maxAttachmentBytes = deps.maxAttachmentBytes ?? TASK_COPY_PEER_ATTACHMENT_MAX_BYTES;
  const idleMs = deps.idleMs ?? TASK_COPY_PEER_ATTACHMENT_IDLE_MS;
  const scheduleTimeout = deps.scheduleTimeout ?? defaultScheduleTimeout;
  const leases = new Map<string, InboundLease>();
  const pendingWork = new Set<Promise<unknown>>();
  const activeOutboundAborts = new Set<(error: Error) => void>();
  let disposed = false;

  function track<T>(work: Promise<T>): Promise<T> {
    pendingWork.add(work);
    void work.then(() => pendingWork.delete(work), () => pendingWork.delete(work));
    return work;
  }

  function inspectPolicyRoute(peer: string | null): {
    snapshot: TaskCopyPeerAttachmentPolicySnapshot;
    privateInspection: TaskCopyPrivateRelayInspection | null;
    connection: TaskCopyPrivateRelayConnection | null;
  } {
    const ownerId = getActiveAppSession().dataOwnerId ?? '';
    const privateInspection = deps.privateRelay?.inspect(ownerId, peer) ?? null;
    const selfHostedRelay: SelfHostedRelayConfigState = privateInspection
      ? {
        state: privateInspection.state,
        ...(privateInspection.relayId ? { relayId: privateInspection.relayId } : {}),
        ...(privateInspection.baseUrl ? { baseUrl: privateInspection.baseUrl } : {}),
      }
      : inspectSelfHostedRelayPolicy(deps.profileDir, ownerId);
    const snapshot = evaluateTaskCopyPeerAttachmentPolicy({
      profileDir: deps.profileDir,
      ownerId,
      peerDeviceId: peer,
      settingsReady: deps.settingsReady(),
      settings: deps.readSettings(),
      encryptedTransportActive: peer ? deps.isEncryptedPeerTransport(peer) : false,
      directTransportActive: peer ? deps.isDirectPeerTransport(peer) : false,
      selfHostedRelay,
      ...(privateInspection
        ? {
          privateRelay: {
            available: privateInspection.connection?.isUsable() === true,
            targetOnline: privateInspection.targetOnline,
          },
        }
        : {}),
    });
    return {
      snapshot,
      privateInspection,
      connection: privateInspection?.connection ?? null,
    };
  }

  function inspectPolicy(peer: string | null): TaskCopyPeerAttachmentPolicySnapshot {
    return inspectPolicyRoute(peer).snapshot;
  }

  function sameInboundRoute(a: TaskCopyPeerAttachmentInboundRoute, b: TaskCopyPeerAttachmentInboundRoute): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'official') return true;
    return a.relayId === (b as typeof a).relayId && a.generation === (b as typeof a).generation;
  }

  function assertInboundRouteCurrent(
    peer: string,
    route: TaskCopyPeerAttachmentInboundRoute,
    inspection = inspectPolicyRoute(peer),
  ): TaskCopyPrivateRelayConnection | null {
    if (route.kind === 'official') {
      if (inspection.snapshot.selfHostedRelay.state !== 'none') {
        throw migrationError('MIGRATION_RELAY_BLOCKED', 'Official route attachment request is blocked while the private self-hosted relay is configured');
      }
      assertPeerAttachmentPolicyAllowed(inspection.snapshot);
      return null;
    }
    if (inspection.snapshot.selfHostedRelay.state !== 'active') {
      throw migrationError('MIGRATION_RELAY_BLOCKED', 'Private relay route is no longer configured');
    }
    const connection = inspection.connection;
    if (!connection || connection.relayId !== route.relayId || connection.generation !== route.generation) {
      throw migrationError('MIGRATION_RELAY_BLOCKED', 'Private relay route changed during peer attachment');
    }
    if (!connection.isUsable() || !connection.isPeerOnline(peer)) {
      throw migrationError('FILE_PEER_CLOSED', 'Private relay peer connection is not active');
    }
    assertPeerAttachmentPolicyAllowed(inspection.snapshot);
    return connection;
  }

  function currentRouteConnection(
    peer: string,
    route: TaskCopyPeerAttachmentInboundRoute,
  ): TaskCopyPrivateRelayConnection | null {
    const inspection = inspectPolicyRoute(peer);
    if (route.kind === 'official') {
      if (inspection.snapshot.selfHostedRelay.state !== 'none') return null;
      return null;
    }
    if (inspection.snapshot.selfHostedRelay.state !== 'active') return null;
    const connection = inspection.connection;
    return connection && connection.relayId === route.relayId && connection.generation === route.generation ? connection : null;
  }

  function requireActiveOwner(): { ownerId: string; ownerScopeKey: string; ownerLifetime: number; selfDeviceId: string } {
    if (disposed || !deps.current() || isAppSessionBoundaryPending()) {
      throw migrationError('MIGRATION_OWNER_CHANGED', 'Host instance or owner session is no longer active');
    }
    const ownerId = getActiveAppSession().dataOwnerId;
    const ownerScopeKey = activeOwnerScopeKey();
    const ownerLifetime = getDataOwnerLifetime();
    const selfDeviceId = deps.selfDeviceId();
    if (!ownerId || !ownerScopeKey) {
      throw migrationError('MIGRATION_OWNER_CHANGED', 'Active data owner is unavailable');
    }
    if (!isOrdinarySameAccountPeer(selfDeviceId)) {
      throw migrationError('MIGRATION_HOST_NOT_READY', 'Host self device identity is unavailable');
    }
    return { ownerId, ownerScopeKey, ownerLifetime, selfDeviceId };
  }

  function closeLease(id: string): Promise<void> {
    const lease = leases.get(id);
    if (!lease) return Promise.resolve();
    leases.delete(id);
    lease.closed = true;
    clearTimeout(lease.timer);
    const staleTickets = [...lease.uncommittedTickets];
    lease.uncommittedTickets.clear();
    lease.ticketHandoffs.clear();
    if (!staleTickets.length) return Promise.resolve();
    return track(cleanupUncommittedTickets(lease.inboxRoot, lease.peer, staleTickets));
  }

  function closeLeasesForPeer(peer?: string): void {
    for (const [id, lease] of [...leases]) {
      if (peer === undefined || lease.peer === peer) void closeLease(id);
    }
  }

  function closeOfficialLeasesForPeer(peer?: string): void {
    for (const [id, lease] of [...leases]) {
      if (lease.route.kind === 'official' && (peer === undefined || lease.peer === peer)) void closeLease(id);
    }
  }

  function closeLeasesForPrivateRoute(relayId: string, generation: number, peer?: string): void {
    for (const [id, lease] of [...leases]) {
      if (lease.route.kind === 'private-relay'
        && lease.route.relayId === relayId
        && lease.route.generation === generation
        && (peer === undefined || lease.peer === peer)) {
        void closeLease(id);
      }
    }
  }

  function leaseRouteActive(lease: InboundLease): boolean {
    if (lease.route.kind === 'official') {
      return inspectPolicyRoute(lease.peer).snapshot.selfHostedRelay.state === 'none'
        && (!lease.boundToAcceptedLink || lease.inboundActive())
        && !deps.isPeerOffline(lease.peer)
        && deps.isConnectionOnline(lease.peer)
        && sameConnectionIdentity(deps.connectionIdentity(lease.peer, true), lease.connection);
    }
    const connection = currentRouteConnection(lease.peer, lease.route);
    return !!connection
      && connection.isUsable()
      && connection.isPeerOnline(lease.peer)
      && sameConnectionIdentity(connection.connectionIdentity(lease.peer, 'inbound'), lease.connection);
  }

  function isLeaseStale(lease: InboundLease): boolean {
    return lease.closed
      || leases.get(lease.id) !== lease
      || disposed
      || !deps.current()
      || isAppSessionBoundaryPending()
      || activeOwnerScopeKey() !== lease.ownerScopeKey
      || getDataOwnerLifetime() !== lease.ownerLifetime
      || getActiveAppSession().dataOwnerId !== lease.ownerId
      || !deps.settingsReady()
      || !deps.readSettings().remoteControlEnabled
      || !deps.isControllerAllowed(lease.peer)
      || deps.remoteControlAccessGeneration() !== lease.controlGeneration
      || deps.deviceAccessGeneration(lease.peer) !== lease.deviceGeneration
      || !leaseRouteActive(lease);
  }

  function pruneStaleLeases(): void {
    for (const [id, lease] of [...leases]) {
      if (isLeaseStale(lease)) void closeLease(id);
    }
  }

  function evictCompletedIdleLease(peer?: string): boolean {
    for (const [id, lease] of [...leases]) {
      if (peer !== undefined && lease.peer !== peer) continue;
      if (lease.inFlightOps === 0 && lease.uncommittedTickets.size === 0 && lease.completedTerminalOp) {
        void closeLease(id);
        return true;
      }
    }
    return false;
  }

  function assertLeaseDelivery(lease: InboundLease): void {
    if (lease.closed || leases.get(lease.id) !== lease) {
      throw migrationError('FILE_PEER_CLOSED', 'Peer attachment connection is closed');
    }
    if (
      disposed
      || !deps.current()
      || isAppSessionBoundaryPending()
      || activeOwnerScopeKey() !== lease.ownerScopeKey
      || getDataOwnerLifetime() !== lease.ownerLifetime
      || getActiveAppSession().dataOwnerId !== lease.ownerId
    ) {
      closeLease(lease.id);
      throw migrationError('MIGRATION_OWNER_CHANGED', 'Host owner changed during peer attachment request');
    }
    if (classifyHold(deps.businessWriteHold()) === 'owner-drain') {
      closeLease(lease.id);
      throw migrationError('MIGRATION_OWNER_CHANGED', 'Host owner is draining writes');
    }
    if (
      !deps.settingsReady()
      || !deps.readSettings().remoteControlEnabled
      || !deps.isControllerAllowed(lease.peer)
      || deps.remoteControlAccessGeneration() !== lease.controlGeneration
      || deps.deviceAccessGeneration(lease.peer) !== lease.deviceGeneration
    ) {
      closeLease(lease.id);
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Controller access changed for peer attachment');
    }
    try {
      lease.verifyRevocation();
    } catch (error) {
      closeLease(lease.id);
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Committed revocation blocked peer attachment', error);
    }
    let routeConnection: TaskCopyPrivateRelayConnection | null;
    try {
      routeConnection = assertInboundRouteCurrent(lease.peer, lease.route);
    } catch (error) {
      closeLease(lease.id);
      throw error;
    }
    if (routeConnection) {
      if (!sameConnectionIdentity(routeConnection.connectionIdentity(lease.peer, 'inbound'), lease.connection)) {
        closeLease(lease.id);
        throw migrationError('FILE_PEER_CLOSED', 'Private relay peer connection changed or closed');
      }
    } else if (
      (lease.boundToAcceptedLink && !lease.inboundActive())
      || deps.isPeerOffline(lease.peer)
      || !deps.isConnectionOnline(lease.peer)
      || !sameConnectionIdentity(deps.connectionIdentity(lease.peer, true), lease.connection)
    ) {
      closeLease(lease.id);
      throw migrationError('FILE_PEER_CLOSED', 'Inbound peer connection changed or closed');
    }
  }

  function assertLeaseWritable(lease: InboundLease): void {
    assertLeaseDelivery(lease);
    const hold = classifyHold(deps.businessWriteHold());
    if (hold === 'pure-hold' || deps.profileHoldGeneration() !== lease.holdGeneration) {
      throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile is held for writes');
    }
    lease.timer.refresh();
  }

  function buildCaps(): TaskCopyPeerAttachmentCaps {
    return {
      version: FILE_PEER_VERSION,
      streaming: true,
      attachments: true,
      streamAttachments: true,
      streamTransport: true,
      verifiedDiscard: true,
      purpose: 'task-copy',
      maxBytes: maxAttachmentBytes,
      taskAttachmentMaxBytes: maxAttachmentBytes,
      idleMs,
    };
  }

  function openInboundLease(peer: string, route: TaskCopyPeerAttachmentInboundRoute): { connection: string } {
    if (!isOrdinarySameAccountPeer(peer)) {
      throw migrationError('FILE_PEER_DENIED', 'Scoped or invalid peer cannot open task peer attachment channel');
    }
    const { ownerId, ownerScopeKey, ownerLifetime, selfDeviceId } = requireActiveOwner();
    if (peer === selfDeviceId) {
      throw migrationError('FILE_PEER_DENIED', 'Peer cannot open attachment channel to self');
    }
    const hold = classifyHold(deps.businessWriteHold());
    if (hold === 'owner-drain') throw migrationError('MIGRATION_OWNER_CHANGED', 'Host owner is draining writes');
    if (hold === 'pure-hold') throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile is held');
    if (!deps.settingsReady() || !deps.readSettings().remoteControlEnabled || !deps.isControllerAllowed(peer)) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Controller is not authorized');
    }
    const verifyRevocation = captureRevocationGuard(deps.captureRevocation, peer);
    verifyRevocation();
    const routeConnection = assertInboundRouteCurrent(peer, route);

    pruneStaleLeases();
    if (leases.size >= FILE_PEER_MAX_CONNECTIONS && !evictCompletedIdleLease(peer) && !evictCompletedIdleLease()) {
      throw migrationError('FILE_PEER_BUSY', 'Too many open peer attachment connections');
    }
    let peerCount = 0;
    for (const active of leases.values()) {
      if (active.peer === peer) peerCount += 1;
    }
    if (peerCount >= MAX_INBOUND_CONNECTIONS_PER_PEER && !evictCompletedIdleLease(peer)) {
      throw migrationError('FILE_PEER_BUSY', 'Too many open peer attachment connections for this peer');
    }

    const inboundActive = route.kind === 'official' ? deps.captureInboundController(peer) : () => true;
    const boundToAcceptedLink = route.kind === 'official' ? inboundActive() : false;
    if (route.kind === 'official') {
      if (deps.isPeerOffline(peer) || !deps.isConnectionOnline(peer)) {
        throw migrationError('FILE_PEER_CLOSED', 'Inbound peer link is not active');
      }
    } else if (!routeConnection || !routeConnection.isUsable() || !routeConnection.isPeerOnline(peer)) {
      throw migrationError('FILE_PEER_CLOSED', 'Private relay peer link is not active');
    }
    const id = randomUUID();
    const timer = setTimeout(() => closeLease(id), idleMs);
    timer.unref();
    const lease: InboundLease = {
      id,
      peer,
      route,
      ownerId,
      ownerScopeKey,
      ownerLifetime,
      inboxRoot: ownerScopedPath(deps.profileDir, ownerId, PEER_ATTACHMENT_INBOX_DIR),
      controlGeneration: deps.remoteControlAccessGeneration(),
      deviceGeneration: deps.deviceAccessGeneration(peer),
      holdGeneration: deps.profileHoldGeneration(),
      connection: routeConnection
        ? routeConnection.connectionIdentity(peer, 'inbound')
        : deps.connectionIdentity(peer, true),
      boundToAcceptedLink,
      inboundActive,
      verifyRevocation,
      uncommittedTickets: new Set<string>(),
      ticketHandoffs: new Map<string, string>(),
      inFlightOps: 0,
      completedTerminalOp: false,
      timer,
      closed: false,
    };
    leases.set(id, lease);
    return { connection: id };
  }

  async function executeAttachmentOp(lease: InboundLease, rawRequest: Record<string, unknown>): Promise<unknown> {
    lease.inFlightOps += 1;
    try {
      return await executeAttachmentOpInner(lease, rawRequest);
    } finally {
      lease.inFlightOps -= 1;
    }
  }

  async function executeAttachmentOpInner(lease: InboundLease, rawRequest: Record<string, unknown>): Promise<unknown> {
    assertLeaseWritable(lease);
    const op = rawRequest.op;
    if (op === 'discard') {
      const ticket = rawRequest.ticket;
      const sha256 = rawRequest.sha256;
      const size = rawRequest.size;
      const handoffId = rawRequest.handoffId;
      if (
        typeof ticket !== 'string'
        || typeof sha256 !== 'string'
        || typeof size !== 'number'
        || (handoffId !== undefined && typeof handoffId !== 'string')
      ) {
        throw migrationError('INVALID_PEER_ATTACHMENT', 'Invalid discard request fields');
      }
      const receipt = await verifyAndDiscardInboxAttachment({
        profileDir: deps.profileDir,
        inboxRoot: lease.inboxRoot,
        peer: lease.peer,
        ticket,
        sha256,
        size,
        ...(handoffId !== undefined ? { handoffId } : {}),
        assertWritable: () => assertLeaseWritable(lease),
        assertDelivery: () => assertLeaseDelivery(lease),
      });
      lease.uncommittedTickets.delete(ticket);
      lease.ticketHandoffs.delete(ticket);
      if (lease.uncommittedTickets.size === 0) lease.completedTerminalOp = true;
      return receipt;
    }

    if (op === 'begin') {
      const size = rawRequest.size;
      if (!Number.isSafeInteger(size) || Number(size) <= 0 || Number(size) > maxAttachmentBytes) {
        throw migrationError('FILE_PEER_DENIED', 'Attachment size exceeds allowed task migration range');
      }
      const handoffId = rawRequest.handoffId;
      if (handoffId !== undefined && (typeof handoffId !== 'string' || !HANDOFF_ID_PATTERN.test(handoffId))) {
        throw migrationError('INVALID_PEER_ATTACHMENT', 'Optional handoffId must be a valid UUID');
      }
      const sanitized: Record<string, unknown> = {
        op: 'begin',
        size: rawRequest.size,
        sha256: rawRequest.sha256,
        ...(rawRequest.mimeType !== undefined ? { mimeType: rawRequest.mimeType } : {}),
        ...(rawRequest.originalName !== undefined ? { originalName: rawRequest.originalName } : {}),
      };
      pinTransferEntry(deps.profileDir, true)();
      await fs.mkdir(path.dirname(lease.inboxRoot), { recursive: true, mode: 0o700 });
      pinTransferEntry(path.dirname(lease.inboxRoot), true)();
      assertLeaseWritable(lease);
      const store = createPeerAttachmentStore(() => ({
        root: lease.inboxRoot,
        current: () => !lease.closed && leases.get(lease.id) === lease,
      }));
      let adopted = false;
      const res = await store.handlePeerAttachment(
        lease.peer,
        sanitized,
        () => assertLeaseWritable(lease),
        () => assertLeaseDelivery(lease),
        ticket => {
          if (lease.closed || leases.get(lease.id) !== lease) {
            track(cleanupUncommittedTickets(lease.inboxRoot, lease.peer, [ticket]));
            return;
          }
          adopted = true;
          lease.completedTerminalOp = false;
          lease.uncommittedTickets.add(ticket);
          if (typeof handoffId === 'string') lease.ticketHandoffs.set(ticket, handoffId);
        },
      );
      if ('ticket' in res && typeof res.ticket === 'string' && (!adopted || lease.closed || leases.get(lease.id) !== lease)) {
        throw migrationError('FILE_PEER_CLOSED', 'Peer attachment connection closed during begin');
      }
      return res;
    }

    if (op === 'write' || op === 'finish' || op === 'cancel') {
      const ticket = rawRequest.ticket;
      if (typeof ticket !== 'string' || !UUID_PATTERN.test(ticket)) {
        throw migrationError('INVALID_PEER_ATTACHMENT', 'Attachment ticket must be a valid UUID');
      }
      if ((op === 'write' || op === 'finish') && !lease.uncommittedTickets.has(ticket)) {
        throw migrationError('FILE_PEER_DENIED', 'Ticket is not owned by this open upload connection');
      }
      return ticketQueue(`${lease.inboxRoot}:${ticket}`, async () => {
        assertLeaseWritable(lease);
        if (op === 'finish') {
          const boundHandoffId = lease.ticketHandoffs.get(ticket);
          const res = await completeInboxAttachment({
            inboxRoot: lease.inboxRoot,
            peer: lease.peer,
            ticket,
            ...(boundHandoffId !== undefined ? { handoffId: boundHandoffId } : {}),
            assertWritable: () => assertLeaseWritable(lease),
            assertDelivery: () => assertLeaseDelivery(lease),
          });
          lease.uncommittedTickets.delete(ticket);
          lease.ticketHandoffs.delete(ticket);
          if (lease.uncommittedTickets.size === 0) lease.completedTerminalOp = true;
          return res;
        }
        const store = createPeerAttachmentStore(() => ({
          root: lease.inboxRoot,
          current: () => !lease.closed && leases.get(lease.id) === lease,
        }));
        const res = await store.handlePeerAttachment(
          lease.peer,
          rawRequest,
          () => assertLeaseWritable(lease),
          () => assertLeaseDelivery(lease),
        );
        if (op === 'cancel') {
          lease.uncommittedTickets.delete(ticket);
          lease.ticketHandoffs.delete(ticket);
          if (lease.uncommittedTickets.size === 0) lease.completedTerminalOp = true;
        }
        return res;
      });
    }

    throw migrationError('INVALID_PEER_ATTACHMENT', `Unsupported attachment op: ${String(op)}`);
  }

  function toInnerErrorPayload(error: unknown): InnerAttachmentRpcError {
    const code = extractMigrationCode(error, 'FILE_PEER_UNAVAILABLE');
    const detail = error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240);
    return {
      ok: false,
      code,
      retryable: !isNonRetryableCode(code),
      detail,
    };
  }

  async function handleInboundRequest(
    peer: string,
    raw: unknown,
    route: TaskCopyPeerAttachmentInboundRoute = { kind: 'official' },
  ): Promise<unknown> {
    const request = parseFilePeerRequest(raw);
    if (!isOrdinarySameAccountPeer(peer)) {
      throw migrationError('FILE_PEER_DENIED', 'Only same-account controllers may use task peer attachment');
    }
    if ((request.action === 'caps' || request.action === 'stream-open') && request.purpose !== 'task-copy') {
      throw migrationError('FILE_PEER_DENIED', 'Task peer attachment requires the task-copy purpose');
    }
    if (request.action === 'caps') {
      requireActiveOwner();
      if (!deps.settingsReady() || !deps.readSettings().remoteControlEnabled || !deps.isControllerAllowed(peer)) {
        throw migrationError('MIGRATION_ACCESS_REVOKED', 'Controller is not authorized');
      }
      captureRevocationGuard(deps.captureRevocation, peer)();
      assertInboundRouteCurrent(peer, route);
      return buildCaps();
    }
    if (request.action === 'stream-open') {
      return openInboundLease(peer, route);
    }
    if (request.action === 'close') {
      const lease = leases.get(request.connection);
      if (!lease || lease.peer !== peer) {
        throw migrationError('FILE_PEER_DENIED', 'Connection is not owned by this peer');
      }
      if (!sameInboundRoute(lease.route, route)) {
        throw migrationError('MIGRATION_RELAY_BLOCKED', 'Peer attachment connection belongs to a different route');
      }
      assertInboundRouteCurrent(peer, lease.route);
      await closeLease(request.connection);
      return { ok: true };
    }
    if (request.action === 'stream-rpc') {
      const lease = leases.get(request.connection);
      if (!lease || lease.peer !== peer) {
        throw migrationError('FILE_PEER_DENIED', 'Unknown or foreign peer attachment connection');
      }
      if (!sameInboundRoute(lease.route, route)) {
        throw migrationError('MIGRATION_RELAY_BLOCKED', 'Peer attachment connection belongs to a different route');
      }
      assertLeaseWritable(lease);
      const innerRequest = parseStreamRpcInnerRequest(request.connection, request.payload, request.body);
      try {
        const result = await executeAttachmentOp(lease, innerRequest);
        assertLeaseDelivery(lease);
        return JSON.stringify({ ok: true, result });
      } catch (error) {
        if (lease.closed || leases.get(lease.id) !== lease) throw error;
        return JSON.stringify(toInnerErrorPayload(error));
      }
    }
    if (request.action === 'attachment') {
      const lease = leases.get(request.connection);
      if (!lease || lease.peer !== peer) {
        throw migrationError('FILE_PEER_DENIED', 'Unknown or foreign peer attachment connection');
      }
      if (!sameInboundRoute(lease.route, route)) {
        throw migrationError('MIGRATION_RELAY_BLOCKED', 'Peer attachment connection belongs to a different route');
      }
      const result = await executeAttachmentOp(lease, request.request);
      assertLeaseDelivery(lease);
      return result;
    }
    throw migrationError('FILE_PEER_DENIED', `Action '${request.action}' is not supported on Host task peer attachment`);
  }

  function createOutboundScope(
    device: string,
    preSend: () => void,
    callerSignal: AbortSignal | undefined,
    timeoutMs: number,
  ) {
    if (!isOrdinarySameAccountPeer(device)) {
      throw migrationError('MIGRATION_TARGET_INVALID', 'Target device identity is invalid or scoped');
    }
    const { ownerId, ownerScopeKey, ownerLifetime, selfDeviceId } = requireActiveOwner();
    if (device === selfDeviceId) {
      throw migrationError('MIGRATION_TARGET_INVALID', 'Target device cannot be self');
    }
    if (
      !deps.canRegister()
      || !deps.settingsReady()
      || deps.readSettings().disabledControlDeviceIds.includes(device)
      || !deps.isControllerAllowed(device)
    ) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Target device is not authorized for task migration');
    }
    const verifyRevocation = captureRevocationGuard(deps.captureRevocation, device);
    verifyRevocation();
    const initialInspection = inspectPolicyRoute(device);
    assertPeerAttachmentPolicyAllowed(initialInspection.snapshot);
    const pinnedPrivateRelay = initialInspection.snapshot.selfHostedRelay.state === 'active'
      ? initialInspection.connection
      : null;
    if (initialInspection.snapshot.selfHostedRelay.state === 'active' && !pinnedPrivateRelay) {
      throw migrationError('MIGRATION_RELAY_BLOCKED', 'Private self-hosted relay channel is unavailable');
    }

    const initialControlGeneration = deps.remoteControlAccessGeneration();
    const initialDeviceGeneration = deps.deviceAccessGeneration(device);
    const initialHoldGeneration = deps.profileHoldGeneration();
    let pinnedConnection: TaskCopyConnectionIdentity | null = null;

    const abortController = new AbortController();
    const abortWith = (error: Error) => {
      if (!abortController.signal.aborted) abortController.abort(error);
    };
    const abortPromise = new Promise<never>((_, reject) => {
      const onAbort = () => {
        reject(abortController.signal.reason instanceof Error
          ? abortController.signal.reason
          : migrationError('MIGRATION_CANCELLED', 'Task peer attachment operation aborted'));
      };
      if (abortController.signal.aborted) onAbort();
      else abortController.signal.addEventListener('abort', onAbort, { once: true });
    });
    void abortPromise.catch(() => {});

    const cleanups: Array<() => void> = [];
    const registerAbort = (error: Error) => abortWith(error);
    activeOutboundAborts.add(registerAbort);
    cleanups.push(() => { activeOutboundAborts.delete(registerAbort); });

    if (callerSignal) {
      const onCallerAbort = () => {
        const reason = callerSignal.reason instanceof Error
          ? callerSignal.reason
          : migrationError('MIGRATION_CANCELLED', 'Caller aborted task peer attachment operation');
        abortWith(reason);
      };
      if (callerSignal.aborted) onCallerAbort();
      else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        cleanups.push(() => callerSignal.removeEventListener('abort', onCallerAbort));
      }
    }

    cleanups.push(deps.onAccessChanged(scope => {
      if (scope === 'all' || scope.deviceId === device) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Device access revoked during peer attachment'));
      }
    }));
    const routeConnectionIdentity = (inbound: boolean): TaskCopyConnectionIdentity => pinnedPrivateRelay
      ? pinnedPrivateRelay.connectionIdentity(device, inbound ? 'inbound' : 'outbound')
      : deps.connectionIdentity(device, inbound);

    const assertRoutePinned = () => {
      const current = inspectPolicyRoute(device);
      if (pinnedPrivateRelay) {
        if (current.snapshot.selfHostedRelay.state !== 'active' || current.connection !== pinnedPrivateRelay) {
          throw migrationError('MIGRATION_RELAY_BLOCKED', 'Private self-hosted relay route changed during peer attachment');
        }
        if (!pinnedPrivateRelay.isUsable()) {
          throw migrationError('MIGRATION_DISCONNECTED', 'Private self-hosted relay channel disconnected during peer attachment');
        }
        if (!pinnedPrivateRelay.isPeerOnline(device)) {
          throw migrationError('MIGRATION_DISCONNECTED', 'Private relay target went offline during peer attachment');
        }
      } else if (current.snapshot.selfHostedRelay.state !== 'none') {
        throw migrationError('MIGRATION_RELAY_BLOCKED', 'Private self-hosted relay became active during peer attachment');
      }
      assertPeerAttachmentPolicyAllowed(current.snapshot);
    };

    cleanups.push(deps.onSettingsChanged(() => {
      try {
        if (!deps.settingsReady() || deps.readSettings().disabledControlDeviceIds.includes(device)) {
          abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Device Link settings disabled target device'));
          return;
        }
        assertRoutePinned();
      } catch (error) {
        abortWith(error instanceof Error ? error : migrationError('MIGRATION_UNSUPPORTED', String(error)));
      }
    }));
    if (pinnedPrivateRelay) {
      cleanups.push(pinnedPrivateRelay.onPeerOffline(offlineDevice => {
        if (offlineDevice === device) {
          abortWith(migrationError('MIGRATION_DISCONNECTED', 'Peer went offline during peer attachment'));
        }
      }));
      cleanups.push(pinnedPrivateRelay.onDisconnected(() => {
        abortWith(migrationError('MIGRATION_DISCONNECTED', 'Private relay channel disconnected during peer attachment'));
      }));
      cleanups.push(pinnedPrivateRelay.onClosed(reason => {
        const blocked = reason !== 'network' && reason !== 'error' && reason !== 'replaced' && reason !== 'expired';
        abortWith(migrationError(blocked ? 'MIGRATION_RELAY_BLOCKED' : 'MIGRATION_DISCONNECTED',
          'Private relay channel closed during peer attachment'));
      }));
    } else {
      cleanups.push(deps.onPeerOffline(offlineDevice => {
        if (offlineDevice === device) {
          abortWith(migrationError('MIGRATION_DISCONNECTED', 'Peer went offline during peer attachment'));
        }
      }));
      cleanups.push(deps.onRemoteLinkClosed(closedDevice => {
        if (closedDevice === device) {
          abortWith(migrationError('MIGRATION_DISCONNECTED', 'Peer link closed during peer attachment'));
        }
      }));
      cleanups.push(deps.onClientOffline(() => {
        if (!deps.isConnectionOnline(device)) {
          abortWith(migrationError('MIGRATION_DISCONNECTED', 'Device Link disconnected during peer attachment'));
        }
      }));
    }
    cleanups.push(scheduleTimeout(() => {
      abortWith(migrationError('MIGRATION_TIMEOUT', `Peer attachment operation timed out after ${timeoutMs}ms`));
    }, timeoutMs));

    const assertDelivery = () => {
      if (abortController.signal.aborted) {
        throw abortController.signal.reason instanceof Error
          ? abortController.signal.reason
          : migrationError('MIGRATION_CANCELLED', 'Peer attachment operation aborted');
      }
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : migrationError('MIGRATION_CANCELLED', 'Caller aborted peer attachment operation');
      }
      if (
        disposed
        || !deps.current()
        || isAppSessionBoundaryPending()
        || activeOwnerScopeKey() !== ownerScopeKey
        || getDataOwnerLifetime() !== ownerLifetime
        || getActiveAppSession().dataOwnerId !== ownerId
        || deps.selfDeviceId() !== selfDeviceId
      ) {
        throw migrationError('MIGRATION_OWNER_CHANGED', 'Host owner or device identity changed');
      }
      if (classifyHold(deps.businessWriteHold()) === 'owner-drain') {
        throw migrationError('MIGRATION_OWNER_CHANGED', 'Host owner is draining writes');
      }
      if (
        !deps.canRegister()
        || !deps.settingsReady()
        || deps.readSettings().disabledControlDeviceIds.includes(device)
        || !deps.isControllerAllowed(device)
        || deps.remoteControlAccessGeneration() !== initialControlGeneration
        || deps.deviceAccessGeneration(device) !== initialDeviceGeneration
      ) {
        throw migrationError('MIGRATION_ACCESS_REVOKED', 'Target device authorization changed');
      }
      verifyRevocation();
      assertRoutePinned();
      const routeOnline = pinnedPrivateRelay
        ? pinnedPrivateRelay.isUsable() && pinnedPrivateRelay.isPeerOnline(device)
        : deps.isConnectionOnline(device) && !deps.isPeerOffline(device);
      if (!routeOnline) {
        throw migrationError('MIGRATION_DISCONNECTED', 'Target peer connection is not online');
      }
      if (pinnedConnection) {
        const explicitlyClosed = pinnedPrivateRelay
          ? pinnedPrivateRelay.isOutboundExplicitlyClosed(device)
          : deps.isOutboundExplicitlyClosed(device);
        if (explicitlyClosed || !sameConnectionIdentity(routeConnectionIdentity(false), pinnedConnection)) {
          throw migrationError('MIGRATION_DISCONNECTED', 'Target peer connection identity changed');
        }
      }
    };

    const assertBeforeSend = () => {
      assertDelivery();
      if (classifyHold(deps.businessWriteHold()) === 'pure-hold' || deps.profileHoldGeneration() !== initialHoldGeneration) {
        throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile is held for writes');
      }
      preSend();
    };

    const ensureConnectedAndPin = async () => {
      assertBeforeSend();
      const needsOpen = pinnedPrivateRelay
        ? !pinnedPrivateRelay.isLinkReady(device) || pinnedPrivateRelay.needsLinkRecovery(device)
          || pinnedPrivateRelay.isOutboundExplicitlyClosed(device)
        : deps.needsLinkRecovery(device)
          || deps.isOutboundExplicitlyClosed(device)
          || (deps.connectionIdentity(device, false).closeEpoch > 0 && !deps.isLinkReady(device));
      if (needsOpen) {
        const opening = pinnedPrivateRelay
          ? pinnedPrivateRelay.openLink(device, assertBeforeSend)
          : deps.openLink(device, assertBeforeSend);
        void opening.then(() => undefined, () => undefined);
        await Promise.race([opening, abortPromise]);
      }
      pinnedConnection = routeConnectionIdentity(false);
      assertBeforeSend();
    };

    const routeInvokeRaw = (
      payload: InvokePayload,
      rpcTimeoutMs: number,
      options: {
        preSend?: () => void;
        onRequestWritten?: () => void;
        cancelWait?: AbortSignal;
        noResultCache?: boolean;
        background?: boolean;
        diagnosticSource?: 'main' | 'mobile' | 'renderer';
      },
    ) => pinnedPrivateRelay
      ? pinnedPrivateRelay.invokeRaw(device, payload, rpcTimeoutMs, options)
      : deps.invokeRaw(device, payload, rpcTimeoutMs, options);

    const invokeFilePeer = async (
      request: Record<string, unknown>,
      rpcTimeoutMs: number,
      opts: { onRequestWritten?: () => void; allowWhileCancelling?: boolean } = {},
    ): Promise<InvokeResultPayload> => {
      const gate = opts.allowWhileCancelling ? assertDelivery : assertBeforeSend;
      gate();
      const wireWork = routeInvokeRaw(
        { channel: FILE_PEER_CHANNEL, args: [request] },
        rpcTimeoutMs,
        {
          preSend: gate,
          ...(opts.onRequestWritten ? { onRequestWritten: opts.onRequestWritten } : {}),
          cancelWait: abortController.signal,
          noResultCache: true,
          background: true,
          diagnosticSource: 'main',
        },
      );
      void wireWork.then(() => undefined, () => undefined);
      return Promise.race([wireWork, abortPromise]);
    };

    const invokePinnedRaw = (
      request: Record<string, unknown>,
      rpcTimeoutMs: number,
      options: {
        onRequestWritten?: () => void;
        noResultCache?: boolean;
        background?: boolean;
        diagnosticSource?: 'main' | 'mobile' | 'renderer';
      } = {},
    ): Promise<InvokeResultPayload> => routeInvokeRaw(
      { channel: FILE_PEER_CHANNEL, args: [request] },
      rpcTimeoutMs,
      options,
    );

    const bestEffortClose = async (connectionId: string | null) => {
      if (!connectionId) return;
      if (disposed || !deps.current()) return;
      const connected = pinnedPrivateRelay
        ? pinnedPrivateRelay.isUsable() && pinnedPrivateRelay.isPeerOnline(device)
        : deps.isConnectionOnline(device);
      if (!connected) return;
      try {
        await invokePinnedRaw(
          { action: 'close', connection: connectionId },
          CLOSE_RPC_TIMEOUT_MS,
          { noResultCache: true, background: true, diagnosticSource: 'main' },
        );
      } catch {
      }
    };

    return {
      signal: abortController.signal,
      assertDelivery,
      assertBeforeSend,
      ensureConnectedAndPin,
      invokeFilePeer,
      invokePinnedRaw,
      bestEffortClose,
      dispose() {
        for (const fn of cleanups) {
          try { fn(); } catch { }
        }
        cleanups.length = 0;
      },
    };
  }

  function prefixedInvokeErrorCode(outer: InvokeResultPayload): string | null {
    if (outer.ok) return null;
    const match = /^((?:MIGRATION|FILE_PEER)_[A-Z0-9_]+|INVALID_PEER_ATTACHMENT)(?::|\b)/.exec(outer.error?.message ?? '');
    return match?.[1] ?? null;
  }

  function parseInnerStreamRpcReply(outer: InvokeResultPayload): { ok: true; result: unknown } | InnerAttachmentRpcError {
    if (!outer.ok) {
      const prefixed = prefixedInvokeErrorCode(outer);
      const code = prefixed ?? (outer.error?.code === 'ACCESS_REVOKED' || outer.error?.code === 'REMOTE_DISABLED'
        ? 'MIGRATION_ACCESS_REVOKED'
        : outer.error?.code === 'CHANNEL_NOT_ALLOWED'
          ? 'MIGRATION_UNSUPPORTED'
          : 'FILE_PEER_UNAVAILABLE');
      return {
        ok: false,
        code,
        retryable: !isNonRetryableCode(code),
        detail: outer.error?.message ?? 'Peer file channel returned error',
      };
    }
    if (typeof outer.result !== 'string') {
      return {
        ok: false,
        code: 'FILE_PEER_REPLY',
        retryable: true,
        detail: 'Peer stream-rpc reply was not a JSON string',
      };
    }
    try {
      const parsed = JSON.parse(outer.result) as { ok?: unknown; result?: unknown; code?: unknown; retryable?: unknown; detail?: unknown };
      if (parsed?.ok === true) return { ok: true, result: parsed.result };
      const code = typeof parsed?.code === 'string' && parsed.code ? parsed.code : 'FILE_PEER_UNAVAILABLE';
      return {
        ok: false,
        code,
        retryable: typeof parsed?.retryable === 'boolean' ? parsed.retryable : !isNonRetryableCode(code),
        detail: typeof parsed?.detail === 'string' && parsed.detail ? parsed.detail : code,
      };
    } catch {
      return {
        ok: false,
        code: 'FILE_PEER_REPLY',
        retryable: true,
        detail: 'Peer stream-rpc reply JSON was malformed',
      };
    }
  }

  async function uploadTaskMigrationFile(
    device: string,
    body: Buffer,
    options: TaskMigrationUploadOptions,
  ): Promise<string> {
    const rawBody: unknown = body;
    if (!Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Task migration upload body must be a Buffer',
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }
    const bytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
    if (bytes.length <= 0 || bytes.length > maxAttachmentBytes) {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: `Task migration upload body size ${bytes.length} is out of bounds`,
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }
    if (!options || typeof options.preSend !== 'function' || !(options.signal instanceof AbortSignal)) {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Task migration upload requires preSend and signal',
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }
    if (options.beforeFinish !== undefined && typeof options.beforeFinish !== 'function') {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Optional beforeFinish must be a function',
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }
    if (options.handoffId !== undefined && !isValidTaskCopyHandoffId(options.handoffId)) {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Optional handoffId must be a valid UUID',
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }
    if (options.mimeType !== undefined && !MIME_TYPE_PATTERN.test(options.mimeType)) {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Invalid mimeType',
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }
    if (options.originalName !== undefined && options.originalName.length > 1024) {
      throw new TaskCopyPeerUploadError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'originalName exceeds 1024 characters',
        retryable: false,
        uncertainRemote: false,
        peerDeviceId: device,
      });
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const size = bytes.length;
    const timeoutMs = normalizePositiveTimeout(options.timeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS);
    let scope: ReturnType<typeof createOutboundScope>;
    try {
      scope = createOutboundScope(device, options.preSend, options.signal, timeoutMs);
    } catch (error) {
      const code = extractMigrationCode(error, 'MIGRATION_TRANSFER_FAILED');
      throw new TaskCopyPeerUploadError({
        code,
        detail: error instanceof Error ? error.message : String(error),
        retryable: !isNonRetryableCode(code),
        uncertainRemote: false,
        peerDeviceId: device,
        sha256,
        size,
        handoffId: options.handoffId,
        cause: error,
      });
    }
    let remoteConnection: string | null = null;
    let ticket: string | null = null;
    let candidateRef: string | undefined;
    let finishDispatched = false;
    let finishDefinitivelyRejected = false;

    const work = (async () => {
      try {
        await scope.ensureConnectedAndPin();
        const capsReply = await scope.invokeFilePeer(
          { action: 'caps', purpose: 'task-copy' },
          CONTROL_RPC_TIMEOUT_MS,
        );
        scope.assertBeforeSend();
        if (!capsReply.ok) {
          const code = prefixedInvokeErrorCode(capsReply) ?? (capsReply.error?.code === 'ACCESS_REVOKED' || capsReply.error?.code === 'REMOTE_DISABLED'
            ? 'MIGRATION_ACCESS_REVOKED'
            : 'MIGRATION_UNSUPPORTED');
          throw new TaskCopyPeerUploadError({
            code,
            detail: capsReply.error?.message ?? 'Target peer file-peer caps unavailable',
            retryable: !isNonRetryableCode(code),
            uncertainRemote: false,
            peerDeviceId: device,
            sha256,
            size,
            handoffId: options.handoffId,
          });
        }
        const caps = capsReply.result as {
          version?: unknown;
          attachments?: unknown;
          streamTransport?: unknown;
          maxBytes?: unknown;
          taskAttachmentMaxBytes?: unknown;
          pluginPackages?: unknown;
        } | null;
        if (
          !caps
          || caps.version !== FILE_PEER_VERSION
          || caps.attachments !== true
          || caps.streamTransport !== true
        ) {
          throw new TaskCopyPeerUploadError({
            code: 'MIGRATION_UNSUPPORTED',
            detail: 'Target peer does not support general stream peer attachments',
            retryable: false,
            uncertainRemote: false,
            peerDeviceId: device,
            sha256,
            size,
            handoffId: options.handoffId,
          });
        }
        const peerLimit = typeof caps.taskAttachmentMaxBytes === 'number'
          ? caps.taskAttachmentMaxBytes
          : (caps.pluginPackages !== true && typeof caps.maxBytes === 'number' ? caps.maxBytes : maxAttachmentBytes);
        if (size > peerLimit) {
          throw new TaskCopyPeerUploadError({
            code: 'MIGRATION_UNSUPPORTED',
            detail: `Attachment size ${size} exceeds peer limit ${peerLimit}`,
            retryable: false,
            uncertainRemote: false,
            peerDeviceId: device,
            sha256,
            size,
            handoffId: options.handoffId,
          });
        }

        const openReply = await scope.invokeFilePeer(
          { action: 'stream-open', purpose: 'task-copy' },
          CONTROL_RPC_TIMEOUT_MS,
        );
        const opened = openReply.ok ? (openReply.result as { connection?: unknown } | null) : null;
        if (opened && typeof opened.connection === 'string' && UUID_PATTERN.test(opened.connection)) {
          remoteConnection = opened.connection;
        }
        scope.assertBeforeSend();
        if (!remoteConnection) {
          const code = !openReply.ok && (openReply.error?.code === 'ACCESS_REVOKED' || openReply.error?.code === 'REMOTE_DISABLED')
            ? 'MIGRATION_ACCESS_REVOKED'
            : 'MIGRATION_TRANSFER_FAILED';
          throw new TaskCopyPeerUploadError({
            code,
            detail: 'Failed to open peer attachment stream connection',
            retryable: !isNonRetryableCode(code),
            uncertainRemote: false,
            peerDeviceId: device,
            sha256,
            size,
            handoffId: options.handoffId,
          });
        }

        const callAttachment = async (
          request: Record<string, unknown>,
          rpcTimeoutMs: number,
          chunkBase64?: string,
          onRequestWritten?: () => void,
        ): Promise<unknown> => {
          const outer = await scope.invokeFilePeer(
            {
              action: 'stream-rpc',
              connection: remoteConnection,
              payload: JSON.stringify({
                channel: FILE_PEER_CHANNEL,
                args: [{ action: 'attachment', connection: remoteConnection, request }],
              }),
              ...(chunkBase64 !== undefined ? { body: chunkBase64 } : {}),
              timeoutMs: rpcTimeoutMs,
            },
            rpcTimeoutMs,
            { ...(onRequestWritten ? { onRequestWritten } : {}) },
          );
          const parsed = parseInnerStreamRpcReply(outer);
          if (!parsed.ok) {
            if (parsed.retryable) {
              try {
                scope.assertDelivery();
              } catch (routeError) {
                const routeCode = extractMigrationCode(routeError, '');
                if (routeCode === 'MIGRATION_DISCONNECTED' || routeCode === 'MIGRATION_RELAY_BLOCKED') {
                  throw routeError;
                }
              }
            }
            throw new TaskCopyPeerUploadError({
              code: parsed.code,
              detail: parsed.detail,
              retryable: parsed.retryable,
              uncertainRemote: false,
              peerDeviceId: device,
              ...(ticket ? { ticket } : {}),
              sha256,
              size,
              handoffId: options.handoffId,
            });
          }
          return parsed.result;
        };

        const beginResult = await callAttachment(
          {
            op: 'begin',
            size,
            sha256,
            ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
            ...(options.originalName !== undefined ? { originalName: options.originalName } : {}),
            ...(options.handoffId !== undefined ? { handoffId: options.handoffId } : {}),
          },
          CONTROL_RPC_TIMEOUT_MS,
        ) as { ticket?: unknown } | null;
        if (!beginResult || typeof beginResult.ticket !== 'string' || !UUID_PATTERN.test(beginResult.ticket)) {
          throw new TaskCopyPeerUploadError({
            code: 'MIGRATION_TRANSFER_FAILED',
            detail: 'Peer returned invalid attachment ticket',
            retryable: true,
            uncertainRemote: false,
            peerDeviceId: device,
            sha256,
            size,
            handoffId: options.handoffId,
          });
        }
        ticket = beginResult.ticket;
        scope.assertBeforeSend();

        for (let offset = 0; offset < size; offset += RPC_BODY_MAX_BYTES) {
          scope.assertBeforeSend();
          const end = Math.min(offset + RPC_BODY_MAX_BYTES, size);
          const chunk = bytes.subarray(offset, end).toString('base64');
          await callAttachment({ op: 'write', ticket, offset }, WRITE_RPC_TIMEOUT_MS, chunk);
          scope.assertBeforeSend();
          options.onProgress?.(end);
        }

        scope.assertBeforeSend();
        candidateRef = buildPeerAttachmentRef({
          ticket,
          size,
          sha256,
          ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
          ...(options.originalName !== undefined ? { originalName: options.originalName } : {}),
        });
        if (options.beforeFinish) {
          options.beforeFinish(candidateRef);
          scope.assertBeforeSend();
        }
        try {
          await callAttachment(
            { op: 'finish', ticket },
            peerAttachmentFinishTimeoutMs(size),
            undefined,
            () => { finishDispatched = true; },
          );
        } catch (error) {
          if (
            error instanceof TaskCopyPeerUploadError
            && (error.code === 'FILE_PEER_INTEGRITY' || error.code === 'FILE_PEER_BLOCK' || error.code === 'INVALID_PEER_ATTACHMENT')
          ) {
            finishDefinitivelyRejected = true;
          }
          throw error;
        }
        scope.assertDelivery();
        return candidateRef;
      } catch (error) {
        if (ticket && !finishDispatched && remoteConnection) {
          try {
            await scope.invokePinnedRaw(
              {
                action: 'stream-rpc',
                connection: remoteConnection,
                payload: JSON.stringify({
                  channel: FILE_PEER_CHANNEL,
                  args: [{ action: 'attachment', connection: remoteConnection, request: { op: 'cancel', ticket } }],
                }),
                timeoutMs: CLOSE_RPC_TIMEOUT_MS,
              },
              CLOSE_RPC_TIMEOUT_MS,
              { noResultCache: true, background: true, diagnosticSource: 'main' },
            );
          } catch {
          }
        }
        const uncertainRemote = Boolean(ticket && finishDispatched && !finishDefinitivelyRejected);
        const ref = uncertainRemote
          ? (candidateRef ?? (ticket ? buildPeerAttachmentRef({
            ticket,
            size,
            sha256,
            ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
            ...(options.originalName !== undefined ? { originalName: options.originalName } : {}),
          }) : undefined))
          : undefined;
        if (error instanceof TaskCopyPeerUploadError && (!uncertainRemote || error.uncertainRemote)) {
          throw error;
        }
        const code = extractMigrationCode(error, 'MIGRATION_TRANSFER_FAILED');
        throw new TaskCopyPeerUploadError({
          code,
          detail: error instanceof Error ? error.message : String(error),
          retryable: !isNonRetryableCode(code),
          uncertainRemote,
          peerDeviceId: device,
          ...(ref ? { ref } : {}),
          ...(ticket ? { ticket } : {}),
          sha256,
          size,
          handoffId: options.handoffId,
          cause: error,
        });
      } finally {
        await scope.bestEffortClose(remoteConnection);
        scope.dispose();
      }
    })();

    return track(work);
  }

  async function discardTaskMigrationFileVerified(
    device: string,
    ref: string,
    options: TaskMigrationDiscardOptions,
  ): Promise<TaskCopyPeerDiscardReceipt> {
    const parsedRef = typeof ref === 'string' ? parsePeerAttachmentRef(ref) : null;
    if (!parsedRef) {
      const nonPeer = typeof ref === 'string'
        && (isAttachmentOssRef(ref) || isAgentNetMediaReference(ref) || isSharedTaskMediaKey(ref));
      throw new TaskCopyPeerDiscardError({
        code: nonPeer ? 'MIGRATION_UNSUPPORTED' : 'MIGRATION_INVALID_REQUEST',
        detail: nonPeer
          ? 'OSS, Agent-Net, or shared-task media refs cannot be discarded via peer-attachment discard'
          : 'Invalid peer-attachment reference',
        retryable: false,
        outcome: 'failed',
        peerDeviceId: device,
        ref: typeof ref === 'string' ? ref : '',
        ticket: null,
        sha256: null,
        size: null,
        handoffId: options?.handoffId,
      });
    }
    if (!options || typeof options.preSend !== 'function') {
      throw new TaskCopyPeerDiscardError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Task migration discard requires preSend',
        retryable: false,
        outcome: 'failed',
        peerDeviceId: device,
        ref,
        ticket: parsedRef.ticket,
        sha256: parsedRef.sha256,
        size: parsedRef.size,
      });
    }
    if (options.handoffId !== undefined && !isValidTaskCopyHandoffId(options.handoffId)) {
      throw new TaskCopyPeerDiscardError({
        code: 'MIGRATION_INVALID_REQUEST',
        detail: 'Optional handoffId must be a valid UUID',
        retryable: false,
        outcome: 'failed',
        peerDeviceId: device,
        ref,
        ticket: parsedRef.ticket,
        sha256: parsedRef.sha256,
        size: parsedRef.size,
      });
    }

    const timeoutMs = normalizePositiveTimeout(options.timeoutMs, DEFAULT_DISCARD_TIMEOUT_MS);
    let scope: ReturnType<typeof createOutboundScope>;
    try {
      scope = createOutboundScope(device, options.preSend, options.signal, timeoutMs);
    } catch (error) {
      const code = extractMigrationCode(error, 'MIGRATION_CLEANUP_UNCONFIRMED');
      throw new TaskCopyPeerDiscardError({
        code,
        detail: error instanceof Error ? error.message : String(error),
        retryable: !isNonRetryableCode(code),
        outcome: 'failed',
        peerDeviceId: device,
        ref,
        ticket: parsedRef.ticket,
        sha256: parsedRef.sha256,
        size: parsedRef.size,
        handoffId: options.handoffId,
        cause: error,
      });
    }

    let remoteConnection: string | null = null;
    let discardDispatched = false;

    const work = (async () => {
      try {
        await scope.ensureConnectedAndPin();
        const capsReply = await scope.invokeFilePeer(
          { action: 'caps', purpose: 'task-copy' },
          CONTROL_RPC_TIMEOUT_MS,
        );
        scope.assertBeforeSend();
        if (!capsReply.ok) {
          const code = prefixedInvokeErrorCode(capsReply) ?? (capsReply.error?.code === 'ACCESS_REVOKED' || capsReply.error?.code === 'REMOTE_DISABLED'
            ? 'MIGRATION_ACCESS_REVOKED'
            : 'MIGRATION_CLEANUP_UNCONFIRMED');
          throw new TaskCopyPeerDiscardError({
            code,
            detail: capsReply.error?.message ?? 'Target peer file-peer caps unavailable for discard',
            retryable: !isNonRetryableCode(code),
            outcome: 'failed',
            peerDeviceId: device,
            ref,
            ticket: parsedRef.ticket,
            sha256: parsedRef.sha256,
            size: parsedRef.size,
            handoffId: options.handoffId,
          });
        }
        const caps = capsReply.result as {
          version?: unknown;
          attachments?: unknown;
          streamTransport?: unknown;
          verifiedDiscard?: unknown;
        } | null;
        if (
          !caps
          || caps.version !== FILE_PEER_VERSION
          || caps.attachments !== true
          || caps.streamTransport !== true
          || caps.verifiedDiscard !== true
        ) {
          throw new TaskCopyPeerDiscardError({
            code: 'MIGRATION_UNSUPPORTED',
            detail: 'Target peer does not advertise verifiedDiscard on FILE_PEER_CHANNEL',
            retryable: false,
            peerExpires: true,
            outcome: 'failed',
            peerDeviceId: device,
            ref,
            ticket: parsedRef.ticket,
            sha256: parsedRef.sha256,
            size: parsedRef.size,
            handoffId: options.handoffId,
          });
        }

        const openReply = await scope.invokeFilePeer(
          { action: 'stream-open', purpose: 'task-copy' },
          CONTROL_RPC_TIMEOUT_MS,
        );
        const opened = openReply.ok ? (openReply.result as { connection?: unknown } | null) : null;
        if (opened && typeof opened.connection === 'string' && UUID_PATTERN.test(opened.connection)) {
          remoteConnection = opened.connection;
        }
        scope.assertBeforeSend();
        if (!remoteConnection) {
          const code = !openReply.ok && (openReply.error?.code === 'ACCESS_REVOKED' || openReply.error?.code === 'REMOTE_DISABLED')
            ? 'MIGRATION_ACCESS_REVOKED'
            : 'MIGRATION_CLEANUP_UNCONFIRMED';
          throw new TaskCopyPeerDiscardError({
            code,
            detail: 'Failed to open peer attachment connection for discard',
            retryable: !isNonRetryableCode(code),
            outcome: 'failed',
            peerDeviceId: device,
            ref,
            ticket: parsedRef.ticket,
            sha256: parsedRef.sha256,
            size: parsedRef.size,
            handoffId: options.handoffId,
          });
        }

        const discardRequest: Record<string, unknown> = {
          op: 'discard',
          ticket: parsedRef.ticket,
          sha256: parsedRef.sha256,
          size: parsedRef.size,
          ...(options.handoffId !== undefined ? { handoffId: options.handoffId } : {}),
        };
        const outer = await scope.invokeFilePeer(
          {
            action: 'stream-rpc',
            connection: remoteConnection,
            payload: JSON.stringify({
              channel: FILE_PEER_CHANNEL,
              args: [{ action: 'attachment', connection: remoteConnection, request: discardRequest }],
            }),
            timeoutMs: CONTROL_RPC_TIMEOUT_MS,
          },
          CONTROL_RPC_TIMEOUT_MS,
          {
            onRequestWritten: () => { discardDispatched = true; },
          },
        );
        const parsedReply = parseInnerStreamRpcReply(outer);
        if (!parsedReply.ok) {
          throw new TaskCopyPeerDiscardError({
            code: parsedReply.code,
            detail: parsedReply.detail,
            retryable: parsedReply.retryable,
            outcome: discardDispatched && parsedReply.retryable ? 'unknown' : 'failed',
            peerDeviceId: device,
            ref,
            ticket: parsedRef.ticket,
            sha256: parsedRef.sha256,
            size: parsedRef.size,
            handoffId: options.handoffId,
          });
        }
        const receipt = parsedReply.result as { confirmed?: unknown; ticket?: unknown; status?: unknown } | null;
        if (
          !receipt
          || receipt.confirmed !== true
          || receipt.ticket !== parsedRef.ticket
          || (receipt.status !== 'deleted' && receipt.status !== 'absent')
        ) {
          throw new TaskCopyPeerDiscardError({
            code: 'MIGRATION_CLEANUP_UNCONFIRMED',
            detail: 'Target peer did not return a verified discard receipt',
            retryable: true,
            outcome: 'unknown',
            peerDeviceId: device,
            ref,
            ticket: parsedRef.ticket,
            sha256: parsedRef.sha256,
            size: parsedRef.size,
            handoffId: options.handoffId,
          });
        }
        const status: 'deleted' | 'absent' = receipt.status;
        scope.assertDelivery();
        return {
          confirmed: true as const,
          status,
          peerDeviceId: device,
          ref,
          ticket: parsedRef.ticket,
          sha256: parsedRef.sha256,
          size: parsedRef.size,
          ...(options.handoffId !== undefined ? { handoffId: options.handoffId } : {}),
        };
      } catch (error) {
        if (error instanceof TaskCopyPeerDiscardError) throw error;
        const code = extractMigrationCode(error, 'MIGRATION_CLEANUP_UNCONFIRMED');
        const retryable = !isNonRetryableCode(code);
        throw new TaskCopyPeerDiscardError({
          code,
          detail: error instanceof Error ? error.message : String(error),
          retryable,
          outcome: discardDispatched ? 'unknown' : 'failed',
          peerDeviceId: device,
          ref,
          ticket: parsedRef.ticket,
          sha256: parsedRef.sha256,
          size: parsedRef.size,
          handoffId: options.handoffId,
          cause: error,
        });
      } finally {
        await scope.bestEffortClose(remoteConnection);
        scope.dispose();
      }
    })();

    return track(work);
  }

  async function discardTaskMigrationFile(
    device: string,
    ref: string,
    options: TaskMigrationDiscardOptions,
  ): Promise<void> {
    await discardTaskMigrationFileVerified(device, ref, options);
  }

  const unsubscribers: Array<() => void> = [
    deps.onAccessChanged(scope => closeLeasesForPeer(scope === 'all' ? undefined : scope.deviceId)),
    deps.onInboundPeerReleased(peer => closeOfficialLeasesForPeer(peer)),
    deps.onPeerOffline(peer => closeOfficialLeasesForPeer(peer)),
    deps.onRemoteLinkClosed(peer => closeOfficialLeasesForPeer(peer)),
    deps.onClientOffline(() => closeOfficialLeasesForPeer()),
    ...(deps.privateRelay ? [deps.privateRelay.onRouteEvent(event => {
      if (event.type === 'peer-offline') {
        closeLeasesForPrivateRoute(event.relayId, event.generation, event.peer);
      } else if (event.type === 'disconnected' || event.type === 'closed') {
        closeLeasesForPrivateRoute(event.relayId, event.generation);
      }
    })] : []),
  ];

  return {
    request: (peer: string, raw: unknown, route?: TaskCopyPeerAttachmentInboundRoute) =>
      track(handleInboundRequest(peer, raw, route)),
    ownsConnection: (connectionId: string) => leases.has(connectionId),
    uploadTaskMigrationFile,
    discardTaskMigrationFile,
    discardTaskMigrationFileVerified,
    inspectPolicy,
    stop: (peer?: string) => {
      closeLeasesForPeer(peer);
    },
    dispose() {
      disposed = true;
      closeLeasesForPeer();
      for (const abort of [...activeOutboundAborts]) {
        try { abort(migrationError('MIGRATION_OWNER_CHANGED', 'Host task peer attachment transport disposed')); } catch { }
      }
      activeOutboundAborts.clear();
      for (const unsub of unsubscribers) {
        try { unsub(); } catch { }
      }
      unsubscribers.length = 0;
    },
    async drain() {
      await Promise.allSettled([...pendingWork]);
    },
  };
}
