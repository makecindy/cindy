import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { startLocalAgentService, type LocalAgentEnvironment } from '../../../../desktop/src/main/local-agent/serviceCore.js';
import { createInstalledLocalAgentSettings } from '../../../../desktop/src/main/local-agent/settingsCore.js';
import {
  formatLocalAgentConnectionCode,
  isLocalAgentAuthorizationDecision,
  isLocalAgentConfirmationApproved,
  type LocalAgentConfirmationAnswer,
  type LocalAgentInstanceInfo,
} from '../../../../desktop/src/shared/localAgent.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getHostDocumentLifetime, requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { HostWindowEndorsement } from '../../host-confirmations.js';
import { captureSessionRequest, type SessionRequestScope } from './helpAskRuntime.js';
import { createLocalAgentConsent } from './localAgentConsentCore.js';
import { closeLocalAgent } from './localAgentOwnerCore.js';
import { createLocalAgentReadOwner, type LocalAgentReadPorts } from './localAgentReadOwner.js';

import { LOCAL_AGENT_CLIENT, type Maker } from '@cindy/maker-core';
import type { LocalAgentExecutionRoute } from '../../../../desktop/src/main/local-agent/groupRoute.js';
import { createLocalAgentVisibleHost, type LocalAgentVisiblePorts } from './localAgentVisibleCore.js';

export interface LocalAgentHostPorts extends Omit<LocalAgentReadPorts, 'current'> {
  captureDocument(...args: Parameters<LocalAgentReadPorts['captureDocument']>): SessionRequestScope | null;
  writeRefused(): boolean;
  graph(): { maker: LocalAgentEnvironment['maker'] & Pick<Maker, 'createSession' | 'getSession'> } | null;
  environment: Pick<LocalAgentEnvironment, 'providers' | 'remoteModels' | 'routing' | 'message' | 'warn' | 't' | 'version'>;
  visible: LocalAgentVisiblePorts | undefined;
  instance: { info: LocalAgentInstanceInfo; packaged: boolean; personalRuntime: boolean };
  signal: AbortSignal;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original local agent installation unavailable');
}

let epoch = 0;

export function refuseRemoteLocalAgentRoute(route: Partial<LocalAgentExecutionRoute> & { agentDeviceId?: string | null }) {
  if (route.agentDeviceId || route.groupAssigned || route.groupBinding)
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] Host local applications run on this computer only');
}

export type ExecutionMaker = NonNullable<ReturnType<LocalAgentHostPorts['graph']>>['maker'];
export function localAgentLocalExecution(maker: ExecutionMaker): ExecutionMaker {
  return Object.freeze({
    listAvailableAgents: () => maker.listAvailableAgents(),
    recyclePiRuntimeIfResourcesDrifted: (...args: Parameters<ExecutionMaker['recyclePiRuntimeIfResourcesDrifted']>) =>
      maker.recyclePiRuntimeIfResourcesDrifted(...args),
    getSession: (id: string) => maker.getSession(id),
    startLocalAgentSession(...args: Parameters<ExecutionMaker['startLocalAgentSession']>) {
      refuseRemoteLocalAgentRoute(args[1][LOCAL_AGENT_CLIENT] ?? {});
      return maker.startLocalAgentSession(...args);
    },
    createSession(...args: Parameters<ExecutionMaker['createSession']>) {
      const [options] = args;
      refuseRemoteLocalAgentRoute({ agentDeviceId: options.agentDeviceId, ...options[LOCAL_AGENT_CLIENT] });
      return maker.createSession(...args);
    },
  });
}

export async function startHostLocalAgent(ports: LocalAgentHostPorts) {
  const graph = ports.graph() ?? deny();
  const maker = graph.maker;
  const execution = localAgentLocalExecution(maker);
  const db = getCurrentDbClientSnapshot() ?? deny();
  const lease = ports.admission() ?? deny();
  const session = getActiveAppSession();
  const owner = activeOwnerScopeKey();
  const { dataOwnerId, generation: ownerGeneration } = session;
  const { profile } = lease;
  const { visible, environment, instance } = ports;
  if (!dataOwnerId || db.userId !== dataOwnerId || !maker || !visible ||
      !maker.createSession || !maker.getSession || !visible.persistFields || !visible.insert ||
      !visible.pending || !visible.wire || !visible.attempt || !visible.reserve || !visible.publish || !visible.drain || !visible.window ||
      !environment.providers || !environment.remoteModels || !environment.routing) deny();
  const scope = createHash('sha256').update(`${session.mode}:${dataOwnerId}`).digest('hex');
  const abort = new AbortController();
  const signal = AbortSignal.any([ports.signal, abort.signal]);
  const installation = Object.freeze({ owner, serviceInstance: randomUUID(), serviceGeneration: ++epoch, signal });
  const assertInstalled = () => {
    if (ports.signal.aborted || isAppSessionBoundaryPending() || owner !== activeOwnerScopeKey() ||
        ports.graph() !== graph || graph.maker !== maker || ports.visible !== visible ||
        ports.admission() !== lease || profile !== lease.profile || realpathSync.native(getUserDataDir()) !== profile ||
        db !== getCurrentDbClientSnapshot()) deny();
    if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const assertLive = () => {
    if (signal.aborted) deny();
    assertInstalled();
  };
  const valid = () => {
    try { assertLive(); lease.assertCurrent(); return !ports.writeRefused(); } catch { return false; }
  };
  if (!valid()) deny();
  const consent = createLocalAgentConsent();
  const unsubscribe = onAppSessionInvalidated(() => abort.abort());
  const initial = ports.holdGeneration();
  let ready = false;
  const server = startLocalAgentService({
    ...environment, maker: execution,
    visible: assertRun => createLocalAgentVisibleHost(visible, execution, db, assertRun, () => {
      assertInstalled();
      lease.assertCurrent();
    }, () => ports.holdGeneration()),
    instanceInfo: Object.freeze({ ...instance.info }),
    directory: ownerScopedUserDataPath('local-agent'), discoveryDirectory: path.join(profile, 'local-agent'),
    scope: () => valid() && (ready || initial === ports.holdGeneration()) ? scope : '',
    revision: () => ports.holdGeneration(),
    changed: consent.changed, confirm: consent.confirm,
  }, signal);
  const stop = () => abort.abort();
  const closing = server.then(async active => {
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    await closeLocalAgent(active);
  }, () => {}).finally(unsubscribe);
  void closing.catch(() => environment.warn('LOCAL_AGENT_DRAIN_FAILED'));
  const active = await server;
  if (!valid() || initial !== ports.holdGeneration()) {
    stop();
    await closing;
    deny();
  }
  ready = true;

  const windows = new WeakMap<DocumentRegistration, HostWindowEndorsement>();
  function registered(registration: DocumentRegistration, proof: HostWindowEndorsement) {
    if (windows.has(registration) || registration.signal.aborted || registration.owner.dataOwnerId !== dataOwnerId ||
        registration.owner.ownerGeneration !== ownerGeneration || signal.aborted) return;
    windows.set(registration, proof);
  }
  const checkWindow = (ctx: HostIpcHandlerContext, registration: DocumentRegistration) => {
    assertLive();
    const binding = requireHostWindowBinding(ctx);
    const proof = windows.get(registration);
    if (!proof || !ctx.nativeHostInstance || binding.windowRole !== proof.windowRole ||
        binding.connectionGeneration !== proof.connectionGeneration || registration.signal.aborted) deny();
    return binding;
  };
  const capture = (ctx: HostIpcHandlerContext, delivery: Pick<SessionRequestScope, 'assertCurrent'>) => {
    if (ports.writeRefused()) deny();
    const scope = ports.captureDocument(ctx, delivery) ?? deny();
    checkWindow(ctx, scope.registration);
    return scope;
  };
  const settings = (confirm: Parameters<typeof createInstalledLocalAgentSettings>[0]['confirm'], check: () => void = deny) => {
    const authorized = Promise.resolve({
      captureGrantAuthority: active.captureGrantAuthority,
      connections: active.connections,
      setCreateVisibleSessions: active.setCreateVisibleSessions,
      revoke: (id: string) => active.revokeConfirmed(id, check),
      revokeAll: async () => { if (!await active.revokeConfirmed(undefined, check)) deny(); },
    });
    return createInstalledLocalAgentSettings({
      installation: () => signal.aborted ? undefined : installation,
      revision: () => ports.holdGeneration(), current: () => authorized, owner: activeOwnerScopeKey,
      startupFailure: () => undefined, boundaryPending: () => !valid(), t: environment.t,
      confirm, operation: action => action(),
    });
  };
  const reads = {
    connections: settings(deny).localAgentConnections,
    async developerConnection(check: () => void) {
      check();
      return { state: 'ready' as const, code: formatLocalAgentConnectionCode(active.rpc) };
    },
  };
  const reader = createLocalAgentReadOwner({
    admission: () => ports.admission(), holdGeneration: () => ports.holdGeneration(), captureDocument: capture,
    current(registration) {
      assertLive();
      const window = windows.get(registration);
      if (!window) return null;
      return {
        ...installation, registration, owner: dataOwnerId, ownerGeneration, lease, profile, reads,
        window, document: registration, developerWindow: window.windowRole === 'main',
        instanceKind: instance.info.kind, packaged: instance.packaged, personalRuntime: instance.personalRuntime,
      };
    },
  });
  function request(ctx: HostIpcHandlerContext, main: boolean) {
    const doc = capture(ctx, { assertCurrent: assertLive });
    const { registration } = doc;
    const generation = ports.holdGeneration();
    const lifetime = getHostDocumentLifetime(ctx);
    const access = captureSessionRequest(ports, ctx, doc, () => {
      const binding = checkWindow(ctx, registration);
      if (lifetime.aborted || (main && binding.windowRole !== 'main')) deny();
    });
    const retired = AbortSignal.any([registration.signal, lifetime, signal]);
    const origin = {
      registration, signal: retired,
      current: () => !retired.aborted && generation === ports.holdGeneration() && valid(),
    };
    return { ...access, origin };
  }
  return {
    registered, closing,
    close() { stop(); return closing; },
    connections: reader.connections,
    developerConnection(ctx: HostIpcHandlerContext) {
      if (instance.info.kind !== 'development' || instance.packaged) {
        request(ctx, true).deliver();
        return null;
      }
      return reader.developerConnection(ctx);
    },
    async preference(ctx: HostIpcHandlerContext, id: unknown, enabled: unknown) {
      const access = request(ctx, false);
      const result = await settings(deny).setLocalAgentCreateVisibleSessions(id, enabled, access.write);
      access.deliver();
      return result;
    },
    async revoke(ctx: HostIpcHandlerContext, id: unknown) {
      const access = request(ctx, true);
      let approved: (() => boolean) | undefined;
      const current = () => {
        access.write();
        if (!approved?.()) deny();
      };
      const command = settings(copy => consent.confirm(copy, access.signal, check => {
        approved = check;
      }, access.origin.registration).then(isLocalAgentConfirmationApproved), current);
      const result = await command.revokeLocalAgentConnections(id, access.write);
      access.deliver();
      return result;
    },
    async confirmation(ctx: HostIpcHandlerContext, value: unknown, allowStructured = true) {
      const access = request(ctx, true);
      if (!value || typeof value !== 'object') return deny();
      if ('wait' in value && value.wait === true) {
        const result = await consent.next(access.origin, access.signal);
        try {
          access.write();
        } catch (error) {
          if (typeof result === 'object') consent.withdraw(access.origin, result.ticket);
          throw error;
        }
        if (!allowStructured && typeof result === 'object') {
          return {
            ticket: result.ticket,
            title: result.title,
            message: result.message,
            detail: result.detail,
            confirmText: result.confirmText,
            cancelText: result.cancelText,
          };
        }
        return result;
      }
      if (!('ticket' in value) || typeof value.ticket !== 'string') return deny();
      let response: LocalAgentConfirmationAnswer;
      if ('accepted' in value && typeof value.accepted === 'boolean') {
        response = value.accepted;
      } else if (allowStructured && 'decision' in value) {
        const keys = Object.keys(value);
        const candidate = { decision: value.decision };
        if (
          keys.length !== 2 ||
          !keys.every((key) => key === 'ticket' || key === 'decision') ||
          !isLocalAgentAuthorizationDecision(candidate)
        ) {
          return deny();
        }
        response = candidate;
      } else {
        return deny();
      }
      access.write();
      return consent.answer(access.origin.registration, value.ticket, response);
    },
  };
}
