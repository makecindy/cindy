import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';

import type { WorktreeDependencyControl, WorktreeDependencyStatus } from '../../shared/worktreeDependencies.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionCommitted } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { dependencyProjectKey, readDependencyApproval, recordDependencyApproval } from './dependencyApprovalsCore.js';
import { runDependencyInstall } from './dependencyInstallCore.js';
import { hasInstalledDependencies, readDependencyPlan, type DependencyPlan } from './dependencyPlanCore.js';
import { pathKey } from './liveSessionRefs.js';
import {
  acquireWorktreeRuntimeLease, recordWorktreeRuntimeLeaseChild, releaseWorktreeRuntimeLease,
} from './runtimeLeases.js';
import type { WorktreeMeta } from './types.js';
import * as store from './worktreeStore.js';

const log = createLogger('worktreeDependencies');

const MAX_CONCURRENT_INSTALLS = 2;
const CLAIM_POLL_MS = 1_000;
const CLAIM_TIMEOUT_MS = 10 * 60_000;
const NONE: WorktreeDependencyStatus = { state: 'none' };

interface PrepRecord {
  readonly key: string;
  readonly root: string;
  readonly baseRepo: string;
  readonly ownerId: string;
  readonly generation?: string;
  readonly removed: AbortController;
  status: WorktreeDependencyStatus;
  plan?: DependencyPlan;
  attempted?: boolean;
  run?: { controller: AbortController; done: Promise<void> };
}

const records = new Map<string, PrepRecord>();
const waiting: Array<() => void> = [];
let activeInstalls = 0;
let watchingOwner = false;
const withoutCallerContext = AsyncLocalStorage.snapshot();

class StoppedError extends Error {}

function activeOwnerId(): string | null {
  return getActiveDataOwnerPushStamp().dataOwnerId;
}

function describe(plan: DependencyPlan): Omit<WorktreeDependencyStatus, 'state'> {
  return { manager: plan.manager, command: plan.command, lockfile: plan.lockfile };
}

function assertActive(record: PrepRecord, signal: AbortSignal): void {
  if (signal.aborted || records.get(record.key) !== record || isAppSessionBoundaryPending()
    || activeOwnerId() !== record.ownerId) throw new StoppedError();
}

function forget(record: PrepRecord): void {
  if (records.get(record.key) === record) records.delete(record.key);
}

function askForApproval(record: PrepRecord, plan: DependencyPlan, approval: 'first' | 'changed'): void {
  record.plan = plan;
  record.status = {
    state: 'needs-approval', ...describe(plan), fingerprint: plan.fingerprint, approval,
    scripts: plan.scripts, scriptCount: plan.scriptCount,
  };
}

async function isClaimed(record: PrepRecord): Promise<boolean> {
  const meta = store.getAll().find((entry) => pathKey(entry.path) === record.key);
  if (!meta || meta.generation !== record.generation) throw new StoppedError();
  if (meta.pendingSessionTransfer) return false;
  const client = getCurrentDbClientSnapshot();
  if (!client) return false;
  const [row] = await client.client.drizzle.select({ status: sessions.status }).from(sessions)
    .where(eq(sessions.id, meta.sessionId)).limit(1);
  return row?.status === 'active';
}

async function waitForClaim(record: PrepRecord, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + CLAIM_TIMEOUT_MS;
  for (;;) {
    assertActive(record, signal);
    if (await isClaimed(record)) return true;
    if (Date.now() >= deadline) return false;
    await delay(CLAIM_POLL_MS, undefined, { signal, ref: false });
  }
}

async function withInstallSlot(signal: AbortSignal, run: () => Promise<void>): Promise<void> {
  if (activeInstalls >= MAX_CONCURRENT_INSTALLS) {
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = waiting.indexOf(grant);
        if (index >= 0) waiting.splice(index, 1);
        reject(new StoppedError());
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      waiting.push(grant);
    });
  } else activeInstalls += 1;
  try {
    await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else activeInstalls -= 1;
  }
}

async function install(record: PrepRecord, signal: AbortSignal): Promise<void> {
  const lease = await acquireWorktreeRuntimeLease(`dependencies:${record.key}`, record.root);
  if (!lease) return forget(record);
  let release: Promise<void> | undefined;
  const releaseLease = () => {
    release ??= releaseWorktreeRuntimeLease(lease).catch((error) => {
      log.warn('failed to release dependency preparation lease', error);
    });
    return release;
  };
  let exited = true;
  try {
    assertActive(record, signal);
    if (!record.attempted && await hasInstalledDependencies(record.root)) {
      record.status = { state: 'done' };
      return;
    }
    const plan = await readDependencyPlan(record.root);
    const project = await dependencyProjectKey(record.baseRepo);
    assertActive(record, signal);
    if (!plan) return forget(record);
    const approval = readDependencyApproval(project, plan.fingerprint);
    if (approval !== 'approved') return askForApproval(record, plan, approval);
    record.plan = plan;
    record.status = { state: 'running', ...describe(plan) };
    const result = await runDependencyInstall(record.root, plan, {
      signal,
      onSpawn: (pid) => {
        exited = false;
        record.attempted = true;
        recordWorktreeRuntimeLeaseChild(lease, pid);
      },
      onExited: () => {
        exited = true;
        void releaseLease();
      },
    });
    if (records.get(record.key) !== record) return;
    if (result.ok) record.status = { state: 'done', ...describe(plan) };
    else if (result.cancelled) record.status = { state: 'cancelled', ...describe(plan) };
    else {
      record.status = { state: 'failed', ...describe(plan), failure: result.failure, ...(result.output ? { output: result.output } : {}) };
      log.warn('dependency preparation failed', { manager: plan.manager, failure: result.failure });
    }
  } finally {
    if (exited) await releaseLease();
  }
}

function launch(record: PrepRecord, work: (signal: AbortSignal) => Promise<void>): void {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, record.removed.signal]);
  const run = { controller, done: Promise.resolve() };
  record.run = run;
  run.done = withoutCallerContext(() => work(signal)).catch((error: unknown) => {
    if (records.get(record.key) !== record) return;
    if (signal.aborted) {
      record.status = { state: 'cancelled', ...(record.plan ? describe(record.plan) : {}) };
      return;
    }
    if (error instanceof StoppedError) return forget(record);
    log.warn('dependency preparation stopped', error);
    if (record.plan) record.status = { state: 'failed', ...describe(record.plan), failure: 'start' };
    else forget(record);
  }).finally(() => {
    if (record.run === run) record.run = undefined;
  });
}

function startInstall(record: PrepRecord): void {
  record.status = { state: 'queued', ...(record.plan ? describe(record.plan) : {}) };
  launch(record, (signal) => withInstallSlot(signal, () => install(record, signal)));
}

async function prepare(record: PrepRecord, waitUntilReady: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
  if (!await waitForClaim(record, signal)) return forget(record);
  await waitUntilReady(signal);
  assertActive(record, signal);
  if (await hasInstalledDependencies(record.root)) return forget(record);
  const startedAt = Date.now();
  const plan = await readDependencyPlan(record.root);
  const project = await dependencyProjectKey(record.baseRepo);
  assertActive(record, signal);
  if (!plan) return forget(record);
  const approval = readDependencyApproval(project, plan.fingerprint);
  log.debug('dependency plan checked', { manager: plan.manager, approval, durationMs: Date.now() - startedAt });
  if (approval !== 'approved') return askForApproval(record, plan, approval);
  record.plan = plan;
  record.status = { state: 'queued', ...describe(plan) };
  await withInstallSlot(signal, () => install(record, signal));
}

function watchOwner(): void {
  if (watchingOwner) return;
  watchingOwner = true;
  onAppSessionCommitted(() => {
    const ownerId = activeOwnerId();
    for (const record of [...records.values()]) {
      if (record.ownerId !== ownerId) void removeWorktreeDependencyPrep(record.root);
    }
  });
}

export function scheduleWorktreeDependencyPrep(
  created: WorktreeMeta,
  waitUntilReady: (signal: AbortSignal) => Promise<void>,
): void {
  try {
    schedule(created, waitUntilReady);
  } catch (error) {
    log.warn('failed to schedule dependency preparation', error);
  }
}

function schedule(created: WorktreeMeta, waitUntilReady: (signal: AbortSignal) => Promise<void>): void {
  if (created.pendingCommit || created.ephemeral || created.multibox || created.sparseProfile) return;
  const meta = store.getForRead(created.sessionId) ?? created;
  const key = pathKey(meta.path);
  const ownerId = activeOwnerId();
  if (!key || !ownerId) return;
  const previous = records.get(key);
  if (previous && previous.generation === meta.generation && previous.ownerId === ownerId) return;
  if (previous) void removeWorktreeDependencyPrep(previous.root);
  watchOwner();
  const record: PrepRecord = {
    key, ownerId, root: path.resolve(meta.path), baseRepo: meta.baseRepo, generation: meta.generation,
    removed: new AbortController(), status: { state: 'checking' },
  };
  records.set(key, record);
  launch(record, (signal) => prepare(record, waitUntilReady, signal));
}

export async function removeWorktreeDependencyPrep(worktreePath: string): Promise<void> {
  const key = pathKey(worktreePath);
  const record = key ? records.get(key) : undefined;
  if (!record) return;
  forget(record);
  const done = record.run?.done;
  record.removed.abort();
  await done;
}

export function cancelWorktreeDependencyPrep(
  worktreePath: string,
  expected: { ownerId: string; generation: string },
): Promise<void> | undefined {
  const key = pathKey(worktreePath);
  const record = key ? records.get(key) : undefined;
  if (!key || !record || !expected.ownerId || !expected.generation ||
      record.ownerId !== expected.ownerId || record.generation !== expected.generation ||
      records.get(key) !== record) return;
  forget(record);
  const done = record.run?.done;
  record.removed.abort();
  return done;
}

function recordForSession(sessionId: string): PrepRecord | null {
  if (isAppSessionBoundaryPending()) return null;
  const meta = store.getForRead(sessionId);
  const key = pathKey(meta?.path);
  const record = key ? records.get(key) : undefined;
  return record && record.ownerId === activeOwnerId() && record.generation === meta?.generation ? record : null;
}

export async function readWorktreeDependencyStatus(sessionId: string): Promise<WorktreeDependencyStatus> {
  const record = recordForSession(sessionId);
  if (!record) return NONE;
  if (record.status.state === 'needs-approval' && !record.attempted && await hasInstalledDependencies(record.root)) {
    if (recordForSession(sessionId) !== record) return NONE;
    if (record.status.state === 'needs-approval') forget(record);
  }
  return records.get(record.key) === record ? record.status : NONE;
}

export async function controlWorktreeDependencies(
  request: WorktreeDependencyControl,
  assertWriteAllowed?: () => void,
): Promise<WorktreeDependencyStatus> {
  assertWriteAllowed?.();
  const record = recordForSession(request.sessionId);
  if (!record) return NONE;
  const { state } = record.status;
  if (request.action === 'skip') {
    if (state !== 'needs-approval' && state !== 'failed' && state !== 'cancelled') return record.status;
    forget(record);
    return NONE;
  }
  if (request.action === 'cancel') {
    if (state !== 'queued' && state !== 'running') return record.status;
    const done = record.run?.done;
    record.run?.controller.abort();
    await done;
    return readWorktreeDependencyStatus(request.sessionId);
  }
  if (request.action === 'retry') {
    if (state === 'failed' || state === 'cancelled') startInstall(record);
    return record.status;
  }
  if (state !== 'needs-approval') return record.status;
  if (!record.plan || record.plan.fingerprint !== request.fingerprint) return record.status;
  const plan = await readDependencyPlan(record.root);
  const project = await dependencyProjectKey(record.baseRepo);
  assertWriteAllowed?.();
  if (recordForSession(request.sessionId) !== record) throwIpcError('OWNER_CHANGED', 'Worktree changed before approval');
  if (record.status.state !== 'needs-approval') return record.status;
  if (!plan) {
    forget(record);
    return NONE;
  }
  if (plan.fingerprint !== request.fingerprint) {
    askForApproval(record, plan, 'changed');
    return record.status;
  }
  recordDependencyApproval(project, plan.fingerprint, assertWriteAllowed);
  startInstall(record);
  return record.status;
}

export async function _resetWorktreeDependencyPrepForTests(): Promise<void> {
  await Promise.all([...records.values()].map((record) => removeWorktreeDependencyPrep(record.root)));
}
