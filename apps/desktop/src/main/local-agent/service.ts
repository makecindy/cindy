import { app, BrowserWindow } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Maker } from '@cindy/maker-core';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { takeConfirmedAppAction } from '../app-actions/confirmed.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { createLogger } from '../logger.js';
import { t } from '../i18n.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import {
  formatLocalAgentConnectionCode,
  isLocalAgentConfirmationApproved,
  type LocalAgentDeveloperConnection,
  type LocalAgentInstanceInfo,
} from '../../shared/localAgent.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { startLocalAgentService } from './serviceCore.js';
import { remoteLocalAgentModels } from './remoteCatalog.js';
import { createLocalAgentServer, LocalAgentError } from './server.js';
import { localAgentMessage } from './messages.js';
import { createLocalAgentGroupRouteResolver } from './groupRoute.js';
import { listProviderGroups } from '../provider-group/store.js';

import { createInstalledLocalAgentSettings, type LocalAgentInstallation } from './settingsCore.js';
import { confirmLocalAgent, cancelLocalAgentConfirmations } from './confirmation.js';

const log = createLogger('local-agent');


const STARTUP_RETRY_BASE_MS = 1_000;
const STARTUP_RETRY_MAX_MS = 30_000;
const OWNER_PENDING_RETRY_BASE_MS = 500;
const OWNER_PENDING = Symbol('owner-pending');

let current: Promise<Awaited<ReturnType<typeof createLocalAgentServer>>> | undefined;
let startupFailure: unknown;
let teardown = Promise.resolve();
let readyServer: Awaited<ReturnType<typeof createLocalAgentServer>> | undefined;
let currentOwner: string | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryAttempt = 0;
let leaseAbort: AbortController | undefined;
let installEpoch = 0;
let serviceInstance = randomUUID();
let installation: LocalAgentInstallation | undefined;
export function localAgentServiceStamp() {
  return { serviceGeneration: installEpoch, serviceInstance };
}
let boundaryRevision = 0;
onAppSessionInvalidated(() => { boundaryRevision++; });
let reportedFailureCode: string | undefined;

function instanceInfo(): LocalAgentInstanceInfo {
  return {
    kind:
      !app.isPackaged || isCindyPersonalRuntime() || CURRENT_CINDY_REGION === 'dev'
        ? 'development'
        : 'installed',
    region: CURRENT_CINDY_REGION,
  };
}

function notifySettings(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(window))
      window.webContents.send('local-agent:connections-changed');
  }
}

function failureCode(failure: unknown): string {
  if (failure === OWNER_PENDING) return 'OWNER_PENDING';
  return failure instanceof LocalAgentError ? failure.code : 'LOCAL_AGENT_FAILED';
}

function cancelStartupRetry(): void {
  if (!retryTimer) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
}

function startupRetryDelay(failure: unknown, attempt: number): number {
  const base = failure === OWNER_PENDING ? OWNER_PENDING_RETRY_BASE_MS : STARTUP_RETRY_BASE_MS;
  return Math.min(base * 2 ** Math.max(0, attempt - 1), STARTUP_RETRY_MAX_MS);
}

function scheduleStartupRetry(maker: Maker, failure: unknown): void {
  cancelStartupRetry();
  retryAttempt += 1;
  const epoch = installEpoch;
  const delay = startupRetryDelay(failure, retryAttempt);
  const timer = setTimeout(() => {
    if (retryTimer === timer) retryTimer = undefined;
    if (epoch !== installEpoch || current) return;
    startLocalAgentHost(maker);
  }, delay);
  timer.unref?.();
  retryTimer = timer;
  log.debug('local agent API startup retry scheduled', {
    code: failureCode(failure),
    attempt: retryAttempt,
    delayMs: delay,
  });
}

export function installLocalAgentHost(maker: Maker): void {
  if (current) return;
  installEpoch += 1;
  serviceInstance = randomUUID();
  cancelStartupRetry();
  retryAttempt = 0;
  reportedFailureCode = undefined;
  startLocalAgentHost(maker);
}

function startLocalAgentHost(maker: Maker): void {
  const session = getActiveAppSession();
  if (!session.dataOwnerId || isAppSessionBoundaryPending()) {
    scheduleStartupRetry(maker, OWNER_PENDING);
    return;
  }
  const scope = createHash('sha256').update(`${session.mode}:${session.dataOwnerId}`).digest('hex');
  const liveOwner = activeOwnerScopeKey();
  const directory = ownerScopedUserDataPath('local-agent');
  const lease = new AbortController();
  serviceInstance = randomUUID();
  const attempt = Object.freeze({ ...localAgentServiceStamp(), owner: liveOwner, signal: lease.signal });
  installation = attempt;
  const scopeNow = () => {
    const now = getActiveAppSession();
    return current === pending && installation === attempt && installEpoch === attempt.serviceGeneration && !lease.signal.aborted &&
      now.dataOwnerId &&
      !isAppSessionBoundaryPending() &&
      activeOwnerScopeKey() === liveOwner
      ? createHash('sha256').update(`${now.mode}:${now.dataOwnerId}`).digest('hex')
      : '';
  };
  startupFailure = undefined;
  leaseAbort = lease;
  const pending: Promise<Awaited<ReturnType<typeof createLocalAgentServer>>> = teardown.then(() =>
    startLocalAgentService({
      directory,
      discoveryDirectory: path.join(app.getPath('userData'), 'local-agent'),
      version: app.getVersion(),
      instanceInfo: Object.freeze(instanceInfo()),
      scope: scopeNow,
      maker, t, revision: () => boundaryRevision,
      confirm: (copy, signal, register) => confirmLocalAgent(copy, signal, register, { focusWindow: true }),
      providers: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false }),
      remoteModels: (current, local) => remoteLocalAgentModels(current, listProviderGroups(), local),
      async routing(assertCurrent) {
        const [{ getProviderGroupRemoteClient, getProviderGroupApplicationLoad, getProviderGroupRouter }, { getSelfDeviceId }] = await Promise.all([
          import('../provider-group/runtime.js'), import('../device-link/index.js'),
        ]);
        assertCurrent();
        return {
          resolve: createLocalAgentGroupRouteResolver({
            remote: getProviderGroupRemoteClient(), local: getProviderGroupRouter(), localDeviceId: getSelfDeviceId, assertCurrent,
          }),
          track: getProviderGroupApplicationLoad().track,
        };
      },
      message: localAgentMessage,
      warn: (code) => log.warn('local agent request failed', { code }),
      changed: () => {
        if (scopeNow() !== scope) return;
        notifySettings();
      },
    }, lease.signal),
  );
  current = pending;
  currentOwner = liveOwner;
  readyServer = undefined;
  notifySettings();
  void pending.then(
    (server) => {
      if (current === pending && scopeNow() === scope) {
        readyServer = server;
        if (reportedFailureCode) {
          log.info('local agent API recovered after startup retry', {
            code: reportedFailureCode,
            attempts: retryAttempt,
          });
          reportedFailureCode = undefined;
        }
        retryAttempt = 0;
        notifySettings();
      }
    },
    () => {},
  );
  void pending.catch((error) => {
    if (lease.signal.aborted) return;
    const stillCurrent = current === pending;
    if (stillCurrent) {
      current = undefined;
      installation = undefined;
      readyServer = undefined;
      startupFailure = error;
      notifySettings();
    }
    const code = failureCode(error);
    if (reportedFailureCode !== code) {
      reportedFailureCode = code;
      log.warn('local agent API startup failed', { code });
    }
    if (stillCurrent) scheduleStartupRetry(maker, error);
  });
}

export async function localAgentDeveloperConnection(
  assertCaller = () => {},
): Promise<LocalAgentDeveloperConnection | null> {
  return settingsOperation(async () => {
    assertCaller();
    if (instanceInfo().kind !== 'development') return null;
    if (
      !getActiveAppSession().dataOwnerId ||
      isAppSessionBoundaryPending() ||
      (currentOwner !== undefined && currentOwner !== activeOwnerScopeKey())
    )
      return { state: 'owner-unavailable' };
    if (startupFailure)
      return {
        state:
          startupFailure instanceof LocalAgentError && startupFailure.code === 'HOST_IN_USE'
            ? 'host-in-use'
            : 'failed',
      };
    if (!current) return { state: 'stopped' };
    if (!readyServer) return { state: 'starting' };
    return { state: 'ready', code: formatLocalAgentConnectionCode(readyServer.rpc) };
  });
}

async function settingsOperation<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (isIpcError(error)) throw error;
    log.warn('local agent settings operation failed');
    if (error instanceof LocalAgentError)
      throwIpcError('PRECONDITION_FAILED', localAgentMessage(error.code));
    throwIpcError('INTERNAL', t('localAgent.operationFailed'));
  }
}

export const {
  localAgentConnections, revokeLocalAgentConnections, setLocalAgentCreateVisibleSessions,
  capture: captureLocalAgentInstallation,
} = createInstalledLocalAgentSettings({
  installation: () => installation, revision: () => boundaryRevision,
  current: () => current, startupFailure: () => startupFailure, owner: activeOwnerScopeKey,
  boundaryPending: isAppSessionBoundaryPending,
  confirm: async (copy, connectionId) => takeConfirmedAppAction('local-app.revoke', connectionId ?? null) || isLocalAgentConfirmationApproved(await confirmLocalAgent(copy)),
  operation: settingsOperation, t,
});

export function disposeLocalAgentHost(): Promise<void> {
  installEpoch += 1;
  cancelStartupRetry();
  retryAttempt = 0;
  reportedFailureCode = undefined;
  installation = undefined;
  serviceInstance = randomUUID();
  leaseAbort?.abort();
  leaseAbort = undefined;
  cancelLocalAgentConfirmations();
  const previous = current;
  current = undefined;
  readyServer = undefined;
  currentOwner = undefined;
  startupFailure = undefined;
  notifySettings();
  const stopping = previous
    ? previous
        .then((server) => server.close(), () => {})
    : Promise.resolve();
  teardown = Promise.all([teardown, stopping]).then(() => {});
  void teardown.catch(() => log.warn('local agent API shutdown failed'));
  return teardown;
}
