import { matchesLocalAgentService, type LocalAgentServiceStamp } from '../../../../desktop/src/main/local-agent/settingsCore.js';
import { realpathSync } from 'node:fs';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  formatLocalAgentConnectionCode, type LocalAgentConnection, type LocalAgentDeveloperConnection, type LocalAgentInstanceInfo,
} from '../../../../desktop/src/shared/localAgent.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { SessionRequestPorts } from './helpAskRuntime.js';

type Lease = NonNullable<ReturnType<SessionRequestPorts['admission']>>;
interface LiveReads {
  connections(assertCaller: () => void): Promise<readonly LocalAgentConnection[]>;
  developerConnection(assertCaller: () => void): Promise<LocalAgentDeveloperConnection | null>;
}

export interface LocalAgentReadBinding extends LocalAgentServiceStamp {
  readonly registration: DocumentRegistration;
  readonly window: object;
  readonly document: object;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly profile: string;
  readonly lease: Lease;
  readonly developerWindow: boolean;
  readonly instanceKind: LocalAgentInstanceInfo['kind'];
  readonly packaged: boolean;
  readonly personalRuntime: boolean;
  readonly reads: LiveReads;
}

export interface LocalAgentReadPorts extends SessionRequestPorts {
  captureDocument(ctx: HostIpcHandlerContext, delivery: Pick<Lease, 'assertCurrent'>): RequestDocumentScope | null;
  current(registration: DocumentRegistration): LocalAgentReadBinding | null;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Local agent read unavailable');
}

function publicText(value: string) {
  if (typeof value !== 'string' || /cindy-local:/i.test(value)) deny();
  return value;
}

function connection({ id, name, clientId, createVisibleSessions }: LocalAgentConnection): LocalAgentConnection {
  const result: LocalAgentConnection = { id: publicText(id), name: publicText(name) };
  if (clientId !== undefined) result.clientId = publicText(clientId);
  if (createVisibleSessions !== undefined) {
    if (typeof createVisibleSessions !== 'boolean') deny();
    result.createVisibleSessions = createVisibleSessions;
  }
  return result;
}

function developerResult(value: LocalAgentDeveloperConnection | null): LocalAgentDeveloperConnection | null {
  if (value === null) return null;
  const { state } = value;
  if (state === 'ready') {
    const code = value.code;
    const match = typeof code === 'string' && /^cindy-local:v1:(\d{1,5}):([A-Za-z0-9_-]{43})$/.exec(code);
    if (!match || formatLocalAgentConnectionCode({ port: Number(match[1]), instance: match[2]! }) !== code) deny();
    return { state, code };
  }
  if (!['stopped', 'starting', 'failed', 'host-in-use', 'owner-unavailable'].includes(state)) deny();
  return { state };
}

export function createLocalAgentReadOwner(ports: LocalAgentReadPorts) {
  function capture(ctx: HostIpcHandlerContext, developer: boolean) {
    const lease = ports.admission();
    const db = getCurrentDbClientSnapshot();
    const hold = ports.holdGeneration();
    const { callerDocument, assertCallerAuthorized, registerReplyCheck, onReplyFinished } = ctx;
    if (!lease || !db || !callerDocument || !assertCallerAuthorized || !registerReplyCheck || !onReplyFinished ||
        ctx.caller !== 'local' || getDeviceLinkInvokeContext() || ctx.signal.aborted || isAppSessionBoundaryPending()) deny();
    const lifetime = getHostDocumentLifetime(ctx);
    const { profile } = lease;
    const checkLease = () => {
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    lease.assertCurrent();
    const scope = ports.captureDocument(ctx, { assertCurrent: checkLease });
    if (!scope) deny();
    const { registration } = scope;
    const { connection, document, signal, owner: { dataOwnerId, ownerGeneration } } = registration;
    if (!connection || document !== callerDocument || !dataOwnerId || db.userId !== dataOwnerId ||
        !Number.isSafeInteger(ownerGeneration) || ownerGeneration < 0) deny();
    let invalid = false;
    const unsubscribe = onAppSessionInvalidated(() => { invalid = true; });
    onReplyFinished(() => { invalid = true; unsubscribe(); });
    const original = ports.current(registration);
    if (!original || original.registration !== registration || original.lease !== lease ||
        original.owner !== dataOwnerId || original.ownerGeneration !== ownerGeneration ||
        realpathSync.native(original.profile) !== profile) deny();
    const { window, document: frame, serviceGeneration, reads, personalRuntime, instanceKind, packaged } = original;
    const instance = { serviceGeneration, serviceInstance: original.serviceInstance };
    if (!window || !frame || !reads || !matchesLocalAgentService(original, instance) ||
        (developer && (original.developerWindow !== true || instanceKind !== 'development' ||
          packaged !== false || typeof personalRuntime !== 'boolean'))) deny();

    const recipient = () => {
      if (invalid || ctx.signal.aborted || scope.signal.aborted || signal.aborted || lifetime.aborted ||
          getDeviceLinkInvokeContext() || getHostDocumentLifetime(ctx) !== lifetime ||
          scope.registration !== registration || registration.connection !== connection || registration.signal !== signal ||
          registration.document !== document || registration.owner.dataOwnerId !== dataOwnerId ||
          registration.owner.ownerGeneration !== ownerGeneration || ctx.callerDocument !== document) deny();
      assertCallerAuthorized();
      scope.assertCurrent();
      const live = ports.current(registration);
      const owner = getActiveDataOwnerPushStamp();
      if (!live || live.registration !== registration || live.window !== window || live.document !== frame ||
          live.owner !== dataOwnerId || live.ownerGeneration !== ownerGeneration ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== ownerGeneration ||
          owner.dataOwnerId !== dataOwnerId || owner.ownerGeneration !== ownerGeneration || isAppSessionBoundaryPending() ||
          !matchesLocalAgentService(live, instance) || live.reads !== reads ||
          live.lease !== lease || ports.admission() !== lease || lease.profile !== profile ||
          getCurrentDbClientSnapshot() !== db || realpathSync.native(getUserDataDir()) !== profile ||
          realpathSync.native(live.profile) !== profile || invalid ||
          (developer && (live.developerWindow !== true || live.instanceKind !== instanceKind ||
            live.packaged !== packaged || live.personalRuntime !== personalRuntime))) deny();
    };
    const beforeRead = () => {
      recipient();
      if (ports.holdGeneration() !== hold) deny();
      lease.assertCurrent();
    };
    const delivery = () => {
      recipient();
      checkLease();
    };
    beforeRead();
    registerReplyCheck(() => {
      try { delivery(); return true; } catch { invalid = true; return false; }
    });
    return { reads, beforeRead, delivery };
  }

  return {
    async connections(ctx: HostIpcHandlerContext) {
      try {
        const { reads, beforeRead, delivery } = capture(ctx, false);
        await Promise.resolve();
        beforeRead();
        const rows = await reads.connections(beforeRead);
        delivery();
        if (!Array.isArray(rows)) deny();
        const result = Array.from(rows, connection);
        delivery();
        return result;
      } catch { return deny(); }
    },
    async developerConnection(ctx: HostIpcHandlerContext) {
      try {
        const { reads, beforeRead, delivery } = capture(ctx, true);
        await Promise.resolve();
        beforeRead();
        const value = await reads.developerConnection(beforeRead);
        delivery();
        const result = developerResult(value);
        delivery();
        return result;
      } catch { return deny(); }
    },
  };
}
