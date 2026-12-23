import { createHash } from 'node:crypto';
import {
  SNAPSHOT_RETENTION_MS, isSharedTaskPeer, parsePeerAttachmentRef, parseTaskMigrationRequest, TASK_MIGRATION_CHANNEL,
  type ChunkProbePart, type MigrationFile, type MigrationFileRef, type MigrationResources, type TaskMigrationRequest,
  type TaskMigrationView,
} from '@cindy/device-link';
import { activeOwnerScopeKey, onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { memoryBudget } from '../../../../desktop/src/main/task-migration/resources.js';
import { copyDigest } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import type { MigrationRecord } from '../../../../desktop/src/main/task-migration/journal.js';
import type { RepositoryProof } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import type { RestoredBindings, TaskMoveBindingsBundle } from '../../../../desktop/src/main/task-migration/moveBindingsBundle.js';
import { readRestoredBindings } from './taskBindingsCore.js';
import { taskPeerRefusal } from './taskCopyWindowCore.js';
import { abortedUpload, peerExpiresParts, withCopyCleanup, type PendingCopy } from './taskCopyCleanupCore.js';
import { captureTaskSnapshot } from './taskSnapshotCore.js';
import type { TaskWait } from './taskWaitingCore.js';

export type OutgoingCopy = Extract<MigrationRecord, { kind: 'outgoing' }> & {
  peerCopyDigest?: string; peerMove?: string; peerWait?: TaskWait; peerWaitError?: string;
  peerGit?: RepositoryProof; peerImages?: string[]; peerBindings?: string;
};
type Guard = (() => void) & { assertDeliveryCurrent?(): void };
type Reply = { ok: true; result: unknown } | { ok: false; error?: unknown };

export interface TaskCopySourceLink {
  getSelfDeviceId(): string | null | undefined;
  captureRemoteAgentAccess(peer: string, readOnly?: boolean): Guard;
  invokeTaskMigration(device: string, channel: string, args: unknown[], options?: { preSend?(): void }): Promise<Reply>;
  uploadTaskMigrationFile(device: string, body: Buffer,
    options: { preSend(): void; signal: AbortSignal; handoffId?: string; beforeFinish?(ref: string): void }): Promise<string>;
  probeTaskMigrationParts?(device: string, parts: ChunkProbePart[],
    options: { preSend(): void; signal: AbortSignal; handoffId?: string }): Promise<Set<string>>;
  discardTaskMigrationFile(device: string, ref: string, options: { preSend(): void; signal?: AbortSignal; handoffId?: string }): Promise<unknown>;
  trackTaskMigrationActivity?(admit: boolean): () => void;
}

type Receipt = TaskMigrationView & {
  handoff?: {
    digest?: string; id: string; sourceDeviceId: string; sourceSessionId: string; move?: boolean; workers?: unknown;
    continuation?: unknown;
  };
};
type Plan = TaskMigrationView & {
  peerCopy?: unknown; peerMove?: unknown; peerArrival?: unknown; peerProject?: unknown; peerMedia?: unknown; peerBindings?: unknown;
};

function revoked(): never { throw new Error('MIGRATION_ACCESS_REVOKED'); }
function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }
function failed(): never { throw new Error('MIGRATION_TRANSFER_FAILED'); }

export function captureTaskPeer(peer: string, current: () => TaskCopySourceLink | null | undefined) {
  const link = current() ?? revoked();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(peer) || isSharedTaskPeer(peer) || peer === link.getSelfDeviceId()) revoked();
  const guard = link.captureRemoteAgentAccess(peer, false);
  function delivery() {
    if (link !== current()) revoked();
    if (guard.assertDeliveryCurrent) guard.assertDeliveryCurrent();
    else guard();
  }
  function checkWaiting() {
    if (link !== current()) throw new Error('MIGRATION_TARGET_UNREACHABLE');
    guard();
    try { delivery(); } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'PERMISSION_DENIED') throw error;
      throw new Error('MIGRATION_TARGET_UNREACHABLE');
    }
  }
  return { delivery, link, peer, checkWaiting, writable() { delivery(); guard(); } };
}

export type TaskSettlement = ReturnType<typeof captureTaskSettlement>;

export function captureTaskSettlement(record: OutgoingCopy, current: () => TaskCopySourceLink | null | undefined) {
  const captured = captureTaskPeer(record.targetDeviceId, current);
  const { link, peer } = captured;
  let refusal: string | undefined;
  async function receive(request: Extract<TaskMigrationRequest, { action: 'receive' }>, preSend: () => void) {
    const reply = await link.invokeTaskMigration(peer, TASK_MIGRATION_CHANNEL, [request], { preSend });
    refusal = reply.ok === false ? taskPeerRefusal(reply.error) : undefined;
  }
  return {
    ...captured,
    receive,
    async settle(cancel: boolean, check: () => void, expected: OutgoingCopy, resend?: TaskMigrationRequest, beforeResend?: () => Promise<() => void>) {
      const preSend = () => { check(); captured.writable(); };
      const { id, sessionId: sourceSessionId, sourceDeviceId } = record;
      let restored: RestoredBindings | undefined;
      if (expected.id !== id || expected.sessionId !== sourceSessionId || expected.targetDeviceId !== peer) conflict();
      const query = async (action: 'receipt' | 'cancel-receive') => {
        preSend();
        const reply = await link.invokeTaskMigration(peer, TASK_MIGRATION_CHANNEL, [{ action, id, sourceSessionId }], { preSend });
        preSend();
        if (!reply.ok) {
          if (cancel && taskPeerRefusal(reply.error) === 'MIGRATION_HOST_NOT_READY') throw new Error('MIGRATION_HOST_NOT_READY');
          throw new Error('MIGRATION_OUTCOME_UNKNOWN');
        }
        const value = reply.result as Receipt;
        if (value?.supported !== true || value.deviceId !== peer) conflict();
        const proof = value.handoff;
        if (proof && (proof.id !== id || proof.sourceDeviceId !== sourceDeviceId || proof.sourceSessionId !== sourceSessionId ||
            (proof.move !== undefined && typeof proof.move !== 'boolean') || proof.workers !== undefined)) conflict();
        if (value.stage === 'active') {
          if (proof?.digest !== undefined && proof.digest !== expected.peerCopyDigest) conflict();
          if (!!proof?.move !== !!expected.move) conflict();
          if (expected.move && expected.autoContinue) {
            if (proof?.continuation !== 'accepted') throw new Error('MIGRATION_OUTCOME_UNKNOWN');
          } else if (proof?.continuation !== undefined) conflict();
          if (!expected.peerBindings) {
            if (value.restoredBindings !== undefined) conflict();
          } else if (value.restoredBindings === undefined) throw new Error('MIGRATION_OUTCOME_UNKNOWN');
          else restored = readRestoredBindings(value.restoredBindings, sourceSessionId, expected.bindingBasis ?? conflict());
        } else if ((value.stage !== undefined && value.stage !== 'receiving' && value.stage !== 'cancelled') ||
            proof?.move || proof?.continuation !== undefined || value.restoredBindings !== undefined) conflict();
        return value.stage;
      };
      let stage = await query('receipt');
      if (cancel && (!stage || stage === 'receiving')) stage = await query('cancel-receive');
      else if (!cancel && !stage && resend) {
        if (resend.action !== 'receive' || resend.id !== id || resend.sourceSessionId !== sourceSessionId ||
            copyDigest(resend) !== expected.peerCopyDigest) conflict();
        preSend();
        const assets = await (beforeResend ?? conflict)();
        const resending = () => { preSend(); assets(); };
        resending();
        await receive(resend, resending);
        stage = await query('receipt');
      }
      if (!stage && refusal) return { refusal };
      if (stage === 'cancelled') return { stage: 'cancelled' as const, restored: undefined };
      if (stage === 'active' && (!expected.move || (expected.peerMove && expected.peerCopyDigest)))
        return { stage: 'complete' as const, ...(restored && { restored }) };
      throw new Error('MIGRATION_OUTCOME_UNKNOWN');
    },
  };
}

function uncertainRef(error: unknown, peer: string, id: string) {
  if (!(error instanceof Error) || !('uncertainRemote' in error) || error.uncertainRemote !== true) return;
  if (!('peerDeviceId' in error) || error.peerDeviceId !== peer ||
      !('handoffId' in error) || error.handoffId !== id || !('ref' in error) || typeof error.ref !== 'string') failed();
  const parsed = parsePeerAttachmentRef(error.ref);
  if (!parsed || !('ticket' in error) || error.ticket !== parsed.ticket ||
      !('sha256' in error) || error.sha256 !== parsed.sha256 || !('size' in error) || error.size !== parsed.size) failed();
  return error.ref;
}

export async function preflightTaskCopy(
  record: OutgoingCopy, settlement: TaskSettlement, resources: MigrationResources, preSend: () => void, images = 0,
  bindings = !!record.peerBindings,
) {
  preSend();
  const reply = await settlement.link.invokeTaskMigration(settlement.peer, TASK_MIGRATION_CHANNEL, [
    { action: 'preflight', targetProject: record.targetProject, resources },
  ], { preSend });
  preSend();
  if (!reply.ok) throw new Error(taskPeerRefusal(reply.error));
  const plan = reply.result as Plan;
  if (!plan || plan.supported !== true || plan.deviceId !== settlement.peer || (record.targetProject && plan.peerProject !== 1) ||
      (record.move && !acceptsMove(plan, record.autoContinue === true)) || (images && plan.peerMedia !== 1) ||
      (bindings && (!record.move || plan.peerBindings !== 1)) ||
      (resources.repositoryBytes && (!record.move || plan.peerCopy !== 1))) throw new Error('MIGRATION_UNSUPPORTED');
}

export function acceptsMove(plan: Plan, autoContinue: boolean) {
  return plan.peerCopy === 1 && plan.peerMove === 1 && (!autoContinue || plan.peerArrival === 1);
}

type Snapshot = Awaited<ReturnType<typeof captureTaskSnapshot>>;
type SnapshotBytes = Omit<Snapshot, 'confirm' | 'checkAssets'>;

export function createInterruptedSnapshots(lifetime: AbortSignal) {
  const saved = new Map<string, { bytes: SnapshotBytes; clear(): void }>();
  let total = 0;
  const clear = (id: string) => saved.get(id)?.clear();
  return {
    clear,
    get(id: string, fingerprint: string) {
      const entry = saved.get(id);
      if (entry?.bytes.fingerprint === fingerprint) return entry.bytes;
      clear(id);
      return undefined;
    },
    keep(id: string, bytes: SnapshotBytes) {
      if (lifetime.aborted || saved.has(id)) return;
      const limit = Math.min(128 * 1024 ** 2, Math.floor(memoryBudget() / 2));
      const size = bytes.resources.transferBytes;
      if (size > limit) return;
      for (const key of saved.keys()) {
        if (saved.size < 8 && total + size <= limit) break;
        clear(key);
      }
      const drop = () => {
        if (!saved.delete(id)) return;
        total -= size;
        clearTimeout(timer);
        unsubscribe();
        lifetime.removeEventListener('abort', drop);
      };
      const timer = setTimeout(drop, SNAPSHOT_RETENTION_MS);
      timer.unref();
      const unsubscribe = onAppSessionInvalidated(drop);
      lifetime.addEventListener('abort', drop, { once: true });
      total += size;
      saved.set(id, { bytes, clear: drop });
    },
  };
}

export async function sendTaskCopy(input: Omit<Parameters<typeof captureTaskSnapshot>[0], 'handoffId' | 'move'> & {
  owner: string; record: OutgoingCopy; settlement: TaskSettlement; publish(record: OutgoingCopy): void;
  snapshots: ReturnType<typeof createInterruptedSnapshots>;
  priorRefs?: readonly string[];
  bindings?: TaskMoveBindingsBundle;
  beginUpload(): void;
  beforeReceive(): void;
  settle(record: PendingCopy): Promise<OutgoingCopy>;
}) {
  const { record, settlement, signal } = input;
  const { link } = settlement;
  const { targetDeviceId: peer, sessionId: sourceSessionId, id } = record;
  const preSend = () => {
    signal.throwIfAborted();
    input.check();
    settlement.writable();
  };
  preSend();
  if (!!record.move !== (typeof record.autoContinue === 'boolean') || (record.move && !record.peerMove) ||
      !!record.peerBindings !== !!input.bindings) failed();
  const ownerScope = activeOwnerScopeKey();
  const { confirm, checkAssets, ...fresh } = await captureTaskSnapshot({
    ...input, handoffId: id, check: preSend, ...(record.move && { move: {
      autoContinue: record.autoContinue === true, ...(input.bindings && { bindings: input.bindings }),
    } }),
  });
  preSend();
  const bytes = (input.priorRefs && input.snapshots.get(id, fresh.fingerprint)) ?? fresh;
  const snapshot = { ...bytes, confirm, checkAssets };
  await preflightTaskCopy(record, settlement, snapshot.resources, preSend, snapshot.images.length);
  const sending = () => { preSend(); snapshot.checkAssets(); };
  const issued = new Map<string, string>();
  let recorded = false;
  type PartPlan = { part: Buffer; sha256: string; size: number; reusable?: { ref: string; ticket: string } };
  const prior = new Map<string, Array<{ ref: string; ticket: string }>>();
  const priorTickets = new Set<string>();
  for (const ref of input.priorRefs ?? []) {
    const parsed = parsePeerAttachmentRef(ref);
    if (!parsed || typeof parsed.ticket !== 'string' || priorTickets.has(parsed.ticket)) continue;
    priorTickets.add(parsed.ticket);
    const key = `${parsed.sha256}:${parsed.size}`;
    const queue = prior.get(key);
    if (queue) queue.push({ ref, ticket: parsed.ticket });
    else prior.set(key, [{ ref, ticket: parsed.ticket }]);
  }
  function planFile(bytes: Buffer): PartPlan[] {
    const plans: PartPlan[] = [];
    const step = 4 * 1024 ** 2;
    for (let offset = 0; offset < bytes.length; offset += step) {
      const part = bytes.subarray(offset, offset + step);
      const sha256 = createHash('sha256').update(part).digest('hex');
      const candidate = prior.get(`${sha256}:${part.length}`)?.shift();
      plans.push({ part, sha256, size: part.length, ...(candidate ? { reusable: candidate } : {}) });
    }
    return plans;
  }
  async function uploadPart(plan: PartPlan): Promise<MigrationFileRef> {
    const { part, size, sha256 } = plan;
    let open = true;
    let attempted = false;
    let prepared: string | undefined;
    function validate(ref: string) {
      preSend();
      const parsed = parsePeerAttachmentRef(ref);
      if (settlement.peer !== peer || !parsed || parsed.sha256 !== sha256 || parsed.size !== size ||
          typeof parsed.ticket !== 'string' || issued.has(parsed.ticket)) failed();
      return parsed.ticket;
    }
    function stage(ref: string) {
      const ticket = validate(ref);
      input.publish(abortedUpload(record, input.owner, [...issued.values(), ref]));
      recorded = true;
      issued.set(ticket, ref);
      preSend();
    }
    if (plan.reusable) {
      return { ref: plan.reusable.ref, sha256, size };
    }
    const beforeFinish = (ref: string) => {
      if (!open || attempted) failed();
      attempted = true;
      stage(ref);
      prepared = ref;
    };
    let ref: string;
    try {
      ref = await link.uploadTaskMigrationFile(peer, part, Object.freeze({ preSend: sending, signal, handoffId: id, beforeFinish }));
    } catch (error) {
      open = false;
      if (!attempted) {
        const uncertain = uncertainRef(error, peer, id);
        if (uncertain) stage(uncertain);
      }
      throw error;
    } finally {
      open = false;
    }
    preSend();
    if (attempted) {
      if (!prepared || ref !== prepared) failed();
    } else if (recorded) stage(ref);
    else issued.set(validate(ref), ref);
    return { ref, sha256, size };
  }
  async function send(plans: PartPlan[]): Promise<MigrationFile> {
    const parts: MigrationFileRef[] = [];
    for (const plan of plans) {
      preSend();
      parts.push(await uploadPart(plan));
    }
    return parts.length === 1 ? parts[0] : { size: plans.reduce((total, plan) => total + plan.size, 0), parts };
  }
  try {
    await snapshot.confirm();
    preSend();
    input.beginUpload();
    const plans = {
      session: planFile(snapshot.session),
      workspace: planFile(snapshot.workspace),
      manifest: planFile(snapshot.manifest),
      ...(snapshot.repository && { repository: planFile(snapshot.repository) }),
    };
    const grouped = [plans.session, plans.workspace, plans.manifest, ...(plans.repository ? [plans.repository] : [])];
    const probeParts: ChunkProbePart[] = [];
    for (const group of grouped) {
      for (const plan of group) {
        if (plan.reusable) probeParts.push({ ticket: plan.reusable.ticket, sha256: plan.sha256, size: plan.size });
      }
    }
    let present = new Set<string>();
    if (probeParts.length && typeof link.probeTaskMigrationParts === 'function') {
      preSend();
      const probed = await link.probeTaskMigrationParts(
        peer, probeParts, Object.freeze({ preSend: sending, signal, handoffId: id }),
      ).catch(() => null);
      signal.throwIfAborted();
      present = probed instanceof Set ? probed : new Set<string>();
    }
    for (const group of grouped) {
      for (const plan of group) {
        if (plan.reusable && !present.has(plan.reusable.ticket)) plan.reusable = undefined;
        if (plan.reusable) issued.set(plan.reusable.ticket, plan.reusable.ref);
      }
    }
    recorded = issued.size > 0;
    for (const ref of input.priorRefs ?? []) {
      const ticket = parsePeerAttachmentRef(ref)?.ticket;
      if (ticket && issued.has(ticket)) continue;
      sending();
      try {
        await link.discardTaskMigrationFile(peer, ref, { preSend: sending, signal, handoffId: id });
      } catch (error) {
        if (!peerExpiresParts(error)) throw error;
        break;
      }
    }
    const files = {
      session: await send(plans.session),
      workspace: await send(plans.workspace),
      manifest: await send(plans.manifest),
      ...(plans.repository && { repository: await send(plans.repository) }),
    };
    await snapshot.confirm();
    const receive = parseTaskMigrationRequest({ action: 'receive', id, sourceSessionId, targetProject: record.targetProject, files });
    if (receive.action !== 'receive') failed();
    preSend();
    const pending = withCopyCleanup({ ...record, peerCopyDigest: copyDigest(receive), peerImages: snapshot.images }, input.owner, { files, next: 0 });
    input.beforeReceive();
    input.publish(pending);
    input.snapshots.clear(id);
    recorded = true;
    issued.clear();
    preSend();
    await settlement.receive(receive, sending);
    return await input.settle(pending);
  } catch (error) {
    if (recorded && issued.size && !signal.aborted && ownerScope === activeOwnerScopeKey()) input.snapshots.keep(id, bytes);
    throw error;
  } finally {
    if (!recorded && issued.size) {
      for (const [ticket, ref] of issued) {
        preSend();
        try {
          await link.discardTaskMigrationFile(peer, ref, { preSend, signal, handoffId: id });
          issued.delete(ticket);
        } catch (error) {
          if (peerExpiresParts(error)) break;
          preSend();
          input.publish(abortedUpload(record, input.owner, [...issued.values()]));
          throw error;
        }
      }
    }
  }
}
