import { createHash } from 'node:crypto';
import {
  isSharedTaskPeer, parsePeerAttachmentRef, parseTaskMigrationRequest, TASK_MIGRATION_CHANNEL,
  type MigrationFile, type MigrationFileRef, type MigrationResources, type TaskMigrationRequest, type TaskMigrationView,
} from '@cindy/device-link';
import { copyDigest } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import type { MigrationRecord } from '../../../../desktop/src/main/task-migration/journal.js';
import type { RepositoryProof } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import type { RestoredBindings, TaskMoveBindingsBundle } from '../../../../desktop/src/main/task-migration/moveBindingsBundle.js';
import { readRestoredBindings, type GoalBeforeStop } from './taskBindingsCore.js';
import { taskPeerRefusal } from './taskCopyWindowCore.js';
import { abortedUpload, peerExpiresParts, withCopyCleanup, type PendingCopy } from './taskCopyCleanupCore.js';
import { captureTaskSnapshot } from './taskSnapshotCore.js';
import type { TaskWait } from './taskWaitingCore.js';

export type OutgoingCopy = Extract<MigrationRecord, { kind: 'outgoing' }> & {
  peerCopyDigest?: string; peerMove?: string; peerWait?: TaskWait; peerWaitError?: string;
  peerGit?: RepositoryProof; peerImages?: string[]; peerBindings?: string; goalBeforeStop?: GoalBeforeStop;
};
export type CopyProgress = NonNullable<TaskMigrationView['progress']>;
type Guard = (() => void) & { assertDeliveryCurrent?(): void };
type Reply = { ok: true; result: unknown } | { ok: false; error?: unknown };

export interface TaskCopySourceLink {
  getSelfDeviceId(): string | null | undefined;
  captureRemoteAgentAccess(peer: string, readOnly?: boolean): Guard;
  invokeTaskMigration(device: string, channel: string, args: unknown[], options?: { preSend?(): void }): Promise<Reply>;
  uploadTaskMigrationFile(device: string, body: Buffer,
    options: { preSend(): void; signal: AbortSignal; handoffId?: string; beforeFinish?(ref: string): void; onProgress?(bytes: number): void }): Promise<string>;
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

export async function sendTaskCopy(input: Omit<Parameters<typeof captureTaskSnapshot>[0], 'handoffId' | 'move'> & {
  owner: string; record: OutgoingCopy; settlement: TaskSettlement; publish(record: OutgoingCopy): void;
  bindings?: TaskMoveBindingsBundle;
  beginUpload(): void;
  beforeReceive(): void;
  settle(record: PendingCopy): Promise<OutgoingCopy>;
  report?(progress: CopyProgress): void;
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
  const snapshot = await captureTaskSnapshot({
    ...input, handoffId: id, check: preSend, ...(record.move && { move: {
      autoContinue: record.autoContinue === true, ...(input.bindings && { bindings: input.bindings }),
    } }),
  });
  await preflightTaskCopy(record, settlement, snapshot.resources, preSend, snapshot.images.length);
  const sending = () => { preSend(); snapshot.checkAssets(); };
  const totalBytes = snapshot.resources.transferBytes;
  const startedAt = Date.now();
  let completed = 0;
  let sentBytes = 0;
  const sent = (partBytes: number) => {
    sentBytes = Math.min(totalBytes, Math.max(sentBytes, completed + partBytes));
    input.report?.({
      phase: 'sending', sentBytes, totalBytes, bytesPerSecond: (sentBytes * 1000) / Math.max(1, Date.now() - startedAt),
    });
  };
  sent(0);
  const issued = new Map<string, string>();
  let recorded = false;
  async function uploadPart(part: Buffer): Promise<MigrationFileRef> {
    const size = part.length;
    const sha256 = createHash('sha256').update(part).digest('hex');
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
    const beforeFinish = (ref: string) => {
      if (!open || attempted) failed();
      attempted = true;
      stage(ref);
      prepared = ref;
    };
    let ref: string;
    try {
      ref = await link.uploadTaskMigrationFile(peer, part, Object.freeze({
        preSend: sending, signal, handoffId: id, beforeFinish,
        onProgress: (bytes: number) => { if (open) sent(Math.min(size, bytes)); },
      }));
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
    completed += size;
    sent(0);
    return { ref, sha256, size };
  }
  async function send(bytes: Buffer): Promise<MigrationFile> {
    const parts: MigrationFileRef[] = [];
    const step = 4 * 1024 ** 2;
    for (let offset = 0; offset < bytes.length; offset += step) {
      preSend();
      parts.push(await uploadPart(bytes.subarray(offset, offset + step)));
    }
    return parts.length === 1 ? parts[0] : { size: bytes.length, parts };
  }
  try {
    await snapshot.confirm();
    preSend();
    input.beginUpload();
    const files = {
      session: await send(snapshot.session),
      workspace: await send(snapshot.workspace),
      manifest: await send(snapshot.manifest),
      ...(snapshot.repository && { repository: await send(snapshot.repository) }),
    };
    input.report?.({ phase: 'finishing', sentBytes, totalBytes, bytesPerSecond: 0 });
    await snapshot.confirm();
    const receive = parseTaskMigrationRequest({ action: 'receive', id, sourceSessionId, targetProject: record.targetProject, files });
    if (receive.action !== 'receive') failed();
    preSend();
    const pending = withCopyCleanup({ ...record, peerCopyDigest: copyDigest(receive), peerImages: snapshot.images }, input.owner, { files, next: 0 });
    input.beforeReceive();
    input.publish(pending);
    recorded = true;
    preSend();
    await settlement.receive(receive, sending);
    return await input.settle(pending);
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
