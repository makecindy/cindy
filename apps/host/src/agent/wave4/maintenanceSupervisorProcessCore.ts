import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { readDesktopProcessIdentity } from '../../../../desktop/src/main/desktopProcessIdentity.js';
import { ensureBackgroundHost, existingHost } from '../../background.mjs';
import { pinMaintenanceControl, readHostEndpoint, readHostProcessStatus, requestHostStop } from '../../control.mjs';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceGeneration,
  type MaintenanceMachine,
} from '../../maintenance-exit-proof.js';
import { createMaintenanceSpawn, type BoundReceipt } from '../../maintenance-launch.js';
import { hasLaunchClaimExited } from '../../maintenance-launch-claim.js';
import {
  proveColdStartExit,
  registerObservedReceipt,
  watchObservedExit,
  type prepareTreeObservation,
} from '../../maintenance-observer.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import {
  HOST_MAINTENANCE_INSTANCE_ID_ENV,
  HOST_MAINTENANCE_OBSERVER_ID_ENV,
  HOST_MAINTENANCE_SUPERVISOR_TOKEN_ENV,
  HOST_MAINTENANCE_SUPERVISOR_URL_ENV,
  type HostMaintenanceBootstrapPayload,
  matchesMaintenanceProfileIdentity,
  readMaintenanceProfileIdentities,
} from './hostMaintenanceBootstrapCore.js';
import {
  createMaintenanceLeftoverLookup,
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  MANAGED_MAINTENANCE_TOKEN_PREFIX,
  resolveBoundReceiptKind,
  resolveMaintenanceReceiptKind,
  type MaintenanceReceiptKind,
  type ReceiptDiskState,
} from './maintenanceReceiptKindsCore.js';
import {
  resolvePlatformMaintenanceTreeObserver,
  type MaintenanceTreeObserverBackend,
  type ObservedSpawnedChild,
} from './maintenanceTreeObserverCore.js';
import {
  createRebootRecoveryEvidence,
  maintenanceMachineFromOsBoot,
  readOsBootIdentity,
  readOsMachineIdentity,
} from './maintenanceBootIdentityCore.js';

export {
  HOST_MAINTENANCE_INSTANCE_ID_ENV,
  HOST_MAINTENANCE_OBSERVER_ID_ENV,
  HOST_MAINTENANCE_SUPERVISOR_TOKEN_ENV,
  HOST_MAINTENANCE_SUPERVISOR_URL_ENV,
  type HostMaintenanceBootstrapPayload,
};

type Observation = ReturnType<typeof prepareTreeObservation>;
type EvidenceStore = ReturnType<typeof createMaintenanceEvidenceStore>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGED_TOKEN_PREFIX = MANAGED_MAINTENANCE_TOKEN_PREFIX;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export type HostMaintenanceRestartOutcome =
  | { readonly ok: true; readonly instanceId: string; readonly pid: number; readonly baseUrl: string }
  | { readonly ok: false; readonly error: string };

export type InitialSupervisedSpawnResult =
  | {
      readonly kind: 'spawned';
      readonly child: ChildProcess;
      readonly host: MaintenanceTarget['host'];
      readonly observerId: string;
      readonly generation: number;
    }
  | {
      readonly kind: 'already-running';
      readonly ready: { readonly pid: number; readonly instanceId: string };
    }
  | {
      readonly kind: 'already-starting';
      readonly expected: { readonly pid: number; readonly instanceId: string; readonly startedAtMs: number };
    };

export interface HostMaintenanceSupervisorOptions {
  readonly profileDir: string;
  readonly ownerId?: string;
  readonly resolveInitialOwnerId?: () => string | null;
  readonly verifyLiveHostOwner?: (host: MaintenanceTarget['host'], ownerId: string) => Promise<boolean>;
  readonly verifyLiveEndpoint?: (endpoint: {
    readonly pid: number;
    readonly instanceId: string;
    readonly baseUrl: string;
  }) => Promise<boolean>;
  readonly command?: string;
  readonly args: readonly string[] | ((generation: number) => readonly string[]);
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly childEnv?: (generation: number) => NodeJS.ProcessEnv | undefined;
  readonly evidenceDir?: string;
  readonly machine?: MaintenanceMachine;
  readonly windowPublicKeySpki?: string;
  readonly windowKeyRelay?: SupervisedWindowKeyRelay;
  readonly ownerGenerationForHost?: (host: MaintenanceTarget['host']) => number;
  readonly timeoutMs?: number;
  readonly exitTimeoutMs?: number;
  readonly maintenanceReadinessTimeoutMs?: number;
  readonly maintenanceExitTimeoutMs?: number;
  readonly preparedRestartTtlMs?: number;
  readonly allowDevCompilerFallback?: boolean;
  readonly treeObserver?:
    | MaintenanceTreeObserverBackend
    | null
    | ((generation: number) => MaintenanceTreeObserverBackend | null | undefined);
  readonly onEvent?: (event: { type: string; [key: string]: unknown }) => void;
  readonly receiptKinds?: readonly MaintenanceReceiptKind[];
}

export interface SupervisedWindowKeyRelay {
  keyFor(instanceId: string, activeInstanceId: string | null): string | null;
  revision(): number;
  waitForChange(revision: number, signal: AbortSignal): Promise<void>;
  hostVerified(input: { readonly previousInstanceId: string | null; readonly instanceId: string }): void;
  hostRestartFailed(): void;
}

const WINDOW_KEY_LONG_POLL_MS = 25_000;

interface RegisteredReceiptState {
  readonly target: MaintenanceTarget;
  readonly stamp: MaintenanceGeneration;
  readonly retirement: Promise<boolean>;
  readonly registrarToken: string;
  readonly kind: string;
}

interface SupervisedChildState {
  readonly generation: number;
  readonly token: string;
  readonly host: MaintenanceTarget['host'];
  readonly observerId: string;
  readonly observation: Observation;
  readonly child: ChildProcess;
  readonly observed: ObservedSpawnedChild;
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly registrarToken: string;
  readonly boundReceipts: BoundReceipt[];
  readonly boundRetirements: Promise<boolean>[];
  readonly registeredReceipts: Map<string, RegisteredReceiptState>;
  baseUrl?: string;
  retirementTail: Promise<void>;
}


async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  if (timeoutMs <= 0) return null;
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(timeoutMs, null, { signal: controller.signal }).catch(() => null),
    ]);
  } finally {
    controller.abort();
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

function isLoopback(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress ?? '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function verifyBearer(header: string | undefined, expected: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const actual = header.slice('Bearer '.length);
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function processStillAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function classifyReceiptOnDisk(
  kinds: readonly MaintenanceReceiptKind[],
  profileDir: string,
  pinnedOwnerId: string | undefined,
  item: BoundReceipt,
  registrarToken: string | undefined,
  registeredKind?: string,
): Promise<ReceiptDiskState> {
  if (
    !item.target.receipt.ownerId.trim() ||
    (pinnedOwnerId !== undefined && item.target.receipt.ownerId !== pinnedOwnerId) ||
    item.target.ownerGeneration !== item.stamp.ownerGeneration
  ) {
    return { state: 'unknown', reason: 'Bound receipt owner or generation mismatch' };
  }
  let profileMatches: boolean;
  try {
    profileMatches = matchesMaintenanceProfileIdentity(profileDir, item.target.receipt.profileIdentity);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', reason: `Profile identity unavailable: ${message}` };
  }
  if (!profileMatches) {
    return { state: 'unknown', reason: 'Bound receipt profile identity mismatch' };
  }
  const kind = resolveBoundReceiptKind(kinds, item.target.receipt.botId, registeredKind);
  if ('unknown' in kind) return { state: 'unknown', reason: kind.unknown };
  return kind.classifyOnDisk({ profileDir, target: item.target, registrarToken });
}

function isReceiptAbsentSync(
  kinds: readonly MaintenanceReceiptKind[],
  profileDir: string,
  ownerId: string,
  receiptId: string,
  botId: string,
): boolean {
  const kind = resolveMaintenanceReceiptKind(kinds, botId);
  return kind ? kind.isAbsentSync({ profileDir, ownerId, receiptId, botId }) : false;
}

export function createHostMaintenanceSupervisor(options: HostMaintenanceSupervisorOptions) {
  const profileDir = fs.realpathSync(options.profileDir);
  const pinnedOwnerId = options.ownerId?.trim() || undefined;
  const evidenceDir = path.resolve(options.evidenceDir ?? path.join(profileDir, 'maintenance-evidence'));
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const canonicalEvidenceDir = fs.realpathSync(evidenceDir);
  const machineId = `host-machine:${readOsMachineIdentity() ?? os.hostname()}:${profileDir}`;
  const osBootIdentity = options.machine ? null : readOsBootIdentity();
  const bootStartedAtMs = Math.floor(Date.now() - os.uptime() * 1000);
  const machine: MaintenanceMachine = options.machine
    ?? (osBootIdentity
      ? maintenanceMachineFromOsBoot(machineId, osBootIdentity, bootStartedAtMs)
      : { machineId, bootId: `boot:${bootStartedAtMs}:${randomUUID()}` });
  const proveLeftoverExit = proveColdStartExit(machine, createRebootRecoveryEvidence(machine));
  const command = options.command ?? process.execPath;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const exitTimeoutMs = options.exitTimeoutMs ?? timeoutMs;
  const maintenanceReadinessTimeoutMs = options.maintenanceReadinessTimeoutMs ?? timeoutMs;
  const maintenanceExitTimeoutMs = options.maintenanceExitTimeoutMs ?? exitTimeoutMs;
  const preparedRestartTtlMs = options.preparedRestartTtlMs ?? 20_000;
  const allowDevCompilerFallback = options.allowDevCompilerFallback !== false;
  const receiptKinds = options.receiptKinds ?? DEFAULT_MAINTENANCE_RECEIPT_KINDS;
  let defaultObserverCache: MaintenanceTreeObserverBackend | null | undefined;

  async function verifyRegisteredOwner(host: MaintenanceTarget['host'], claimedOwnerId: string): Promise<boolean> {
    if (!claimedOwnerId.trim()) return false;
    if (pinnedOwnerId !== undefined) return claimedOwnerId === pinnedOwnerId;
    if (options.verifyLiveHostOwner) {
      return options.verifyLiveHostOwner(host, claimedOwnerId);
    }
    try {
      const status = await readHostProcessStatus(profileDir);
      return Boolean(
        status.running === true &&
          'instanceId' in status &&
          status.instanceId === host.instanceId &&
          status.pid === host.pid &&
          'runtime' in status &&
          status.runtime?.state === 'ready' &&
          status.runtime?.owner === claimedOwnerId,
      );
    } catch {
      return false;
    }
  }

  function resolveObserverForGeneration(generation: number): MaintenanceTreeObserverBackend | null {
    if (typeof options.treeObserver === 'function') {
      const chosen = options.treeObserver(generation);
      if (chosen !== undefined) return chosen;
    } else if (options.treeObserver !== undefined) {
      return options.treeObserver;
    }
    if (!allowDevCompilerFallback) return null;
    if (defaultObserverCache === undefined) {
      defaultObserverCache = resolvePlatformMaintenanceTreeObserver({
        cacheDir: canonicalEvidenceDir,
        env: options.env,
      });
    }
    return defaultObserverCache;
  }

  const store: EvidenceStore = createMaintenanceEvidenceStore(
    canonicalEvidenceDir,
    async () => {
      const stat = await fs.promises.lstat(canonicalEvidenceDir, { bigint: true });
      if (!stat.isDirectory()) throw new Error('Maintenance evidence directory missing');
    },
  );

  let server: Server | null = null;
  let supervisorBaseUrl: string | null = null;
  let generationCounter = 0;
  let activeChild: SupervisedChildState | null = null;
  let activeEpoch = 0;
  let activeWaiters: Array<() => void> = [];
  const setActiveChild = (next: SupervisedChildState | null) => {
    if (activeChild === next) return;
    activeChild = next;
    activeEpoch += 1;
    const pending = activeWaiters;
    activeWaiters = [];
    for (const wake of pending) wake();
  };
  let retiredPendingHandover: SupervisedChildState | null = null;
  const childrenByInstance = new Map<string, SupervisedChildState>();
  const registrarTokensByReceipt = new Map<string, string>();
  type PreparedRestart = {
    receiptId: string;
    ticket: string;
    instanceId: string;
    settled: PromiseWithResolvers<HostMaintenanceRestartOutcome | null>;
  };
  let preparedRestart: PreparedRestart | null = null;
  const releasePreparedRestart = (entry: PreparedRestart | null) => {
    if (!entry || preparedRestart !== entry) return false;
    preparedRestart = null;
    entry.settled.resolve(null);
    return true;
  };
  let prepareInFlight = false;
  let restartInFlight: Promise<HostMaintenanceRestartOutcome> | null = null;
  let lastRestart: HostMaintenanceRestartOutcome | null = null;
  let disposed = false;

  async function verifyEndpointRevoked(target: MaintenanceTarget): Promise<boolean> {
    const deadline = Date.now() + Math.min(timeoutMs, 15_000);
    const child = childrenByInstance.get(target.host.instanceId);
    const baseUrl = child?.baseUrl;
    while (Date.now() < deadline) {
      let endpoint: ReturnType<typeof readHostEndpoint> = null;
      try {
        endpoint = readHostEndpoint(profileDir);
      } catch {
        endpoint = null;
      }
      const reapedRoot = !!child && child.host.pid === target.host.pid
        && (child.child.exitCode !== null || child.child.signalCode !== null);
      const endpointCleared = !endpoint || endpoint.instanceId !== target.host.instanceId
        || (reapedRoot && endpoint.pid === target.host.pid);
      let portClosed = true;
      if (baseUrl) {
        try {
          const response = await fetch(`${baseUrl}/health`, {
            redirect: 'error',
            signal: AbortSignal.timeout(400),
          });
          if (response.ok) {
            const payload = (await response.json().catch(() => null)) as { instanceId?: string } | null;
            if (!payload || payload.instanceId === target.host.instanceId) {
              portClosed = false;
            }
          }
        } catch {
          portClosed = true;
        }
      }
      if (endpointCleared && portClosed) return true;
      await delay(25);
    }
    return false;
  }

  function resolveAuthorizedChild(req: IncomingMessage): SupervisedChildState | null {
    if (!isLoopback(req) || req.headers.origin !== undefined) return null;
    const instanceHeader = req.headers['x-cindy-host-instance'];
    if (typeof instanceHeader !== 'string' || !UUID_RE.test(instanceHeader)) return null;
    const candidate = childrenByInstance.get(instanceHeader);
    if (!candidate) return null;
    if (!verifyBearer(req.headers.authorization, candidate.token)) return null;
    return candidate;
  }

  async function ensureServer(): Promise<string> {
    if (supervisorBaseUrl && server) return supervisorBaseUrl;
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const child = resolveAuthorizedChild(req);
        if (!child) {
          sendJson(res, 403, { error: 'supervisor_unauthorized' });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/supervisor/bootstrap') {
          const boundRegistrarTokens: Record<string, string> = {};
          for (const bound of child.boundReceipts) {
            const boundToken = registrarTokensByReceipt.get(bound.target.receipt.receiptId);
            if (boundToken) {
              boundRegistrarTokens[bound.target.receipt.receiptId] = boundToken;
            }
          }
          const payload: HostMaintenanceBootstrapPayload = {
            instanceId: child.host.instanceId,
            observerId: child.observerId,
            evidenceDir: canonicalEvidenceDir,
            machine,
            registrarToken: child.registrarToken,
            boundReceipts: child.boundReceipts,
            boundRegistrarTokens,
            ...(options.windowKeyRelay
              ? { windowKeyRelay: true as const }
              : options.windowPublicKeySpki
                ? { windowPublicKeySpki: options.windowPublicKeySpki }
                : {}),
          };
          sendJson(res, 200, payload);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/supervisor/window-key' && options.windowKeyRelay) {
          const relay = options.windowKeyRelay;
          const snapshot = () => `${relay.revision()}.${activeEpoch}`;
          if (url.searchParams.get('revision') === snapshot()) {
            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), WINDOW_KEY_LONG_POLL_MS);
            const closed = () => abort.abort();
            res.once('close', closed);
            const activeChanged = new Promise<void>((resolve) => {
              activeWaiters.push(resolve);
              abort.signal.addEventListener('abort', () => {
                activeWaiters = activeWaiters.filter((entry) => entry !== resolve);
                resolve();
              }, { once: true });
            });
            await Promise.race([relay.waitForChange(relay.revision(), abort.signal), activeChanged]);
            clearTimeout(timer);
            res.off('close', closed);
            abort.abort();
            if (res.destroyed) return;
          }
          const live = activeChild === child && child.observation.live;
          sendJson(res, 200, {
            revision: snapshot(),
            spki: live ? relay.keyFor(child.host.instanceId, activeChild?.host.instanceId ?? null) : null,
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/supervisor/register-receipt') {
          if (activeChild !== child || !child.observation.live) {
            sendJson(res, 409, { error: 'host_not_active' });
            return;
          }
          const body = await readJsonBody(req);
          const receiptId = body.receiptId;
          const botId = body.botId;
          const ownerId = body.ownerId;
          const ownerGeneration = body.ownerGeneration;
          const profileIdentity = body.profileIdentity;
          const registrarToken = body.registrarToken;
          if (
            typeof receiptId !== 'string' ||
            !UUID_RE.test(receiptId) ||
            typeof botId !== 'string' ||
            !botId.trim() ||
            typeof ownerId !== 'string' ||
            !ownerId.trim() ||
            typeof ownerGeneration !== 'number' ||
            !Number.isSafeInteger(ownerGeneration) ||
            ownerGeneration < 0 ||
            typeof profileIdentity !== 'string' ||
            !profileIdentity.trim() ||
            typeof registrarToken !== 'string' ||
            !registrarToken.trim()
          ) {
            sendJson(res, 400, { error: 'invalid_receipt' });
            return;
          }
          const receiptKind = resolveMaintenanceReceiptKind(receiptKinds, botId);
          if (!receiptKind) {
            sendJson(res, 400, { error: 'unsupported_receipt_kind' });
            return;
          }
          if (!(await verifyRegisteredOwner(child.host, ownerId))) {
            sendJson(res, 409, { error: 'owner_unverified' });
            return;
          }
          const target: MaintenanceTarget = {
            host: child.host,
            ownerGeneration,
            receipt: {
              profileIdentity,
              ownerId,
              botId,
              receiptId,
              registrar: child.host,
            },
          };
          const priorTail = child.retirementTail;
          const stamp = await registerObservedReceipt(
            store,
            child.observation,
            target,
            machine,
            registrarToken,
          );
          const retirement = watchObservedExit(
            store,
            target,
            machine,
            stamp,
            child.observation,
            async (watchedTarget) => {
              await priorTail;
              return verifyEndpointRevoked(watchedTarget);
            },
          );
          child.retirementTail = retirement.then(() => undefined, () => undefined);
          registrarTokensByReceipt.set(receiptId, registrarToken);
          child.registeredReceipts.set(receiptId, {
            target,
            stamp,
            retirement,
            registrarToken,
            kind: receiptKind.kind,
          });
          options.onEvent?.({ type: 'receipt-registered', receiptId, botId, instanceId: child.host.instanceId });
          sendJson(res, 200, { ok: true, target, stamp });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/supervisor/discard-receipt') {
          const body = await readJsonBody(req);
          const receiptId = body.receiptId;
          if (typeof receiptId !== 'string' || !UUID_RE.test(receiptId)) {
            sendJson(res, 400, { error: 'invalid_receipt' });
            return;
          }
          const entry = child.registeredReceipts.get(receiptId);
          if (!entry) {
            sendJson(res, 200, { discarded: false });
            return;
          }
          const discarded = await store.discardUnpublished(entry.stamp, (id, botId) =>
            isReceiptAbsentSync(receiptKinds, profileDir, entry.target.receipt.ownerId, id, botId),
          );
          if (discarded) {
            child.registeredReceipts.delete(receiptId);
            registrarTokensByReceipt.delete(receiptId);
            if (preparedRestart?.receiptId === receiptId) releasePreparedRestart(preparedRestart);
          }
          options.onEvent?.({ type: 'receipt-discarded', receiptId, discarded });
          sendJson(res, 200, { discarded });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/supervisor/prepare-restart') {
          const body = await readJsonBody(req);
          if (activeChild !== child || restartInFlight || preparedRestart || prepareInFlight) {
            sendJson(res, 409, { error: 'restart_in_flight' });
            return;
          }
          const receiptId = body.receiptId;
          if (typeof receiptId !== 'string' || !child.registeredReceipts.has(receiptId)) {
            sendJson(res, 409, { error: 'unknown_receipt' });
            return;
          }
          if (!child.observation.live) {
            sendJson(res, 409, { error: 'observation_lost' });
            return;
          }
          prepareInFlight = true;
          options.onEvent?.({ type: 'restart-preparing', receiptId, instanceId: child.host.instanceId });
          let replyFinished = res.writableFinished === true;
          let closedEarly = res.destroyed && !replyFinished;
          const onFinish = () => {
            replyFinished = true;
            res.off('close', onClose);
          };
          const onClose = () => {
            if (!replyFinished && res.writableFinished !== true) {
              closedEarly = true;
            }
          };
          res.once('finish', onFinish);
          res.once('close', onClose);
          try {
            const control = pinMaintenanceControl(profileDir, child.host.instanceId);
            const reply = (await control({ action: 'prepare', receiptId })) as { ticket?: string };
            if (!reply || typeof reply.ticket !== 'string' || !reply.ticket) {
              sendJson(res, 409, { error: 'prepare_refused' });
              return;
            }
            if (closedEarly || res.destroyed || activeChild !== child || restartInFlight || disposed) {
              await control({ action: 'cancel', receiptId, ticket: reply.ticket }).catch(() => undefined);
              return;
            }
            const entry: PreparedRestart = {
              receiptId,
              ticket: reply.ticket,
              instanceId: child.host.instanceId,
              settled: Promise.withResolvers<HostMaintenanceRestartOutcome | null>(),
            };
            preparedRestart = entry;
            void child.exitPromise.then(() => releasePreparedRestart(entry));
            const expiry = setTimeout(() => {
              if (preparedRestart !== entry) return;
              preparedRestart = null;
              void control({ action: 'cancel', receiptId: entry.receiptId, ticket: entry.ticket })
                .catch(() => undefined)
                .finally(() => {
                  entry.settled.resolve(null);
                  options.onEvent?.({ type: 'restart-prepare-expired', receiptId: entry.receiptId });
                });
            }, preparedRestartTtlMs);
            expiry.unref?.();
            void entry.settled.promise.then(() => clearTimeout(expiry));
            options.onEvent?.({ type: 'restart-prepared', receiptId, instanceId: child.host.instanceId });
            sendJson(res, 200, { ok: true, ticket: reply.ticket });
          } catch (error) {
            if (!res.destroyed && !res.headersSent) {
              sendJson(res, 409, { error: error instanceof Error ? error.message : 'prepare_failed' });
            }
          } finally {
            res.off('finish', onFinish);
            res.off('close', onClose);
            prepareInFlight = false;
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/supervisor/cancel-restart') {
          const body = await readJsonBody(req);
          const receiptId = body.receiptId;
          const ticket = body.ticket;
          if (
            !preparedRestart ||
            preparedRestart.instanceId !== child.host.instanceId ||
            preparedRestart.receiptId !== receiptId ||
            preparedRestart.ticket !== ticket
          ) {
            sendJson(res, 200, { ok: false });
            return;
          }
          const current = preparedRestart;
          releasePreparedRestart(current);
          try {
            const control = pinMaintenanceControl(profileDir, child.host.instanceId);
            await control({ action: 'cancel', receiptId: current.receiptId, ticket: current.ticket });
          } catch {
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/supervisor/commit-restart') {
          const body = await readJsonBody(req);
          const receiptId = body.receiptId;
          const ticket = body.ticket;
          if (
            activeChild !== child ||
            restartInFlight ||
            !preparedRestart ||
            preparedRestart.instanceId !== child.host.instanceId ||
            preparedRestart.receiptId !== receiptId ||
            preparedRestart.ticket !== ticket
          ) {
            sendJson(res, 409, { error: 'restart_not_prepared' });
            return;
          }
          const committed = preparedRestart;
          preparedRestart = null;
          if (!child.observation.live) {
            try {
              const control = pinMaintenanceControl(profileDir, child.host.instanceId);
              await control({ action: 'cancel', receiptId: committed.receiptId, ticket: committed.ticket });
            } catch {
            }
            const refused = { ok: false as const, error: 'Continuous process-tree observation lost before commit' };
            lastRestart = refused;
            committed.settled.resolve(refused);
            options.onEvent?.({ type: 'restart-refused', receiptId, reason: 'observation_lost' });
            sendJson(res, 409, { error: 'observation_lost' });
            return;
          }
          const flight = executeControlledRestart(child, committed.receiptId, committed.ticket);
          restartInFlight = flight;
          void flight.then(
            (outcome) => committed.settled.resolve(outcome),
            (error) =>
              committed.settled.resolve({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
          );
          void flight.finally(() => {
            if (restartInFlight === flight) restartInFlight = null;
          });
          sendJson(res, 202, { accepted: true });
          return;
        }
        sendJson(res, 404, { error: 'not_found' });
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : 'supervisor_error' });
      }
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => {
        server!.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Supervisor listen address unavailable');
    supervisorBaseUrl = `http://127.0.0.1:${addr.port}`;
    return supervisorBaseUrl;
  }

  function resolveLaunchOwnerId(prior: readonly BoundReceipt[]): string {
    if (prior.length > 0) {
      const owners = new Set(prior.map((item) => item.target.receipt.ownerId));
      if (owners.size !== 1) {
        throw new Error('Mixed maintenance receipt owners in single handover');
      }
      const ownerId = prior[0]!.target.receipt.ownerId.trim();
      if (!ownerId) throw new Error('Maintenance receipt owner is empty');
      return ownerId;
    }
    const resolved = pinnedOwnerId ?? options.resolveInitialOwnerId?.()?.trim() ?? '';
    if (!resolved) {
      throw new Error('Trusted profile owner is unavailable; refusing maintenance supervision');
    }
    return resolved;
  }

  function resolveSuccessorOwnerGeneration(
    host: MaintenanceTarget['host'],
    prior: readonly BoundReceipt[],
  ): number {
    if (options.ownerGenerationForHost) {
      const provided = options.ownerGenerationForHost(host);
      if (!Number.isSafeInteger(provided) || provided < 0) {
        throw new Error('Invalid maintenance owner generation');
      }
      return provided;
    }
    if (prior.length > 0) {
      return Math.max(...prior.map((item) => item.target.ownerGeneration)) + 1;
    }
    return 0;
  }

  async function buildMaintenanceSpawnForNextGeneration(
    prior: readonly BoundReceipt[],
    spawnTimeoutMs: number,
    coldStart: boolean,
    retained: readonly MaintenanceGeneration[] = [],
  ): Promise<{
    nextGeneration: number;
    ownerRoot: string;
    resolvedArgs: readonly string[];
    maintenanceSpawn: ReturnType<typeof createMaintenanceSpawn>;
    getLaunchedSlot: () => SupervisedChildState | undefined;
  }> {
    const nextGeneration = generationCounter + 1;
    const observer = resolveObserverForGeneration(nextGeneration);
    if (!observer) {
      throw new Error('Continuous platform process-tree observer is unavailable; refusing maintenance handover');
    }
    const launchOwnerId = resolveLaunchOwnerId(prior);
    const launchOwnerRoot = ownerScopedPath(profileDir, launchOwnerId);
    const baseUrl = await ensureServer();
    fs.mkdirSync(path.join(launchOwnerRoot, 'workspace-migrations'), { recursive: true, mode: 0o700 });
    generationCounter = nextGeneration;
    let launchedSlot: SupervisedChildState | undefined;
    const maintenanceSpawn = createMaintenanceSpawn({
      store,
      ownerRoot: launchOwnerRoot,
      hasExited: (host) => hasLaunchClaimExited(host),
      machine,
      prior,
      ...(retained.length > 0 ? { retained } : {}),
      ...(coldStart && nextGeneration === 1 ? {
        coldStart: {
          prove: proveLeftoverExit,
          owner: () => {
            const identities = readMaintenanceProfileIdentities(profileDir);
            return {
              profileIdentity: identities.current,
              ...(identities.legacy ? { legacyProfileIdentity: identities.legacy } : {}),
              ownerId: launchOwnerId,
            };
          },
          hostExecutables: [command],
          lookupLeftover: createMaintenanceLeftoverLookup(receiptKinds, profileDir),
          retired(receipts) {
            options.onEvent?.({ type: 'leftover-receipts-retired', receipts });
          },
          recovered(receipts) {
            options.onEvent?.({ type: 'leftover-receipts-recovered', receipts });
          },
          held(receipts) {
            options.onEvent?.({ type: 'leftover-receipts-held', receipts });
          },
        },
      } : {}),
      async armAtCreatorGate(cmd, argv, spawnOptions, observation) {
        const expectedInstanceId = randomUUID();
        const childToken = randomBytes(32).toString('hex');
        const registrarToken = `host-registrar:${expectedInstanceId}`;
        const extraEnv = options.childEnv?.(nextGeneration);
        const childEnv: NodeJS.ProcessEnv = {
          ...(spawnOptions.env ?? {}),
          ...(extraEnv ?? {}),
          [HOST_MAINTENANCE_SUPERVISOR_URL_ENV]: baseUrl,
          [HOST_MAINTENANCE_SUPERVISOR_TOKEN_ENV]: childToken,
          [HOST_MAINTENANCE_OBSERVER_ID_ENV]: observation.observerId,
          [HOST_MAINTENANCE_INSTANCE_ID_ENV]: expectedInstanceId,
        };
        const childOptions: SpawnOptions = {
          ...spawnOptions,
          env: childEnv,
        };
        const exitResolvers = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
        const observed = await observer.spawnObserved({
          command: cmd,
          args: argv,
          spawnOptions: childOptions,
          observation,
          timeoutMs: spawnTimeoutMs,
          onRootExit(exit) {
            exitResolvers.resolve(exit);
          },
          onObservationLost(reason) {
            options.onEvent?.({
              type: 'observation-lost',
              generation: nextGeneration,
              instanceId: expectedInstanceId,
              reason,
            });
          },
        });
        const identity = await readDesktopProcessIdentity(observed.hostPid);
        if (!identity) {
          observed.child.disconnect();
          observed.dispose();
          throw new Error('Supervised Host process identity unavailable');
        }
        const host: MaintenanceTarget['host'] = {
          pid: observed.hostPid,
          startedAtMs: identity.startedAtMs,
          executablePath: identity.executablePath,
          instanceId: expectedInstanceId,
        };
        const slot: SupervisedChildState = {
          generation: nextGeneration,
          token: childToken,
          host,
          observerId: observation.observerId,
          observation,
          child: observed.child,
          observed,
          exitPromise: exitResolvers.promise,
          registrarToken,
          boundReceipts: [],
          boundRetirements: [],
          registeredReceipts: new Map(),
          retirementTail: Promise.resolve(),
        };
        launchedSlot = slot;
        childrenByInstance.set(expectedInstanceId, slot);
        return {
          child: observed.child,
          tree: {
            observerId: observation.observerId,
            rootMember: 0,
            host,
          },
        };
      },
      ownerGeneration: (host) => resolveSuccessorOwnerGeneration(host, prior),
      waitForEndpointRevocation: (target) => verifyEndpointRevoked(target),
      onObservedHost: (_host, observation) => {
        if (launchedSlot) {
          launchedSlot.observed.onBound(observation);
          setActiveChild(launchedSlot);
        }
      },
      onBound: (bound, _observation, retirement) => {
        if (launchedSlot) {
          launchedSlot.boundReceipts.push(bound);
          launchedSlot.boundRetirements.push(retirement);
        }
      },
    });
    const resolvedArgs = typeof options.args === 'function' ? options.args(nextGeneration) : options.args;
    return {
      nextGeneration,
      ownerRoot: launchOwnerRoot,
      resolvedArgs,
      maintenanceSpawn,
      getLaunchedSlot: () => launchedSlot,
    };
  }

  async function spawnInitialHostProcess(override?: {
    readonly timeoutMs?: number;
  }): Promise<InitialSupervisedSpawnResult> {
    if (disposed) throw new Error('Maintenance supervisor disposed');
    if (activeChild) throw new Error('Maintenance supervisor already has an active Host');
    const spawnTimeoutMs = override?.timeoutMs ?? timeoutMs;
    const prepared = await buildMaintenanceSpawnForNextGeneration([], spawnTimeoutMs, true);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const log = path.join(profileDir, 'host-background.log');
    const output = fs.openSync(log, 'a', 0o600);
    const childEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env), CINDY_HOST_DATA_DIR: profileDir };
    for (const key of [
      'CINDY_PERSONAL_MONITOR_DIR',
      'CINDY_PERSONAL_GENERATION',
      'CINDY_HOST_API',
      'CINDY_HOST_INSTANCE',
      'ELECTRON_RUN_AS_NODE',
      'NODE_CHANNEL_FD',
      'NODE_CHANNEL_SERIALIZATION_MODE',
    ]) {
      delete childEnv[key];
    }
    try {
      fs.fchmodSync(output, 0o600);
      const claim = await prepared.maintenanceSpawn(
        command,
        [...prepared.resolvedArgs],
        {
          cwd: options.cwd,
          env: childEnv,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', output, output],
        },
        {
          profile: profileDir,
          inspect: () => existingHost(profileDir),
          timeoutMs: spawnTimeoutMs,
        },
      );
      if (claim.ready) {
        return { kind: 'already-running', ready: claim.ready };
      }
      if (!claim.child && claim.expected) {
        return { kind: 'already-starting', expected: claim.expected };
      }
      claim.child?.unref();
    } finally {
      fs.closeSync(output);
    }
    const launchedSlot = prepared.getLaunchedSlot();
    if (!launchedSlot) {
      throw new Error('Supervised Host failed to bind at creator gate');
    }
    setActiveChild(launchedSlot);
    options.onEvent?.({
      type: 'host-spawned',
      generation: launchedSlot.generation,
      instanceId: launchedSlot.host.instanceId,
      pid: launchedSlot.host.pid,
    });
    return {
      kind: 'spawned',
      child: launchedSlot.child,
      host: launchedSlot.host,
      observerId: launchedSlot.observerId,
      generation: launchedSlot.generation,
    };
  }

  function confirmInitialHostReady(endpoint: {
    readonly pid: number;
    readonly instanceId: string;
    readonly baseUrl: string;
  }): void {
    if (
      !activeChild ||
      activeChild.host.pid !== endpoint.pid ||
      activeChild.host.instanceId !== endpoint.instanceId
    ) {
      throw new Error('Confirmed Host endpoint does not match active supervised generation');
    }
    activeChild.baseUrl = endpoint.baseUrl;
    options.onEvent?.({
      type: 'host-ready',
      generation: activeChild.generation,
      instanceId: activeChild.host.instanceId,
      pid: activeChild.host.pid,
      baseUrl: endpoint.baseUrl,
    });
  }

  async function launchHostWithPrior(
    prior: readonly BoundReceipt[],
    coldStart = false,
    readinessTimeoutMs = prior.length > 0 ? maintenanceReadinessTimeoutMs : timeoutMs,
    retained: readonly MaintenanceGeneration[] = [],
  ) {
    const prepared = await buildMaintenanceSpawnForNextGeneration(prior, readinessTimeoutMs, coldStart, retained);
    const ready = await ensureBackgroundHost(
      {
        profile: profileDir,
        command,
        args: [...prepared.resolvedArgs],
        cwd: options.cwd,
        env: { ...(options.env ?? process.env) },
        timeoutMs: readinessTimeoutMs,
      },
      { maintenanceSpawn: prepared.maintenanceSpawn },
    );
    const launchedSlot = prepared.getLaunchedSlot();
    if (!launchedSlot || ready.instanceId !== launchedSlot.host.instanceId) {
      throw new Error('Supervised Host readiness did not match spawned generation');
    }
    if (options.verifyLiveEndpoint) {
      const endpoint = readHostEndpoint(profileDir);
      const verified =
        endpoint !== null &&
        endpoint.pid === launchedSlot.host.pid &&
        endpoint.instanceId === launchedSlot.host.instanceId &&
        (await options.verifyLiveEndpoint(endpoint).catch(() => false));
      if (!verified) {
        throw new Error('Supervised Host failed live endpoint cutover verification');
      }
    }
    launchedSlot.baseUrl = ready.baseUrl;
    setActiveChild(launchedSlot);
    options.windowKeyRelay?.hostVerified({
      previousInstanceId: retiredPendingHandover?.host.instanceId ?? null,
      instanceId: launchedSlot.host.instanceId,
    });
    options.onEvent?.({
      type: 'host-ready',
      generation: launchedSlot.generation,
      instanceId: launchedSlot.host.instanceId,
      pid: launchedSlot.host.pid,
      baseUrl: ready.baseUrl,
    });
    return {
      instanceId: launchedSlot.host.instanceId,
      pid: launchedSlot.host.pid,
      baseUrl: ready.baseUrl,
      generation: launchedSlot.generation,
    };
  }

  async function collectPriorForNextGeneration(old: SupervisedChildState): Promise<{
    prior: BoundReceipt[];
    retained: MaintenanceGeneration[];
  }> {
    const allReceipts: BoundReceipt[] = [
      ...old.boundReceipts,
      ...[...old.registeredReceipts.values()].map(({ target, stamp }) => ({ target, stamp })),
    ];
    const registeredKinds = new Map(
      [...old.registeredReceipts.values()].map(({ stamp, kind }) => [stamp.receipt, kind] as const),
    );
    const dedup = new Map<string, BoundReceipt>();
    for (const item of allReceipts) {
      dedup.set(item.stamp.receipt, item);
    }
    const ledgerReceipts = await store.listObserverReceipts(old.observerId);
    for (const persisted of ledgerReceipts) {
      if (!dedup.has(persisted.stamp.receipt)) {
        throw new Error(`Untracked persisted maintenance receipt ${persisted.receiptId}`);
      }
    }

    const classifications: Array<{ item: BoundReceipt; verdict: ReceiptDiskState }> = [];
    for (const item of dedup.values()) {
      const token = registrarTokensByReceipt.get(item.target.receipt.receiptId);
      const verdict = await classifyReceiptOnDisk(
        receiptKinds,
        profileDir,
        pinnedOwnerId,
        item,
        token,
        registeredKinds.get(item.stamp.receipt),
      );
      if (verdict.state === 'unknown') {
        throw new Error(verdict.reason);
      }
      classifications.push({ item, verdict });
    }

    const stillPending: BoundReceipt[] = [];
    const retained: MaintenanceGeneration[] = [];
    for (const { item, verdict } of classifications) {
      if (verdict.state === 'pending') {
        stillPending.push(item);
        continue;
      }
      if (verdict.state === 'terminal') {
        if (verdict.backupRemaining) {
          stillPending.push(item);
          continue;
        }
        if (verdict.retainedForHold) {
          retained.push(item.stamp);
          registrarTokensByReceipt.delete(item.target.receipt.receiptId);
          continue;
        }
        const forgotten = await store.forgetTerminal(item.stamp, verdict.terminal, false);
        if (!forgotten) {
          throw new Error(`Terminal maintenance receipt ${item.target.receipt.receiptId} could not be forgotten`);
        }
        registrarTokensByReceipt.delete(item.target.receipt.receiptId);
      }
    }
    return { prior: stillPending, retained };
  }

  async function awaitOldExitAndSeal(old: SupervisedChildState, limitMs = maintenanceExitTimeoutMs): Promise<void> {
    const deadline = Date.now() + limitMs;
    const exitOrLoss = Promise.race([
      old.exitPromise.then(() => 'exited' as const),
      old.observation.completion.then((ok) => (ok ? 'sealed' as const : 'lost' as const)),
    ]);
    const step = await raceWithTimeout(exitOrLoss, Math.max(1, deadline - Date.now()));
    if (!step) {
      throw new Error('Old Host did not exit within maintenance timeout');
    }
    if (step === 'lost') {
      throw new Error('Old process tree observation lost; exit proof could not be sealed');
    }
    const retirements = [
      ...old.boundRetirements,
      ...[...old.registeredReceipts.values()].map((entry) => entry.retirement),
    ];
    if (retirements.length > 0) {
      const results = await raceWithTimeout(Promise.all(retirements), Math.max(1, deadline - Date.now()));
      if (!results) {
        throw new Error('Old process tree still active; exit proof could not be sealed');
      }
      if (results.some((ok) => !ok)) {
        throw new Error('Old process tree observation lost; exit proof could not be sealed');
      }
      return;
    }
    const treeComplete = await raceWithTimeout(old.observation.completion, Math.max(1, deadline - Date.now()));
    if (treeComplete !== true) {
      throw new Error('Old process tree still active or observation lost');
    }
  }

  async function executeControlledRestart(
    old: SupervisedChildState,
    receiptId: string,
    ticket: string,
  ): Promise<HostMaintenanceRestartOutcome> {
    try {
      const control = pinMaintenanceControl(profileDir, old.host.instanceId);
      await control({ action: 'commit', receiptId, ticket });
      await awaitOldExitAndSeal(old);
      if (activeChild === old) setActiveChild(null);
      retiredPendingHandover = old;
      const { prior, retained } = await collectPriorForNextGeneration(old);
      const next = await launchHostWithPrior(prior, false, undefined, retained);
      retiredPendingHandover = null;
      lastRestart = { ok: true, instanceId: next.instanceId, pid: next.pid, baseUrl: next.baseUrl };
      return lastRestart;
    } catch (error) {
      if (activeChild === old && (old.child.exitCode !== null || old.child.signalCode !== null)) {
        setActiveChild(null);
      }
      const message = error instanceof Error ? error.message : String(error);
      lastRestart = { ok: false, error: message };
      options.windowKeyRelay?.hostRestartFailed();
      options.onEvent?.({ type: 'restart-failed', error: message });
      return lastRestart;
    }
  }

  async function restartCurrentHost(): Promise<HostMaintenanceRestartOutcome> {
    if (disposed) throw new Error('Maintenance supervisor disposed');
    if (restartInFlight) throw new Error('Maintenance restart already in flight');
    if (prepareInFlight || preparedRestart) throw new Error('Maintenance restart already prepared');
    const old = activeChild;
    const resumable = !old ? retiredPendingHandover : null;
    if (!old && !resumable) throw new Error('No active supervised Host to restart');
    const flight = (async (): Promise<HostMaintenanceRestartOutcome> => {
      try {
        let source = resumable;
        if (old) {
          await requestHostStop(profileDir);
          await awaitOldExitAndSeal(old);
          if (activeChild === old) setActiveChild(null);
          retiredPendingHandover = old;
          source = old;
        }
        const { prior, retained } = await collectPriorForNextGeneration(source!);
        const next = await launchHostWithPrior(prior, false, undefined, retained);
        retiredPendingHandover = null;
        lastRestart = { ok: true, instanceId: next.instanceId, pid: next.pid, baseUrl: next.baseUrl };
        return lastRestart;
      } catch (error) {
        if (old && activeChild === old && (old.child.exitCode !== null || old.child.signalCode !== null)) {
          setActiveChild(null);
        }
        const message = error instanceof Error ? error.message : String(error);
        lastRestart = { ok: false, error: message };
        options.windowKeyRelay?.hostRestartFailed();
        options.onEvent?.({ type: 'restart-failed', error: message });
        return lastRestart;
      }
    })();
    restartInFlight = flight;
    try {
      return await flight;
    } finally {
      if (restartInFlight === flight) restartInFlight = null;
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    releasePreparedRestart(preparedRestart);
    if (restartInFlight) {
      await restartInFlight.catch(() => undefined);
    }
    const living = [...childrenByInstance.values()].filter(
      (slot) => slot.child.exitCode === null && slot.child.signalCode === null,
    );
    for (const slot of living) {
      if (!processStillAlive(slot.host.pid)) continue;
      try {
        await requestHostStop(profileDir);
      } catch {
        try {
          slot.child.kill('SIGTERM');
        } catch {
        }
      }
      const exited = await raceWithTimeout(
        Promise.race([slot.exitPromise, slot.observation.completion]),
        8_000,
      );
      if (!exited && processStillAlive(slot.host.pid)) {
        try {
          slot.child.kill('SIGKILL');
        } catch {
        }
        await raceWithTimeout(slot.exitPromise, 2_000);
      }
    }
    const retirements = [...childrenByInstance.values()].flatMap((slot) => [
      ...slot.boundRetirements,
      ...[...slot.registeredReceipts.values()].map((entry) => entry.retirement),
    ]);
    if (retirements.length > 0) {
      await raceWithTimeout(Promise.allSettled(retirements), Math.min(maintenanceExitTimeoutMs, 15_000));
    }
    for (const slot of childrenByInstance.values()) {
      slot.observed.dispose();
    }
    setActiveChild(null);
    retiredPendingHandover = null;
    if (server) {
      const closing = server;
      server = null;
      supervisorBaseUrl = null;
      await new Promise<void>((resolve) => {
        closing.close(() => resolve());
        closing.closeAllConnections?.();
      });
    }
  }

  async function waitForResidentShutdown(residentOptions?: {
    readonly lateReadinessPollMs?: number;
    readonly shutdownSealTimeoutMs?: number;
  }): Promise<void> {
    const pollMs = residentOptions?.lateReadinessPollMs ?? 150;
    const sealTimeoutMs = residentOptions?.shutdownSealTimeoutMs ?? Math.min(maintenanceExitTimeoutMs, 15_000);
    try {
      while (!disposed) {
        if (restartInFlight) {
          await restartInFlight;
          continue;
        }
        const current = activeChild;
        if (!current) break;
        if (!current.baseUrl) {
          let exited = false;
          void current.exitPromise.then(() => {
            exited = true;
          });
          while (!disposed && !exited && activeChild === current && !current.baseUrl && !restartInFlight) {
            let endpoint: ReturnType<typeof readHostEndpoint> = null;
            try {
              endpoint = readHostEndpoint(profileDir);
            } catch {
              endpoint = null;
            }
            if (
              endpoint &&
              endpoint.pid === current.host.pid &&
              endpoint.instanceId === current.host.instanceId
            ) {
              const verified = options.verifyLiveEndpoint
                ? await options.verifyLiveEndpoint(endpoint).catch(() => false)
                : await existingHost(profileDir)
                    .then((status) => Boolean(status && status.pid === current.host.pid && status.instanceId === current.host.instanceId))
                    .catch(() => false);
              if (verified && activeChild === current && !exited) {
                current.baseUrl = endpoint.baseUrl;
                options.onEvent?.({
                  type: 'host-late-ready',
                  generation: current.generation,
                  instanceId: current.host.instanceId,
                  pid: current.host.pid,
                  baseUrl: endpoint.baseUrl,
                });
                break;
              }
            }
            await raceWithTimeout(current.exitPromise, pollMs);
          }
          if (disposed) break;
          if (restartInFlight) continue;
          if (exited || activeChild !== current) {
            if (activeChild === current) setActiveChild(null);
            await raceWithTimeout(
              Promise.allSettled([current.retirementTail, current.observation.completion]),
              sealTimeoutMs,
            );
            break;
          }
          continue;
        }
        await current.exitPromise;
        if (disposed) break;
        if (restartInFlight) continue;
        if (activeChild === current) setActiveChild(null);
        await raceWithTimeout(
          Promise.allSettled([current.retirementTail, current.observation.completion]),
          sealTimeoutMs,
        );
        if (restartInFlight) continue;
        break;
      }
    } finally {
      options.onEvent?.({ type: 'supervisor-stopped' });
    }
  }

  return {
    evidenceDir: canonicalEvidenceDir,
    machine,
    store,
    startInitialHost: () => launchHostWithPrior([], true),
    spawnInitialHostProcess,
    confirmInitialHostReady,
    waitForResidentShutdown,
    restartCurrentHost,
    currentHost() {
      if (!activeChild || !activeChild.baseUrl) return null;
      return {
        instanceId: activeChild.host.instanceId,
        pid: activeChild.host.pid,
        baseUrl: activeChild.baseUrl,
        generation: activeChild.generation,
        observerId: activeChild.observerId,
        helperPid: activeChild.observed.helperPid,
      };
    },
    activeProcess() {
      if (!activeChild) return null;
      return {
        instanceId: activeChild.host.instanceId,
        pid: activeChild.host.pid,
        baseUrl: activeChild.baseUrl ?? null,
        generation: activeChild.generation,
        observerId: activeChild.observerId,
        helperPid: activeChild.observed.helperPid,
        alive: activeChild.child.exitCode === null && activeChild.child.signalCode === null && processStillAlive(activeChild.host.pid),
      };
    },
    isRestartInFlight: () => Boolean(restartInFlight || preparedRestart || prepareInFlight),
    async waitForRestart(): Promise<HostMaintenanceRestartOutcome | null> {
      if (restartInFlight) return restartInFlight;
      if (preparedRestart) return preparedRestart.settled.promise;
      return lastRestart;
    },
    lastRestartOutcome: () => lastRestart,
    dispose,
  };
}

export type HostMaintenanceSupervisor = ReturnType<typeof createHostMaintenanceSupervisor>;
