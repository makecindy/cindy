import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createCatalogTransport, type ObservedMcpToolCallResult } from './antigravityToolCatalog.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import {
  getLiziMcpSessionContext,
  runWithLiziMcpSessionContext,
  type LiziMcpSessionContext,
} from '@cindy/mcps';
import { recordHostMcpPresentationReceipt } from './hostMcpPresentationStore.js';

import {
  createMcpToolResultBucket,
  type Logger,
  type McpToolResultBucket,
  type PiExtraSpawnConfig,
  type TakeMcpToolResult,
} from '@cindy/maker-core';
import {
  createCodexMcpThreadContextStore,
  isSameCodexMcpSessionContext,
} from './codexMcpThreadContextStore.js';
import { isFrozenBuiltinPluginAllowed, isFrozenMcpServerAllowed } from './codexBuiltinToolPolicy.js';
import { AppToolCancellation, type AppToolCallIdentity } from '../mcp-apps/toolCancellation.js';
import { runTaskActionRequest } from '../maker-ipc/taskActionAuthorization.js';
import {
  evaluateV8HeapPressure,
  readProcessV8HeapSnapshot,
} from '../remote-agent/host/idleReclaimPolicy.js';


export type InstanceCloseSource = 'task' | 'host';

export interface CodexHttpBridge {
  port: number;
  token: string;
  instanceId: string;
  url(serverName: string): string;
  withDiscoveryContext<T>(ctx: LiziMcpSessionContext, run: () => Promise<T>): Promise<T>;
  prepareToolCancellation(identity: AppToolCallIdentity): () => void;
  registerThreadContext(threadId: string, ctx: LiziMcpSessionContext): void;
  hasAttestedDescendantContext(threadId: string, rootThreadId: string, sessionId: string): boolean;
  unregisterThreadContext(threadId: string, expectedSessionInstanceId?: string): void;
  registerSessionCtx(sessionId: string, ctx: LiziMcpSessionContext): void;
  unregisterSessionCtx(sessionId: string, expectedCtx?: LiziMcpSessionContext): void;
  closeSessionInstance(sessionInstanceId: string, closedBy: InstanceCloseSource): void;
  registerSessionToken(sessionId: string, token: string): number;
  unregisterSessionToken(sessionId: string, expectedToken?: string, generation?: number): void;
  mcpSessionCount(): number;
  enableMcpToolResultRecording?(
    sessionId: string,
    sessionInstanceId?: string,
  ): { take: TakeMcpToolResult; readCatalogFootprint?: PiExtraSpawnConfig['readMcpCatalogFootprint']; clear: () => void; dispose: () => void };
  shutdown(): Promise<void>;
}

export interface StartCodexHttpBridgeOptions {
  serverFactories: Record<string, (startupContext?: LiziMcpSessionContext) => McpServer>;
  pluginIdByServerName?: Record<string, string>;
  additionalBearerTokens?: () => readonly string[];
  appServerNames?: readonly string[];
  maxTransportsPerOwner?: number;
  maxOwners?: number;
  ownedTransportIdleTimeoutMs?: number;
  ownedTransportHandshakeGraceMs?: number;
  memoryPressure?: () => boolean;
  maxOrphanTransportsPerServer?: number;
  maxTotalOrphanTransports?: number;
  ownedDuplicateIdleTimeoutMs?: number;
  orphanTransportIdleTimeoutMs?: number;
  sweepIntervalMs?: number;
  maxRequestBodyBytes?: number;
  logger: Logger;
}

type OwnedTransportRejection = 'instance_limit' | 'server_connection_limit';

interface DispatchOpts {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  createMcpServer: () => McpServer;
  transports: Map<string, SessionTransport>;
  serverName: string;
  serverNames: readonly string[];
  log: Logger;
  getTransportCount: () => number;
  threadContextStore: ReturnType<typeof createCodexMcpThreadContextStore>;
  toolCancellation: AppToolCancellation;
  discoveryContexts: ReadonlyMap<string, LiziMcpSessionContext>;
  remoteBotHelper?: boolean;
  remoteAppServer?: boolean;
  appServer?: boolean;
  pluginId?: string;
  sessionTokenCtx?: LiziMcpSessionContext;
  ownerSessionId?: string;
  ownerSessionInstanceId?: string;
  isOwnerLive?: () => boolean;
  isInstanceGenerationCurrent?: () => boolean;
  threadInstanceQuery: string | null;
  onToolCallResult?: (receipt: ObservedMcpToolCallResult) => void;
  onCatalogFootprint?: (bytes: number, trimmed: boolean) => void;
  maxRequestBodyBytes: number;
  reserveOwnedTransport?: (transports: Map<string, SessionTransport>, ownerKey: string | null) => OwnedTransportRejection | null;
  onTransportInitialized?: (transports: Map<string, SessionTransport>, ownerKey: string | null, sessionId: string) => void;
  onTransportClosed?: () => void;
  onTransportRequestSettled?: (transports: Map<string, SessionTransport>, ownerKey: string | null, sessionId: string) => void;
}

type TransportCloseReason =
  | 'heap_pressure' | 'global_cap' | 'server_connection_limit' | 'idle_duplicate'
  | 'orphan_server_limit' | 'orphan_idle' | 'orphan_global_limit'
  | 'session_ended' | 'instance_ended' | 'shutdown' | 'client_delete'
  | 'owner_ended_during_init' | 'initialize_failed' | 'transport_closed';

interface SessionTransport {
  transport: StreamableHTTPServerTransport;
  mcpServer: McpServer;
  close(reason: TransportCloseReason): Promise<void>;
  ownerSessionId?: string;
  ownerSessionInstanceId?: string;
  initializedAt: number;
  lastActivityAt: number;
  lastActivitySeq: number;
  activeRequests: number;
}

type RetiredInstanceRegistration = 'root' | 'discovery' | 'none';
type RetiredRequestPhase = 'initialize' | 'initialized' | 'event_stream' | 'tool_call' | 'other' | 'unknown';

interface RetiredInstance {
  closedBy: InstanceCloseSource;
  registration: RetiredInstanceRegistration;
  reportedPhases: Set<RetiredRequestPhase>;
}

interface BlockedToolCall {
  reason: 'disabled' | 'missing_thread_context' | 'ambiguous_thread_context';
  context?: LiziMcpSessionContext;
}

export const REMOTE_COLLAB_SERVER_NAMES: ReadonlySet<string> = new Set([
  'cindy_orca',
  'orca_worker_bridge',
]);
export const REMOTE_MEMORY_SERVER_NAME = 'cindy_memory';
export const REMOTE_BOT_HELPER_SERVER_NAME = 'cindy_helper';
export const REMOTE_ALLOWED_SERVER_NAMES: ReadonlySet<string> = new Set([
  ...REMOTE_COLLAB_SERVER_NAMES,
  REMOTE_MEMORY_SERVER_NAME,
  REMOTE_BOT_HELPER_SERVER_NAME,
]);
export function createCodexHttpBridgeRuntime(ports: {
  appServerIds: () => string[];
  appBindingLogger?: Pick<Logger, 'warn'>;
}) {
const { appServerIds } = ports;


const SERVER_HEADER = 'Lizi_MCPS/1.0';
const MCP_PATH_PREFIX = '/mcp/';
const SHUTDOWN_TIMEOUT_MS = 5_000;
const ORPHAN_TRANSPORT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const OWNED_DUPLICATE_TRANSPORT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
const ORPHAN_TRANSPORT_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
const MAX_ORPHAN_TRANSPORTS = 128;
const MAX_TOTAL_ORPHAN_TRANSPORTS = 128;
const MAX_TRANSPORTS_PER_OWNER = 4;
const MAX_OWNERS = 64;
const OWNED_TRANSPORT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const OWNED_TRANSPORT_HANDSHAKE_GRACE_MS = 30 * 1000;
let nextTransportActivitySeq = 0;

function selectRemoteInjectableServerNames(
  available: readonly string[],
  gates: { collabEnabled: boolean; memoryEnabled: boolean; botHelperEnabled?: boolean; appServerNames?: readonly string[] },
): string[] {
  return [
    ...available.filter(name => appServerIds().includes(name) && (gates.appServerNames === undefined || gates.appServerNames.includes(name))),
    ...(gates.collabEnabled ? available.filter((n) => REMOTE_COLLAB_SERVER_NAMES.has(n)) : []),
    ...(gates.botHelperEnabled && available.includes(REMOTE_BOT_HELPER_SERVER_NAME)
      ? [REMOTE_BOT_HELPER_SERVER_NAME]
      : []),
    ...(gates.memoryEnabled && available.includes(REMOTE_MEMORY_SERVER_NAME)
      ? [REMOTE_MEMORY_SERVER_NAME]
      : []),
  ];
}

function computeRemoteMcpFingerprint(opts: {
  token: string;
  bridgeInstanceId: string;
  remotePort: number;
  serverNames: readonly string[];
  sessionInstanceId?: string;
}): string {
  const instancePart = opts.sessionInstanceId
    ? `|session-instance:${opts.sessionInstanceId}`
    : '';
  return createHash('sha256')
    .update(
      `${opts.token}|${opts.bridgeInstanceId}|${opts.remotePort}|${[...opts.serverNames].sort().join(',')}${instancePart}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 12);
}

function withMcpRouteIdentity(
  rawUrl: string,
  identity: { sessionId?: string; sessionInstanceId?: string },
): string {
  const url = new URL(rawUrl);
  if (identity.sessionId) url.searchParams.set('session', identity.sessionId);
  if (identity.sessionInstanceId) {
    url.searchParams.set('instance', identity.sessionInstanceId);
  }
  return url.toString();
}
const INIT_BODY_MAX_BYTES = 1 * 1024 * 1024;
const POST_INIT_BODY_MAX_BYTES = 64 * 1024 * 1024;
const RETIRED_REQUEST_BODY_MAX_BYTES = 64 * 1024;

const liveBridges = new Set<CodexHttpBridge>();
function countLiveBridgeMcpSessions(): number {
  let n = 0;
  for (const bridge of liveBridges) n += bridge.mcpSessionCount();
  return n;
}


async function startCodexHttpBridge(
  opts: StartCodexHttpBridgeOptions,
): Promise<CodexHttpBridge> {
  const log = opts.logger.child('@cindy/mcps-http-bridge');
  const token = randomBytes(32).toString('hex');

  const serverNames = Object.keys(opts.serverFactories);
  if (serverNames.length === 0) {
    throw new Error('startCodexHttpBridge: at least one MCP server is required');
  }

  const transportsByServer = new Map<string, Map<string, SessionTransport>>();
  for (const name of serverNames) {
    transportsByServer.set(name, new Map());
  }
  const threadContextStore = createCodexMcpThreadContextStore();
  const liveRootInstanceByThread = new Map<string, string>();
  const liveDescendantInstanceByThread = new Map<string, string>();
  const toolCancellation = new AppToolCancellation();
  const discoveryContexts = new Map<string, LiziMcpSessionContext>();
  const retiredInstances = new Map<string, RetiredInstance>();
  const instanceHandshakes = new Map<string, { generation: number; pending: number }>();
  const sessionCtxById = new Map<string, LiziMcpSessionContext[]>();
  const sessionTokenBySessionId = new Map<string, Array<{ token: string; generation: number }>>();
  let nextTokenGeneration = 0;
  const catalogByBucket = new WeakMap<McpToolResultBucket, Map<string, { bytes: number; trimmed: boolean }>>();
  const receiptBuckets = new Map<string, McpToolResultBucket[]>();
  const activeSessionCtx = (sessionId: string): LiziMcpSessionContext | undefined => {
    const stack = sessionCtxById.get(sessionId);
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  };
  const activeSessionToken = (sessionId: string): { token: string; generation: number } | undefined => {
    const stack = sessionTokenBySessionId.get(sessionId);
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  };
  const activeReceiptBucket = (key: string): McpToolResultBucket | undefined => {
    const stack = receiptBuckets.get(key);
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  };
  const receiptBucketKey = (sessionId: string, sessionInstanceId?: string): string =>
    sessionInstanceId ? `${sessionId}\0${sessionInstanceId}` : sessionId;
  const findReceiptBucket = (sessionId: string, sessionInstanceId?: string): McpToolResultBucket | undefined =>
    activeReceiptBucket(receiptBucketKey(sessionId, sessionInstanceId))
    ?? (sessionInstanceId ? activeReceiptBucket(sessionId) : undefined);

  let orphanSweepTimer: NodeJS.Timeout | undefined;
  let shuttingDown = false;
  let sweepOrphanTransports = (): void => {};

  const syncOrphanSweepTimer = (): void => {
    const hasTransports = !shuttingDown && countTransports(transportsByServer) > 0;
    if (hasTransports) {
      if (!orphanSweepTimer) {
        orphanSweepTimer = setInterval(() => sweepOrphanTransports(), sweepIntervalMs);
        orphanSweepTimer.unref?.();
      }
    } else if (orphanSweepTimer) {
      clearInterval(orphanSweepTimer);
      orphanSweepTimer = undefined;
    }
  };

  const closeTransport = (
    transports: Map<string, SessionTransport>, sessionId: string, reason: TransportCloseReason,
  ): void => {
    const entry = transports.get(sessionId);
    if (!entry) return;
    transports.delete(sessionId);
    syncOrphanSweepTimer();
    void entry.close(reason).catch((e: unknown) => {
      log.warn('transport close threw', { message: (e as Error).message });
    });
  };

  const orphanIdleTimeoutMs = opts.orphanTransportIdleTimeoutMs ?? ORPHAN_TRANSPORT_IDLE_TIMEOUT_MS;
  const ownedDuplicateIdleTimeoutMs =
    opts.ownedDuplicateIdleTimeoutMs ?? OWNED_DUPLICATE_TRANSPORT_IDLE_TIMEOUT_MS;
  const maxTransportsPerOwner = Math.max(1, opts.maxTransportsPerOwner ?? MAX_TRANSPORTS_PER_OWNER);
  const maxOwners = Math.max(1, opts.maxOwners ?? MAX_OWNERS);
  const ownedTransportIdleTimeoutMs = Math.max(
    0,
    opts.ownedTransportIdleTimeoutMs ?? OWNED_TRANSPORT_IDLE_TIMEOUT_MS,
  );
  const ownedTransportHandshakeGraceMs = Math.max(
    0,
    opts.ownedTransportHandshakeGraceMs ?? OWNED_TRANSPORT_HANDSHAKE_GRACE_MS,
  );
  const maxOrphanTransportsPerServer = Math.max(
    1,
    opts.maxOrphanTransportsPerServer ?? MAX_ORPHAN_TRANSPORTS,
  );
  const maxTotalOrphanTransports = Math.max(
    1,
    opts.maxTotalOrphanTransports ?? MAX_TOTAL_ORPHAN_TRANSPORTS,
  );
  const sweepIntervalMs = opts.sweepIntervalMs ?? ORPHAN_TRANSPORT_SWEEP_INTERVAL_MS;
  const maxRequestBodyBytes = opts.maxRequestBodyBytes ?? POST_INIT_BODY_MAX_BYTES;
  let ownedPressureActive = false;
  const isOwnedTransportPressure = (): boolean => {
    if (opts.memoryPressure) return opts.memoryPressure() === true;
    try {
      const snapshot = readProcessV8HeapSnapshot();
      ownedPressureActive = snapshot ? evaluateV8HeapPressure(snapshot, ownedPressureActive) : false;
      return ownedPressureActive;
    } catch {
      ownedPressureActive = false;
      return false;
    }
  };

  const transportOwnerKey = (entry: SessionTransport): string | null =>
    entry.ownerSessionInstanceId
      ? `inst:${entry.ownerSessionInstanceId}`
      : entry.ownerSessionId
        ? `sess:${entry.ownerSessionId}`
        : null;

  const compareTransportActivity = (a: SessionTransport, b: SessionTransport): number =>
    a.lastActivityAt - b.lastActivityAt || a.lastActivitySeq - b.lastActivitySeq;

  const isTransportBusy = (entry: SessionTransport, now: number): boolean =>
    entry.activeRequests > 0
    || (ownedTransportHandshakeGraceMs > 0 && now - entry.initializedAt < ownedTransportHandshakeGraceMs);

  const pruneOwnedTransportsUnderPressure = (now: number, protectedSessionId?: string): void => {
    if (!isOwnedTransportPressure()) return;
    const entries: Array<{
      serverName: string;
      transports: Map<string, SessionTransport>;
      sessionId: string;
      entry: SessionTransport;
      ownerKey: string;
    }> = [];
    for (const [serverName, transports] of transportsByServer) {
      for (const [sessionId, entry] of transports) {
        const ownerKey = transportOwnerKey(entry);
        if (ownerKey) entries.push({ serverName, transports, sessionId, entry, ownerKey });
      }
    }
    entries.sort((a, b) => compareTransportActivity(a.entry, b.entry));
    const newestByOwner = new Map<string, string>();
    for (const item of entries) newestByOwner.set(item.ownerKey, item.sessionId);
    for (const { serverName, transports, sessionId, entry, ownerKey } of entries) {
      if (isTransportBusy(entry, now) || sessionId === protectedSessionId) continue;
      if (newestByOwner.get(ownerKey) === sessionId) continue;
      if (now - entry.lastActivityAt < ownedTransportIdleTimeoutMs) continue;
      closeTransport(transports, sessionId, 'heap_pressure');
      log.info('evicted owned MCP transport', {
        serverName,
        reason: 'heap_pressure',
        session: prefixId(entry.ownerSessionId),
        instance: prefixId(entry.ownerSessionInstanceId),
        transportCount: countTransports(transportsByServer),
        ts: now,
      });
    }
  };

  const pendingInitializes = new Map<string, Map<Map<string, SessionTransport>, number>>();

  const acquireOwnerSlot = (ownerKey: string, now: number): boolean => {
    if (pendingInitializes.has(ownerKey)) return true;
    const owners = new Map<string, {
      sessions: Array<{
        serverName: string;
        transports: Map<string, SessionTransport>;
        sessionId: string;
        entry: SessionTransport;
      }>;
      latest: SessionTransport;
      busy: boolean;
    }>();
    for (const [serverName, transports] of transportsByServer) {
      for (const [sessionId, entry] of transports) {
        const key = transportOwnerKey(entry);
        if (!key) continue;
        if (key === ownerKey) return true;
        const owner = owners.get(key);
        if (!owner) {
          owners.set(key, {
            sessions: [{ serverName, transports, sessionId, entry }],
            latest: entry,
            busy: pendingInitializes.has(key) || isTransportBusy(entry, now),
          });
          continue;
        }
        owner.sessions.push({ serverName, transports, sessionId, entry });
        owner.busy ||= isTransportBusy(entry, now);
        if (compareTransportActivity(owner.latest, entry) < 0) owner.latest = entry;
      }
    }
    let occupied = owners.size;
    for (const key of pendingInitializes.keys()) if (!owners.has(key)) occupied += 1;
    if (occupied < maxOwners) return true;
    const [evicted] = [...owners]
      .filter(([, owner]) => !owner.busy)
      .sort(([, a], [, b]) => compareTransportActivity(a.latest, b.latest));
    if (!evicted) return false;
    const [evictedKey, { sessions }] = evicted;
    for (const { serverName, transports, sessionId, entry } of sessions) {
      closeTransport(transports, sessionId, 'global_cap');
      log.info('evicted owned MCP transport', {
        serverName,
        reason: 'global_cap',
        session: prefixId(entry.ownerSessionId),
        instance: prefixId(entry.ownerSessionInstanceId),
        transportCount: countTransports(transportsByServer),
        ts: now,
      });
    }
    log.info('closed MCP sessions of the least recently active Agent instance to free a slot', {
      ownerKey: ownerLogId(evictedKey), closed: sessions.length, maxOwners,
    });
    return true;
  };

  const reserveOwnedTransport = (
    transports: Map<string, SessionTransport>,
    ownerKey: string | null,
  ): { rejection: OwnedTransportRejection } | { rejection: null; release: () => void } => {
    if (!ownerKey) return { rejection: null, release: () => {} };
    const now = Date.now();
    const pending = pendingInitializes.get(ownerKey)?.get(transports) ?? 0;
    const owned = [...transports.entries()]
      .filter(([, entry]) => transportOwnerKey(entry) === ownerKey)
      .sort(([, a], [, b]) => compareTransportActivity(a, b));
    let remainingToEvict = owned.length + pending - (maxTransportsPerOwner - 1);
    for (const [sessionId, entry] of owned) {
      if (remainingToEvict <= 0) break;
      if (isTransportBusy(entry, now)) continue;
      closeTransport(transports, sessionId, 'server_connection_limit');
      remainingToEvict -= 1;
    }
    if (remainingToEvict > 0) return { rejection: 'server_connection_limit' };
    if (!acquireOwnerSlot(ownerKey, now)) return { rejection: 'instance_limit' };
    const byServer = pendingInitializes.get(ownerKey) ?? new Map<Map<string, SessionTransport>, number>();
    byServer.set(transports, pending + 1);
    pendingInitializes.set(ownerKey, byServer);
    let released = false;
    return {
      rejection: null,
      release: () => {
        if (released) return;
        released = true;
        const remaining = (byServer.get(transports) ?? 1) - 1;
        if (remaining > 0) byServer.set(transports, remaining);
        else byServer.delete(transports);
        if (byServer.size === 0) pendingInitializes.delete(ownerKey);
      },
    };
  };

  const pruneOwnedTransportsForOwner = (
    transports: Map<string, SessionTransport>,
    ownerKey: string,
    now: number,
    evictIdleSuperseded: boolean,
  ): void => {
    const owned = [...transports.entries()]
      .filter(([, entry]) => transportOwnerKey(entry) === ownerKey)
      .sort(([, a], [, b]) => a.lastActivityAt - b.lastActivityAt);
    if (owned.length <= 1) return;
    const newestIndex = owned.length - 1;
    let remainingOverflow = Math.max(0, owned.length - maxTransportsPerOwner);
    for (let index = 0; index < newestIndex; index++) {
      const [sessionId, entry] = owned[index];
      if (entry.activeRequests > 0) continue;
      if (ownedTransportHandshakeGraceMs > 0 && now - entry.initializedAt < ownedTransportHandshakeGraceMs) continue;
      const exceedsCap = remainingOverflow > 0;
      const idleSuperseded =
        evictIdleSuperseded && now - entry.lastActivityAt >= ownedDuplicateIdleTimeoutMs;
      if (!exceedsCap && !idleSuperseded) continue;
      closeTransport(transports, sessionId, exceedsCap ? 'server_connection_limit' : 'idle_duplicate');
      if (exceedsCap) remainingOverflow -= 1;
    }
  };

  const pruneOrphanTransports = (
    now: number,
    evictIdleExpired: boolean,
    protectedSessionId?: string,
  ): void => {
    const remainingOrphans: Array<{
      transports: Map<string, SessionTransport>;
      sessionId: string;
      entry: SessionTransport;
    }> = [];
    for (const transports of transportsByServer.values()) {
      const orphaned = [...transports.entries()]
        .filter(([, entry]) => !entry.ownerSessionId && !entry.ownerSessionInstanceId)
        .sort(([, a], [, b]) => compareTransportActivity(a, b));
      let orphanOverflow = Math.max(0, orphaned.length - maxOrphanTransportsPerServer);
      for (const [sessionId, entry] of orphaned) {
        if (entry.activeRequests > 0 || sessionId === protectedSessionId) {
          remainingOrphans.push({ transports, sessionId, entry });
          continue;
        }
        const exceedsCap = orphanOverflow > 0;
        const idleExpired = evictIdleExpired && now - entry.lastActivityAt >= orphanIdleTimeoutMs;
        if (!exceedsCap && !idleExpired) {
          remainingOrphans.push({ transports, sessionId, entry });
          continue;
        }
        closeTransport(transports, sessionId, exceedsCap ? 'orphan_server_limit' : 'orphan_idle');
        if (exceedsCap) orphanOverflow -= 1;
      }
    }

    let globalOverflow = Math.max(0, remainingOrphans.length - maxTotalOrphanTransports);
    if (globalOverflow <= 0) return;
    remainingOrphans.sort((a, b) => compareTransportActivity(a.entry, b.entry));
    for (const { transports, sessionId, entry } of remainingOrphans) {
      if (globalOverflow <= 0) break;
      if (entry.activeRequests > 0 || sessionId === protectedSessionId) continue;
      closeTransport(transports, sessionId, 'orphan_global_limit');
      globalOverflow -= 1;
    }
  };

  sweepOrphanTransports = (): void => {
    const now = Date.now();
    pruneOrphanTransports(now, true);
    for (const transports of transportsByServer.values()) {
      const ownerKeys = new Set<string>();
      for (const entry of transports.values()) {
        const key = transportOwnerKey(entry);
        if (key) ownerKeys.add(key);
      }
      for (const ownerKey of ownerKeys) {
        pruneOwnedTransportsForOwner(transports, ownerKey, now, true);
      }
    }
    pruneOwnedTransportsUnderPressure(now);
    syncOrphanSweepTimer();
  };

  const httpServer = http.createServer((req, res) => runTaskActionRequest(async () => {
    res.setHeader('Server', SERVER_HEADER);

    try {
      const remote = req.socket.remoteAddress ?? '';
      if (!isLocalhost(remote)) {
        res.statusCode = 403;
        res.end();
        log.warn('rejected non-localhost request', { remote, url: req.url });
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/.well-known/')) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const sessionQuery = url.searchParams.get('session');
      const auth = req.headers['authorization'];
      const presented =
        typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
      const isPrimaryToken = presented !== null && presented === token;
      const isScopedRemoteToken =
        !isPrimaryToken &&
        presented !== null &&
        (opts.additionalBearerTokens?.().includes(presented) ?? false);
      const isPiSessionToken = presented !== null && sessionQuery !== null
        && activeSessionToken(sessionQuery)?.token === presented;
      if (!isPrimaryToken && !isScopedRemoteToken && !isPiSessionToken) {
        res.statusCode = 401;
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.end();
        log.warn('rejected unauthenticated request', { url: req.url });
        return;
      }
      if (isPrimaryToken && sessionQuery !== null
        && activeSessionToken(sessionQuery)?.token !== presented) {
        res.statusCode = 401;
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.end();
        log.warn('rejected unscoped-token request claiming unregistered session', {
          path: url.pathname,
          session: prefixId(sessionQuery),
        });
        return;
      }

      const instanceQuery = url.searchParams.get('instance');
      const retiredInstance = sessionQuery === null && instanceQuery
        ? retiredInstances.get(instanceQuery) : undefined;
      if (retiredInstance) {
        const serverKnown = transportsByServer.has(decodeMcpServerName(url.pathname) ?? '');
        void readRetiredRequestPhase(req).then((phase) => {
          const { closedBy, registration, reportedPhases } = retiredInstance;
          if (!phase || reportedPhases.has(phase)) return;
          reportedPhases.add(phase);
          const needsReview = closedBy === 'host' && registration !== 'none';
          log[needsReview ? 'warn' : 'info']('rejected MCP request from ended Agent instance', {
            phase, closedBy, registration, serverKnown,
          });
        }).catch(() => undefined);
        res.statusCode = 410;
        res.end();
        return;
      }
      let sessionTokenCtx: LiziMcpSessionContext | undefined;
      if (sessionQuery !== null) {
        const registeredCtx = activeSessionCtx(sessionQuery);
        if (!registeredCtx) {
          res.statusCode = 401;
          res.end();
          log.warn('rejected request with unregistered session query', {
            path: url.pathname,
            session: prefixId(sessionQuery),
          });
          return;
        }
        if (
          instanceQuery !== null &&
          registeredCtx.sessionInstanceId !== instanceQuery
        ) {
          res.statusCode = 401;
          res.end();
          log.warn('rejected request with mismatched session instance query', {
            path: url.pathname,
            session: prefixId(sessionQuery),
          });
          return;
        }
        sessionTokenCtx = instanceQuery === null
          ? withoutSessionInstanceId(registeredCtx)
          : registeredCtx;
      }
      if (!url.pathname.startsWith(MCP_PATH_PREFIX)) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const serverName = decodeMcpServerName(url.pathname);
      if (!serverName) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const appServer = opts.appServerNames?.includes(serverName) === true;
      const remoteAppServer = isScopedRemoteToken && appServer && appServerIds().includes(serverName);
      if (isScopedRemoteToken && !REMOTE_ALLOWED_SERVER_NAMES.has(serverName) && !remoteAppServer) {
        res.statusCode = 403;
        res.end();
        log.warn('rejected scoped remote token for non-collab server', { serverName });
        return;
      }
      const boundContext = appServer || serverName === 'cindy' || serverName === 'cindy_orca'
        ? sessionTokenCtx ?? (instanceQuery === null ? undefined
          : threadContextStore.getContextForSessionInstanceId(instanceQuery) ?? discoveryContexts.get(instanceQuery))
        : undefined;
      const appContext = appServer ? boundContext : undefined;
      if (appServer && (!appContext?.sessionId || (isScopedRemoteToken && !appContext.remoteHostId))) {
        res.statusCode = 401;
        res.end('Interactive view server requires a bound Session');
        (ports.appBindingLogger ?? log).warn('rejected Interactive view request without a bound Session', {
          reason: appContext?.sessionId ? 'missing_remote_host' : 'missing_session',
          hasSessionQuery: sessionQuery !== null,
          hasInstanceQuery: instanceQuery !== null,
        });
        return;
      }
      if ((appServer && !appServerIds().includes(serverName)) ||
        ((isPiSessionToken || appServer) && !isFrozenMcpServerAllowed((appContext ?? sessionTokenCtx)?.vendorOptions, serverName))) {
        res.statusCode = 403;
        res.end('MCP server is not mounted for this Session');
        return;
      }
      const createMcpServer = opts.serverFactories[serverName];
      const transports = transportsByServer.get(serverName);
      if (!createMcpServer || !transports) {
        res.statusCode = 404;
        res.end();
        log.warn('unknown MCP server name', { serverName });
        return;
      }

      const ownerSessionInstanceId = sessionTokenCtx?.sessionInstanceId ?? instanceQuery ?? undefined;
      const receiptForCatalog = sessionQuery
        ? activeReceiptBucket(receiptBucketKey(sessionQuery, ownerSessionInstanceId))
        : undefined;
      const handshakeInstance = req.method === 'POST' && !req.headers['mcp-session-id']
        ? ownerSessionInstanceId : undefined;
      const handshake = handshakeInstance === undefined ? undefined
        : instanceHandshakes.get(handshakeInstance) ?? { generation: 0, pending: 0 };
      if (handshake && handshakeInstance !== undefined) {
        handshake.pending++;
        instanceHandshakes.set(handshakeInstance, handshake);
      }
      const generation = handshake?.generation;
      const ownerRegistration = sessionQuery === null ? undefined : sessionCtxById.get(sessionQuery);
      let releaseReservation: (() => void) | undefined;
      try {
        await dispatchToTransport({
          req,
          res,
          createMcpServer: () => createMcpServer(serverName === 'cindy' || serverName === 'cindy_orca' ? boundContext : undefined),
          transports,
          serverName,
          serverNames,
          log,
          getTransportCount: () => countTransports(transportsByServer),
          threadContextStore,
          toolCancellation,
          discoveryContexts,
          remoteAppServer,
          appServer,
          pluginId: opts.pluginIdByServerName?.[serverName],
          sessionTokenCtx,
          ownerSessionId: sessionQuery ?? undefined,
          ownerSessionInstanceId,
          isOwnerLive: sessionQuery === null ? undefined : () => sessionCtxById.get(sessionQuery) === ownerRegistration,
          isInstanceGenerationCurrent: handshake ? () => handshake.generation === generation : undefined,
          threadInstanceQuery: sessionQuery === null ? instanceQuery : null,
          remoteBotHelper: isScopedRemoteToken && serverName === REMOTE_BOT_HELPER_SERVER_NAME,
          maxRequestBodyBytes,
          reserveOwnedTransport: (serverTransports, ownerKey) => {
            const reservation = reserveOwnedTransport(serverTransports, ownerKey);
            if (reservation.rejection === null) releaseReservation = reservation.release;
            return reservation.rejection;
          },
          onTransportInitialized: (serverTransports, ownerKey, sessionId) => {
            releaseReservation?.();
            const now = Date.now();
            if (ownerKey) pruneOwnedTransportsForOwner(serverTransports, ownerKey, now, false);
            else pruneOrphanTransports(now, false, sessionId);
            pruneOwnedTransportsUnderPressure(now, sessionId);
            syncOrphanSweepTimer();
          },
          onTransportClosed: syncOrphanSweepTimer,
          onTransportRequestSettled: (serverTransports, ownerKey, sessionId) => {
            const now = Date.now();
            if (ownerKey) pruneOwnedTransportsForOwner(serverTransports, ownerKey, now, false);
            else pruneOrphanTransports(now, false);
            pruneOwnedTransportsUnderPressure(now, sessionId);
            syncOrphanSweepTimer();
          },
          ...(receiptForCatalog ? {
            onCatalogFootprint: (bytes, trimmed) =>
              catalogByBucket.get(receiptForCatalog)?.set(serverName, { bytes, trimmed }),
          } : {}),
          onToolCallResult: (receipt: ObservedMcpToolCallResult) => {
            const alsCtx = getLiziMcpSessionContext();
            const targetSessionId = sessionQuery ?? alsCtx?.sessionId;
            const targetInstanceId = ownerSessionInstanceId ?? alsCtx?.sessionInstanceId;
            if (!targetSessionId) return;
            const unwrapped = unwrapProgressiveCallTool(receipt.serverName, receipt.toolName, receipt.input);
            const normalizedReceipt = unwrapped
              ? { ...receipt, toolName: unwrapped.name, input: unwrapped.args }
              : receipt;
            const acpBucket = findReceiptBucket(targetSessionId, targetInstanceId);
            if (acpBucket) {
              acpBucket.record(normalizedReceipt);
              return;
            }
            if (receipt.invocationId) return;
            recordHostMcpPresentationReceipt({
              sessionId: targetSessionId,
              serverName: normalizedReceipt.serverName,
              toolName: normalizedReceipt.toolName,
              input: normalizedReceipt.input,
              fullText: receipt.fullText,
              isError: receipt.isError,
            });
          },
        });
      } finally {
        releaseReservation?.();
        if (handshake && handshakeInstance !== undefined && --handshake.pending === 0) {
          instanceHandshakes.delete(handshakeInstance);
        }
      }
    } catch (err) {
      log.error('request handler threw', {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        url: req.url,
      });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(err instanceof Error ? err.message : 'Internal server error');
      }
    }
  }));

  httpServer.keepAliveTimeout = 0;
  httpServer.headersTimeout = 0;
  httpServer.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    let watchdog: NodeJS.Timeout | undefined;
    const onError = (err: Error): void => {
      if (watchdog) clearTimeout(watchdog);
      httpServer.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      if (watchdog) clearTimeout(watchdog);
      httpServer.removeListener('error', onError);
      resolve();
    };
    watchdog = setTimeout(() => {
      httpServer.removeListener('error', onError);
      httpServer.removeListener('listening', onListening);
      try { httpServer.close(); } catch { }
      reject(new Error('http bridge listen timed out after 30s'));
    }, 30_000);
    watchdog.unref?.();
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(0, '127.0.0.1');
  });

  httpServer.on('error', (err) => {
    log.error('http server listener error (bridge unrecoverable)', {
      message: err.message,
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const port = addr.port;

  log.info('http bridge listening', {
    port,
    servers: serverNames,
  });

  const liveSockets = new Set<import('node:net').Socket>();
  httpServer.on('connection', (socket) => {
    liveSockets.add(socket);
    socket.once('close', () => liveSockets.delete(socket));
  });

  const closeSessionOwnedTransports = (sessionId: string): void => {
    let closed = 0;
    for (const transports of transportsByServer.values()) {
      for (const [mcpSessionId, entry] of transports) {
        if (entry.ownerSessionId !== sessionId) continue;
        transports.delete(mcpSessionId);
        closed++;
        void entry.close('session_ended').catch((e: unknown) => {
          log.warn('transport close threw', { message: (e as Error).message });
        });
      }
    }
    if (closed > 0) {
      syncOrphanSweepTimer();
      log.info('closed MCP sessions of ended session', { session: prefixId(sessionId), closed });
    }
  };

  const closeSessionInstance = (sessionInstanceId: string, closedBy: InstanceCloseSource): void => {
    const registration = [...liveRootInstanceByThread.values()].includes(sessionInstanceId) ? 'root'
      : discoveryContexts.has(sessionInstanceId) ? 'discovery' : 'none';
    for (const [threadId, instanceId] of liveRootInstanceByThread) {
      if (instanceId === sessionInstanceId) liveRootInstanceByThread.delete(threadId);
    }
    for (const [threadId, instanceId] of liveDescendantInstanceByThread) {
      if (instanceId === sessionInstanceId) liveDescendantInstanceByThread.delete(threadId);
    }
    if (!retiredInstances.has(sessionInstanceId)) {
      retiredInstances.set(sessionInstanceId, { closedBy, registration, reportedPhases: new Set() });
    }
    if (retiredInstances.size > 4096) retiredInstances.delete(retiredInstances.keys().next().value!);
    const handshake = instanceHandshakes.get(sessionInstanceId);
    if (handshake) handshake.generation++;
    let closed = 0;
    for (const transports of transportsByServer.values()) {
      for (const [mcpSessionId, entry] of transports) {
        if (entry.ownerSessionInstanceId !== sessionInstanceId) continue;
        transports.delete(mcpSessionId);
        closed++;
        void entry.close('instance_ended').catch((e: unknown) => {
          log.warn('transport close threw', { message: (e as Error).message });
        });
      }
    }
    if (closed > 0) {
      syncOrphanSweepTimer();
      log.info('closed MCP sessions of ended Agent instance', {
        instance: prefixId(sessionInstanceId), closed,
      });
    }
  };

  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    liveBridges.delete(bridge);
    if (orphanSweepTimer) {
      clearInterval(orphanSweepTimer);
      orphanSweepTimer = undefined;
    }
    log.info('shutting down http bridge', {
      activeSockets: liveSockets.size,
      activeTransports: countTransports(transportsByServer),
    });

    for (const stack of receiptBuckets.values()) {
      for (const bucket of stack) bucket.clear();
    }
    receiptBuckets.clear();

    for (const transports of transportsByServer.values()) {
      for (const session of transports.values()) {
        try {
          await session.close('shutdown');
        } catch (e) {
          log.warn('transport close threw', { message: (e as Error).message });
        }
      }
      transports.clear();
    }

    for (const sock of liveSockets) {
      try {
        sock.destroy();
      } catch {
      }
    }
    liveSockets.clear();

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        log.warn('shutdown timed out, forcing resolve');
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      timer.unref?.();
      httpServer.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    log.info('http bridge shut down');
  };

  const bridge: CodexHttpBridge = {
    port,
    token,
    instanceId: randomBytes(8).toString('hex'),
    url: (serverName) => `http://127.0.0.1:${port}${MCP_PATH_PREFIX}${encodeURIComponent(serverName)}`,
    withDiscoveryContext: async (ctx, run) => {
      const instance = ctx.sessionInstanceId;
      if (!instance) return run();
      retiredInstances.delete(instance);
      const lease = { ...ctx };
      discoveryContexts.set(instance, lease);
      try { return await run(); }
      finally { if (discoveryContexts.get(instance) === lease) discoveryContexts.delete(instance); }
    },
    prepareToolCancellation: (identity) => {
      const current = () => threadContextStore.getContextForThreadId(identity.threadId);
      const admitted = current();
      return toolCancellation.prepare(identity, () =>
        admitted !== undefined && current() === admitted && admitted.agentKind === 'codex' &&
        admitted.sessionId === identity.sessionId && admitted.sessionInstanceId === identity.sessionInstanceId);
    },
    registerThreadContext: (threadId, ctx) => {
      if (ctx.sessionInstanceId) retiredInstances.delete(ctx.sessionInstanceId);
      threadContextStore.registerThreadContext(threadId, ctx);
      if (ctx.agentKind === 'codex' && ctx.mcpCallerKind === 'root' &&
          ctx.mcpCallerAttested === true && ctx.sessionInstanceId) {
        liveRootInstanceByThread.set(threadId, ctx.sessionInstanceId);
      } else {
        liveRootInstanceByThread.delete(threadId);
      }
      if (ctx.agentKind === 'codex' && ctx.mcpCallerKind === 'descendant' &&
          ctx.mcpCallerAttested === true && ctx.sessionInstanceId) {
        liveDescendantInstanceByThread.set(threadId, ctx.sessionInstanceId);
      } else {
        liveDescendantInstanceByThread.delete(threadId);
      }
    },
    hasAttestedDescendantContext: (threadId, rootThreadId, sessionId) => {
      const ctx = threadContextStore.getContextForThreadId(threadId);
      const root = threadContextStore.getContextForThreadId(rootThreadId);
      return !!threadId && !!rootThreadId && threadId !== rootThreadId && !!sessionId &&
        root?.agentKind === 'codex' && root.sessionId === sessionId && !!root.sessionInstanceId &&
        liveRootInstanceByThread.get(rootThreadId) === root.sessionInstanceId &&
        root.mcpCallerKind === 'root' && root.mcpCallerAttested === true && ctx?.agentKind === 'codex' &&
        liveDescendantInstanceByThread.get(threadId) === root.sessionInstanceId &&
        ctx.sessionId === sessionId && ctx.sessionInstanceId === root.sessionInstanceId &&
        ctx.mcpCallerKind === 'descendant' && ctx.mcpCallerAttested === true &&
        isFrozenMcpServerAllowed(ctx.vendorOptions, 'cindy');
    },
    unregisterThreadContext: (threadId, expectedSessionInstanceId) => {
      const current = threadContextStore.getContextForThreadId(threadId);
      if (expectedSessionInstanceId === undefined || current?.sessionInstanceId === expectedSessionInstanceId) {
        liveRootInstanceByThread.delete(threadId);
        liveDescendantInstanceByThread.delete(threadId);
      }
      threadContextStore.unregisterThreadContext(threadId, expectedSessionInstanceId);
    },
    registerSessionCtx: (sessionId, ctx) => {
      const stack = sessionCtxById.get(sessionId);
      if (stack) {
        const existingIndex = stack.indexOf(ctx);
        if (existingIndex >= 0) stack.splice(existingIndex, 1);
        stack.push(ctx);
      } else {
        sessionCtxById.set(sessionId, [ctx]);
      }
    },
    unregisterSessionCtx: (sessionId, expectedCtx) => {
      const stack = sessionCtxById.get(sessionId);
      if (!stack) return;
      if (expectedCtx === undefined) {
        sessionCtxById.delete(sessionId);
        closeSessionOwnedTransports(sessionId);
        return;
      }
      const index = stack.lastIndexOf(expectedCtx);
      if (index < 0) return;
      stack.splice(index, 1);
      if (stack.length > 0) return;
      sessionCtxById.delete(sessionId);
      closeSessionOwnedTransports(sessionId);
    },
    closeSessionInstance,
    registerSessionToken: (sessionId, sessionToken) => {
      const generation = nextTokenGeneration++;
      const stack = sessionTokenBySessionId.get(sessionId);
      const entry = { token: sessionToken, generation };
      if (stack) stack.push(entry);
      else sessionTokenBySessionId.set(sessionId, [entry]);
      return generation;
    },
    unregisterSessionToken: (sessionId, expectedToken, generation) => {
      const stack = sessionTokenBySessionId.get(sessionId);
      if (!stack || stack.length === 0) return;
      if (expectedToken === undefined && generation === undefined) {
        sessionTokenBySessionId.delete(sessionId);
        return;
      }
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const entry = stack[index]!;
        if (expectedToken !== undefined && entry.token !== expectedToken) continue;
        if (generation !== undefined && entry.generation !== generation) continue;
        stack.splice(index, 1);
        break;
      }
      if (stack.length === 0) sessionTokenBySessionId.delete(sessionId);
    },
    mcpSessionCount: () => countTransports(transportsByServer),
    enableMcpToolResultRecording: (sessionId, sessionInstanceId) => {
      const key = receiptBucketKey(sessionId, sessionInstanceId);
      const bucket = createMcpToolResultBucket();
      const catalog = new Map<string, { bytes: number; trimmed: boolean }>();
      catalogByBucket.set(bucket, catalog);
      const stack = receiptBuckets.get(key);
      if (stack) stack.push(bucket);
      else receiptBuckets.set(key, [bucket]);
      return {
        take: (query) => bucket.take(query),
        readCatalogFootprint: (names) => {
          const seen = names.flatMap(name => catalog.get(name) ?? []);
          if (!seen.length) return undefined;
          return { bytes: seen.reduce((sum, entry) => sum + entry.bytes, 0), trimmed: seen.some(entry => entry.trimmed) };
        },
        clear: () => {
          bucket.clear();
        },
        dispose: () => {
          catalog.clear();
          catalogByBucket.delete(bucket);
          bucket.clear();
          const currentStack = receiptBuckets.get(key);
          if (!currentStack) return;
          const index = currentStack.lastIndexOf(bucket);
          if (index >= 0) currentStack.splice(index, 1);
          if (currentStack.length === 0) receiptBuckets.delete(key);
        },
      };
    },
    shutdown,
  };
  liveBridges.add(bridge);
  return bridge;
}

function decodeMcpServerName(pathname: string): string | null {
  if (!pathname.startsWith(MCP_PATH_PREFIX)) return null;
  const rest = pathname.slice(MCP_PATH_PREFIX.length);
  const parts = rest.split('/');
  if (parts.length !== 1 || !parts[0]) return null;
  try {
    return decodeURIComponent(parts[0]);
  } catch {
    return null;
  }
}

function isLocalhost(remote: string): boolean {
  return (
    remote === '127.0.0.1' ||
    remote === '::1' ||
    remote === '::ffff:127.0.0.1'
  );
}

function countTransports(
  byServer: Map<string, Map<string, SessionTransport>>,
): number {
  let n = 0;
  for (const m of byServer.values()) n += m.size;
  return n;
}

async function dispatchToTransport(opts: DispatchOpts): Promise<void> {
  const {
    req,
    res,
    createMcpServer,
    transports,
    serverName,
    log,
    threadContextStore,
    discoveryContexts,
    pluginId,
    sessionTokenCtx,
    ownerSessionId,
    ownerSessionInstanceId,
    isOwnerLive,
    isInstanceGenerationCurrent,
    threadInstanceQuery,
    remoteBotHelper,
    remoteAppServer,
    appServer,
  } = opts;

  const sessionIdHeader = req.headers['mcp-session-id'];
  const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader : undefined;

  if (sessionId) {
    const existing = transports.get(sessionId);
    if (!existing) {
      res.statusCode = 404;
      res.end('Unknown session');
      log.warn('unknown MCP session', {
        serverName, method: req.method,
        mcpSessionId: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sessionId)
          ? prefixId(sessionId) : null,
        session: prefixId(ownerSessionId),
        instance: prefixId(ownerSessionInstanceId),
        transportCount: opts.getTransportCount(),
        ts: Date.now(),
      });
      return;
    }
    existing.lastActivityAt = Date.now();
    existing.lastActivitySeq = ++nextTransportActivitySeq;
    if (serverName === 'cindy' && existing.ownerSessionInstanceId &&
        existing.ownerSessionInstanceId !== ownerSessionInstanceId) {
      res.statusCode = 401;
      res.end('Session instance mismatch');
      return;
    }
    const trackActiveRequest = req.method === 'POST';
    if (trackActiveRequest) existing.activeRequests += 1;
    try {
      let parsedBody: unknown;
      let activeContext: LiziMcpSessionContext | undefined = sessionTokenCtx;
      if (req.method === 'POST') {
        try {
          parsedBody = await readJsonBody(req, opts.maxRequestBodyBytes);
        } catch (e) {
          const msg = (e as Error).message;
          log.warn('request body read failed', {
            serverName,
            sessionId,
            message: msg,
          });
          if (msg === 'BODY_TOO_LARGE') {
            res.statusCode = 413;
            res.setHeader('Connection', 'close');
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Request body too large', () => {
              req.destroy();
            });
          } else {
            res.statusCode = 400;
            res.end('Invalid request body');
          }
          return;
        }
        if (!activeContext) {
          const threadId = extractCodexThreadId(parsedBody);
          activeContext = contextForRequestRoute(
            parsedBody,
            threadContextStore,
            threadInstanceQuery,
          );
          if (!activeContext && !threadId && threadInstanceQuery !== null
            && parsedBody && !Array.isArray(parsedBody)
            && (parsedBody as { method?: unknown }).method === 'tools/list') {
            activeContext = discoveryContexts.get(threadInstanceQuery);
          }
          let decision:
            | 'no_thread_id'
            | 'thread_unregistered'
            | 'thread_resolved'
            | 'instance_resolved';
          if (!threadId) {
            decision = activeContext ? 'instance_resolved' : 'no_thread_id';
          } else if (activeContext) {
            decision = 'thread_resolved';
          } else {
            decision = 'thread_unregistered';
          }
          log.debug('codex MCP thread context route decision', {
            serverName,
            mcpSessionId: prefixId(sessionId),
            threadId: prefixId(threadId),
            decision,
            registeredThreadCount: threadContextStore.registeredThreadCount(),
          });
        }
      }
      if (appServer && parsedBody && typeof parsedBody === 'object') {
        const requests = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
        const needsSession = requests.some((item) => {
          if (!item || typeof item !== 'object') return true;
          if ('id' in item) return !['ping', 'tools/list'].includes(String(item.method));
          return item.method !== 'notifications/initialized';
        });
        if (!isFrozenMcpServerAllowed(activeContext?.vendorOptions, serverName) ||
          (needsSession && (!activeContext?.sessionId || !activeContext.sessionInstanceId ||
            (remoteAppServer && !activeContext.remoteHostId)))) {
          res.statusCode = 401;res.end('Interactive view server requires a bound Session instance');return;
        }
      }
      if (remoteBotHelper && (hasToolCall(parsedBody) ||
        (parsedBody as { method?: unknown } | undefined)?.method === 'tools/list') &&
        (!activeContext?.remoteHostId || !activeContext.sessionInstanceId ||
          (activeContext.agentKind !== 'codex' && activeContext.agentKind !== 'claude-code'))) {
        res.statusCode = 401;
        res.end('Remote helper requires a bound Session instance');
        return;
      }
      if (
        !sessionTokenCtx &&
        threadInstanceQuery !== null &&
        hasToolCall(parsedBody) &&
        !activeContext
      ) {
        res.statusCode = 401;
        res.end('Session instance mismatch');
        log.warn('rejected Codex MCP tool call with stale session instance route', {
          serverName,
          mcpSessionId: prefixId(sessionId),
        });
        return;
      }
      const blockedToolCall = pluginId
        ? findBlockedToolCall(
            parsedBody,
            threadContextStore,
            pluginId,
            sessionTokenCtx,
            threadInstanceQuery,
          )
        : undefined;
      if (blockedToolCall && pluginId) {
        log.info('blocked Codex built-in tool call', {
          serverName,
          pluginId,
          reason: blockedToolCall.reason,
          sessionId: prefixId(blockedToolCall.context?.sessionId),
          workingDir: blockedToolCall.context?.workingDir,
        });
        writeBlockedToolCallResponse(res, parsedBody, pluginId, blockedToolCall);
        return;
      }
      if (activeContext) {
        const run = () => runWithLiziMcpSessionContext(activeContext, () =>
          existing.transport.handleRequest(req, res, parsedBody));
        const threadId = extractCodexThreadId(parsedBody);
        if (appServer && !sessionTokenCtx && activeContext.agentKind === 'codex' &&
          activeContext.sessionId && activeContext.sessionInstanceId && threadId) {
          await opts.toolCancellation.run({
            sessionId: activeContext.sessionId,
            sessionInstanceId: activeContext.sessionInstanceId,
            threadId,
          }, run);
        } else {
          await run();
        }
        return;
      }
      await existing.transport.handleRequest(req, res, parsedBody);
      return;
    } finally {
      existing.lastActivityAt = Date.now();
    existing.lastActivitySeq = ++nextTransportActivitySeq;
      if (trackActiveRequest) {
        existing.activeRequests = Math.max(0, existing.activeRequests - 1);
        if (existing.activeRequests === 0 && transports.get(sessionId) === existing) {
          const ownerKey = existing.ownerSessionInstanceId
            ? `inst:${existing.ownerSessionInstanceId}`
            : existing.ownerSessionId
              ? `sess:${existing.ownerSessionId}`
              : null;
          opts.onTransportRequestSettled?.(transports, ownerKey, sessionId);
        }
      }
    }
  }

  if (req.method !== 'POST') {
    res.statusCode = 400;
    res.end('Missing mcp-session-id');
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req, INIT_BODY_MAX_BYTES);
  } catch (e) {
    const msg = (e as Error).message;
    log.warn('init body read failed', { serverName, message: msg });
    if (msg === 'BODY_TOO_LARGE') {
      res.statusCode = 413;
      res.setHeader('Connection', 'close');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Init body too large', () => {
        req.destroy();
      });
    } else {
      res.statusCode = 400;
      res.end('Invalid init body');
    }
    return;
  }
  if (!isInitializeRequest(body)) {
    res.statusCode = 400;
    res.end('Expected initialize request');
    return;
  }

  const ownerKey = ownerSessionInstanceId
    ? `inst:${ownerSessionInstanceId}`
    : ownerSessionId
      ? `sess:${ownerSessionId}`
      : null;
  const closedOwnerStatus = (): 401 | 410 | null => {
    if (isOwnerLive?.() === false) return 401;
    return isInstanceGenerationCurrent?.() === false ? 410 : null;
  };
  const closedStatus = closedOwnerStatus();
  if (closedStatus !== null) {
    res.statusCode = closedStatus;
    res.end();
    return;
  }
  const rejection = opts.reserveOwnedTransport?.(transports, ownerKey);
  if (rejection) {
    res.statusCode = 503;
    res.setHeader('Retry-After', '1');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Too many active MCP sessions');
    log.warn('rejected MCP initialize because all transport slots are busy', {
      serverName,
      ownerKey: ownerKey && ownerLogId(ownerKey),
      reason: rejection,
    });
    return;
  }

  const mcpServer = createMcpServer();
  let serverClosed = false;
  let closeReason: TransportCloseReason = 'transport_closed';
  const sessionLogFields = (id: string) => ({
    serverName, mcpSessionId: prefixId(id),
    session: prefixId(ownerSessionId), instance: prefixId(ownerSessionInstanceId),
  });
  const closeMcpServerOnce = (reason: TransportCloseReason): Promise<void> => {
    if (serverClosed) return Promise.resolve();
    serverClosed = true;
    closeReason = reason;
    return mcpServer.close();
  };
  const transport = createCatalogTransport(body.params.clientInfo.name, serverName, opts.serverNames, {
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (newId) => {
      transports.set(newId, {
        transport,
        mcpServer,
        close: closeMcpServerOnce,
        ownerSessionId,
        ownerSessionInstanceId,
        initializedAt: Date.now(),
        lastActivityAt: Date.now(),
        lastActivitySeq: ++nextTransportActivitySeq,
        activeRequests: 0,
      });
      opts.onTransportInitialized?.(transports, ownerKey, newId);
      log.info('mcp session initialized', sessionLogFields(newId));
    },
    onsessionclosed: () => { closeReason = 'client_delete'; },
  }, opts.onToolCallResult, {
    onClientMatch: (diagnostic) => {
      log.info('antigravity catalog transport client check', { ...diagnostic });
    },
    onToolsListProjection: (diagnostic) => {
      log.info('antigravity catalog tools/list projection', { ...diagnostic });
    },
  }, log, opts.onCatalogFootprint);
  transport.onclose = () => {
    if (transport.sessionId) {
      transports.delete(transport.sessionId);
      opts.onTransportClosed?.();
      log.info('mcp session closed', { ...sessionLogFields(transport.sessionId), reason: closeReason });
    }
    void closeMcpServerOnce(closeReason).catch((e: unknown) => {
      log.warn('mcp server close threw', { message: (e as Error).message });
    });
  };

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
    if (transport.sessionId && closedOwnerStatus() !== null) {
      transports.delete(transport.sessionId);
      opts.onTransportClosed?.();
      void closeMcpServerOnce('owner_ended_during_init').catch((e: unknown) => {
        log.warn('transport close threw', { message: (e as Error).message });
      });
    }
  } catch (err) {
    try {
      await closeMcpServerOnce('initialize_failed');
    } catch {
    }
    try {
      await transport.close();
    } catch {
    }
    throw err;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unwrapProgressiveCallTool(server: unknown, tool: unknown, value: unknown): { name: string; args: Record<string, unknown> } | null {
  if ((server !== 'cindy' && server !== 'cindy_orca') || tool !== 'call_tool' || !isPlainObject(value)) return null;
  if (Object.keys(value).some(key => key !== 'name' && key !== 'args')) return null;
  const name = value.name;
  const args = value.args;
  if (typeof name !== 'string' || name.length === 0 || name.trim() !== name || name === 'call_tool' || name === 'list_tools' || (server === 'cindy' && name.startsWith('ghost_start_'))) return null;
  if (args !== undefined && !isPlainObject(args)) return null;
  return { name, args: args ?? {} };
}

function findBlockedToolCall(
  body: unknown,
  threadContextStore: ReturnType<typeof createCodexMcpThreadContextStore>,
  pluginId: string,
  sessionTokenCtx?: LiziMcpSessionContext,
  threadInstanceQuery: string | null = null,
): BlockedToolCall | undefined {
  const messages = Array.isArray(body) ? body : [body];
  const toolCallContexts: LiziMcpSessionContext[] = [];
  let resolvedContext: LiziMcpSessionContext | undefined;
  for (const message of messages) {
    if (!isToolCallMessage(message)) continue;
    const context =
      sessionTokenCtx ??
      contextForToolCallRoute(message, threadContextStore, threadInstanceQuery);
    if (!context) {
      return { reason: 'missing_thread_context' };
    }
    if (resolvedContext && !isSameCodexMcpSessionContext(resolvedContext, context)) {
      return { reason: 'ambiguous_thread_context' };
    }
    resolvedContext ??= context;
    toolCallContexts.push(context);
  }
  for (const context of toolCallContexts) {
    if (!isFrozenBuiltinPluginAllowed(context?.vendorOptions, pluginId)) {
      return { reason: 'disabled', context };
    }
  }
  return undefined;
}

function contextForThreadRoute(
  context: LiziMcpSessionContext | undefined,
  instanceQuery: string | null,
): LiziMcpSessionContext | undefined {
  if (!context) return undefined;
  if (instanceQuery === null) return withoutSessionInstanceId(context);
  return context.sessionInstanceId === instanceQuery ? context : undefined;
}

function contextForRequestRoute(
  body: unknown,
  threadContextStore: ReturnType<typeof createCodexMcpThreadContextStore>,
  instanceQuery: string | null,
): LiziMcpSessionContext | undefined {
  const messages = Array.isArray(body) ? body : [body];
  let resolved: LiziMcpSessionContext | undefined;
  let sawToolCall = false;
  for (const message of messages) {
    if (!isToolCallMessage(message)) continue;
    sawToolCall = true;
    const context = contextForToolCallRoute(message, threadContextStore, instanceQuery);
    if (!context || (resolved && !isSameCodexMcpSessionContext(resolved, context))) {
      return undefined;
    }
    resolved = context;
  }
  if (sawToolCall) return resolved;
  const threadId = extractCodexThreadId(body);
  if (threadId) {
    return contextForThreadRoute(
      threadContextStore.getContextForThreadId(threadId),
      instanceQuery,
    );
  }
  return instanceQuery === null
    ? undefined
    : threadContextStore.getContextForSessionInstanceId(instanceQuery);
}

function contextForToolCallRoute(
  message: unknown,
  threadContextStore: ReturnType<typeof createCodexMcpThreadContextStore>,
  instanceQuery: string | null,
): LiziMcpSessionContext | undefined {
  const threadId = extractCodexThreadIdFromMessage(message);
  if (threadId) {
    return contextForThreadRoute(
      threadContextStore.getContextForThreadId(threadId),
      instanceQuery,
    );
  }
  return instanceQuery === null
    ? undefined
    : threadContextStore.getContextForSessionInstanceId(instanceQuery);
}

function hasToolCall(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some(isToolCallMessage);
}

function withoutSessionInstanceId(
  context: LiziMcpSessionContext,
): LiziMcpSessionContext {
  if (!context.sessionInstanceId) return context;
  const { sessionInstanceId: _sessionInstanceId, ...legacyContext } = context;
  void _sessionInstanceId;
  return legacyContext;
}

function writeBlockedToolCallResponse(
  res: http.ServerResponse,
  body: unknown,
  pluginId: string,
  { reason, context }: BlockedToolCall,
): void {
  const disabledGuidance =
    pluginId === 'browser' && context?.agentKind === 'codex' && !context.remoteHostId
      ? 'Enable Browser in Settings → Tools → Built-in Tools → Agent session defaults. Wait for local Codex to finish any active turns, then retry in this task. If a project override disables Browser, enable Browser in Settings → Automation for that project and restart the agent session.'
      : 'Enable it in Settings and start a new session to apply the change.';
  const message = reason === 'disabled'
    ? `Built-in tool "${pluginId}" is disabled for this session. ${disabledGuidance}`
    : reason === 'ambiguous_thread_context'
      ? `Built-in tool "${pluginId}" received calls from more than one session in a single batch and cannot tell them apart. Retry the calls one session at a time.`
      : `Built-in tool "${pluginId}" could not bind this call to a verified Cindy session. This is a session-routing problem, not a plugin setup problem. Start a new task and try again.`;
  const disabledResult = (id: unknown) => ({
    jsonrpc: '2.0',
    id: id ?? null,
    result: {
      content: [{
        type: 'text',
        text: message,
      }],
      isError: true,
    },
  });
  const payload = Array.isArray(body)
    ? body
      .filter((message) => message !== null && typeof message === 'object' && 'id' in message)
      .map((message) => disabledResult((message as { id?: unknown }).id))
    : disabledResult((body as { id?: unknown }).id);
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(payload));
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<unknown> {
  const rawLength = req.headers['content-length'];
  const declaredLength = typeof rawLength === 'string' ? Number(rawLength) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    req.pause();
    throw new Error('BODY_TOO_LARGE');
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    received += buf.length;
    if (received > maxBytes) {
      chunks.length = 0;
      req.pause();
      throw new Error('BODY_TOO_LARGE');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return undefined;
  return JSON.parse(text);
}

async function readRetiredRequestPhase(req: http.IncomingMessage): Promise<RetiredRequestPhase | null> {
  if (req.method === 'DELETE') return null;
  if (req.method === 'GET') return 'event_stream';
  if (req.method !== 'POST') return 'other';
  if (!req.headers['mcp-session-id']) return 'initialize';
  const length = Number(req.headers['content-length']);
  if (!(length > 0 && length <= RETIRED_REQUEST_BODY_MAX_BYTES)) return 'unknown';
  try {
    const body = await readJsonBody(req, RETIRED_REQUEST_BODY_MAX_BYTES);
    if (hasToolCall(body)) return 'tool_call';
    return (body as { method?: unknown } | null)?.method === 'notifications/initialized' ? 'initialized' : 'other';
  } catch {
    return 'unknown';
  }
}

function extractCodexThreadId(body: unknown): string | undefined {
  const messages = Array.isArray(body) ? body : [body];
  let fromToolCall: string | undefined;
  let fromSibling: string | undefined;
  let siblingsDisagree = false;
  for (const message of messages) {
    const threadId = extractCodexThreadIdFromMessage(message);
    if (isToolCallMessage(message)) {
      if (!threadId) return undefined;
      if (fromToolCall && fromToolCall !== threadId) return undefined;
      fromToolCall = threadId;
      continue;
    }
    if (!threadId) continue;
    if (fromSibling && fromSibling !== threadId) siblingsDisagree = true;
    fromSibling = threadId;
  }
  if (fromToolCall) return fromToolCall;
  return siblingsDisagree ? undefined : fromSibling;
}

function isToolCallMessage(message: unknown): boolean {
  return (
    message !== null &&
    typeof message === 'object' &&
    (message as { method?: unknown }).method === 'tools/call'
  );
}

function extractCodexThreadIdFromMessage(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const params = (message as { params?: unknown }).params;
  if (!params || typeof params !== 'object') return undefined;
  const meta = (params as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== 'object') return undefined;
  const threadId = (meta as { threadId?: unknown }).threadId;
  return typeof threadId === 'string' && threadId.trim() ? threadId : undefined;
}

function ownerLogId(ownerKey: string): string {
  const [kind, id] = ownerKey.split(':', 2);
  return `${kind}:${prefixId(id)}`;
}

function prefixId(value: string | undefined): string | null {
  return value ? value.slice(0, 8) : null;
}
return { selectRemoteInjectableServerNames, computeRemoteMcpFingerprint, withMcpRouteIdentity, countLiveBridgeMcpSessions, startCodexHttpBridge };
}
