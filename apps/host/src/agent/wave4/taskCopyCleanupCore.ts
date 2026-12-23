import { createHash } from 'node:crypto';
import { parsePeerAttachmentRef, parseTaskMigrationRequest, type MigrationFiles } from '@cindy/device-link';
import { copyDigest } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import type { RestoredBindings } from '../../../../desktop/src/main/task-migration/moveBindingsBundle.js';
import { maxRepository } from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import { TaskCopyPeerDiscardError } from '../../device-link/taskCopyPeerAttachmentCore.js';
import { readBindingBasis } from './taskBindingsCore.js';
import type { OutgoingCopy, TaskSettlement } from './taskSendCore.js';

export const peerExpiresParts = (error: unknown) => error instanceof TaskCopyPeerDiscardError && error.peerExpires;

type Outcome = 'complete' | 'cancelled';
type Progress = { files: MigrationFiles | string[]; next: number; outcome?: Outcome };
export type PendingCopy = OutgoingCopy & { peerCleanup?: Progress & { checksum: string } };

function invalid(): never { throw new Error('MIGRATION_JOURNAL_INVALID'); }

function checksumFor(record: OutgoingCopy, owner: string, progress: Progress) {
  return createHash('sha256').update(JSON.stringify([
    owner, record.sourceDeviceId, record.targetDeviceId, record.sessionId, record.id, record.workingDir,
    record.peerCopyDigest, progress.files, progress.next, progress.outcome,
    ...(record.move ? [record.peerMove, record.autoContinue] : []),
    ...(record.peerGit !== undefined ? [record.peerGit] : []),
    ...(record.peerImages !== undefined ? [record.peerImages] : []),
    ...(record.peerBindings !== undefined || record.bindingBasis !== undefined ? [record.peerBindings ?? null, record.bindingBasis ?? null] : []),
  ])).digest('hex');
}

export function withCopyCleanup(record: OutgoingCopy, owner: string, progress: Progress): PendingCopy {
  return { ...record, peerCleanup: { ...progress, checksum: checksumFor(record, owner, progress) } };
}

function unsentDigest(refs: string[]) {
  return 'unsent:' + createHash('sha256').update(JSON.stringify(refs)).digest('hex');
}

export function abortedUpload(record: OutgoingCopy, owner: string, refs: string[]) {
  return withCopyCleanup({ ...record, peerCopyDigest: unsentDigest(refs) }, owner, { files: refs, next: 0 });
}

export function interruptedUploadRefs(record: PendingCopy, owner: string): readonly string[] | undefined {
  if (!record.peerCleanup || !Array.isArray(record.peerCleanup.files)) return undefined;
  const plan = checkManifest(record, owner);
  return plan.outcome ? undefined : plan.refs;
}

function checkManifest(record: PendingCopy, owner: string) {
  const pending = record.peerCleanup ?? invalid();
  const { files, next, outcome, checksum } = pending;
  if (record.stage !== 'transferring' || record.workers || record.finalized || record.waitingForTurn !== undefined || record.peerWait ||
      (record.targetProject !== null && (typeof record.targetProject !== 'string' || !record.targetProject)) ||
      (record.move ? record.move !== true || !/^[a-f0-9]{64}$/.test(record.peerMove ?? '') || typeof record.autoContinue !== 'boolean'
        : record.peerMove !== undefined || record.autoContinue !== undefined) ||
      record.targetSessionId !== record.id || !Number.isSafeInteger(next) || next < 0 ||
      (outcome !== undefined && outcome !== 'complete' && outcome !== 'cancelled') || (next && !outcome) ||
      checksum !== checksumFor(record, owner, pending)) invalid();
  const git = record.peerGit;
  if (git !== undefined && (!record.move || !git || typeof git !== 'object' || Object.keys(git).length !== 3 ||
      ![git.stamp, git.recovery].every(value => /^[a-f0-9]{64}$/.test(value ?? '')) || typeof git.database !== 'string' ||
      (!Array.isArray(files) && !files.repository))) invalid();
  const images = record.peerImages;
  if (images !== undefined && (Array.isArray(files) || !Array.isArray(images) || images.length > 128 ||
      new Set(images).size !== images.length ||
      images.some(url => typeof url !== 'string' || !/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.(?:png|webp|jpg)$/.test(url)))) invalid();
  checkBindingMark(record);
  const tickets = new Set<string>();
  const take = (ref: string, sha256?: string, size?: number) => {
    const peer = parsePeerAttachmentRef(ref);
    if (!peer || typeof peer.ticket !== 'string' || tickets.has(peer.ticket) ||
        (sha256 !== undefined && (peer.sha256 !== sha256 || peer.size !== size))) invalid();
    tickets.add(peer.ticket);
    return ref;
  };
  if (Array.isArray(files)) {
    if (record.peerCopyDigest !== unsentDigest(files) || !files.length || files.length > 1024 ||
        next > files.length || outcome === 'complete') invalid();
    return { files, refs: files.map(ref => take(ref)), next, outcome, receive: undefined };
  }
  const receive = parseTaskMigrationRequest({
    action: 'receive', id: record.id, sourceSessionId: record.sessionId, targetProject: record.targetProject, files,
  });
  if (receive.action !== 'receive' || copyDigest(receive) !== record.peerCopyDigest ||
      Object.keys(files).length !== (files.repository ? 4 : 3) || (files.repository && (!git || files.repository.size > maxRepository)) ||
      files.session.size > 32 * 1024 ** 2 || files.workspace.size > 72 * 1024 ** 2 || files.manifest.size > 8 * 1024 ** 2) invalid();
  const refs: string[] = [];
  for (const file of [files.session, files.workspace, files.manifest, ...(files.repository ? [files.repository] : [])]) {
    const parts = 'parts' in file ? file.parts : [file];
    if (parts.length > 256) invalid();
    for (const part of parts) refs.push(take(part.ref, part.sha256, part.size));
  }
  if (next > refs.length) invalid();
  return { files, refs, next, outcome, receive };
}

export function checkBindingMark(record: OutgoingCopy) {
  if (record.peerBindings !== undefined && (!record.move || !/^[a-f0-9]{64}$/.test(record.peerBindings) || !record.bindingBasis))
    invalid();
  if (record.bindingBasis === undefined) return;
  if (!record.move) invalid();
  try {
    readBindingBasis(record.bindingBasis, record.sessionId);
  } catch {
    invalid();
  }
}

export async function settleTaskCopy(input: {
  owner: string; record: PendingCopy; settlement: TaskSettlement;
  cancel: boolean; retry?: boolean; signal: AbortSignal; check(): void; publish(record: OutgoingCopy): void;
  finishMove?(record: OutgoingCopy, check: () => void, restored?: RestoredBindings): Promise<Partial<OutgoingCopy> | void>;
  beforeResend?(): Promise<() => void>;
}): Promise<OutgoingCopy> {
  const { settlement, owner, signal } = input;
  const { error, ...record } = input.record;
  const preSend = () => {
    signal.throwIfAborted();
    input.check();
    settlement.writable();
  };
  preSend();
  const plan = 'peerCleanup' in record ? checkManifest(record, owner) : undefined;
  if (!plan && (record.peerCopyDigest !== undefined || record.move)) invalid();
  if (plan && settlement.peer !== record.targetDeviceId) invalid();
  const resend = input.retry && !input.cancel && plan && !plan.outcome ? plan.receive : undefined;
  if (resend && !input.beforeResend) invalid();
  if (resend && error) input.publish(record);
  const result = await settlement.settle(input.cancel && !plan?.outcome, preSend, record, resend, resend && input.beforeResend);
  preSend();
  if (!result.stage) {
    input.publish({ ...record, error: result.refusal });
    throw new Error(result.refusal);
  }
  const { stage, restored } = result;
  if (plan) {
    if ((plan.outcome && plan.outcome !== stage) || (Array.isArray(plan.files) && stage !== 'cancelled')) invalid();
    const save = (next: number) => input.publish(withCopyCleanup(record, owner, { files: plan.files, next, outcome: stage }));
    if (!plan.outcome) save(0);
    for (let i = plan.next; i < plan.refs.length; i++) {
      preSend();
      try {
        await settlement.link.discardTaskMigrationFile(record.targetDeviceId, plan.refs[i], { preSend, signal, handoffId: record.id });
      } catch (error) {
        if (!peerExpiresParts(error)) throw error;
        preSend();
        save(plan.refs.length);
        break;
      }
      preSend();
      save(i + 1);
    }
  }
  preSend();
  const { peerCleanup, ...rest } = record;
  if (record.move && stage === 'complete') {
    if (!plan?.receive || !input.finishMove) invalid();
    const finished = await input.finishMove(rest, preSend, restored);
    preSend();
    return { ...rest, ...finished, stage, finalized: true };
  }
  return { ...rest, stage };
}
