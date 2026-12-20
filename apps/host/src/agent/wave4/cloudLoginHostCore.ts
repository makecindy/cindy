import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { CindyAuthClient, type AuthRegion } from '@cindy/auth-client';
import { isAppSessionBoundaryPending, peekCommittedAppSession } from '../../../../desktop/src/main/appSessionState.js';
import {
  assertLoginSendCurrent,
  createCloudInstanceLogin,
  type CloudLoginAuth,
} from '../../../../desktop/src/main/cloud-settings-client/login.js';
import { projectOwnedInstances } from '../../../../desktop/src/main/cloud-settings-client/ownedInstances.js';
import {
  CloudClientError,
  createCloudClientHttp,
  type CloudClientFetch,
  type CloudClientIdentity,
} from '../../../../desktop/src/main/cloud-settings-client/transport.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { cloudInstanceTargetSchema } from '../../../../desktop/src/shared/cloudInstanceControl.js';
import {
  cloudLoginDispatchSchema,
  cloudLoginHandleSchema,
  type CloudInstanceLoginView,
  type CloudLoginAction,
} from '../../../../desktop/src/shared/cloudInstanceLogin.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../../../desktop/src/shared/cloudLoginWindow.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { SupportedLocale } from '../../../../desktop/src/shared/locale.js';
import { readAuthEndpoints, trustedServiceUrl } from '../../auth/endpoints.mjs';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostOutbound } from '../../outbound.mjs';
import { captureLocalWindow, type LocalWindowAuthority } from '../m7/localPreferencesOwner.js';

export const cloudLoginHostChannels = Object.freeze([
  CLOUD_LOGIN_WINDOW.close,
  CLOUD_LOGIN_WINDOW.dispatch,
  CLOUD_LOGIN_WINDOW.end,
  CLOUD_LOGIN_WINDOW.open,
  CLOUD_LOGIN_WINDOW.poll,
  CLOUD_LOGIN_WINDOW.ready,
  CLOUD_LOGIN_WINDOW.start,
] as const);

export type CloudLoginHostChannel = typeof cloudLoginHostChannels[number];
export type CloudLoginTarget = NonNullable<CloudLoginWindowState['target']>;

export interface CloudLoginHostDocument {
  readonly id: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface CloudLoginHostAccount {
  readonly userId: string;
  readonly realm: AuthRegion;
  readonly deviceId: string;
  readonly accessToken: string;
}

type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

export interface CloudLoginHostPorts {
  readonly profileDir: string;
  readonly lifetime: AbortSignal;
  readonly configDir?: string;
  admission(): Lease | null;
  owner(): { dataOwnerId: string | null; ownerGeneration: number };
  boundaryPending(): boolean;
  holdGeneration(): number;
  assertWritable(): void;
  committed(): CloudLoginHostAccount | null;
  outboundFetch?: CloudClientFetch;
  locale?: () => SupportedLocale;
  createAuthClient?: (input: {
    baseUrl: string;
    region: AuthRegion;
    deviceId: string;
    locale: SupportedLocale;
    fetch: typeof fetch;
  }) => CloudLoginAuth['client'];
  now?: () => number;
}

export interface CloudLoginHostOpenResult {
  readonly generation: number;
  readonly target: CloudLoginTarget;
  readonly reused: boolean;
}

export interface CloudLoginHostStepResult {
  readonly view: CloudInstanceLoginView;
  readonly completed: boolean;
  readonly openExternalUrl?: string;
}

interface OperationContext {
  readonly check: () => void;
  readonly writable: () => void;
  readonly signal: AbortSignal;
  writeBlocked?: unknown;
  openExternalUrl?: string;
}

interface ActiveSession {
  readonly epoch: number;
  readonly target: CloudLoginTarget;
  readonly opener: CloudLoginHostDocument;
  readonly callerId: number;
  readonly ownerKey: string;
  readonly lease: Lease;
  readonly openerAbort: () => void;
  windowId: string | null;
}

function changed(): never {
  throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
}

function isWindowId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 64;
}

export function createCloudLoginHostCore(ports: CloudLoginHostPorts) {
  const capturedLease = ports.admission();
  if (!capturedLease) changed();
  const initialLease: Lease = capturedLease;
  const profile = realpathSync.native(ports.profileDir);
  const initialOwner = ports.owner();
  const retired = new AbortController();
  const lifetime = AbortSignal.any([ports.lifetime, retired.signal]);
  const operations = new AsyncLocalStorage<OperationContext>();
  const cancellations = new Map<string, Promise<void>>();
  const cancelled = new Set<string>();
  const running = new Set<{ handle: string }>();
  const outbound = ports.outboundFetch ?? hostOutbound.outboundFetch;
  function guardWritable(op: OperationContext) {
    try {
      op.writable();
    } catch (error) {
      op.writeBlocked = error;
      throw error;
    }
  }

  const authFetch: typeof fetch = (input, init) => {
    const op = operations.getStore();
    if (!op) changed();
    assertLoginSendCurrent();
    guardWritable(op);
    const signal = init?.signal ? AbortSignal.any([init.signal, op.signal]) : op.signal;
    return outbound(input, { ...init, signal }, () => {
      if (signal.aborted) changed();
      assertLoginSendCurrent();
      guardWritable(op);
    });
  };
  const cancelTransport = createCloudClientHttp({
    guardedFetch(input, init) {
      return outbound(input, init);
    },
  });

  function resolveIdentity(): (CloudClientIdentity & { realm: AuthRegion; authBaseUrl: string }) | null {
    if (lifetime.aborted || ports.boundaryPending() || isAppSessionBoundaryPending()) return null;
    const session = peekCommittedAppSession();
    const account = ports.committed();
    const owner = ports.owner();
    if (
      !account?.userId || !account.accessToken || !account.deviceId ||
      session?.mode !== 'cloud' ||
      account.userId !== session.dataOwnerId ||
      account.userId !== owner.dataOwnerId ||
      owner.dataOwnerId !== initialOwner.dataOwnerId ||
      owner.ownerGeneration !== initialOwner.ownerGeneration ||
      session.generation !== owner.ownerGeneration ||
      (account.realm !== 'cn' && account.realm !== 'global')
    ) return null;
    const endpoints = readAuthEndpoints(account.realm, ports.configDir);
    const baseUrl = trustedServiceUrl(endpoints.cloudInstanceApiBaseUrl);
    const authBaseUrl = trustedServiceUrl(endpoints.authApiBaseUrl);
    if (!baseUrl || !authBaseUrl) return null;
    const generation = session.generation;
    const key = JSON.stringify([account.userId, generation, account.realm, account.deviceId, baseUrl]);
    return { key, generation, baseUrl, accessToken: account.accessToken, realm: account.realm, authBaseUrl };
  }

  const initialIdentity = resolveIdentity();
  if (!initialIdentity) changed();
  const ownerKey = initialIdentity.key;
  const deliveryLease = captureDomainAdmission(profile, {
    profile: initialLease.profile,
    assertCurrent() {
      if (typeof initialLease.assertDeliveryCurrent === 'function') initialLease.assertDeliveryCurrent();
      else initialLease.assertCurrent();
    },
  });
  const writableLease = captureDomainAdmission(profile, initialLease);

  function assertHostDelivery() {
    try {
      if (lifetime.aborted || ports.admission() !== initialLease || realpathSync.native(ports.profileDir) !== profile) changed();
      const current = resolveIdentity();
      if (!current || current.key !== ownerKey) changed();
      deliveryLease();
      return current;
    } catch (error) {
      if (error instanceof CloudClientError && error.code === 'CLOUD_SETTINGS_SCOPE_CHANGED') {
        retired.abort();
        throw error;
      }
      retired.abort();
      changed();
    }
  }

  function assertHostWritable(hold: number) {
    const current = assertHostDelivery();
    try {
      writableLease();
      ports.assertWritable();
      if (ports.holdGeneration() !== hold) changed();
    } catch {
      changed();
    }
    return current;
  }

  function assertDocumentCurrent(doc: CloudLoginHostDocument) {
    try {
      if (doc.signal.aborted || doc.ownerId !== initialOwner.dataOwnerId || doc.ownerGeneration !== initialOwner.ownerGeneration) changed();
      doc.assertCurrent();
    } catch {
      changed();
    }
  }

  const guardedHttp = createCloudClientHttp({
    guardedFetch(input, init, check) {
      const op = operations.getStore();
      if (!op || !init?.signal) changed();
      const method = (init.method ?? 'GET').toUpperCase();
      const isAttemptCreate = method === 'POST' && String(input).endsWith('/instance-login/api/attempts');
      const signal = AbortSignal.any([init.signal, op.signal]);
      const dispatch = () => {
        if (signal.aborted) changed();
        if (isAttemptCreate) assertLoginSendCurrent();
        if (method !== 'GET') guardWritable(op);
        else op.check();
        check?.();
      };
      dispatch();
      return outbound(input, { ...init, signal }, dispatch);
    },
  });

  const engine = createCloudInstanceLogin({
    identity: () => resolveIdentity(),
    now: ports.now,
    openExternal: async url => {
      const op = operations.getStore();
      if (!op) changed();
      guardWritable(op);
      op.openExternalUrl = url;
    },
    loginAuth(deviceId) {
      const op = operations.getStore();
      if (!op) changed();
      guardWritable(op);
      const current = resolveIdentity();
      if (!current || current.key !== ownerKey) changed();
      const locale = ports.locale?.() ?? 'en';
      const client = ports.createAuthClient
        ? ports.createAuthClient({ baseUrl: current.authBaseUrl, region: current.realm, deviceId, locale, fetch: authFetch })
        : new CindyAuthClient({ baseUrl: current.authBaseUrl, region: current.realm, deviceId, clientType: 'desktop', locale, fetch: authFetch });
      return { baseUrl: current.authBaseUrl, client };
    },
    http: {
      request: (id, pathname, method, body, signal, inner) => {
        const op = operations.getStore();
        if (!op) changed();
        const isAttemptCreate = pathname === '/instance-login/api/attempts' && method === 'POST';
        if (isAttemptCreate) {
          assertLoginSendCurrent();
          guardWritable(op);
        } else if (method !== 'GET') {
          guardWritable(op);
        } else {
          op.check();
        }
        return guardedHttp.request(id, pathname, method, body, signal, Object.assign(() => {
          if (method !== 'GET') guardWritable(op);
          else op.check();
          inner();
        }, {
          beforeDispatch: () => {
            if (isAttemptCreate) assertLoginSendCurrent();
            if (method !== 'GET') guardWritable(op);
            else op.check();
          },
        }));
      },
      cancelLogin: (base, id, secret) => {
        const key = JSON.stringify([base, id]);
        if (cancelled.has(key)) return Promise.resolve();
        let pending = cancellations.get(key);
        if (!pending) {
          pending = Promise.resolve()
            .then(() => cancelTransport.cancelLogin?.(base, id, secret))
            .then(() => {
              if (cancelled.size >= 256) cancelled.clear();
              cancelled.add(key);
            })
            .finally(() => cancellations.delete(key));
          cancellations.set(key, pending);
        }
        return pending;
      },
    },
  });

  let active: ActiveSession | undefined;
  let openSequence = 0;
  let generation = 0;
  let nextCallerId = 0;

  function retireSession(session: ActiveSession, reason: 'external' | 'replace' = 'external') {
    if (active !== session) return;
    active = undefined;
    if (reason === 'external') openSequence++;
    running.clear();
    session.opener.signal.removeEventListener('abort', session.openerAbort);
    engine.invalidate(session.callerId);
  }

  function isSessionAlive(session: ActiveSession): boolean {
    try {
      assertHostDelivery();
      assertDocumentCurrent(session.opener);
      return true;
    } catch {
      return false;
    }
  }

  function bindWindowId(session: ActiveSession, windowId: string) {
    if (!isWindowId(windowId)) changed();
    if (session.windowId === null) session.windowId = windowId;
    else if (session.windowId !== windowId) changed();
  }

  function requireBoundSession(openerDoc: CloudLoginHostDocument, epoch: number, windowId: string): ActiveSession {
    const session = active;
    if (!session || session.epoch !== epoch || session.opener.id !== openerDoc.id || !session.windowId || session.windowId !== windowId) changed();
    assertHostDelivery();
    assertDocumentCurrent(session.opener);
    assertDocumentCurrent(openerDoc);
    return session;
  }

  lifetime.addEventListener('abort', () => {
    openSequence++;
    if (active) retireSession(active);
    else engine.invalidate();
  }, { once: true });

  async function open(opener: CloudLoginHostDocument, deviceId: string, minGeneration?: number): Promise<CloudLoginHostOpenResult> {
    if (minGeneration !== undefined && (!Number.isSafeInteger(minGeneration) || minGeneration < 1)) {
      throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
    }
    const seq = ++openSequence;
    const hold = ports.holdGeneration();
    const checkWrite = () => {
      if (seq !== openSequence) changed();
      assertHostWritable(hold);
      assertDocumentCurrent(opener);
    };
    const checkRead = () => {
      if (seq !== openSequence) changed();
      assertHostDelivery();
      assertDocumentCurrent(opener);
    };
    checkWrite();
    const current = resolveIdentity() ?? changed();
    const raw = await operations.run({ check: checkRead, writable: checkWrite, signal: AbortSignal.any([lifetime, opener.signal]) }, () =>
      guardedHttp.request(current, '/instance-login/api/manage/instances', 'GET', undefined, opener.signal, checkWrite),
    );
    checkWrite();
    const candidates = projectOwnedInstances(raw).filter(item => item.deviceId === deviceId);
    if (candidates.length !== 1) changed();
    const candidate = candidates[0]!;
    if (!candidate.loginRequired) throw new CloudClientError('CLOUD_SETTINGS_CONFLICT');
    const previous = active;
    if (previous && previous.target.deviceId === deviceId && previous.opener.id === opener.id && isSessionAlive(previous)) {
      return { generation: previous.epoch, target: { ...previous.target }, reused: true };
    }
    if (previous) retireSession(previous, 'replace');
    checkWrite();
    const target: CloudLoginTarget = { deviceId: candidate.deviceId, name: candidate.name, ordinal: candidate.ordinal };
    const epoch = Math.max(generation + 1, minGeneration ?? 0);
    generation = epoch;
    const callerId = ++nextCallerId;
    const session: ActiveSession = {
      epoch,
      target,
      opener,
      callerId,
      ownerKey,
      lease: initialLease,
      openerAbort: () => retireSession(session),
      windowId: null,
    };
    opener.signal.addEventListener('abort', session.openerAbort, { once: true });
    active = session;
    return { generation: epoch, target: { ...target }, reused: false };
  }

  function ready(openerDoc: CloudLoginHostDocument, epoch: number, windowId: string): CloudLoginWindowState {
    const session = active;
    if (!session || session.epoch !== epoch || session.opener.id !== openerDoc.id) changed();
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(session.opener);
    assertDocumentCurrent(openerDoc);
    bindWindowId(session, windowId);
    return { generation: session.epoch, target: { ...session.target } };
  }

  async function start(openerDoc: CloudLoginHostDocument, epoch: number, windowId: string): Promise<CloudInstanceLoginView> {
    const session = active;
    if (!session || session.epoch !== epoch || session.opener.id !== openerDoc.id) changed();
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(session.opener);
    assertDocumentCurrent(openerDoc);
    bindWindowId(session, windowId);
    const checkRead = () => {
      if (active !== session) changed();
      requireBoundSession(openerDoc, epoch, windowId);
    };
    const checkWrite = () => {
      checkRead();
      assertHostWritable(hold);
    };
    checkWrite();
    const op: OperationContext = {
      check: checkRead,
      writable: checkWrite,
      signal: AbortSignal.any([lifetime, session.opener.signal, openerDoc.signal]),
    };
    const deliverCheck = () => {
      if (op.writeBlocked) throw op.writeBlocked;
      checkRead();
    };
    const caller = { id: session.callerId, assertCurrent: deliverCheck };
    const view = await operations.run(op, () =>
      engine.start(caller, session.target.deviceId),
    );
    deliverCheck();
    return view;
  }

  async function advance(
    openerDoc: CloudLoginHostDocument,
    epoch: number,
    windowId: string,
    handle: string,
    action?: CloudLoginAction,
  ): Promise<CloudLoginHostStepResult> {
    const session = requireBoundSession(openerDoc, epoch, windowId);
    const hold = ports.holdGeneration();
    const marker = { handle };
    running.add(marker);
    const checkRead = () => {
      if (active !== session || !running.has(marker)) changed();
      requireBoundSession(openerDoc, epoch, windowId);
    };
    const checkWrite = () => {
      checkRead();
      assertHostWritable(hold);
    };
    if (action) checkWrite();
    else checkRead();
    const op: OperationContext = {
      check: checkRead,
      writable: checkWrite,
      signal: AbortSignal.any([lifetime, session.opener.signal, openerDoc.signal]),
    };
    const deliverCheck = () => {
      if (op.writeBlocked) throw op.writeBlocked;
      checkRead();
    };
    try {
      const caller = { id: session.callerId, assertCurrent: deliverCheck };
      const view = await operations.run(op, () =>
        action ? engine.dispatch(caller, handle, action) : engine.poll(caller, handle),
      );
      deliverCheck();
      if (view.complete) {
        retireSession(session);
        assertHostDelivery();
        assertDocumentCurrent(session.opener);
        return { view, completed: true };
      }
      return {
        view,
        completed: false,
        ...(op.openExternalUrl ? { openExternalUrl: op.openExternalUrl } : {}),
      };
    } finally {
      running.delete(marker);
    }
  }

  async function end(openerDoc: CloudLoginHostDocument, epoch: number, windowId: string, handle: string): Promise<void> {
    const session = active;
    if (!session || epoch < generation) return;
    if (session.epoch !== epoch || session.opener.id !== openerDoc.id || !session.windowId || session.windowId !== windowId) changed();
    if (!isSessionAlive(session)) {
      retireSession(session);
      return;
    }
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(openerDoc);
    for (const marker of running) if (marker.handle === handle) running.delete(marker);
    await engine.close({ id: session.callerId, assertCurrent: () => requireBoundSession(openerDoc, epoch, windowId) }, handle);
  }

  function close(openerDoc: CloudLoginHostDocument, epoch: number, windowId?: string): void {
    const session = active;
    if (!session || epoch < generation) return;
    if (session.epoch !== epoch || session.opener.id !== openerDoc.id) changed();
    if (windowId !== undefined && session.windowId !== null && session.windowId !== windowId) changed();
    if (!isSessionAlive(session)) {
      retireSession(session);
      return;
    }
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(openerDoc);
    retireSession(session);
  }

  function dispose(): void {
    retired.abort();
    cancelled.clear();
  }

  return {
    open,
    ready,
    start,
    dispatch: (doc: CloudLoginHostDocument, epoch: number, windowId: string, handle: string, action: CloudLoginAction) =>
      advance(doc, epoch, windowId, handle, action),
    poll: (doc: CloudLoginHostDocument, epoch: number, windowId: string, handle: string) =>
      advance(doc, epoch, windowId, handle),
    end,
    close,
    dispose,
  };
}

type WindowAuthority = Omit<LocalWindowAuthority, 'admission'> & {
  admission(): Lease | null;
};

export interface Wave4CloudLoginOwnerPorts {
  readonly window: WindowAuthority;
  readonly cloud: {
    readonly lifetime: AbortSignal;
    readonly configDir?: string;
    readonly outboundFetch?: CloudClientFetch;
    committed(): CloudLoginHostAccount | null;
  };
  boundaryPending(): boolean;
  locale?: () => SupportedLocale;
}

function invalidParams(): never {
  throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidParams();
  return raw as Record<string, unknown>;
}

function parseGeneration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidParams();
  return value;
}

function parseWindowId(value: unknown): string {
  if (!isWindowId(value)) invalidParams();
  return value;
}

function parseOpenInput(raw: unknown): { deviceId: string; minGeneration?: number } {
  const input = parseObject(raw);
  const { minGeneration, ...rest } = input;
  const parsed = cloudInstanceTargetSchema.safeParse(rest);
  if (!parsed.success) invalidParams();
  if (minGeneration !== undefined && (typeof minGeneration !== 'number' || !Number.isSafeInteger(minGeneration) || minGeneration < 1)) {
    invalidParams();
  }
  return { deviceId: parsed.data.deviceId, ...(minGeneration !== undefined ? { minGeneration } : {}) };
}

function parseWindowBoundInput(raw: unknown): { generation: number; windowId: string; rest: Record<string, unknown> } {
  const { generation, windowId, ...rest } = parseObject(raw);
  return { generation: parseGeneration(generation), windowId: parseWindowId(windowId), rest };
}

function parseCloseInput(raw: unknown): { generation: number; windowId?: string } {
  const { generation, windowId, ...rest } = parseObject(raw);
  if (Object.keys(rest).length) invalidParams();
  return {
    generation: parseGeneration(generation),
    ...(windowId !== undefined ? { windowId: parseWindowId(windowId) } : {}),
  };
}

function emptyRest(rest: Record<string, unknown>): void {
  if (Object.keys(rest).length) invalidParams();
}

export function createWave4CloudLoginOwner(ports: Wave4CloudLoginOwnerPorts) {
  const { window, cloud } = ports;
  const deliveryViews = new WeakMap<Lease, DomainAdmissionLease>();
  function deliveryAdmission() {
    const lease = window.admission();
    if (!lease?.assertDeliveryCurrent) return lease;
    let view = deliveryViews.get(lease);
    if (!view) {
      view = Object.freeze({ profile: lease.profile, assertCurrent: () => lease.assertDeliveryCurrent!() });
      deliveryViews.set(lease, view);
    }
    return view;
  }
  function assertWritable() {
    const lease = window.admission();
    if (!lease) throw createIpcError('UNSUPPORTED_CAPABILITY', 'The original executor is unavailable');
    lease.assertCurrent();
    window.assertWritable();
  }
  const authority: LocalWindowAuthority = Object.defineProperties({
    admission: deliveryAdmission,
    owner: () => window.owner(),
    profileHoldGeneration: () => window.profileHoldGeneration(),
    assertWritable,
    localWindow: (ctx: HostIpcHandlerContext) => window.localWindow(ctx),
  }, { profileDir: { get: () => window.profileDir, enumerable: true } }) as LocalWindowAuthority;

  const activeRequest = new AsyncLocalStorage<{
    inFlight: boolean;
    assertDelivery(): void;
    assertWritable(): void;
  }>();
  const leaseViews = new WeakMap<Lease, Lease>();
  function scopedLease(): Lease | null {
    const lease = window.admission();
    if (!lease) return null;
    let view = leaseViews.get(lease);
    if (!view) {
      view = Object.freeze({
        profile: lease.profile,
        assertDeliveryCurrent() {
          (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
        },
        assertCurrent() {
          lease.assertCurrent();
          window.assertWritable();
          const current = activeRequest.getStore();
          if (current?.inFlight) current.assertWritable();
        },
      });
      leaseViews.set(lease, view);
    }
    return view;
  }

  let currentOwner: {
    core: ReturnType<typeof createCloudLoginHostCore>;
    ownerId: string;
    ownerGeneration: number;
    lease: Lease;
  } | null = null;
  const documents = new WeakMap<object, { session: object; ownerId: string; ownerGeneration: number; doc: CloudLoginHostDocument }>();

  function resolveCore() {
    const lease = window.admission();
    const stamp = window.owner();
    if (!lease || !stamp.dataOwnerId) throwIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
    if (
      currentOwner &&
      (currentOwner.ownerId !== stamp.dataOwnerId || currentOwner.ownerGeneration !== stamp.ownerGeneration || currentOwner.lease !== lease)
    ) {
      currentOwner.core.dispose();
      currentOwner = null;
    }
    if (!currentOwner) {
      const baseOutbound = cloud.outboundFetch ?? hostOutbound.outboundFetch;
      const core = createCloudLoginHostCore({
        profileDir: window.profileDir,
        configDir: cloud.configDir,
        lifetime: cloud.lifetime,
        admission: scopedLease,
        owner: () => window.owner(),
        boundaryPending: ports.boundaryPending,
        holdGeneration: () => window.profileHoldGeneration(),
        assertWritable: () => window.assertWritable(),
        committed: () => cloud.committed(),
        locale: ports.locale,
        outboundFetch(input, init, guard) {
          const req = activeRequest.getStore();
          const method = (init?.method ?? 'GET').toUpperCase();
          const check = () => {
            if (req?.inFlight) {
              try {
                if (method !== 'GET') req.assertWritable();
                else req.assertDelivery();
              } catch (error) {
                throw error instanceof CloudClientError ? error : new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
              }
            }
            guard?.();
          };
          check();
          return baseOutbound(input, init, check);
        },
      });
      currentOwner = { core, ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration, lease };
    }
    return currentOwner;
  }

  function originalWindow(ctx: HostIpcHandlerContext) {
    const scope = captureLocalWindow(authority, ctx);
    const live = window.localWindow(ctx);
    if (!live || live.document !== scope.document) throwIpcError('PRECONDITION_FAILED', 'The original window or account changed');
    return { scope, retired: live.signal, assertOriginal: () => live.assertCurrent() };
  }

  function resolveDocument(session: NonNullable<typeof currentOwner>, original: ReturnType<typeof originalWindow>, ctx: HostIpcHandlerContext) {
    const { scope, retired, assertOriginal } = original;
    const known = documents.get(scope.document);
    if (known?.session === session && known.ownerId === session.ownerId && known.ownerGeneration === session.ownerGeneration) {
      return known.doc;
    }
    const profile = realpathSync.native(window.profileDir);
    const lease = session.lease;
    const docId = ctx.callerDocument;
    if (!docId) throwIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
    const doc: CloudLoginHostDocument = Object.freeze({
      id: docId,
      ownerId: session.ownerId,
      ownerGeneration: session.ownerGeneration,
      signal: retired,
      assertCurrent() {
        retired.throwIfAborted();
        assertOriginal();
        const owner = window.owner();
        if (
          owner.dataOwnerId !== session.ownerId ||
          owner.ownerGeneration !== session.ownerGeneration ||
          realpathSync.native(window.profileDir) !== profile ||
          window.admission() !== lease
        ) changed();
        (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
      },
    });
    documents.set(scope.document, { session, ownerId: session.ownerId, ownerGeneration: session.ownerGeneration, doc });
    return doc;
  }

  async function invoke(channel: CloudLoginHostChannel, args: readonly unknown[], ctx: HostIpcHandlerContext): Promise<unknown> {
    if (args.length !== 1) invalidParams();
    const raw = args[0];
    const original = originalWindow(ctx);
    const request = {
      inFlight: true,
      assertDelivery: () => original.scope.assertDelivery(),
      assertWritable: () => original.scope.assertCurrent(),
    };
    try {
      const session = resolveCore();
      const doc = resolveDocument(session, original, ctx);
      const result = await activeRequest.run(request, async () => {
        switch (channel) {
          case CLOUD_LOGIN_WINDOW.open: {
            const { deviceId, minGeneration } = parseOpenInput(raw);
            return session.core.open(doc, deviceId, minGeneration);
          }
          case CLOUD_LOGIN_WINDOW.ready: {
            const { generation, windowId, rest } = parseWindowBoundInput(raw);
            emptyRest(rest);
            return session.core.ready(doc, generation, windowId);
          }
          case CLOUD_LOGIN_WINDOW.close: {
            const { generation, windowId } = parseCloseInput(raw);
            session.core.close(doc, generation, windowId);
            return undefined;
          }
          case CLOUD_LOGIN_WINDOW.start: {
            const { generation, windowId, rest } = parseWindowBoundInput(raw);
            emptyRest(rest);
            return session.core.start(doc, generation, windowId);
          }
          case CLOUD_LOGIN_WINDOW.dispatch: {
            const { generation, windowId, rest } = parseWindowBoundInput(raw);
            const parsed = cloudLoginDispatchSchema.safeParse(rest);
            if (!parsed.success) invalidParams();
            return session.core.dispatch(doc, generation, windowId, parsed.data.handle, parsed.data.action);
          }
          case CLOUD_LOGIN_WINDOW.poll: {
            const { generation, windowId, rest } = parseWindowBoundInput(raw);
            const parsed = cloudLoginHandleSchema.safeParse(rest);
            if (!parsed.success) invalidParams();
            return session.core.poll(doc, generation, windowId, parsed.data.handle);
          }
          case CLOUD_LOGIN_WINDOW.end: {
            const { generation, windowId, rest } = parseWindowBoundInput(raw);
            const parsed = cloudLoginHandleSchema.safeParse(rest);
            if (!parsed.success) invalidParams();
            await session.core.end(doc, generation, windowId, parsed.data.handle);
            return undefined;
          }
        }
      });
      original.scope.assertDelivery();
      if (ctx.signal.aborted) throwIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
      return result;
    } catch (error) {
      if (error instanceof CloudClientError) throwIpcError(error.code, error.code);
      throw error;
    } finally {
      request.inFlight = false;
    }
  }

  return {
    invoke,
    dispose() {
      currentOwner?.core.dispose();
      currentOwner = null;
    },
  };
}
