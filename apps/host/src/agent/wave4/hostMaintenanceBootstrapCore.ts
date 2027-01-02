import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { readDesktopProcessIdentity } from '../../../../desktop/src/main/desktopProcessIdentity.js';
import type { OpenOwnerDatabaseOptions } from '../../../../desktop/src/main/localDb/startupCore.js';
import { restartStableIdentity } from '../../../../desktop/src/main/restartStableIdentityCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  WorkspaceMaintenanceCheck,
  WorkspaceMaintenanceStartupCheck,
} from '../../../../desktop/src/main/workspace-migration/service.js';
import {
  createFixedMaintenanceControl,
  type MaintenanceControlView,
} from '../../maintenance-control.js';
import type { MaintenanceDrain } from '../../maintenance-drain.js';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceGeneration,
  type MaintenanceMachine,
} from '../../maintenance-exit-proof.js';
import { createMaintenanceWriterCheck, type BoundReceipt } from '../../maintenance-launch.js';
import type { DbMaintenanceStartupHandover } from './dbMaintenanceStartupCore.js';
import { waitForMaintenanceRelease } from '../../maintenance-release.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import {
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  DB_SLIMMING_MAINTENANCE_BOT_ID,
  dbSlimmingMaintenanceReceiptKind,
  resolveMaintenanceReceiptKind,
  workspaceMaintenanceReceiptKind,
  type MaintenanceReceiptKind,
} from './maintenanceReceiptKindsCore.js';

export const HOST_MAINTENANCE_SUPERVISOR_URL_ENV = 'CINDY_HOST_MAINTENANCE_SUPERVISOR_URL';
export const HOST_MAINTENANCE_SUPERVISOR_TOKEN_ENV = 'CINDY_HOST_MAINTENANCE_SUPERVISOR_TOKEN';
export const HOST_MAINTENANCE_OBSERVER_ID_ENV = 'CINDY_HOST_MAINTENANCE_OBSERVER_ID';
export const HOST_MAINTENANCE_INSTANCE_ID_ENV = 'CINDY_HOST_MAINTENANCE_INSTANCE_ID';

export interface HostMaintenanceBootstrapPayload {
  readonly instanceId: string;
  readonly observerId: string;
  readonly evidenceDir: string;
  readonly machine: MaintenanceMachine;
  readonly registrarToken: string;
  readonly boundReceipts: readonly BoundReceipt[];
  readonly boundRegistrarTokens: Readonly<Record<string, string>>;
  readonly windowPublicKeySpki?: string;
  readonly windowKeyRelay?: true;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PreparedDrain = ReturnType<MaintenanceDrain['prepare']>;

function failClosed(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function parseWindowPublicKey(spki: unknown): KeyObject | undefined {
  if (typeof spki !== 'string' || !/^[a-zA-Z0-9_-]{59}$/.test(spki)) return undefined;
  try {
    const key = createPublicKey({ key: Buffer.from(spki, 'base64url'), type: 'spki', format: 'der' });
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      key.export({ type: 'spki', format: 'der' }).toString('base64url') !== spki
    ) {
      return undefined;
    }
    return key;
  } catch {
    return undefined;
  }
}

export interface SupervisedWindowKeyFeed {
  current(): KeyObject | undefined;
  onChange(listener: () => void): () => void;
  close(): void;
}

const WINDOW_KEY_FEED_TIMEOUT_MS = 40_000;
const WINDOW_KEY_FEED_RETRY_MS = 1_000;
const WINDOW_KEY_FEED_MAX_RETRY_MS = 30_000;

export function createSupervisedWindowKeyFeed(
  fetchKey: (revision: string | null, signal: AbortSignal) => Promise<{ readonly revision?: unknown; readonly spki?: unknown }>,
  retryMs = WINDOW_KEY_FEED_RETRY_MS,
): SupervisedWindowKeyFeed {
  let held: { readonly spki: string; readonly key: KeyObject } | undefined;
  const stop = new AbortController();
  const listeners = new Set<() => void>();
  const hold = (next: { readonly spki: string; readonly key: KeyObject } | undefined) => {
    if (held?.key === next?.key) return;
    held = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {}
    }
  };
  void (async () => {
    let revision: string | null = null;
    let backoffMs = retryMs;
    while (!stop.signal.aborted) {
      try {
        const reply = await fetchKey(
          revision,
          AbortSignal.any([stop.signal, AbortSignal.timeout(WINDOW_KEY_FEED_TIMEOUT_MS)]),
        );
        if (typeof reply.revision !== 'string') throw new Error('Invalid window key revision');
        revision = reply.revision;
        const key = typeof reply.spki === 'string' ? (held?.spki === reply.spki ? held.key : parseWindowPublicKey(reply.spki)) : undefined;
        hold(key ? { spki: reply.spki as string, key } : undefined);
        backoffMs = retryMs;
      } catch {
        hold(undefined);
        revision = null;
        if (stop.signal.aborted) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, backoffMs);
          function done() {
            clearTimeout(timer);
            stop.signal.removeEventListener('abort', done);
            resolve();
          }
          stop.signal.addEventListener('abort', done, { once: true });
        });
        backoffMs = Math.min(backoffMs * 2, Math.max(retryMs, WINDOW_KEY_FEED_MAX_RETRY_MS));
      }
    }
    hold(undefined);
  })();
  return {
    current: () => (stop.signal.aborted ? undefined : held?.key),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => {
      stop.abort();
      hold(undefined);
    },
  };
}

function assertLoopbackSupervisorUrl(raw: string): string {
  const url = new URL(raw);
  if (
    url.protocol !== 'http:' ||
    (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') ||
    url.username ||
    url.password ||
    !url.port ||
    url.origin !== raw
  ) {
    throw new Error('Invalid Host maintenance supervisor endpoint');
  }
  return url.origin;
}

export interface SupervisedHostMaintenanceSession {
  readonly instanceId: string;
  readonly observerId: string;
  readonly evidenceDir: string;
  readonly machine: MaintenanceMachine;
  readonly registrarToken: string;
  readonly boundReceipts: readonly BoundReceipt[];
  readonly boundRegistrarTokens: Readonly<Record<string, string>>;
  readonly windowPublicKey?: KeyObject;
  readonly windowKeyFeed?: SupervisedWindowKeyFeed;
  readonly store: ReturnType<typeof createMaintenanceEvidenceStore>;
  registerReceipt(input: {
    receiptId: string;
    botId: string;
    ownerId: string;
    ownerGeneration: number;
    profileIdentity: string;
    registrarToken: string;
  }): Promise<{ target: MaintenanceTarget; stamp: MaintenanceGeneration }>;
  discardReceipt(receiptId: string): Promise<boolean>;
  prepareRestart(receiptId: string): Promise<{ ticket: string }>;
  cancelRestart(receiptId: string, ticket: string): Promise<void>;
  commitRestart(receiptId: string, ticket: string): Promise<void>;
}

export async function bootSupervisedHostMaintenance(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SupervisedHostMaintenanceSession | null> {
  const rawUrl = env[HOST_MAINTENANCE_SUPERVISOR_URL_ENV];
  const rawToken = env[HOST_MAINTENANCE_SUPERVISOR_TOKEN_ENV];
  const rawObserver = env[HOST_MAINTENANCE_OBSERVER_ID_ENV];
  const rawInstance = env[HOST_MAINTENANCE_INSTANCE_ID_ENV];
  delete env[HOST_MAINTENANCE_SUPERVISOR_URL_ENV];
  delete env[HOST_MAINTENANCE_SUPERVISOR_TOKEN_ENV];
  delete env[HOST_MAINTENANCE_OBSERVER_ID_ENV];
  delete env[HOST_MAINTENANCE_INSTANCE_ID_ENV];
  if (!rawUrl && !rawToken && !rawObserver && !rawInstance) {
    return null;
  }
  if (
    !rawUrl ||
    !rawToken ||
    !rawObserver ||
    !rawInstance ||
    !UUID_RE.test(rawObserver) ||
    !UUID_RE.test(rawInstance)
  ) {
    throw new Error('Incomplete Host maintenance supervisor bootstrap environment');
  }
  const baseUrl = assertLoopbackSupervisorUrl(rawUrl);
  await waitForMaintenanceRelease(rawObserver);

  const post = async <T>(pathname: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${rawToken}`,
        'x-cindy-host-instance': rawInstance,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || !parsed) {
      const reason = typeof parsed?.error === 'string' ? parsed.error : `status ${response.status}`;
      throwIpcError('PRECONDITION_FAILED', `Host maintenance supervisor rejected ${pathname}: ${reason}`);
    }
    return parsed as T;
  };

  const payload = await post<HostMaintenanceBootstrapPayload>('/supervisor/bootstrap');
  if (
    payload.instanceId !== rawInstance ||
    payload.observerId !== rawObserver ||
    typeof payload.evidenceDir !== 'string' ||
    !path.isAbsolute(payload.evidenceDir) ||
    typeof payload.registrarToken !== 'string' ||
    !payload.registrarToken.trim() ||
    !Array.isArray(payload.boundReceipts)
  ) {
    throw new Error('Invalid Host maintenance supervisor bootstrap payload');
  }
  const boundRegistrarTokens: Record<string, string> = {};
  if (payload.boundRegistrarTokens && typeof payload.boundRegistrarTokens === 'object') {
    for (const [key, value] of Object.entries(payload.boundRegistrarTokens)) {
      if (typeof value === 'string' && value.trim()) {
        boundRegistrarTokens[key] = value;
      }
    }
  }
  const canonicalEvidenceDir = fs.realpathSync(payload.evidenceDir);
  const store = createMaintenanceEvidenceStore(canonicalEvidenceDir, async () => {
    const stat = await fs.promises.lstat(canonicalEvidenceDir, { bigint: true });
    if (!stat.isDirectory()) throw new Error('Maintenance evidence directory missing');
  });
  const windowPublicKey = payload.windowKeyRelay === true ? undefined : parseWindowPublicKey(payload.windowPublicKeySpki);
  const windowKeyFeed =
    payload.windowKeyRelay === true
      ? createSupervisedWindowKeyFeed(async (revision, signal) => {
          const response = await fetch(
            `${baseUrl}/supervisor/window-key${revision === null ? '' : `?revision=${encodeURIComponent(revision)}`}`,
            {
              method: 'GET',
              redirect: 'error',
              headers: { authorization: `Bearer ${rawToken}`, 'x-cindy-host-instance': rawInstance },
              signal,
            },
          );
          if (!response.ok) throw new Error(`status ${response.status}`);
          return (await response.json()) as { revision?: unknown; spki?: unknown };
        })
      : undefined;

  return {
    instanceId: payload.instanceId,
    observerId: payload.observerId,
    evidenceDir: canonicalEvidenceDir,
    machine: payload.machine,
    registrarToken: payload.registrarToken,
    boundReceipts: payload.boundReceipts,
    boundRegistrarTokens,
    ...(windowPublicKey ? { windowPublicKey } : {}),
    ...(windowKeyFeed ? { windowKeyFeed } : {}),
    store,
    async registerReceipt(input) {
      const reply = await post<{ ok: true; target: MaintenanceTarget; stamp: MaintenanceGeneration }>(
        '/supervisor/register-receipt',
        input,
      );
      return { target: reply.target, stamp: reply.stamp };
    },
    async discardReceipt(receiptId) {
      const reply = await post<{ discarded: boolean }>('/supervisor/discard-receipt', { receiptId });
      return reply.discarded === true;
    },
    async prepareRestart(receiptId) {
      const reply = await post<{ ok: true; ticket: string }>('/supervisor/prepare-restart', { receiptId });
      return { ticket: reply.ticket };
    },
    async cancelRestart(receiptId, ticket) {
      await post<{ ok: boolean }>('/supervisor/cancel-restart', { receiptId, ticket });
    },
    async commitRestart(receiptId, ticket) {
      await post<{ accepted: boolean }>('/supervisor/commit-restart', { receiptId, ticket });
    },
  };
}

export interface MaintenanceProfileIdentities {
  readonly current: string;
  readonly legacy?: string;
}

export function readMaintenanceProfileIdentities(profileDir: string): MaintenanceProfileIdentities {
  const profile = openMaintenanceDirectory(profileDir);
  try {
    if (process.platform === 'win32') {
      return { current: profile.identity };
    }
    const stat = fs.statSync(profile.path, { bigint: true });
    if (!stat.isDirectory() || !stat.ino || `${stat.dev}:${stat.ino}` !== profile.identity) {
      throw new Error('Directory changed');
    }
    return {
      current: restartStableIdentity(stat),
      legacy: profile.identity,
    };
  } finally {
    profile.close();
  }
}

export function readMaintenanceProfileIdentity(profileDir: string): string {
  return readMaintenanceProfileIdentities(profileDir).current;
}

export function matchesMaintenanceProfileIdentity(profileDir: string, recorded: string): boolean {
  const identities = readMaintenanceProfileIdentities(profileDir);
  return recorded === identities.current || (identities.legacy !== undefined && recorded === identities.legacy);
}

export interface HostMaintenanceBridgeOptions {
  readonly profileDir: string;
  readonly instanceId: string;
  readonly supervised: SupervisedHostMaintenanceSession | null;
  readonly drain: MaintenanceDrain;
  readonly readOwnerStamp: () => HostIpcOwnerStamp | null;
  readonly isCurrentOwner: () => boolean;
  readonly stopThisInstance: () => void;
  readonly receiptKinds?: readonly MaintenanceReceiptKind[];
}

export type MaintenanceStopOutcome = 'accepted' | 'refused';

const MAX_TRACKED_STOP_OUTCOMES = 32;

export function createHostMaintenanceBridge(options: HostMaintenanceBridgeOptions) {
  const { supervised } = options;
  const receiptKinds = options.receiptKinds ?? DEFAULT_MAINTENANCE_RECEIPT_KINDS;
  const registered = new Map<
    string,
    { readonly target: MaintenanceTarget; readonly stamp: MaintenanceGeneration; readonly kind: MaintenanceReceiptKind }
  >();
  interface HeldDrainState {
    readonly token: symbol;
    readonly receiptId: string;
    ticket?: string;
    readonly handle: PreparedDrain;
    readonly drained: boolean;
  }
  let heldDrain: HeldDrainState | undefined;
  let activeStopReceiptId: string | undefined;
  let stopCommitted = false;
  let stopDispatched = false;
  let commitInFlight = false;
  let pendingCleanup: Promise<void> = Promise.resolve();
  let pendingCommit: { receiptId: string; ticket: string; attemptId?: symbol } | null = null;
  const commitAttemptStorage = new AsyncLocalStorage<{ readonly attemptId: symbol }>();
  const stopOutcomes = new Map<symbol, {
    readonly receiptId: string;
    readonly ticket: string;
    readonly result: PromiseWithResolvers<MaintenanceStopOutcome>;
    settled: boolean;
  }>();
  let disposed = false;

  function settleStop(receiptId: string, ticket: string, outcome: MaintenanceStopOutcome): void {
    if (outcome === 'refused' && (stopCommitted || disposed)) return;
    for (const entry of stopOutcomes.values()) {
      if (entry.settled || entry.receiptId !== receiptId || entry.ticket !== ticket) continue;
      entry.settled = true;
      entry.result.resolve(outcome);
    }
  }

  function trackStopOutcome(attemptId: symbol, receiptId: string, ticket: string): void {
    const entry = { receiptId, ticket, result: Promise.withResolvers<MaintenanceStopOutcome>(), settled: false };
    stopOutcomes.set(attemptId, entry);
    for (const key of stopOutcomes.keys()) {
      if (stopOutcomes.size <= MAX_TRACKED_STOP_OUTCOMES) break;
      stopOutcomes.delete(key);
    }
    if (!stopCommitted && !(heldDrain?.receiptId === receiptId && heldDrain.ticket === ticket)) {
      settleStop(receiptId, ticket, 'refused');
    }
  }

  function droppedHeldDrain(prior: HeldDrainState): void {
    if (prior.ticket) settleStop(prior.receiptId, prior.ticket, 'refused');
  }

  function releaseHeldDrain(): void {
    if (!heldDrain) return;
    const prior = heldDrain;
    heldDrain = undefined;
    prior.handle.cancel();
    droppedHeldDrain(prior);
  }

  function releaseHeldDrainIf(token: symbol): void {
    if (heldDrain?.token !== token) return;
    const prior = heldDrain;
    heldDrain = undefined;
    prior.handle.cancel();
    droppedHeldDrain(prior);
  }

  function matchesLiveOwner(target: MaintenanceTarget): boolean {
    const owner = options.readOwnerStamp();
    return owner?.dataOwnerId === target.receipt.ownerId && owner.ownerGeneration === target.ownerGeneration;
  }

  function isReceiptPending(entry: { target: MaintenanceTarget; kind: MaintenanceReceiptKind }): Promise<boolean> {
    return entry.kind.isPendingLive({ profileDir: options.profileDir, target: entry.target });
  }

  const rawControl = supervised
    ? createFixedMaintenanceControl({
        store: supervised.store,
        async withVerifiedReceipt(receiptId, act) {
          const entry = registered.get(receiptId);
          if (!entry || disposed) {
            failClosed('Maintenance supervisor receipt unavailable');
          }
          return act(entry.stamp, pending => {
            const matchingDrain = heldDrain?.receiptId === receiptId ? heldDrain : undefined;
            const drained = Boolean(
              matchingDrain?.drained && options.drain.closed && matchingDrain.handle.blockers.length === 0,
            );
            const view: MaintenanceControlView = {
              target: entry.target,
              check: {
                phase: pending ? 'pending' : 'other',
                activity: drained ? 'drained' : 'busy',
                admissionClosed: options.drain.closed,
                writableControl: !disposed && options.isCurrentOwner(),
              },
            };
            return view;
          }, () => isReceiptPending(entry));
        },
        stopThisInstance() {
          if (!activeStopReceiptId || stopDispatched) return;
          stopDispatched = true;
          options.stopThisInstance();
        },
      })
    : undefined;

  async function cancelUndeliveredTicket(receiptId: string, ticket: string, pinnedInstance: string): Promise<void> {
    if (!rawControl || disposed || stopCommitted) return;
    const liveResponse = {
      destroyed: false,
      once() {},
    };
    await rawControl(
      { action: 'cancel', receiptId, ticket },
      pinnedInstance,
      liveResponse,
      () => !disposed && !stopCommitted && options.isCurrentOwner(),
      () => {},
    ).catch(() => undefined);
  }

  function enqueueSupervisorCancel(receiptId: string, ticket: string): void {
    const session = supervised;
    if (!session) return;
    pendingCleanup = pendingCleanup
      .catch(() => undefined)
      .then(() => session.cancelRestart(receiptId, ticket))
      .catch(() => undefined);
  }

  function enqueueUndeliveredTicketCancel(receiptId: string, ticket: string, pinnedInstance: string): void {
    pendingCleanup = pendingCleanup
      .catch(() => undefined)
      .then(() => cancelUndeliveredTicket(receiptId, ticket, pinnedInstance));
  }

  async function maintenanceControl(
    body: unknown,
    pinnedInstance: string,
    response: {
      destroyed: boolean;
      writableFinished?: boolean;
      statusCode?: number;
      once(event: 'close' | 'finish', cb: () => void): unknown;
      off?(event: 'close' | 'finish', cb: () => void): unknown;
    },
    requestCurrent: () => boolean,
    replyAccepted: (onCommitted: () => void) => void,
  ) {
    if (!supervised || !rawControl || disposed) return null;
    if (!body || typeof body !== 'object' || !('action' in body) || !('receiptId' in body)) return null;
    const action = (body as { action?: unknown }).action;
    const receiptId = (body as { receiptId?: unknown }).receiptId;
    if (typeof receiptId !== 'string') return null;
    const entry = registered.get(receiptId);
    if (!entry) return null;
    const receiptCurrent = () => !disposed && registered.get(receiptId) === entry && matchesLiveOwner(entry.target);
    const currentOwner = () => requestCurrent() && receiptCurrent();
    if (action === 'prepare') {
      if (stopCommitted || !currentOwner()) return null;
      const prior = heldDrain;
      if (prior?.ticket && !commitInFlight) {
        const previous = registered.get(prior.receiptId);
        if (previous && !matchesLiveOwner(previous.target)) {
          releaseHeldDrainIf(prior.token);
          enqueueUndeliveredTicketCancel(prior.receiptId, prior.ticket, pinnedInstance);
        }
      }
      const drainController = new AbortController();
      let replyFinished = response.writableFinished === true;
      let replyClosedEarly = response.destroyed && !replyFinished;
      let ownedDrainToken: symbol | undefined;
      let issuedTicket: string | undefined;
      let drainCleaned = false;
      let ticketCleaned = false;
      const cleanupUndelivered = () => {
        if (!drainCleaned) {
          drainCleaned = true;
          if (ownedDrainToken) releaseHeldDrainIf(ownedDrainToken);
        }
        if (!ticketCleaned && issuedTicket) {
          ticketCleaned = true;
          const staleTicket = issuedTicket;
          issuedTicket = undefined;
          enqueueUndeliveredTicketCancel(receiptId, staleTicket, pinnedInstance);
        }
      };
      const onFinish = () => {
        replyFinished = true;
        response.off?.('close', onClose);
        if (response.statusCode !== undefined && response.statusCode !== 200) {
          cleanupUndelivered();
        }
      };
      const onClose = () => {
        if (replyFinished || response.writableFinished === true) return;
        replyClosedEarly = true;
        drainController.abort();
        cleanupUndelivered();
      };
      const detachReplyHooks = () => {
        response.off?.('finish', onFinish);
        response.off?.('close', onClose);
      };
      response.once('finish', onFinish);
      response.once('close', onClose);
      if (replyClosedEarly) {
        detachReplyHooks();
        return null;
      }

      await pendingCleanup;
      if (replyClosedEarly || response.destroyed || !currentOwner() || stopCommitted) {
        detachReplyHooks();
        return null;
      }

      if (heldDrain) {
        if (options.drain.closed) {
          detachReplyHooks();
          return null;
        }
        const stale = heldDrain;
        heldDrain = undefined;
        droppedHeldDrain(stale);
      }
      let nextDrain: PreparedDrain;
      try {
        nextDrain = options.drain.prepare(drainController.signal);
      } catch {
        detachReplyHooks();
        return null;
      }
      const outcome = await nextDrain.result;
      if (
        replyClosedEarly ||
        response.destroyed ||
        !currentOwner() ||
        stopCommitted ||
        outcome !== 'drained' ||
        nextDrain.blockers.length > 0 ||
        heldDrain !== undefined
      ) {
        nextDrain.cancel();
        detachReplyHooks();
        return null;
      }
      ownedDrainToken = Symbol('control-drain');
      heldDrain = {
        token: ownedDrainToken,
        receiptId,
        handle: nextDrain,
        drained: true,
      };

      const prepareOwnerStillCurrent = () =>
        currentOwner() &&
        !replyClosedEarly &&
        !response.destroyed &&
        !disposed &&
        !stopCommitted &&
        heldDrain?.token === ownedDrainToken;

      let result: Awaited<ReturnType<NonNullable<typeof rawControl>>>;
      try {
        result = await rawControl(body, pinnedInstance, response, prepareOwnerStillCurrent, replyAccepted);
      } catch (error) {
        cleanupUndelivered();
        detachReplyHooks();
        throw error;
      }

      const ticket =
        result?.status === 200 &&
        result.body &&
        typeof result.body === 'object' &&
        'ticket' in result.body &&
        typeof (result.body as { ticket?: unknown }).ticket === 'string'
          ? (result.body as { ticket: string }).ticket
          : undefined;

      if (!result || result.status !== 200 || !ticket) {
        releaseHeldDrainIf(ownedDrainToken);
        detachReplyHooks();
        return result;
      }
      if (
        replyClosedEarly ||
        response.destroyed ||
        !currentOwner() ||
        stopCommitted ||
        heldDrain?.token !== ownedDrainToken
      ) {
        issuedTicket = ticket;
        cleanupUndelivered();
        detachReplyHooks();
        return null;
      }
      heldDrain!.ticket = ticket;
      issuedTicket = ticket;
      return result;
    }
    if (action === 'cancel') {
      const reqTicket = (body as { ticket?: unknown }).ticket;
      if (typeof reqTicket !== 'string' || !reqTicket) return null;
      const result = await rawControl(body, pinnedInstance, response, currentOwner, replyAccepted);
      if (
        result?.status === 200 &&
        result.body &&
        typeof result.body === 'object' &&
        (result.body as { deferred?: unknown }).deferred === true &&
        heldDrain?.receiptId === receiptId &&
        heldDrain.ticket === reqTicket
      ) {
        releaseHeldDrainIf(heldDrain.token);
      }
      return result;
    }
    if (action === 'commit') {
      if (stopCommitted || commitInFlight) return null;
      const reqTicket = (body as { ticket?: unknown }).ticket;
      if (typeof reqTicket !== 'string' || !reqTicket) return null;
      const matchingDrain =
        heldDrain &&
        heldDrain.receiptId === receiptId &&
        heldDrain.drained &&
        heldDrain.ticket === reqTicket
          ? heldDrain
          : undefined;
      if (!matchingDrain) return null;
      const drainToken = matchingDrain.token;
      commitInFlight = true;
      activeStopReceiptId = receiptId;
      try {
        return await rawControl(body, pinnedInstance, response, currentOwner, replyAccepted, accept => {
          if (stopCommitted || heldDrain?.token !== drainToken) return false;
          if (!matchingDrain.handle.commitIfDrained(() => currentOwner() && accept())) return false;
          stopCommitted = true;
          heldDrain = undefined;
          settleStop(receiptId, reqTicket, 'accepted');
          return true;
        });
      } finally {
        commitInFlight = false;
        if (!stopCommitted) {
          activeStopReceiptId = undefined;
          if (heldDrain?.token === drainToken) {
            releaseHeldDrainIf(drainToken);
            enqueueUndeliveredTicketCancel(receiptId, reqTicket, pinnedInstance);
          }
        }
      }
    }
    return rawControl(body, pinnedInstance, response, currentOwner, replyAccepted);
  }

  async function resolveVerifiedBoundReceipt(
    ownerId: string,
    receiptId: string,
  ): Promise<BoundReceipt | undefined> {
    if (!supervised) return undefined;
    const candidate = supervised.boundReceipts.find((item) => item.target.receipt.receiptId === receiptId);
    if (!candidate) return undefined;
    const liveIdentity = await readDesktopProcessIdentity(process.pid);
    if (
      !liveIdentity ||
      candidate.target.host.instanceId !== options.instanceId ||
      candidate.target.host.pid !== process.pid ||
      candidate.target.host.startedAtMs !== liveIdentity.startedAtMs ||
      candidate.target.host.executablePath !== liveIdentity.executablePath ||
      candidate.target.receipt.ownerId !== ownerId ||
      !matchesMaintenanceProfileIdentity(options.profileDir, candidate.target.receipt.profileIdentity)
    ) {
      return undefined;
    }
    return candidate;
  }

  function openDatabasePorts(ownerId: string): Pick<OpenOwnerDatabaseOptions, 'checkMaintenance'> {
    const checkMaintenance: WorkspaceMaintenanceStartupCheck = async (receipt, checkOptions) => {
      if (checkOptions?.priorHold) {
        if (!supervised || !receipt.processIdentity) return 'hold';
        let identities: MaintenanceProfileIdentities;
        try {
          identities = readMaintenanceProfileIdentities(options.profileDir);
        } catch {
          return 'hold';
        }
        const profileIdentities = identities.legacy && identities.legacy !== identities.current
          ? [identities.current, identities.legacy]
          : [identities.current];
        for (const profileIdentity of profileIdentities) {
          const proven = await supervised.store.hasProvenReceiptExit(
            {
              profileIdentity,
              ownerId,
              botId: receipt.botId,
              receiptId: receipt.id,
              registrar: {
                pid: receipt.pid,
                startedAtMs: receipt.processIdentity.startedAtMs,
                executablePath: receipt.processIdentity.executablePath,
              },
            },
            receipt.processToken,
          );
          if (proven) return undefined;
        }
        return 'hold';
      }
      if (!supervised?.boundReceipts.some((item) => item.target.receipt.receiptId === receipt.id)) return 'hold';
      const verified = await resolveVerifiedBoundReceipt(ownerId, receipt.id);
      if (!verified) throw new Error('Wrong writer handover');
      const checker = createMaintenanceWriterCheck(
        supervised.store,
        supervised.machine,
        (id) => (verified.target.receipt.receiptId === id ? verified : undefined),
      );
      return checker(receipt);
    };

    return { checkMaintenance };
  }

  function withCommitAttempt<T>(run: (attemptId: symbol) => Promise<T>): Promise<T> {
    const attemptId = Symbol('maintenance-commit-attempt');
    return commitAttemptStorage.run({ attemptId }, () => run(attemptId));
  }

  function flushPendingCommit(attemptId?: symbol): void {
    const commit = pendingCommit;
    if (!commit || !supervised || disposed) return;
    if (attemptId !== undefined && commit.attemptId !== attemptId) return;
    pendingCommit = null;
    void supervised.commitRestart(commit.receiptId, commit.ticket).catch(() => {
      if (
        !stopCommitted &&
        heldDrain?.receiptId === commit.receiptId &&
        (!heldDrain.ticket || heldDrain.ticket === commit.ticket)
      ) {
        releaseHeldDrainIf(heldDrain.token);
      }
    });
  }

  function cancelPendingCommit(attemptId?: symbol): void {
    const commit = pendingCommit;
    if (attemptId !== undefined) {
      if (!commit || commit.attemptId !== attemptId) return;
      pendingCommit = null;
      if (
        !stopCommitted &&
        heldDrain?.receiptId === commit.receiptId &&
        (!heldDrain.ticket || heldDrain.ticket === commit.ticket)
      ) {
        releaseHeldDrainIf(heldDrain.token);
      }
      enqueueSupervisorCancel(commit.receiptId, commit.ticket);
      return;
    }
    pendingCommit = null;
    releaseHeldDrain();
    if (commit) enqueueSupervisorCancel(commit.receiptId, commit.ticket);
  }

  function hasPendingCommit(attemptId?: symbol): boolean {
    if (!pendingCommit) return false;
    return attemptId === undefined || pendingCommit.attemptId === attemptId;
  }

  async function registerReceiptOfKind(
    expectedKind: string,
    label: string,
    ownerId: string,
    ownerGeneration: number,
    receipt: { readonly id: string; readonly botId: string; readonly processToken: string },
  ): Promise<void> {
    if (!supervised || disposed) {
      failClosed(`${label} schedule requires a registered Host maintenance supervisor`);
    }
    const kind = resolveMaintenanceReceiptKind(receiptKinds, receipt.botId);
    if (!kind || kind.kind !== expectedKind) {
      failClosed(`${label} receipt kind unavailable`);
    }
    const profileIdentity = readMaintenanceProfileIdentity(options.profileDir);
    const bound = await supervised.registerReceipt({
      receiptId: receipt.id,
      botId: receipt.botId,
      ownerId,
      ownerGeneration,
      profileIdentity,
      registrarToken: receipt.processToken,
    });
    registered.set(receipt.id, { target: bound.target, stamp: bound.stamp, kind });
  }

  function registerWorkspaceReceipt(
    ownerId: string,
    ownerGeneration: number,
    receipt: Parameters<WorkspaceMaintenanceCheck>[0],
  ): Promise<void> {
    return registerReceiptOfKind(workspaceMaintenanceReceiptKind.kind, 'Workspace migration', ownerId, ownerGeneration, receipt);
  }

  function registerDbSlimmingReceipt(
    ownerId: string,
    ownerGeneration: number,
    receipt: { readonly id: string; readonly processToken: string },
  ): Promise<void> {
    return registerReceiptOfKind(dbSlimmingMaintenanceReceiptKind.kind, 'Database maintenance', ownerId, ownerGeneration, {
      ...receipt,
      botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
    });
  }

  function dbStartupHandover(): DbMaintenanceStartupHandover | null {
    if (!supervised) return null;
    const { store, machine } = supervised;
    return {
      resolveSuccessor: resolveVerifiedBoundReceipt,
      writerCheck: (resolve) => createMaintenanceWriterCheck(store, machine, resolve),
    };
  }

  async function discardRegisteredReceipt(receiptId: string): Promise<void> {
    if (!supervised) return;
    try {
      const discarded = await supervised.discardReceipt(receiptId);
      if (discarded) registered.delete(receiptId);
    } catch {
    }
  }

  async function prepareSupervisedRestart(receiptId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!supervised || disposed) {
      failClosed('Maintenance restart requires a registered Host maintenance supervisor');
    }
    if (pendingCommit) {
      failClosed('Another maintenance restart is already pending');
    }
    await pendingCleanup;
    signal?.throwIfAborted();
    if (!supervised || disposed || pendingCommit) {
      failClosed('Another maintenance restart is already pending');
    }
    const prepared = await supervised.prepareRestart(receiptId);
    if (signal?.aborted) {
      await supervised.cancelRestart(receiptId, prepared.ticket).catch(() => undefined);
      if (
        !stopCommitted &&
        heldDrain?.receiptId === receiptId &&
        (!heldDrain.ticket || heldDrain.ticket === prepared.ticket)
      ) {
        releaseHeldDrainIf(heldDrain.token);
      }
      signal.throwIfAborted();
    }
    pendingCommit = {
      receiptId,
      ticket: prepared.ticket,
      attemptId: commitAttemptStorage.getStore()?.attemptId,
    };
    if (pendingCommit.attemptId) trackStopOutcome(pendingCommit.attemptId, receiptId, prepared.ticket);
  }

  function currentStopOutcome(): Promise<MaintenanceStopOutcome> | undefined {
    const attemptId = commitAttemptStorage.getStore()?.attemptId;
    return attemptId ? stopOutcomes.get(attemptId)?.result.promise : undefined;
  }

  return {
    isSupervised: () => supervised !== null && !disposed,
    maintenanceControl: supervised ? maintenanceControl : undefined,
    openDatabasePorts,
    registerWorkspaceReceipt,
    registerDbSlimmingReceipt,
    hasRegisteredReceipt: (receiptId: string) => !disposed && registered.has(receiptId),
    dbStartupHandover,
    discardRegisteredReceipt,
    prepareSupervisedRestart,
    withCommitAttempt,
    currentStopOutcome,
    hasPendingCommit,
    flushPendingCommit,
    cancelPendingCommit,
    dispose() {
      disposed = true;
      cancelPendingCommit();
      registered.clear();
      stopOutcomes.clear();
    },
  };
}

export type HostMaintenanceBridge = ReturnType<typeof createHostMaintenanceBridge>;
