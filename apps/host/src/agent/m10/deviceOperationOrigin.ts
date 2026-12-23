import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { isScopedPeer } from '@cindy/device-link';
import { assertProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { currentDeviceOperation, runDeviceCommand } from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { captureTemplatePeer, templateCreateChannel } from '../../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { assembleScheduleTemplate } from '../../assembly/schedule-template-stage5.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { assertHostTaskOwner, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Check = () => void;
type DeviceChannel = 'desktop-cmd:run' | typeof templateCreateChannel | 'maker:worker-roles:get' | 'maker:worker-roles:apply';

export interface OperationSource {
  readonly connection: object;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

export interface OperationAdmission extends DomainAdmissionLease {
  assertDeliveryCurrent?(): void;
}

export interface OperationAuthority extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  admission(): OperationAdmission | null;
  document(request: HostIpcHandlerContext): OperationSource | null;
  controller(peer: string): OperationSource | null;
}

function denied(): never {
  throw new Error('[PERMISSION_DENIED] Original request is no longer authorized');
}

function captureScope(ports: OperationAuthority, source: OperationSource, verify: Check) {
  const owner = { ...ports.readOwnerStamp() };
  if (!owner.dataOwnerId || !source.connection) denied();
  const hold = ports.profileHoldGeneration();
  const profile = ports.profileDir;
  const admission = ports.admission();
  const lease = captureDomainAdmission(profile, admission);
  const sourceDelivery: Check = typeof source.assertDeliveryCurrent === 'function'
    ? () => source.assertDeliveryCurrent!() : () => source.assertCurrent();
  const leaseDelivery: Check = typeof admission?.assertDeliveryCurrent === 'function'
    ? () => admission.assertDeliveryCurrent!() : lease;
  const scoped = (sourceCheck: Check, leaseCheck: Check) => () => {
    verify();
    sourceCheck();
    assertHostTaskOwner(ports, owner);
    if (profile !== ports.profileDir) denied();
    leaseCheck();
  };
  const admit = scoped(() => source.assertCurrent(), lease);
  const deliver = scoped(sourceDelivery, leaseDelivery);
  const check = () => {
    admit();
    ports.assertWritable();
    if (ports.profileHoldGeneration() !== hold) denied();
  };
  check();
  return { owner, connection: source.connection, admit, deliver, check };
}

export function current(check: Check) {
  try { check(); return true; } catch { return false; }
}

export function captureWindow(ports: OperationAuthority, request: HostIpcHandlerContext) {
  if (getDeviceLinkInvokeContext() || !request.nativeHostInstance || !request.callerDocument) denied();
  const { callerDocument, nativeHostInstance } = request;
  const source = ports.document(request);
  if (!source) denied();
  const { connection } = source;
  const scope = captureScope(ports, source, () => {
    request.signal.throwIfAborted();
    request.assertCallerAuthorized?.();
    assertHostTaskOwner(ports, request.owner);
    if (request.callerDocument !== callerDocument || request.nativeHostInstance !== nativeHostInstance ||
        ports.document(request)?.connection !== connection) denied();
  });
  request.registerReplyCheck?.(() => current(scope.deliver));
  return scope;
}

export function captureDevice(ports: OperationAuthority, channel: DeviceChannel) {
  const origin = getDeviceLinkInvokeContext();
  if (!origin || origin.channel !== channel || origin.sharedTask) denied();
  const peer = origin.controllerDeviceId;
  if (!peer || isScopedPeer(peer)) denied();
  const operation = currentDeviceOperation();
  const preference = origin.assertWorkerPreferenceAccess;
  const roles = channel === 'maker:worker-roles:get' || channel === 'maker:worker-roles:apply';
  if (roles ? !preference : !operation) denied();
  const source = ports.controller(peer);
  if (!source) denied();
  const { connection } = source;
  const scope = captureScope(ports, source, () => {
    if (origin.channel !== channel || origin.controllerDeviceId !== peer || origin.sharedTask ||
        ports.controller(peer)?.connection !== connection) denied();
    if (roles) preference!();
    else operation!();
  });
  const check = () => {
    if (getDeviceLinkInvokeContext() !== origin || currentDeviceOperation() !== operation) denied();
    scope.check();
  };
  return { ...scope, peer, check };
}

export function createDeviceOperationOrigin(ports: OperationAuthority) {
  return {
    captureController(peer: string) {
      const scope = captureDevice(ports, 'desktop-cmd:run');
      if (peer !== scope.peer) denied();
      return scope.check;
    },
    async local<T>(request: HostIpcHandlerContext, raw: unknown, execute: (options: {
      cmdLine: string; cwd: string; assertAtSpawn: Check;
    }) => Promise<T>) {
      const scope = captureWindow(ports, request);
      const picked = request.pickedProject;
      if (!picked) denied();
      const directory: ProjectRootIdentity = { ...picked, ancestors: picked.ancestors.slice() };
      const assertAtSpawn = () => {
        scope.check();
        assertProjectRootSync(directory);
      };
      return runDeviceCommand(raw, scope.admit, async cwd => {
        assertAtSpawn();
        return { allowed: cwd === directory.path, workingDir: directory.canonical };
      }, command => {
        assertAtSpawn();
        return execute({ ...command, assertAtSpawn });
      });
    },
    async template(
      scheduler: Parameters<typeof assembleScheduleTemplate>[0]['scheduler'],
      raw: unknown, signal: AbortSignal, registerReply: (check: () => boolean) => void,
    ) {
      const scope = captureDevice(ports, templateCreateChannel);
      const peer = captureTemplatePeer(scope.peer, () => current(scope.admit),
        () => !signal.aborted, () => String(scope.owner.ownerGeneration));
      const assembly = assembleScheduleTemplate({
        scheduler, profileDir: ports.profileDir,
        admission: () => ({ profile: ports.admission()?.profile ?? '', assertCurrent: scope.check }),
        nativeDocument: () => null,
      });
      return peer.run(() => assembly.device(raw, signal, registerReply));
    },
  };
}

export function captureLocalSession(id: string, owner: string | null) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!id || id.length > 128 || !owner || !snapshot || snapshot.userId !== owner) denied();
  const read = () => {
    if (getCurrentDbClientSnapshot() !== snapshot) denied();
    const row = snapshot.client.withMemberDatabase?.(database => database.prepare(
      "SELECT working_dir, worktree_path, created_at FROM sessions WHERE id=? AND status='active' AND remote_host_id IS NULL AND agent_device_id IS NULL",
    ).get(id)) as { working_dir: string | null; worktree_path: string | null; created_at: number } | undefined;
    if (!row) denied();
    return row;
  };
  const original = read();
  function assertCurrent() {
    const row = read();
    if (row.created_at !== original.created_at || row.working_dir !== original.working_dir ||
        row.worktree_path !== original.worktree_path) denied();
  }
  return { snapshot, cwd: original.worktree_path || original.working_dir, assertCurrent };
}
