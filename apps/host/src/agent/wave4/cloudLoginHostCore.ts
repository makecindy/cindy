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
import type { CloudInstanceLoginView, CloudLoginAction } from '../../../../desktop/src/shared/cloudInstanceLogin.js';
import type { CloudLoginWindowState } from '../../../../desktop/src/shared/cloudLoginWindow.js';
import type { SupportedLocale } from '../../../../desktop/src/shared/locale.js';
import { readAuthEndpoints, trustedServiceUrl } from '../../auth/endpoints.mjs';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { hostOutbound } from '../../outbound.mjs';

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
  window: CloudLoginHostDocument | null;
  windowAbort: (() => void) | null;
}

function changed(): never {
  throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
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
        let pending = cancellations.get(key);
        if (!pending) {
          pending = Promise.resolve()
            .then(() => cancelTransport.cancelLogin?.(base, id, secret))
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

  function detachListeners(session: ActiveSession) {
    session.opener.signal.removeEventListener('abort', session.openerAbort);
    if (session.window && session.windowAbort) {
      session.window.signal.removeEventListener('abort', session.windowAbort);
    }
  }

  function retireSession(session: ActiveSession) {
    if (active !== session) return;
    active = undefined;
    openSequence++;
    running.clear();
    detachListeners(session);
    engine.invalidate(session.callerId);
  }

  function isSessionAlive(session: ActiveSession): boolean {
    try {
      assertHostDelivery();
      assertDocumentCurrent(session.opener);
      if (session.window) assertDocumentCurrent(session.window);
      return true;
    } catch {
      return false;
    }
  }

  function requireBoundWindow(doc: CloudLoginHostDocument, epoch: number): ActiveSession {
    const session = active;
    if (!session || session.epoch !== epoch || !session.window || session.window.id !== doc.id) changed();
    assertHostDelivery();
    assertDocumentCurrent(session.opener);
    assertDocumentCurrent(session.window);
    assertDocumentCurrent(doc);
    return session;
  }

  lifetime.addEventListener('abort', () => {
    openSequence++;
    if (active) retireSession(active);
    else engine.invalidate();
  }, { once: true });

  async function open(opener: CloudLoginHostDocument, deviceId: string): Promise<CloudLoginHostOpenResult> {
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
    if (previous) retireSession(previous);
    checkWrite();
    const target: CloudLoginTarget = { deviceId: candidate.deviceId, name: candidate.name, ordinal: candidate.ordinal };
    const epoch = ++generation;
    const callerId = ++nextCallerId;
    const session: ActiveSession = {
      epoch,
      target,
      opener,
      callerId,
      ownerKey,
      lease: initialLease,
      openerAbort: () => retireSession(session),
      window: null,
      windowAbort: null,
    };
    opener.signal.addEventListener('abort', session.openerAbort, { once: true });
    active = session;
    return { generation: epoch, target: { ...target }, reused: false };
  }

  function ready(windowDoc: CloudLoginHostDocument, epoch: number): CloudLoginWindowState {
    const session = active;
    if (!session || session.epoch !== epoch) changed();
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(session.opener);
    assertDocumentCurrent(windowDoc);
    if (session.window) {
      if (session.window.id !== windowDoc.id) changed();
      assertDocumentCurrent(session.window);
    } else {
      session.window = windowDoc;
      session.windowAbort = () => retireSession(session);
      windowDoc.signal.addEventListener('abort', session.windowAbort, { once: true });
    }
    return { generation: session.epoch, target: { ...session.target } };
  }

  async function start(windowDoc: CloudLoginHostDocument, epoch: number): Promise<CloudInstanceLoginView> {
    const session = requireBoundWindow(windowDoc, epoch);
    const hold = ports.holdGeneration();
    const checkRead = () => {
      if (active !== session) changed();
      requireBoundWindow(windowDoc, epoch);
    };
    const checkWrite = () => {
      checkRead();
      assertHostWritable(hold);
    };
    checkWrite();
    const op: OperationContext = {
      check: checkRead,
      writable: checkWrite,
      signal: AbortSignal.any([lifetime, session.opener.signal, windowDoc.signal]),
    };
    const caller = { id: session.callerId, assertCurrent: checkRead };
    const view = await operations.run(op, () =>
      engine.start(caller, session.target.deviceId),
    );
    checkRead();
    return view;
  }

  async function advance(
    windowDoc: CloudLoginHostDocument,
    epoch: number,
    handle: string,
    action?: CloudLoginAction,
  ): Promise<CloudLoginHostStepResult> {
    const session = requireBoundWindow(windowDoc, epoch);
    const hold = ports.holdGeneration();
    const marker = { handle };
    running.add(marker);
    const checkRead = () => {
      if (active !== session || !running.has(marker)) changed();
      requireBoundWindow(windowDoc, epoch);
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
      signal: AbortSignal.any([lifetime, session.opener.signal, windowDoc.signal]),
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

  async function end(windowDoc: CloudLoginHostDocument, epoch: number, handle: string): Promise<void> {
    const session = active;
    if (!session || epoch < generation) return;
    if (session.epoch !== epoch || !session.window || session.window.id !== windowDoc.id) changed();
    if (!isSessionAlive(session)) {
      retireSession(session);
      return;
    }
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(windowDoc);
    for (const marker of running) if (marker.handle === handle) running.delete(marker);
    await engine.close({ id: session.callerId, assertCurrent: () => requireBoundWindow(windowDoc, epoch) }, handle);
  }

  function close(callerDoc: CloudLoginHostDocument, epoch: number): void {
    const session = active;
    if (!session || epoch < generation) return;
    const isWindow = session.window?.id === callerDoc.id;
    const isOpener = session.opener.id === callerDoc.id;
    if (session.epoch !== epoch || (!isWindow && !isOpener)) changed();
    if (!isSessionAlive(session)) {
      retireSession(session);
      return;
    }
    const hold = ports.holdGeneration();
    assertHostWritable(hold);
    assertDocumentCurrent(callerDoc);
    retireSession(session);
  }

  function dispose(): void {
    retired.abort();
  }

  return {
    open,
    ready,
    start,
    dispatch: (doc: CloudLoginHostDocument, epoch: number, handle: string, action: CloudLoginAction) =>
      advance(doc, epoch, handle, action),
    poll: (doc: CloudLoginHostDocument, epoch: number, handle: string) =>
      advance(doc, epoch, handle),
    end,
    close,
    dispose,
  };
}
