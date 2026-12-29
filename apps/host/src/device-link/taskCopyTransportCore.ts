import {
  DeviceLinkError,
  TASK_MIGRATION_CHANNEL,
  isProviderSharePeer,
  isScopedPeer,
  isSharedTaskPeer,
  parseTaskMigrationRequest,
  resolveRemoteInvokeTimeoutMs,
  type InvokeResultPayload,
  type TaskMigrationRequest,
  type TaskMigrationView,
} from '@cindy/device-link';
import {
  activeOwnerScopeKey,
  getDataOwnerLifetime,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { ProfileHold } from '../agent/profile-hold.js';

const DEVICE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const DEFAULT_TASK_MIGRATION_TIMEOUT_MS = 30_000;
const DEVICE_ONLY_ACTIONS = new Set<TaskMigrationRequest['action']>([
  'receive',
  'receipt',
  'cancel-receive',
  'project-offer',
  'project-offers',
  'project-confirm',
  'project-finish',
  'project-read',
  'project-delta',
  'project-release',
]);
const MUTATING_ACTIONS = new Set<TaskMigrationRequest['action']>([
  'receive',
  'cancel-receive',
  'start',
  'retry',
  'cancel',
  'move-project',
  'project-offer',
  'project-offers',
  'project-confirm',
  'project-finish',
  'project-delta',
  'project-release',
  'project-batch',
  'project-preview',
  'project-apply',
  'project-discard',
]);

export interface TaskMigrationInboundAdmission {
  controllerDeviceId: string;
  signal: AbortSignal;
  assertWritable(): void;
  assertDelivery(): void;
}

export type TaskMigrationInboundHandler = (
  raw: unknown,
  admission: TaskMigrationInboundAdmission,
) => Promise<TaskMigrationView>;

export interface TaskMigrationOutboundOptions {
  preSend?: () => void;
  beforeDispatch?: () => void;
  onRequestWritten?: () => void;
  cancelBeforeWrite?: AbortSignal;
  cancelWait?: AbortSignal;
  noResultCache?: boolean;
  background?: boolean;
  diagnosticSource?: 'renderer' | 'main';
  requestTimeoutMs?: number;
}

export type InvokeTaskMigration = (
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: TaskMigrationOutboundOptions,
) => Promise<InvokeResultPayload>;

export type TaskMigrationTimeoutResolver = (request: TaskMigrationRequest) => number | undefined;

export interface TaskCopyConnectionIdentity {
  connection: unknown;
  connectionEpoch: number;
  peerLinkGeneration: number;
  inboundLinkEpoch?: string | number;
  closeEpoch: number;
}

export interface TaskCopyTimeoutSchedule {
  (callback: () => void, delayMs: number): () => void;
}

export interface TaskCopyInboundDeps {
  handler: () => TaskMigrationInboundHandler | undefined;
  current: () => boolean;
  canRegister: () => boolean;
  selfDeviceId: () => string | null | undefined;
  controllerAllowed: (peer: string) => boolean;
  settingsReady: () => boolean;
  remoteControlAccessGeneration: () => number;
  deviceAccessGeneration: (peer: string) => number;
  captureRevocation?: (peer: string) => () => void;
  businessWriteHold: () => ProfileHold | null | undefined;
  profileHoldGeneration: () => number;
  isOffline: (peer: string) => boolean;
  isConnectionOnline: (peer: string) => boolean;
  captureInboundController: (peer: string) => () => boolean;
  connectionIdentity: (peer: string) => TaskCopyConnectionIdentity;
  onAccessChanged: (listener: (scope: 'all' | { deviceId: string }) => void) => () => void;
  onSettingsChanged: (listener: () => void) => () => void;
  onInboundPeerReleased: (listener: (peer: string) => void) => () => void;
  onPeerOffline: (listener: (peer: string) => void) => () => void;
  onRemoteLinkClosed: (listener: (peer: string) => void) => () => void;
  onClientOffline: (listener: () => void) => () => void;
  resolveTimeoutMs?: TaskMigrationTimeoutResolver;
  scheduleTimeout?: TaskCopyTimeoutSchedule;
}

export interface TaskCopyOutboundDeps {
  current: () => boolean;
  canRegister: () => boolean;
  selfDeviceId: () => string | null | undefined;
  settingsReady: () => boolean;
  isTargetDisabled: (deviceId: string) => boolean;
  isControllerAllowed: (deviceId: string) => boolean;
  remoteControlAccessGeneration: () => number;
  deviceAccessGeneration: (deviceId: string) => number;
  captureRevocation?: (deviceId: string) => () => void;
  businessWriteHold: () => ProfileHold | null | undefined;
  profileHoldGeneration: () => number;
  isConnectionOnline: (deviceId: string) => boolean;
  isLinkReady: (deviceId: string) => boolean;
  needsLinkRecovery: (deviceId: string) => boolean;
  isOutboundExplicitlyClosed: (deviceId: string) => boolean;
  connectionIdentity: (deviceId: string) => TaskCopyConnectionIdentity;
  openLink: (deviceId: string, preSend: () => void) => Promise<void>;
  invokeRaw: (
    deviceId: string,
    payload: { channel: typeof TASK_MIGRATION_CHANNEL; args: [TaskMigrationRequest] },
    timeoutMs: number,
    options: {
      preSend: () => void;
      beforeDispatch?: () => void;
      onRequestWritten?: () => void;
      cancelBeforeWrite?: AbortSignal;
      cancelWait: AbortSignal;
      noResultCache: true;
      background: true;
      diagnosticSource?: 'renderer' | 'main';
    },
  ) => Promise<InvokeResultPayload>;
  onAccessChanged: (listener: (scope: 'all' | { deviceId: string }) => void) => () => void;
  onSettingsChanged: (listener: () => void) => () => void;
  onPeerOffline: (listener: (deviceId: string) => void) => () => void;
  onRemoteLinkClosed: (listener: (deviceId: string) => void) => () => void;
  onClientOffline: (listener: () => void) => () => void;
  resolveTimeoutMs?: TaskMigrationTimeoutResolver;
  scheduleTimeout?: TaskCopyTimeoutSchedule;
}

function defaultScheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => { clearTimeout(timer); };
}

function migrationError(code: string, detail: string, cause?: unknown): Error {
  const error = new Error(`${code}: ${detail}`);
  if (cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = cause;
  }
  return error;
}

function classifyHold(hold: ProfileHold | null | undefined): 'none' | 'pure-hold' | 'owner-drain' {
  if (!hold) return 'none';
  if (typeof hold === 'object' && 'reason' in hold && hold.reason === 'HOST_OWNER_WRITE_DRAINING') {
    return 'owner-drain';
  }
  return 'pure-hold';
}

function sameConnectionIdentity(a: TaskCopyConnectionIdentity, b: TaskCopyConnectionIdentity): boolean {
  return a.connection === b.connection
    && a.connectionEpoch === b.connectionEpoch
    && a.peerLinkGeneration === b.peerLinkGeneration
    && a.inboundLinkEpoch === b.inboundLinkEpoch
    && a.closeEpoch === b.closeEpoch;
}

function normalizePositiveTimeout(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : undefined;
}

export function isValidTaskMigrationDeviceId(value: unknown): value is string {
  return typeof value === 'string'
    && DEVICE_ID_PATTERN.test(value)
    && !isScopedPeer(value)
    && !isSharedTaskPeer(value)
    && !isProviderSharePeer(value);
}

export function isDeviceOnlyTaskMigrationAction(action: TaskMigrationRequest['action']): boolean {
  return DEVICE_ONLY_ACTIONS.has(action);
}

export function isMutatingTaskMigrationAction(action: TaskMigrationRequest['action']): boolean {
  return MUTATING_ACTIONS.has(action);
}

export function resolveTaskMigrationTimeoutMs(
  request: TaskMigrationRequest,
  options?: { resolveTimeoutMs?: TaskMigrationTimeoutResolver; requestTimeoutMs?: number },
): number {
  const policyTimeout = resolveRemoteInvokeTimeoutMs(TASK_MIGRATION_CHANNEL, [request], 'desktop')
    ?? DEFAULT_TASK_MIGRATION_TIMEOUT_MS;
  const resolved = normalizePositiveTimeout(options?.resolveTimeoutMs?.(request)) ?? policyTimeout;
  const callerOverride = normalizePositiveTimeout(options?.requestTimeoutMs);
  return callerOverride !== undefined ? Math.min(resolved, callerOverride) : resolved;
}

function captureRevocationGuard(
  capture: ((peer: string) => () => void) | undefined,
  peer: string,
): () => void {
  if (!capture) return () => {};
  let verify: () => void;
  try {
    verify = capture(peer);
  } catch (error) {
    throw migrationError('MIGRATION_ACCESS_REVOKED', 'Committed revocation state is unavailable', error);
  }
  return () => {
    try {
      verify();
    } catch (error) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Committed revocation state changed', error);
    }
  };
}

function toAbortError(signal: AbortSignal, fallbackCode: string, fallbackDetail: string): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return migrationError(fallbackCode, fallbackDetail);
}

export function createTaskMigrationInboundHandler(deps: TaskCopyInboundDeps) {
  const activeAborts = new Set<() => void>();
  let disposed = false;

  async function handle(raw: unknown, check?: () => void): Promise<TaskMigrationView> {
    if (disposed || !deps.current() || isAppSessionBoundaryPending()) {
      throw migrationError('MIGRATION_OWNER_CHANGED', 'Host instance or account is no longer active');
    }
    const invokeContext = getDeviceLinkInvokeContext();
    if (
      !invokeContext
      || invokeContext.channel !== TASK_MIGRATION_CHANNEL
      || invokeContext.sharedTask
      || !isValidTaskMigrationDeviceId(invokeContext.controllerDeviceId)
    ) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Authorized same-account Device Link context is required');
    }
    const controllerDeviceId = invokeContext.controllerDeviceId;
    const initialSelfDeviceId = deps.selfDeviceId();
    if (!isValidTaskMigrationDeviceId(initialSelfDeviceId) || initialSelfDeviceId === controllerDeviceId) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Task migration peer identity is invalid');
    }
    if (!deps.canRegister() || !deps.settingsReady() || !deps.controllerAllowed(controllerDeviceId)) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Controller is not authorized for task migration');
    }
    const handler = deps.handler();
    if (!handler) {
      throw migrationError('MIGRATION_UNSUPPORTED', 'Task migration handler is not bound on this Host');
    }
    const request = parseTaskMigrationRequest(raw);
    const initialOwnerScope = activeOwnerScopeKey();
    const initialOwnerLifetime = getDataOwnerLifetime();
    const initialControlGeneration = deps.remoteControlAccessGeneration();
    const initialDeviceGeneration = deps.deviceAccessGeneration(controllerDeviceId);
    const initialHoldGeneration = deps.profileHoldGeneration();
    const verifyRevocation = captureRevocationGuard(deps.captureRevocation, controllerDeviceId);
    const inboundController = deps.captureInboundController(controllerDeviceId);
    const boundToAcceptedLink = inboundController();
    const initialConnection = deps.connectionIdentity(controllerDeviceId);
    const timeoutMs = resolveTaskMigrationTimeoutMs(request, { resolveTimeoutMs: deps.resolveTimeoutMs });

    const abortController = new AbortController();
    const abortWith = (error: Error) => {
      if (!abortController.signal.aborted) {
        abortController.abort(error);
      }
    };
    const abortOnDispose = () => {
      abortWith(migrationError('MIGRATION_OWNER_CHANGED', 'Host device link stopped'));
    };

    const assertDelivery = () => {
      if (abortController.signal.aborted) {
        throw toAbortError(abortController.signal, 'MIGRATION_ACCESS_REVOKED', 'Task migration delivery aborted');
      }
      if (
        disposed
        || !deps.current()
        || isAppSessionBoundaryPending()
        || activeOwnerScopeKey() !== initialOwnerScope
        || getDataOwnerLifetime() !== initialOwnerLifetime
      ) {
        const error = migrationError('MIGRATION_OWNER_CHANGED', 'Host account or instance changed');
        abortWith(error);
        throw error;
      }
      if (classifyHold(deps.businessWriteHold()) === 'owner-drain') {
        const error = migrationError('MIGRATION_OWNER_CHANGED', 'Host account is draining');
        abortWith(error);
        throw error;
      }
      const liveContext = getDeviceLinkInvokeContext();
      if (liveContext && (
        liveContext !== invokeContext
        || liveContext.sharedTask
        || liveContext.channel !== TASK_MIGRATION_CHANNEL
        || liveContext.controllerDeviceId !== controllerDeviceId
      )) {
        const error = migrationError('MIGRATION_ACCESS_REVOKED', 'Device Link invoke context changed');
        abortWith(error);
        throw error;
      }
      const liveSelfDeviceId = deps.selfDeviceId();
      if (
        !deps.canRegister()
        || !deps.settingsReady()
        || !isValidTaskMigrationDeviceId(liveSelfDeviceId)
        || liveSelfDeviceId !== initialSelfDeviceId
        || liveSelfDeviceId === controllerDeviceId
        || !deps.controllerAllowed(controllerDeviceId)
        || deps.remoteControlAccessGeneration() !== initialControlGeneration
        || deps.deviceAccessGeneration(controllerDeviceId) !== initialDeviceGeneration
      ) {
        const error = migrationError('MIGRATION_ACCESS_REVOKED', 'Controller authorization changed');
        abortWith(error);
        throw error;
      }
      verifyRevocation();
      if (
        deps.isOffline(controllerDeviceId)
        || !deps.isConnectionOnline(controllerDeviceId)
        || (boundToAcceptedLink && !inboundController())
        || !sameConnectionIdentity(initialConnection, deps.connectionIdentity(controllerDeviceId))
      ) {
        const error = migrationError('MIGRATION_ACCESS_REVOKED', 'Original Device Link connection changed');
        abortWith(error);
        throw error;
      }
      check?.();
    };

    const assertWritable = () => {
      assertDelivery();
      const holdKind = classifyHold(deps.businessWriteHold());
      if (holdKind === 'pure-hold') {
        throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile is temporarily held');
      }
      if (deps.profileHoldGeneration() !== initialHoldGeneration) {
        throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile hold generation changed');
      }
    };

    assertDelivery();
    if (isMutatingTaskMigrationAction(request.action)) {
      assertWritable();
    }

    const admission: TaskMigrationInboundAdmission = {
      controllerDeviceId,
      signal: abortController.signal,
      assertWritable,
      assertDelivery,
    };

    const cleanups: Array<() => void> = [];
    activeAborts.add(abortOnDispose);
    cleanups.push(() => { activeAborts.delete(abortOnDispose); });
    cleanups.push(deps.onAccessChanged(scope => {
      if (scope === 'all' || scope.deviceId === controllerDeviceId) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Controller access revoked'));
      }
    }));
    cleanups.push(deps.onSettingsChanged(() => {
      if (!deps.settingsReady() || !deps.controllerAllowed(controllerDeviceId)) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Controller settings revoked access'));
      }
    }));
    cleanups.push(deps.onInboundPeerReleased(peer => {
      if (peer === controllerDeviceId) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Inbound Device Link peer released'));
      }
    }));
    cleanups.push(deps.onPeerOffline(peer => {
      if (peer === controllerDeviceId) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Controller peer went offline'));
      }
    }));
    cleanups.push(deps.onRemoteLinkClosed(peer => {
      if (peer === controllerDeviceId) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Controller Device Link closed'));
      }
    }));
    cleanups.push(deps.onClientOffline(() => {
      if (!deps.isConnectionOnline(controllerDeviceId)) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Host Device Link disconnected'));
      }
    }));
    const schedule = deps.scheduleTimeout ?? defaultScheduleTimeout;
    cleanups.push(schedule(() => {
      abortWith(migrationError('MIGRATION_TIMEOUT', `Task migration ${request.action} timed out after ${timeoutMs}ms`));
    }, timeoutMs));

    const abortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = () => {
        reject(toAbortError(abortController.signal, 'MIGRATION_ACCESS_REVOKED', 'Task migration aborted'));
      };
      if (abortController.signal.aborted) {
        onAbort();
        return;
      }
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => { abortController.signal.removeEventListener('abort', onAbort); });
    });

    try {
      const work = Promise.resolve().then(() => handler(request, admission));
      void work.then(() => undefined, () => undefined);
      const result = await Promise.race([work, abortPromise]);
      assertDelivery();
      return result;
    } finally {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
    }
  }

  return {
    handle,
    dispose() {
      disposed = true;
      for (const abort of [...activeAborts]) {
        try { abort(); } catch { }
      }
      activeAborts.clear();
    },
  };
}

export function createTaskMigrationOutboundInvoker(deps: TaskCopyOutboundDeps) {
  const activeAborts = new Set<() => void>();
  let disposed = false;

  const invoke: InvokeTaskMigration = async (deviceId, channel, args, options) => {
    if (channel !== TASK_MIGRATION_CHANNEL) {
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${channel}' is not allowed on task migration transport`);
    }
    if (!Array.isArray(args) || args.length !== 1) {
      throw migrationError('MIGRATION_INVALID_REQUEST', 'Task migration expects exactly one request payload');
    }
    const request = parseTaskMigrationRequest(args[0]);
    if (disposed || !deps.current() || isAppSessionBoundaryPending()) {
      throw migrationError('MIGRATION_OWNER_CHANGED', 'Host instance or account is no longer active');
    }
    const initialSelfDeviceId = deps.selfDeviceId();
    if (
      !isValidTaskMigrationDeviceId(deviceId)
      || !isValidTaskMigrationDeviceId(initialSelfDeviceId)
      || deviceId === initialSelfDeviceId
    ) {
      throw migrationError('MIGRATION_TARGET_INVALID', 'Task migration target device identity is invalid');
    }
    if (
      !deps.canRegister()
      || !deps.settingsReady()
      || deps.isTargetDisabled(deviceId)
      || !deps.isControllerAllowed(deviceId)
    ) {
      throw migrationError('MIGRATION_ACCESS_REVOKED', 'Target device is not authorized for task migration');
    }
    const initialOwnerScope = activeOwnerScopeKey();
    const initialOwnerLifetime = getDataOwnerLifetime();
    const initialControlGeneration = deps.remoteControlAccessGeneration();
    const initialDeviceGeneration = deps.deviceAccessGeneration(deviceId);
    const initialHoldGeneration = deps.profileHoldGeneration();
    const verifyRevocation = captureRevocationGuard(deps.captureRevocation, deviceId);
    const timeoutMs = resolveTaskMigrationTimeoutMs(request, {
      resolveTimeoutMs: deps.resolveTimeoutMs,
      requestTimeoutMs: options?.requestTimeoutMs,
    });
    const mutating = isMutatingTaskMigrationAction(request.action);

    const abortController = new AbortController();
    const abortWith = (error: Error) => {
      if (!abortController.signal.aborted) {
        abortController.abort(error);
      }
    };
    const abortOnDispose = () => {
      abortWith(new DeviceLinkError('NOT_CONNECTED', 'MIGRATION_OWNER_CHANGED: Host device link stopped'));
    };

    let pinnedConnection: TaskCopyConnectionIdentity | null = null;
    const assertDelivery = () => {
      if (abortController.signal.aborted) {
        throw toAbortError(abortController.signal, 'MIGRATION_ACCESS_REVOKED', 'Task migration outbound request aborted');
      }
      if (
        disposed
        || !deps.current()
        || isAppSessionBoundaryPending()
        || activeOwnerScopeKey() !== initialOwnerScope
        || getDataOwnerLifetime() !== initialOwnerLifetime
      ) {
        const error = migrationError('MIGRATION_OWNER_CHANGED', 'Host account or instance changed');
        abortWith(error);
        throw error;
      }
      if (classifyHold(deps.businessWriteHold()) === 'owner-drain') {
        const error = migrationError('MIGRATION_OWNER_CHANGED', 'Host account is draining');
        abortWith(error);
        throw error;
      }
      const liveSelfDeviceId = deps.selfDeviceId();
      if (
        !deps.canRegister()
        || !deps.settingsReady()
        || !isValidTaskMigrationDeviceId(liveSelfDeviceId)
        || liveSelfDeviceId !== initialSelfDeviceId
        || liveSelfDeviceId === deviceId
        || deps.isTargetDisabled(deviceId)
        || !deps.isControllerAllowed(deviceId)
        || deps.remoteControlAccessGeneration() !== initialControlGeneration
        || deps.deviceAccessGeneration(deviceId) !== initialDeviceGeneration
      ) {
        const error = migrationError('MIGRATION_ACCESS_REVOKED', 'Target device authorization changed');
        abortWith(error);
        throw error;
      }
      verifyRevocation();
      if (!deps.isConnectionOnline(deviceId)) {
        const error = new DeviceLinkError('NOT_CONNECTED', 'task migration transport is offline');
        abortWith(error);
        throw error;
      }
      if (pinnedConnection) {
        if (
          deps.isOutboundExplicitlyClosed(deviceId)
          || !sameConnectionIdentity(pinnedConnection, deps.connectionIdentity(deviceId))
        ) {
          const error = new DeviceLinkError('LINK_NOT_OPEN', 'task migration connection changed before completion');
          abortWith(error);
          throw error;
        }
      }
    };

    const assertBeforeSend = () => {
      assertDelivery();
      if (mutating) {
        const holdKind = classifyHold(deps.businessWriteHold());
        if (holdKind === 'pure-hold') {
          throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile is temporarily held');
        }
        if (deps.profileHoldGeneration() !== initialHoldGeneration) {
          throw migrationError('MIGRATION_HOST_NOT_READY', 'Host profile hold generation changed');
        }
      }
      options?.preSend?.();
    };

    const linkExternalSignal = (signal: AbortSignal | undefined, cleanups: Array<() => void>) => {
      if (!signal) return;
      const forward = () => {
        abortWith(toAbortError(signal, 'MIGRATION_CANCELLED', 'Task migration request cancelled by caller'));
      };
      if (signal.aborted) {
        forward();
        return;
      }
      signal.addEventListener('abort', forward, { once: true });
      cleanups.push(() => { signal.removeEventListener('abort', forward); });
    };

    const cleanups: Array<() => void> = [];
    activeAborts.add(abortOnDispose);
    cleanups.push(() => { activeAborts.delete(abortOnDispose); });
    linkExternalSignal(options?.cancelWait, cleanups);

    cleanups.push(deps.onAccessChanged(scope => {
      if (scope === 'all' || scope.deviceId === deviceId) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Target device access revoked'));
      }
    }));
    cleanups.push(deps.onSettingsChanged(() => {
      if (!deps.settingsReady() || deps.isTargetDisabled(deviceId) || !deps.isControllerAllowed(deviceId)) {
        abortWith(migrationError('MIGRATION_ACCESS_REVOKED', 'Target device settings revoked access'));
      }
    }));
    cleanups.push(deps.onPeerOffline(peer => {
      if (peer === deviceId) {
        abortWith(new DeviceLinkError('LINK_NOT_OPEN', 'task migration target device went offline'));
      }
    }));
    cleanups.push(deps.onRemoteLinkClosed(peer => {
      if (peer === deviceId) {
        abortWith(new DeviceLinkError('LINK_NOT_OPEN', 'task migration target link closed'));
      }
    }));
    cleanups.push(deps.onClientOffline(() => {
      if (!deps.isConnectionOnline(deviceId)) {
        abortWith(new DeviceLinkError('NOT_CONNECTED', 'task migration transport disconnected'));
      }
    }));

    const schedule = deps.scheduleTimeout ?? defaultScheduleTimeout;
    cleanups.push(schedule(() => {
      abortWith(new DeviceLinkError('INVOKE_TIMEOUT', `task migration ${request.action} timed out after ${timeoutMs}ms`));
    }, timeoutMs));

    const abortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = () => {
        reject(toAbortError(abortController.signal, 'MIGRATION_ACCESS_REVOKED', 'Task migration outbound aborted'));
      };
      if (abortController.signal.aborted) {
        onAbort();
        return;
      }
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => { abortController.signal.removeEventListener('abort', onAbort); });
    });

    void abortPromise.catch(() => undefined);
    try {
      assertBeforeSend();
      if (options?.cancelBeforeWrite) {
        options.cancelBeforeWrite.throwIfAborted();
        if (!deps.isLinkReady(deviceId) || deps.needsLinkRecovery(deviceId) || deps.isOutboundExplicitlyClosed(deviceId)) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded task migration invoke requires an existing ready link');
        }
      } else if (
        deps.needsLinkRecovery(deviceId)
        || deps.isOutboundExplicitlyClosed(deviceId)
        || (deps.connectionIdentity(deviceId).closeEpoch > 0 && !deps.isLinkReady(deviceId))
      ) {
        const opening = deps.openLink(deviceId, assertBeforeSend);
        void opening.then(() => undefined, () => undefined);
        await Promise.race([opening, abortPromise]);
      }
      pinnedConnection = deps.connectionIdentity(deviceId);
      assertBeforeSend();
      const wireWork = deps.invokeRaw(
        deviceId,
        { channel: TASK_MIGRATION_CHANNEL, args: [request] },
        timeoutMs,
        {
          preSend: assertBeforeSend,
          ...(options?.beforeDispatch ? { beforeDispatch: options.beforeDispatch } : {}),
          ...(options?.onRequestWritten ? { onRequestWritten: options.onRequestWritten } : {}),
          ...(options?.cancelBeforeWrite ? { cancelBeforeWrite: options.cancelBeforeWrite } : {}),
          cancelWait: abortController.signal,
          noResultCache: true,
          background: true,
          ...(options?.diagnosticSource ? { diagnosticSource: options.diagnosticSource } : {}),
        },
      );
      void wireWork.then(() => undefined, () => undefined);
      const reply = await Promise.race([wireWork, abortPromise]);
      assertDelivery();
      return reply;
    } finally {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
    }
  };

  return {
    invoke,
    dispose() {
      disposed = true;
      for (const abort of [...activeAborts]) {
        try { abort(); } catch { }
      }
      activeAborts.clear();
    },
  };
}
