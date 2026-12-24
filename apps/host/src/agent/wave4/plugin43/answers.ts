import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isScopedPeer } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { parseAnswerPluginCall } from '../../../../../desktop/src/main/mcp-apps/answerPluginCall.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { findInstalledGhostForDeliveryTarget, installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { captureDomainAdmission } from '../../../assembly/domain-admission.js';
import type { DocumentRegistration } from '../../../assembly/request-document.js';
import type { SharedWiringServices } from '../../../assembly/wiring/services.js';
import { createSessionRestoreClaim } from '../../sessionRestoreClaimCore.js';
import { createAnswerTaskSource } from './answerTaskSourceCore.js';
import { createWave4PluginOpsBridge, type PluginOpsPorts } from '../pluginOpsBridge.js';

type Guard = Parameters<SharedWiringServices['capturePluginAnswer']>[3];
type Request = Parameters<ReturnType<typeof createWave4PluginOpsBridge>['answerPluginCall']>[0];
type Session = NonNullable<ReturnType<NonNullable<PluginOpsPorts['session']>>>;
type Owner = Pick<PluginOpsPorts, 'profileDir' | 'lease' | 'readOwnerStamp' | 'isOwnerBoundaryPending'
  | 'profileHoldGeneration' | 'isHeldForDesktop' | 'plugins'>;

export interface PluginAnswerPorts extends Owner, Pick<SharedWiringServices, 'capturePluginAnswer'> {
  session(id: string): (Session & { id: string; instance: string; record?: string }) | null;
  assertDocumentWritable?(): void;
  captureTaskSource?(request: HostIpcHandlerContext, registration: DocumentRegistration, sessionId: string, instance: string):
    { lease: object; assertCurrent(): void } | null;
  captureDocument: NonNullable<PluginOpsPorts['captureDocument']>;
  gateway: NonNullable<PluginOpsPorts['gateway']>;
  device: NonNullable<PluginOpsPorts['device']>;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_CHANGED');
}

function parse(id: string, raw: unknown) {
  if (typeof id !== 'string' || !id.trim() || !raw || typeof raw !== 'object' ||
      Object.keys(raw).some(key => !['plugin', 'namespace', 'tool', 'args'].includes(key)))
    throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
  const input = parseAnswerPluginCall(structuredClone(raw));
  if (!input) throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
  return input;
}

const renderers = new WeakMap<DocumentRegistration, string>();
function renderer(registration: DocumentRegistration) {
  const existing = renderers.get(registration);
  if (existing) return existing;
  const caller = 'renderer:' + randomUUID();
  renderers.set(registration, caller);
  return caller;
}

export function createPluginAnswerSource(ports: PluginAnswerPorts) {
  function session(id: string) {
    const row = ports.session(id);
    if (!row || row.id !== id || row.sharedTask !== false || row.remoteHostId || !row.instance) changed();
    return row;
  }

  const bridge = createWave4PluginOpsBridge({
    session, profileDir: ports.profileDir, lease: () => ports.lease(),
    readOwnerStamp: () => ports.readOwnerStamp(), isOwnerBoundaryPending: () => ports.isOwnerBoundaryPending(),
    profileHoldGeneration: () => ports.profileHoldGeneration(), isHeldForDesktop: () => ports.isHeldForDesktop(),
    plugins: () => ports.plugins(), device: () => ports.device(), gateway: () => ports.gateway(),
  });

  function capture(request: Request) {
    const { signal, assertCallerAuthorized, registerReplyCheck } = request;
    const stamp = { ...request.owner };
    if (!stamp.dataOwnerId || !assertCallerAuthorized || !registerReplyCheck) changed();
    const authorize = () => {
      signal.throwIfAborted();
      assertCallerAuthorized();
      if (request.signal !== signal || ports.isOwnerBoundaryPending() ||
          !matchesHostIpcOwnerStamp(stamp, request.owner) || !matchesHostIpcOwnerStamp(stamp, ports.readOwnerStamp())) changed();
    };
    authorize();
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== stamp.dataOwnerId) changed();
    function current() {
      authorize();
      if (getCurrentDbClientSnapshot() !== db) changed();
    }
    return { stamp, current, registerReplyCheck };
  }

  async function local(request: HostIpcHandlerContext, id: string, raw: unknown) {
    const { callerDocument: document, nativeHostInstance } = request;
    if (request.caller !== 'local' || !document || getDeviceLinkInvokeContext()) changed();
    const input = parse(id, raw);
    const lease = ports.lease() ?? changed();
    const delivery = lease.assertDeliveryCurrent?.bind(lease) ?? changed();
    const admitted = captureDomainAdmission(ports.profileDir, lease);
    const generation = ports.profileHoldGeneration();
    const scope = ports.captureDocument(request, { assertCurrent: delivery }) ?? changed();
    const { registration, signal } = scope;
    const { connection } = registration;
    const { stamp, current, registerReplyCheck } = capture(request);
    const captured = session(id);
    const { clearedAt, record } = captured;
    let { instance } = captured;
    const restore = createSessionRestoreClaim(id);
    const gateway = ports.gateway() ?? changed();
    const plugins = ports.plugins() ?? changed();
    const { manager, dispatcher, profileDir } = plugins;
    if (realpathSync.native(profileDir) !== lease.profile) changed();
    const ghost = findInstalledGhostForDeliveryTarget(manager.listReadOnly(), {
      ghostId: input.plugin, ...(input.namespace ? { namespace: input.namespace } : {}),
    }) ?? changed();
    const key = installedGhostStoragePart(ghost);
    if (ghost.approval.state !== 'approved' || !ghost.approval.revision) changed();
    const revision = ghost.approval.revision;
    const deliver = (confirmed?: Parameters<Guard>[0]) => {
      signal.throwIfAborted();
      registration.signal.throwIfAborted();
      scope.assertCurrent();
      if (getDeviceLinkInvokeContext() || request.nativeHostInstance !== nativeHostInstance || request.callerDocument !== document || registration.document !== document ||
          scope.registration !== registration || registration.connection !== connection ||
          !matchesHostIpcOwnerStamp(stamp, registration.owner) || ports.lease() !== lease ||
          ports.gateway() !== gateway || ports.plugins() !== plugins || plugins.ownerId !== stamp.dataOwnerId ||
          plugins.profileDir !== profileDir || plugins.manager !== manager || plugins.dispatcher !== dispatcher) changed();
      current();
      const row = session(id);
      if (row.instance !== instance) {
        if (!record || instance !== record || row.record !== record || !restore.owns(row.instance)) changed();
        instance = row.instance;
      }
      if (row.clearedAt !== clearedAt ||
          (confirmed && (confirmed.clearedAt !== clearedAt || confirmed.remoteHostId))) changed();
      plugins.assertCurrent();
      delivery();
      const target = plugins.getHostToolGhost(key);
      if (!target?.enabled || target.manifest.id !== input.plugin || installedGhostStoragePart(target) !== key ||
          target.approval.state !== 'approved' || target.approval.revision !== revision) changed();
    };
    const write = (confirmed?: Parameters<Guard>[0]) => {
      deliver(confirmed);
      if (ports.isHeldForDesktop() || ports.profileHoldGeneration() !== generation) changed();
      ports.assertDocumentWritable?.();
      sources.current()?.assertCurrent();
      admitted();
      plugins.assertPluginAvailable();
    };
    const sources = createAnswerTaskSource({
      enabled: !!nativeHostInstance && !!ports.captureTaskSource,
      record, instance,
      capture: value => ports.captureTaskSource?.(request, registration, id, value) ?? null,
      restoredInstance: () => { write(); return instance; },
      owns: value => restore.owns(value),
    });
    let origin: NonNullable<Guard['receipt']>['taskOrigin'];
    let originResolved = false;
    const receipt: NonNullable<Guard['receipt']> = {
      get taskOrigin() {
        if (originResolved) return origin;
        originResolved = true;
        const source = sources.resolve();
        origin = source ? {
          request, scope, dispatcher, sessionId: id, plugin: key, lease: source.lease, revision,
          check: write,
        } : undefined;
        return origin;
      },
      committed: false,
      assertTarget(instance, approval) {
        if (instance !== key || approval !== revision) changed();
      },
      assertDeliveryCurrent: deliver,
    };
    const check = () => receipt.committed ? deliver() : write();
    write();
    registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
    const call = ports.capturePluginAnswer(renderer(registration), id, input, Object.assign(write, { receipt })) ?? changed();
    const result = await restore.run(call);
    check();
    if (result.ok && !receipt.committed) changed();
    return result;
  }

  async function remote(request: Request, id: string, raw: unknown) {
    const source = getDeviceLinkInvokeContext();
    if (!source || source.channel !== RICH_ANSWER_CALL_CHANNEL || source.sharedTask || !source.controllerDeviceId ||
        isScopedPeer(source.controllerDeviceId) || !ports.device()?.canAuthorize(source.controllerDeviceId) ||
        !ports.lease()?.assertDeliveryCurrent) changed();
    const input = parse(id, raw);
    const { current, registerReplyCheck } = capture(request);
    return bridge.answerPluginCall({
      signal: request.signal, owner: request.owner, registerReplyCheck, assertCallerAuthorized: current,
    }, id, input);
  }

  return { local, remote };
}
