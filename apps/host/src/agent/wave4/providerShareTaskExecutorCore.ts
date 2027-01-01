import { randomUUID } from 'node:crypto';
import {
  REMOTE_AGENT_KINDS, parseRemoteAgentCaps, providerShareHostPeer, type RemoteAgentKind,
} from '@cindy/device-link';
import { providerShareIdOfAgentDeviceId } from '../../../../desktop/src/shared/providerShare.js';
import {
  probeSharedTask, sharedTaskFailureReason, sharedTaskRecoveryError as recoveryError,
  type SharedTaskRecoveryReason, type SharedTaskRecoveryStage,
} from '../../../../desktop/src/shared/sharedTaskRecovery.js';
import type {
  ShareExecutorGrant, ShareExecutorLinkTarget, ShareLinkTarget, ShareOwnerLinkTarget,
} from './providerShareExecutorLinkContract.js';

export interface ShareTaskTarget {
  readonly memberKey: string;
  readonly providerId: string;
  readonly agentDeviceId: string;
  readonly shareId: string;
}

export interface ShareTaskSpec {
  readonly agentKind: RemoteAgentKind;
  readonly model: string;
  readonly nativeSessionId?: string | null;
}

export interface ShareTaskAccess {
  readonly shareId: string;
  readonly memberId: string;
  readonly hostDeviceId: string;
  readonly accessEpoch: number;
  assertCurrent(): void;
}

export interface ShareTaskAllocateRequest {
  readonly op: 'allocate';
  readonly sessionId: string;
  readonly agentKind: RemoteAgentKind;
  readonly model: string;
  readonly preferredExecutorDeviceId?: string;
}

export interface ShareTaskLocateRequest {
  readonly op: 'direct-locate';
  readonly sessionId: string;
}

export interface ShareTaskReleaseRequest {
  readonly op: 'direct-release';
  readonly sessionId: string;
  readonly generation: string;
}

export interface ShareTaskRegionLink {
  connectionStamp(peer: string): string | null;
  connect(target: ShareLinkTarget, signal: AbortSignal): Promise<string>;
}

export type ShareTaskEndReason = 'expired' | 'history' | 'revoked' | 'replaced' | 'released' | 'disposed';

export interface ShareTaskExecutorPorts {
  capture(shareId: string): ShareTaskAccess;
  connectionStamp(peer: string): string | null;
  sameRegion(shareId: string): boolean;
  connect(target: ShareLinkTarget, signal: AbortSignal): Promise<string>;
  locate?(target: ShareOwnerLinkTarget, request: ShareTaskLocateRequest, signal: AbortSignal, beforeWrite: () => void): Promise<unknown>;
  allocate(target: ShareOwnerLinkTarget, request: ShareTaskAllocateRequest, signal: AbortSignal, beforeWrite?: () => void): Promise<unknown>;
  release(target: ShareOwnerLinkTarget, request: ShareTaskReleaseRequest, signal: AbortSignal): Promise<void>;
  caps(target: ShareLinkTarget, signal: AbortSignal): Promise<unknown>;
  crossRegion?(): ShareTaskRegionLink | null;
  restarting?(ownerPeer: string): boolean;
  wanted?(sessionId: string, memberKey: string): boolean;
  onInvalidated?(listener: () => void): () => void;
  setTimer?(delayMs: number, fire: () => void): () => void;
  now?(): number;
  monotonic?(): number;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export type ShareTaskAuthorization = ShareExecutorGrant;

export const PROVIDER_SHARE_TASK_EXECUTOR_LIMITS = Object.freeze({
  leaseMaxMs: 30 * 60_000,
  renewMaxMs: 20 * 60_000,
  grants: 512,
  releaseTimeoutMs: 15_000,
  renewRetryMinMs: 5_000,
  renewRetryMaxMs: 60_000,
  renewIdleCheckMs: 60_000,
});

const CLOSE_REASONS: Readonly<Record<ShareTaskEndReason, string>> = Object.freeze({
  expired: 'shared-grant-expired',
  history: 'shared-executor-changed',
  revoked: 'share-access-changed',
  replaced: 'share-access-changed',
  released: 'share-access-changed',
  disposed: 'share-access-changed',
});

type Region = 'same' | 'cross';

interface Lease {
  readonly key: string;
  readonly sessionId: string;
  readonly memberKey: string;
  readonly shareId: string;
  readonly region: Region;
  readonly agentKind: RemoteAgentKind;
  readonly model: string;
  readonly historyChecked?: true;
  readonly runsOnOwner?: true;
  readonly hostDeviceId: string;
  readonly ownerPeer: string;
  readonly executorDeviceId: string;
  readonly executorPeer: string;
  current: Grant;
  ended: ShareTaskEndReason | null;
  renewing: AbortController | null;
  renewal: Promise<void> | null;
  latest: string | null;
  retries: number;
  timers: (() => void)[];
}

interface Grant {
  readonly lease: Lease;
  readonly access: ShareTaskAccess;
  readonly ownerStamp: string;
  readonly executorStamp: string;
  readonly generation: string;
  readonly leaseDeadline: number;
  readonly wallDeadline: number;
  readonly renewAt: number;
  readonly view: ShareExecutorGrant;
}

type LeaseBase = Omit<Lease, 'current' | 'ended' | 'renewing' | 'renewal' | 'latest' | 'retries' | 'timers'>;

interface Allocation {
  readonly generation: string;
  readonly executorDeviceId: string;
  readonly leaseDeadline: number;
  readonly wallDeadline: number;
  readonly renewAt: number;
}

const GENERATION = /^[0-9a-f-]{36}$/;

function keyOf(sessionId: string, memberKey: string): string {
  return JSON.stringify([sessionId, memberKey]);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function revoked(reason: ShareTaskEndReason = 'revoked'): Error {
  return Object.assign(recoveryError('authorization', 'authorization'), { closeReason: CLOSE_REASONS[reason] });
}

function linkChanged(stage: SharedTaskRecoveryStage): Error {
  return Object.assign(recoveryError(stage, 'relay'), { closeReason: CLOSE_REASONS.revoked });
}

const SHARE_STATE_ERROR = /^\[REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|LEGACY_DISABLED)\]/;
const LOCATE_UNSUPPORTED: ReadonlySet<string> = new Set(['REMOTE_AGENT_INVALID', 'REMOTE_AGENT_PEER_TOO_OLD', 'PEER_TOO_OLD', 'CHANNEL_NOT_ALLOWED']);
const LOCATE_TRANSIENT: Readonly<Record<string, SharedTaskRecoveryReason>> = Object.freeze({
  DEVICE_LINK_NOT_CONNECTED: 'relay', NOT_CONNECTED: 'relay', LINK_NOT_OPEN: 'relay', LINK_CLOSED: 'relay', PEER_RESET: 'relay',
  DEVICE_LINK_DEVICE_OFFLINE: 'offline', REMOTE_AGENT_OFFLINE: 'offline', DEVICE_OFFLINE: 'offline',
  REMOTE_AGENT_TIMEOUT: 'timeout', REMOTE_AGENT_UNRESPONSIVE: 'timeout', TIMEOUT: 'timeout', INVOKE_TIMEOUT: 'timeout', DEVICE_UNRESPONSIVE: 'timeout',
});
const LOCATE_CODE = /^(?:\[REMOTE_AGENT_(?:UNAVAILABLE|OFFLINE|ACCESS_DENIED|TIMEOUT|UNRESPONSIVE)\]\s+)?\[([A-Z_]+)\]/;

function locateFailure(error: unknown): unknown {
  const message = error instanceof Error ? error.message : '';
  if (SHARE_STATE_ERROR.test(message)) return error;
  const explicit = (error as { code?: unknown } | null)?.code;
  const code = typeof explicit === 'string' && explicit !== 'IPC_ERROR' ? explicit : LOCATE_CODE.exec(message)?.[1] ?? '';
  return LOCATE_UNSUPPORTED.has(code) ? recoveryError('allocation', 'unsupported', error)
    : recoveryError('owner', LOCATE_TRANSIENT[code] ?? sharedTaskFailureReason(error), error);
}

function holdsHistory(lease: Lease, nativeSessionId: string | null | undefined): boolean {
  return !nativeSessionId || lease.historyChecked === true;
}

function defaultTimer(delayMs: number, fire: () => void): () => void {
  const handle = setTimeout(fire, Math.max(0, delayMs));
  handle.unref?.();
  return () => clearTimeout(handle);
}

export function createProviderShareTaskExecutorCore(ports: ShareTaskExecutorPorts) {
  const now = () => ports.now?.() ?? Date.now();
  const monotonic = () => ports.monotonic?.() ?? performance.now();
  const setTimer = ports.setTimer ?? defaultTimer;
  const leases = new Map<string, Lease>();
  const attempts = new Map<string, object>();
  const ended = new Set<(sessionId: string, memberKey: string, reason: string) => void>();
  let disposed = false;

  const regionOf = (shareId: string): Region | null =>
    ports.sameRegion(shareId) ? 'same' : ports.crossRegion?.() ? 'cross' : null;

  const regionLink = (region: Region): ShareTaskRegionLink | null =>
    region === 'same' ? { connectionStamp: ports.connectionStamp, connect: ports.connect } : ports.crossRegion?.() ?? null;

  const stampOf = (region: Region, peer: string): string | null => {
    try {
      return regionLink(region)?.connectionStamp(peer) ?? null;
    } catch {
      return null;
    }
  };

  const regionNow = (shareId: string): Region | null => {
    try {
      return regionOf(shareId);
    } catch {
      return null;
    }
  };

  const shareOf = (target: ShareTaskTarget): string | null => {
    const shareId = providerShareIdOfAgentDeviceId(target.agentDeviceId);
    return shareId && shareId === target.shareId && typeof target.memberKey === 'string' && target.memberKey
      ? shareId : null;
  };

  const ownerTarget = (shareId: string, ownerPeer: string, access: ShareTaskAccess): ShareOwnerLinkTarget =>
    Object.freeze({ role: 'owner', shareId, wirePeer: ownerPeer, access });

  const releaseQuiet = (shareId: string, hostDeviceId: string, region: Region, sessionId: string,
    generation: string): Promise<void> => {
    const warn = (error: unknown) => {
      ports.log?.warn('shared task slot release did not reach the owner; the owner lease will expire it', {
        error: String(error),
      });
    };
    let access: ShareTaskAccess;
    try {
      if (regionNow(shareId) !== region) throw new Error('the share region changed');
      access = ports.capture(shareId);
      access.assertCurrent();
      if (access.hostDeviceId !== hostDeviceId) throw new Error('the share owner changed');
    } catch (error) {
      warn(error);
      return Promise.resolve();
    }
    const abort = new AbortController();
    let cancel = () => {};
    const timedOut = new Promise<void>(resolve => {
      cancel = setTimer(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.releaseTimeoutMs, () => {
        abort.abort(new Error('the slot release timed out'));
        resolve();
      });
    });
    let sending: Promise<void>;
    try {
      sending = ports.release(ownerTarget(shareId, providerShareHostPeer(shareId, hostDeviceId), access),
        { op: 'direct-release', sessionId, generation }, abort.signal);
    } catch (error) {
      cancel();
      warn(error);
      return Promise.resolve();
    }
    return Promise.race([sending, timedOut.then(() => { throw abort.signal.reason; })])
      .catch(warn).finally(cancel);
  };

  const assertLease = (grant: Grant) => {
    const lease = grant.lease;
    if (disposed || lease.ended || leases.get(lease.key) !== lease) throw revoked(lease.ended ?? 'revoked');
    const current = lease.current;
    if (grant !== current && (grant.ownerStamp !== current.ownerStamp || grant.executorStamp !== current.executorStamp)) {
      throw linkChanged('executor');
    }
    if (now() >= current.wallDeadline || monotonic() >= current.leaseDeadline) throw revoked('expired');
    current.access.assertCurrent();
    if (regionNow(lease.shareId) !== lease.region) throw linkChanged('executor');
    if (stampOf(lease.region, lease.ownerPeer) !== current.ownerStamp) throw linkChanged('owner');
    if (stampOf(lease.region, lease.executorPeer) !== current.executorStamp) throw linkChanged('executor');
  };

  const usable = (grant: Grant): boolean => {
    try {
      assertLease(grant);
      return true;
    } catch {
      return false;
    }
  };

  const wanted = (lease: Lease): boolean => {
    try {
      return ports.wanted?.(lease.sessionId, lease.memberKey) ?? true;
    } catch {
      return false;
    }
  };

  const notify = (lease: Lease, reason: ShareTaskEndReason) => {
    for (const listener of [...ended]) {
      try { listener(lease.sessionId, lease.memberKey, CLOSE_REASONS[reason]); } catch { }
    }
  };

  const clearTimers = (lease: Lease) => {
    const timers = lease.timers.splice(0);
    for (const cancel of timers) {
      try { cancel(); } catch { }
    }
  };

  const endLease = (lease: Lease, reason: ShareTaskEndReason, release: boolean): Promise<void> => {
    if (lease.ended) return Promise.resolve();
    lease.ended = reason;
    clearTimers(lease);
    const renewing = lease.renewing;
    lease.renewing = null;
    renewing?.abort(revoked(reason));
    if (leases.get(lease.key) === lease) leases.delete(lease.key);
    const releasing = release && !lease.runsOnOwner
      ? releaseQuiet(lease.shareId, lease.hostDeviceId, lease.region, lease.sessionId, lease.latest ?? lease.current.generation)
      : Promise.resolve();
    notify(lease, reason);
    return releasing;
  };

  const arm = (lease: Lease) => {
    clearTimers(lease);
    if (lease.runsOnOwner) return;
    const grant = lease.current;
    lease.timers.push(setTimer(grant.leaseDeadline - monotonic(), () => {
      if (!lease.ended && lease.current === grant) void endLease(lease, 'expired', lease.latest !== null);
    }));
    lease.timers.push(setTimer(grant.renewAt - now(), () => { void renew(lease).catch(() => undefined); }));
  };

  const accessHolds = (lease: Lease): boolean => {
    try {
      const current = lease.current;
      if (now() >= current.wallDeadline || monotonic() >= current.leaseDeadline) return false;
      current.access.assertCurrent();
      return regionNow(lease.shareId) === lease.region;
    } catch {
      return false;
    }
  };

  const sweep = () => {
    for (const lease of [...leases.values()]) {
      if (usable(lease.current) || (lease.renewing && accessHolds(lease))) continue;
      void endLease(lease, monotonic() >= lease.current.leaseDeadline ? 'expired' : 'revoked', true);
    }
  };

  const offInvalidated = ports.onInvalidated?.(sweep);

  const makeView = (lease: LeaseBase, allocation: Allocation, phase: ShareExecutorGrant['phase'],
    assertCurrent: () => void): ShareExecutorGrant => Object.freeze({
    shareId: lease.shareId,
    sessionId: lease.sessionId,
    memberKey: lease.memberKey,
    hostDeviceId: lease.hostDeviceId,
    executorDeviceId: allocation.executorDeviceId,
    executorPeer: lease.executorPeer,
    generation: allocation.generation,
    expiresAt: allocation.wallDeadline,
    phase,
    ...(lease.historyChecked ? { historyChecked: true as const } : {}),
    ...(lease.runsOnOwner ? { runsOnOwner: true as const } : {}),
    assertCurrent,
  });

  const leaseDeadlineOf = (row: Record<string, unknown>, requestedAt: number): number => {
    const duration = row.leaseDurationMs;
    if (duration !== undefined && (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0
      || duration > PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.leaseMaxMs)) throw revoked();
    const deadline = requestedAt + (duration ?? PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.leaseMaxMs);
    if (deadline <= monotonic()) throw revoked();
    return deadline;
  };

  const allocationOf = (row: Record<string, unknown> | null, generation: string | undefined, requestedAt: number,
    wallAt: number): Allocation => {
    if (!row || !generation) {
      throw recoveryError('allocation', row?.standbyRetry === true || row?.canPrepareStandby === true ? 'capacity' : 'unknown');
    }
    if (row.linkedShareExecutor === true) throw recoveryError('allocation', 'unsupported');
    if (typeof row.deviceId !== 'string' || !row.deviceId) throw recoveryError('allocation', 'unknown');
    const leaseDeadline = leaseDeadlineOf(row, requestedAt);
    const lifetime = leaseDeadline - requestedAt;
    return {
      generation, executorDeviceId: row.deviceId, leaseDeadline, wallDeadline: wallAt + lifetime,
      renewAt: wallAt + Math.min(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewMaxMs, lifetime * 2 / 3),
    };
  };

  const generationOf = (row: Record<string, unknown> | null): string | undefined =>
    typeof row?.generation === 'string' && GENERATION.test(row.generation) ? row.generation : undefined;

  const step = async <T>(stage: SharedTaskRecoveryStage, signal: AbortSignal, call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      signal.throwIfAborted();
      throw recoveryError(stage, sharedTaskFailureReason(error), error);
    }
  };

  const connectPinned = async (stage: SharedTaskRecoveryStage, signal: AbortSignal, link: ShareTaskRegionLink,
    target: ShareLinkTarget): Promise<string> => {
    const stamp = await step(stage, signal, () => link.connect(target, signal));
    if (typeof stamp !== 'string' || !stamp || link.connectionStamp(target.wirePeer) !== stamp) throw linkChanged(stage);
    return stamp;
  };

  const locateHistory = async (owner: ShareOwnerLinkTarget, sessionId: string, signal: AbortSignal,
    current: () => void): Promise<string | null> => {
    if (!ports.locate) throw recoveryError('allocation', 'unsupported');
    let found: unknown;
    try {
      found = await ports.locate(owner, { op: 'direct-locate', sessionId }, signal, current);
    } catch (error) {
      current();
      throw locateFailure(error);
    }
    current();
    if (found === null) return null;
    const deviceId = record(found)?.deviceId;
    if (typeof deviceId !== 'string' || !deviceId) throw recoveryError('allocation', 'unknown');
    return deviceId;
  };

  const remember = async (lease: Lease) => {
    const previous = leases.get(lease.key);
    if (previous && previous !== lease) await endLease(previous, 'replaced', false);
    sweep();
    while (leases.size >= PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.grants) {
      const idle = [...leases.values()].find(other => !wanted(other));
      if (!idle) throw recoveryError('allocation', 'capacity');
      void endLease(idle, 'replaced', true);
    }
    leases.set(lease.key, lease);
    arm(lease);
  };

  function reachable(target: ShareTaskTarget): boolean {
    if (disposed) return false;
    try {
      const shareId = shareOf(target);
      if (!shareId || !regionOf(shareId)) return false;
      ports.capture(shareId).assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  async function handoff(
    sessionId: string, target: ShareTaskTarget, check: () => void, signal: AbortSignal, task: ShareTaskSpec,
  ): Promise<void> {
    const key = keyOf(sessionId, target.memberKey);
    const attempt = {};
    attempts.set(key, attempt);
    try {
      await run(key, attempt, sessionId, target, check, signal, task);
    } finally {
      if (attempts.get(key) === attempt) attempts.delete(key);
    }
  }

  async function run(
    key: string, attempt: object, sessionId: string, target: ShareTaskTarget, check: () => void, signal: AbortSignal,
    task: ShareTaskSpec,
  ): Promise<void> {
    if (disposed) throw revoked('disposed');
    if (!(REMOTE_AGENT_KINDS as readonly unknown[]).includes(task.agentKind) || typeof task.model !== 'string'
      || !task.model) throw recoveryError('allocation', 'model');
    const shareId = shareOf(target);
    if (!shareId) throw recoveryError('owner', 'denied');
    const region = regionNow(shareId);
    if (!region) throw recoveryError('executor', 'relay');
    let access: ShareTaskAccess;
    try {
      access = ports.capture(shareId);
    } catch (error) {
      throw recoveryError('owner', 'denied', error);
    }
    const ownerPeer = providerShareHostPeer(shareId, access.hostDeviceId);
    const owner = ownerTarget(shareId, ownerPeer, access);
    let ownerStamp: string | null = null;
    let executorPeer: string | undefined;
    let executorStamp: string | null = null;
    const current = () => {
      signal.throwIfAborted();
      check();
      if (disposed || attempts.get(key) !== attempt) throw revoked();
      access.assertCurrent();
      if (regionNow(shareId) !== region) throw linkChanged('executor');
      if (ownerStamp !== null && stampOf(region, ownerPeer) !== ownerStamp) throw linkChanged('owner');
      if (executorPeer !== undefined && executorStamp !== null && stampOf(region, executorPeer) !== executorStamp) {
        throw linkChanged('executor');
      }
    };
    current();
    const renewingLease = leases.get(key);
    const renewing = renewingLease?.renewal;
    const renewAbort = renewingLease?.renewing?.signal;
    if (renewing) {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          signal.removeEventListener('abort', onAbort);
          renewAbort?.removeEventListener('abort', done);
          resolve();
        };
        const onAbort = () => {
          renewAbort?.removeEventListener('abort', done);
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        renewAbort?.addEventListener('abort', done, { once: true });
        if (renewAbort?.aborted) done();
        void renewing.catch(() => undefined).finally(done);
      });
      current();
    }
    const existing = leases.get(key);
    const reuse = existing && existing.shareId === shareId && existing.agentKind === task.agentKind
      && existing.model === task.model && holdsHistory(existing, task.nativeSessionId) && usable(existing.current) ? existing : undefined;
    if (existing && !reuse) {
      await endLease(existing, 'replaced', true);
      current();
    }
    if (reuse?.runsOnOwner) return;
    const ownerLink = regionLink(region);
    if (!ownerLink) throw linkChanged('owner');
    const connected = await connectPinned('owner', signal, ownerLink, owner);
    ownerStamp = connected;
    current();
    if (!reuse && ports.restarting?.(ownerPeer)) {
      await probeSharedTask('owner', () => ports.caps(owner, signal), current, signal, {
        isRestarting: () => ports.restarting?.(ownerPeer) === true,
      });
    }
    const leaseBase = (executorDeviceId: string, peer: string): LeaseBase => ({
      key, sessionId, memberKey: target.memberKey, shareId, region, agentKind: task.agentKind, model: task.model,
      ...(task.nativeSessionId === undefined ? {} : { historyChecked: true as const }),
      hostDeviceId: access.hostDeviceId, ownerPeer, executorDeviceId, executorPeer: peer,
    });
    const runOnOwner = () => {
      current();
      return remember(leaseOf({ ...leaseBase(access.hostDeviceId, ownerPeer), runsOnOwner: true }, access, connected, connected, {
        generation: randomUUID(), executorDeviceId: access.hostDeviceId,
        leaseDeadline: Infinity, wallDeadline: Infinity, renewAt: Infinity,
      }));
    };
    const required = reuse?.executorDeviceId
      ?? (task.nativeSessionId ? await locateHistory(owner, sessionId, signal, current) : undefined);
    if (required === null) return runOnOwner();
    const request: ShareTaskAllocateRequest = {
      op: 'allocate', sessionId, agentKind: task.agentKind, model: task.model,
      ...(required ? { preferredExecutorDeviceId: required } : {}),
    };
    const requestedAt = monotonic();
    const wallAt = now();
    let answer: unknown;
    let refused = false;
    const beforeWrite = () => {
      refused = true;
      current();
      refused = false;
    };
    try {
      answer = await ports.allocate(owner, request, signal, beforeWrite);
    } catch (error) {
      if (reuse && !refused) await endLease(reuse, 'replaced', false);
      throw error;
    }
    if (answer === null && !required) return runOnOwner();
    const row = record(answer);
    const generation = generationOf(row);
    let pending: { done: boolean } | undefined;
    try {
      current();
      const allocation = allocationOf(row, generation, requestedAt, wallAt);
      if (required && allocation.executorDeviceId !== required) throw recoveryError('allocation', 'history');
      const peer = providerShareHostPeer(shareId, allocation.executorDeviceId);
      const link = regionLink(region);
      if (!link) throw linkChanged('executor');
      const base = leaseBase(allocation.executorDeviceId, peer);
      const marker = { done: false };
      pending = marker;
      const pendingView = makeView(base, allocation, 'pending', () => {
        if (marker.done) throw revoked('replaced');
        current();
      });
      executorPeer = peer;
      const executorTarget: ShareExecutorLinkTarget = Object.freeze({ role: 'executor', shareId, wirePeer: peer, grant: pendingView });
      executorStamp = await connectPinned('executor', signal, link, executorTarget);
      current();
      const caps = parseRemoteAgentCaps(await step('capability', signal, () => ports.caps(executorTarget, signal)));
      current();
      if (!caps.directGuestExecution || !caps.agents.some(agent => agent.kind === task.agentKind && agent.available)) {
        throw recoveryError('capability', 'unsupported');
      }
      if (monotonic() >= allocation.leaseDeadline) throw revoked('expired');
      const lease = leaseOf(base, access, connected, executorStamp, allocation);
      marker.done = true;
      await remember(lease);
      current();
    } catch (error) {
      if (pending) pending.done = true;
      const lease = leases.get(key);
      if (lease && lease.current.generation === generation) void endLease(lease, 'revoked', false);
      if (reuse) await endLease(reuse, 'replaced', false);
      if (generation) {
        const releasing = releaseQuiet(shareId, access.hostDeviceId, region, sessionId, generation);
        if (!signal.aborted) await releasing;
      }
      throw error;
    }
  }

  function leaseOf(base: LeaseBase, access: ShareTaskAccess, ownerStamp: string, executorStamp: string,
    allocation: Allocation): Lease {
    const lease: Lease = {
      ...base, current: undefined as unknown as Grant, ended: null, renewing: null, renewal: null, latest: null,
      retries: 0, timers: [],
    };
    lease.current = grantOf(lease, access, ownerStamp, executorStamp, allocation);
    return lease;
  }

  function grantOf(lease: Lease, access: ShareTaskAccess, ownerStamp: string, executorStamp: string,
    allocation: Allocation): Grant {
    const grant: Grant = {
      lease, access, ownerStamp, executorStamp, generation: allocation.generation,
      leaseDeadline: allocation.leaseDeadline, wallDeadline: allocation.wallDeadline, renewAt: allocation.renewAt,
      view: undefined as unknown as ShareExecutorGrant,
    };
    (grant as { view: ShareExecutorGrant }).view = makeView(lease, allocation, 'granted', () => assertLease(grant));
    return Object.freeze(grant);
  }

  async function renew(lease: Lease): Promise<void> {
    if (disposed || lease.ended || leases.get(lease.key) !== lease || lease.renewing) return;
    if (attempts.has(lease.key)) {
      lease.timers.push(setTimer(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewIdleCheckMs, () => { void renew(lease).catch(() => undefined); }));
      return;
    }
    const running = renewOnce(lease);
    lease.renewal = running;
    try {
      await running;
    } finally {
      if (lease.renewal === running) lease.renewal = null;
    }
  }

  async function renewOnce(lease: Lease): Promise<void> {
    const previous = lease.current;
    if (!usable(previous)) {
      await endLease(lease, monotonic() >= previous.leaseDeadline ? 'expired' : 'revoked', true);
      return;
    }
    if (!wanted(lease)) {
      const recheck = PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewIdleCheckMs;
      if (monotonic() + recheck < previous.leaseDeadline) lease.timers.push(setTimer(recheck, () => { void renew(lease).catch(() => undefined); }));
      return;
    }
    const abort = new AbortController();
    lease.renewing = abort;
    const signal = abort.signal;
    let generation: string | undefined;
    try {
      const current = () => {
        signal.throwIfAborted();
        if (disposed || lease.ended || leases.get(lease.key) !== lease || lease.renewing !== abort) throw revoked();
      };
      let access: ShareTaskAccess;
      try {
        access = ports.capture(lease.shareId);
        access.assertCurrent();
      } catch (error) {
        throw recoveryError('owner', 'denied', error);
      }
      if (access.hostDeviceId !== lease.hostDeviceId || access.accessEpoch !== previous.access.accessEpoch) throw revoked();
      const assertAccess = () => {
        current();
        access.assertCurrent();
        if (regionNow(lease.shareId) !== lease.region) throw linkChanged('owner');
      };
      assertAccess();
      const ownerLink = regionLink(lease.region);
      if (!ownerLink) throw linkChanged('owner');
      const owner = ownerTarget(lease.shareId, lease.ownerPeer, access);
      const ownerStamp = await connectPinned('owner', signal, ownerLink, owner);
      assertAccess();
      const requestedAt = monotonic();
      const wallAt = now();
      const row = record(await ports.allocate(owner, {
        op: 'allocate', sessionId: lease.sessionId, agentKind: lease.agentKind, model: lease.model,
        preferredExecutorDeviceId: lease.executorDeviceId,
      }, signal));
      generation = generationOf(row);
      assertAccess();
      if (stampOf(lease.region, lease.ownerPeer) !== ownerStamp) throw linkChanged('owner');
      let allocation: Allocation;
      try {
        allocation = allocationOf(row, generation, requestedAt, wallAt);
      } catch (error) {
        throw generation ? Object.assign(error as Error, { terminal: true }) : error;
      }
      if (allocation.executorDeviceId !== lease.executorDeviceId) {
        throw Object.assign(recoveryError('allocation', 'history'), { history: true, terminal: true });
      }
      const link = regionLink(lease.region);
      if (!link) throw linkChanged('executor');
      const marker = { done: false };
      let executorStamp: string | null = null;
      const pendingView = makeView(lease, allocation, 'pending', () => {
        if (marker.done) throw revoked('replaced');
        assertAccess();
        if (stampOf(lease.region, lease.ownerPeer) !== ownerStamp) throw linkChanged('owner');
        if (executorStamp !== null && link.connectionStamp(lease.executorPeer) !== executorStamp) throw linkChanged('executor');
      });
      try {
        executorStamp = await connectPinned('executor', signal, link,
          Object.freeze({ role: 'executor', shareId: lease.shareId, wirePeer: lease.executorPeer, grant: pendingView }));
        assertAccess();
        if (stampOf(lease.region, lease.ownerPeer) !== ownerStamp) throw linkChanged('owner');
        if (stampOf(lease.region, lease.executorPeer) !== executorStamp) throw linkChanged('executor');
        if (monotonic() >= allocation.leaseDeadline) throw revoked('expired');
        lease.current = grantOf(lease, access, ownerStamp, executorStamp, allocation);
        lease.latest = null;
      } finally {
        marker.done = true;
      }
      lease.renewing = null;
      lease.retries = 0;
      arm(lease);
    } catch (error) {
      if (lease.renewing === abort) lease.renewing = null;
      const live = !disposed && !lease.ended && leases.get(lease.key) === lease;
      const terminal = (error as { terminal?: unknown }).terminal === true;
      const keep = live && !terminal && usable(lease.current);
      if (generation && lease.current.generation !== generation) {
        const successor = leases.get(lease.key);
        if (keep) lease.latest = generation;
        else if (!successor || successor === lease) {
          void releaseQuiet(lease.shareId, lease.hostDeviceId, lease.region, lease.sessionId, generation);
        }
      }
      if (!live) return;
      if (!keep) {
        const reason: ShareTaskEndReason = (error as { history?: unknown }).history === true ? 'history'
          : monotonic() >= lease.current.leaseDeadline ? 'expired' : 'revoked';
        if (generation) lease.latest = null;
        await endLease(lease, reason, !generation);
        return;
      }
      const delay = Math.min(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewRetryMaxMs,
        PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewRetryMinMs * 2 ** lease.retries);
      lease.retries += 1;
      if (monotonic() + delay < lease.current.leaseDeadline) {
        lease.timers.push(setTimer(delay, () => { void renew(lease).catch(() => undefined); }));
      }
      ports.log?.warn('shared task slot renewal failed; retrying before the lease expires', {
        reason: sharedTaskFailureReason(error), retry: lease.retries,
      });
    }
  }

  async function release(sessionId: string, target: ShareTaskTarget): Promise<void> {
    const key = keyOf(sessionId, target.memberKey);
    attempts.delete(key);
    const lease = leases.get(key);
    if (!lease) return;
    await endLease(lease, 'released', true);
  }

  function authorization(sessionId: string, memberKey: string): ShareTaskAuthorization | null {
    const lease = leases.get(keyOf(sessionId, memberKey));
    if (!lease || !usable(lease.current)) return null;
    return lease.current.view;
  }

  function onEnded(listener: (sessionId: string, memberKey: string, reason: string) => void): () => void {
    ended.add(listener);
    return () => { ended.delete(listener); };
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    const all = [...leases.values()];
    await Promise.all(all.map(lease => endLease(lease, 'disposed', true)));
    attempts.clear();
    leases.clear();
    offInvalidated?.();
  }

  return { reachable, handoff, release, authorization, onEnded, dispose };
}
