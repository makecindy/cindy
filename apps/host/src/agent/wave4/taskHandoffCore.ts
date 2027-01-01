import { lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  isProviderSharePeer, isScopedPeer, isSharedTaskPeer, parseTaskMigrationRequest, TASK_MIGRATION_CHANNEL,
  type TaskMigrationRequest, type TaskMigrationView,
} from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot, tryGetDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { migrationScope, type IncomingMigration, type MigrationRecord } from '../../../../desktop/src/main/task-migration/journal.js';
import { createMoveScope } from '../../../../desktop/src/main/task-migration/moveScopeCore.js';
import { createTaskReceiver } from '../../../../desktop/src/main/task-migration/receiverCore.js';
import { maxRepository } from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import { ownedCopyDirectory, reconcilePeerCopy, samePersistedCopyDirectory } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { restoreTaskBindings } from './taskBindingsCore.js';
import { selectTaskProject, taskProjects } from './taskProjectCore.js';
import { assertCopyRequest, providers, receiveDeviceCopy } from './taskReceiveCore.js';
import { removeTaskTree } from './taskWorkspaceCore.js';
import type { BatchTwoPorts } from './runtimeOwners.js';

export interface TaskDeviceAdmission {
  controllerDeviceId: string;
  signal: AbortSignal;
  assertWritable(): void;
  assertDelivery(): void;
}

type Receipt = TaskMigrationView & {
  peerCopy?: 1; peerMove?: 1; peerArrival?: 1; peerProject?: 1; peerMedia?: 1; peerBindings?: 1;
  handoff?: {
    digest?: string; id: string; sourceDeviceId: string; sourceSessionId: string; move?: boolean;
    continuation?: 'pending' | 'accepted';
  };
};

function revoked(): never { throw new Error('MIGRATION_ACCESS_REVOKED'); }
function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }
function unsupported(): never { throw new Error('MIGRATION_UNSUPPORTED'); }

function permitted(id: string) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !isSharedTaskPeer(id) && !isScopedPeer(id) && !isProviderSharePeer(id);
}

function receipt(deviceId: string, record: IncomingMigration): Receipt {
  const { id, sourceSessionId, sourceDeviceId, stage } = record;
  return {
    supported: true, deviceId, stage,
    handoff: {
      id, sourceSessionId, sourceDeviceId,
      ...(stage === 'active' && record.copyProof && { digest: record.copyProof.digest }),
      ...(stage === 'active' && record.move && { move: true }),
      ...(stage === 'active' && record.move?.autoContinue && { continuation: record.move.continued ? 'accepted' : 'pending' }),
    },
    ...(stage === 'active' && record.move?.restored && { restoredBindings: record.move.restored }),
  };
}

export async function requestDeviceSettlement(raw: unknown, admission: TaskDeviceAdmission, input: {
  profile: string; owner: string; source: Pick<BatchTwoPorts, 'device' | 'captureDeviceAuthority' | 'taskArrival' | 'taskBindings'>;
  verify(): void; writable(): void; admit?(write: boolean): (() => void) | undefined;
}): Promise<Receipt> {
  const request = structuredClone(parseTaskMigrationRequest(raw));
  const release = input.admit?.(request.action === 'preflight' || request.action === 'receive');
  try {
    return await settleDeviceRequest(request, admission, input);
  } finally {
    release?.();
  }
}

async function settleDeviceRequest(request: TaskMigrationRequest, admission: TaskDeviceAdmission,
  input: Parameters<typeof requestDeviceSettlement>[2]): Promise<Receipt> {
  const caller = getDeviceLinkInvokeContext() ?? revoked();
  const peer = admission.controllerDeviceId;
  const self = input.source.device() ?? revoked();
  const db = getCurrentDbClientSnapshot() ?? revoked();
  function authorize() {
    admission.signal.throwIfAborted();
    input.verify();
    if (caller !== getDeviceLinkInvokeContext() || caller.sharedTask || caller.channel !== TASK_MIGRATION_CHANNEL ||
        caller.controllerDeviceId !== peer || !permitted(peer) || !permitted(self) || peer === self ||
        db.userId !== input.owner || db !== getCurrentDbClientSnapshot() || self !== input.source.device()) revoked();
    admission.assertDelivery();
  }
  authorize();
  const authority = input.source.captureDeviceAuthority(peer, 'write', authorize) ?? revoked();
  const journal = migrationScope({ repair: false });
  const root = ownerScopedPath(input.profile, input.owner, 'task-copies');
  if (journal.root !== root) revoked();
  const pins = new Map<string, string>();
  const paths = [path.join(input.profile, 'owners'), path.dirname(root), root, path.join(root, 'receipts')];
  function delivery() {
    authorize();
    authority.assertDeliveryCurrent();
    journal.assertCurrent();
    for (const dir of paths) {
      const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      if (!stat && !pins.has(dir) && (dir === root || dir === paths[3])) continue;
      if (!stat?.isDirectory() || !stat.ino) revoked();
      const key = stat.dev + ':' + stat.ino;
      if (pins.has(dir) && pins.get(dir) !== key) revoked();
      pins.set(dir, key);
    }
  }
  const scope = createMoveScope({
    journal, db: db.client, currentDb: tryGetDbClient, caller, isSharedTaskPeer,
    executor: self, currentExecutor: input.source.device,
    assertController(id) {
      if (id !== peer) revoked();
      delivery();
      input.writable();
      admission.assertWritable();
      authority.check();
    },
  });
  const receiver = createTaskReceiver({
    fs, getSelfDeviceId: () => self,
    getPath(name) {
      if (name !== 'temp') unsupported();
      return tmpdir();
    },
  });
  if (request.action === 'caps') {
    const acpProviders = [...providers()];
    delivery();
    const projects = await taskProjects(scope, receiver, input.profile);
    delivery();
    return { supported: true, deviceId: self, projects,
      ...(request.peerMove === 1 && { taskMove: true, peerMove: 1 as const }),
      agents: acpProviders.length ? ['acp'] : [], acpProviders };
  }
  if (request.action === 'preflight') {
    if (request.resources.repositoryBytes > maxRepository || request.resources.transcriptBytes) unsupported();
    const { targetProject } = request;
    if (targetProject) await selectTaskProject(scope, receiver, input.profile, targetProject);
    await receiver.checkTargetResources(scope, targetProject, targetProject ?? scope.root, request.resources);
    delivery();
    return { supported: true, deviceId: self, peerCopy: 1, peerMove: 1, peerProject: 1, peerMedia: 1,
      ...(input.source.taskArrival && { peerArrival: 1 as const }), ...(input.source.taskBindings?.() && { peerBindings: 1 as const }) };
  }
  if (request.action !== 'receipt' && request.action !== 'cancel-receive' && request.action !== 'receive') unsupported();
  if (request.action === 'receive') assertCopyRequest(request, peer, self);
  const restore = async (record: IncomingMigration, check: () => void) => {
    const owners = input.source.taskBindings?.();
    const { bindings, sourceWorkingDir } = record.move ?? {};
    if (!owners || !bindings || !sourceWorkingDir) throw new Error('MIGRATION_HOST_NOT_READY');
    check();
    return restoreTaskBindings({
      db: db.client, bundle: bindings, sourceSessionId: record.sourceSessionId, sessionId: record.sessionId,
      folders: { from: sourceWorkingDir, to: record.workingDir }, self, owners, check,
    });
  };
  async function discardUnsent(current: { assertCurrent(): void }, record: IncomingMigration, base: string) {
    if (!ownedCopyDirectory(record, base)) conflict();
    current.assertCurrent();
    if (!lstatSync(record.workingDir, { bigint: true, throwIfNoEntry: false })) return;
    if (!samePersistedCopyDirectory(record.workingDir, record.copyProof?.directory)) conflict();
    current.assertCurrent();
    if (record.selectedProject) {
      const tree = (record as { peerTree?: unknown }).peerTree;
      if (typeof tree === 'string') removeTaskTree(record.workingDir, tree, () => current.assertCurrent());
      return;
    }
    await fs.rm(record.workingDir, { recursive: true, force: true });
    current.assertCurrent();
  }
  const result = await receiver.withIncomingLock(scope, request.id, async () => {
    const file = path.join(root, 'receipts', request.id + '.json');
    function revision() {
      scope.assertCurrent();
      if (lstatSync(file + '.bak', { bigint: true, throwIfNoEntry: false })) conflict();
      const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!info) return;
      if (!info.isFile() || !info.ino || info.nlink !== 1n) conflict();
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    }
    let initial = revision();
    const checkJournal = () => { if (initial !== revision()) conflict(); };
    const save = (value: MigrationRecord) => {
      checkJournal();
      scope.save(value);
    };
    const guarded = { ...scope, save(value: MigrationRecord) {
      save(value);
      initial = revision();
      if (!initial || !isDeepStrictEqual(journal.readIncoming(request.id), value)) conflict();
    } };
    let record = receiver.incomingRecord(scope, request, peer);
    if (!!initial !== !!record || (record && record.receiverDeviceId !== self)) conflict();
    if (record && ((record.move && !record.copyProof?.dividerId) || record.workers ||
        (record.stage !== 'cancelled' && !record.copyProof))) conflict();
    const unsent = record?.copyProof && record.stage === 'receiving' && record.commitPending === false ? record : null;
    if (record?.copyProof && !unsent) {
      let assets: (() => void) | undefined;
      const confirmed = await reconcilePeerCopy(scope, request, record, peer, () => self, delivery, check => { assets = check; }, restore);
      if (confirmed.stage !== 'active' || !confirmed.move?.autoContinue || confirmed.move.continued || request.action !== 'receipt') {
        delivery();
        return receipt(self, confirmed);
      }
      const resume = input.source.taskArrival ?? unsupported();
      if (confirmed !== record) initial = revision();
      const current = () => {
        checkJournal();
        delivery();
        assets?.();
      };
      const resumed = await resume(confirmed, current, next => runDeviceLinkInvokeContext(caller, () => guarded.save(next)));
      current();
      return receipt(self, resumed);
    }
    const confirmed = await receiver.committedImport(scope, request.id, record);
    checkJournal();
    if (unsent && request.action === 'receive' && (unsent.selectedProject?.project ?? null) !== request.targetProject) conflict();
    if (unsent && !confirmed && request.action !== 'receipt') await discardUnsent(scope, unsent, root);
    if ((!record || (unsent && !confirmed)) && request.action === 'receive') {
      const { targetProject } = request;
      record = await receiveDeviceCopy(guarded, receiver, request, peer, self, admission.signal, delivery, checkJournal,
        !!input.source.taskArrival, targetProject ? () => selectTaskProject(scope, receiver, input.profile, targetProject) : undefined,
        !!input.source.taskBindings?.());
      checkJournal();
      return receipt(self, await reconcilePeerCopy(scope, request, record, peer, () => self, delivery, undefined, restore));
    }
    if (confirmed) conflict();
    if (revision() !== initial) conflict();
    if (record?.stage === 'cancelled') return receipt(self, record);
    if (request.action === 'receive') unsupported();
    if (request.action === 'receipt') return {
      supported: true as const, deviceId: self,
      handoff: { id: request.id, sourceDeviceId: peer, sourceSessionId: request.sourceSessionId },
    };
    return receipt(self, await receiver.saveCancellation({ ...scope, save }, request, peer, record));
  });
  delivery();
  return result;
}
