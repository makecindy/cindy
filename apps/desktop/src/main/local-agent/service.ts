import { app, BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { Maker } from '@cindy/maker-core';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { createLogger } from '../logger.js';
import { t } from '../i18n.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import {
  formatLocalAgentConnectionCode,
  type LocalAgentConnection,
  type LocalAgentDeveloperConnection,
  type LocalAgentInstanceInfo,
} from '../../shared/localAgent.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { localAgentModels } from './catalog.js';
import { remoteLocalAgentModels } from './remoteCatalog.js';
import { createLocalAgentServer, LocalAgentError, type LocalAgentServerDeps } from './server.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { openLocalAgentRuntime } from './runtime.js';
import { localAgentMessage } from './messages.js';
import { createLocalAgentGroupRouteResolver } from './groupRoute.js';
import { listProviderGroups } from '../provider-group/store.js';

import { confirmLocalAgent, cancelLocalAgentConfirmations } from './confirmation.js';

const log = createLogger('local-agent');

const STARTUP_LOCK_WAIT_MS = 5_000;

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

async function startWithProfileLease(deps: LocalAgentServerDeps, signal?: AbortSignal) {
  const discovery = deps.discoveryDirectory ?? deps.directory;
  await fs.mkdir(discovery, { recursive: true, mode: 0o700 });
  let ready!: (server: Awaited<ReturnType<typeof createLocalAgentServer>>) => void;
  let failed!: (error: unknown) => void;
  const started = new Promise<Awaited<ReturnType<typeof createLocalAgentServer>>>(
    (resolve, reject) => {
      ready = resolve;
      failed = reject;
    },
  );
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lifetime = withCrossProcessLock(
    path.join(discovery, 'host.lock'),
    { label: 'local-agent-host', waitMs: STARTUP_LOCK_WAIT_MS },
    async (status) => {
      if (!status.held)
        throw new LocalAgentError(
          'HOST_IN_USE',
          '此 profile 的本机应用连接由另一个 Cindy 实例管理。',
        );
      if (!deps.scope()) throw new LocalAgentError('UNAUTHORIZED', '本机应用授权范围已更改。');
      const server = await createLocalAgentServer(deps);
      try {
        if (!deps.scope()) throw new LocalAgentError('UNAUTHORIZED', '本机应用授权范围已更改。');
        ready({
          ...server,
          async close() {
            release();
            await lifetime;
          },
        });
        await released;
      } finally {
        await server.close();
      }
    },
    signal,
  );
  void lifetime.catch(failed);
  return started;
}

export function installLocalAgentHost(maker: Maker): void {
  if (current) return;
  installEpoch += 1;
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
  const scopeNow = () => {
    const now = getActiveAppSession();
    return current === pending &&
      now.dataOwnerId &&
      !isAppSessionBoundaryPending() &&
      activeOwnerScopeKey() === liveOwner
      ? createHash('sha256').update(`${now.mode}:${now.dataOwnerId}`).digest('hex')
      : '';
  };
  startupFailure = undefined;
  const lease = new AbortController();
  leaseAbort = lease;
  const pending: Promise<Awaited<ReturnType<typeof createLocalAgentServer>>> = teardown.then(() =>
    startWithProfileLease({
      directory,
      discoveryDirectory: path.join(app.getPath('userData'), 'local-agent'),
      version: app.getVersion(),
      instanceInfo: Object.freeze(instanceInfo()),
      scope: scopeNow,
      async models() {
        if (scopeNow() !== scope)
          throw new LocalAgentError('UNAUTHORIZED', 'Cindy 当前账号已更改，请重新连接。');
        const providers = await getDesktopProviderService({
          allowSideEffects: false,
        }).listProviders({
          allowSideEffects: false,
        });
        if (scopeNow() !== scope) throw new LocalAgentError('UNAUTHORIZED', 'Cindy 当前账号已更改，请重新连接。');
        const localModels = localAgentModels(providers, maker.listAvailableAgents());
        const remoteModels = await remoteLocalAgentModels(() => scopeNow() === scope, listProviderGroups(), localModels);
        if (scopeNow() !== scope) throw new LocalAgentError('UNAUTHORIZED', 'Cindy 当前账号已更改，请重新连接。');
        return [...localModels, ...remoteModels]
          .map((model, index) => ({ ...model, isDefault: index === 0 }));
      },
      async approve(signal, client) {
        const approved = await confirmLocalAgent(
          {
            title: t('localAgent.connectTitle'),
            message: t('localAgent.connectMessage').replaceAll('{{app}}', () => client.name),
            detail: `${t('localAgent.connectDetail')}\n\n${t('localAgent.clientIdentity')
              .replaceAll('{{id}}', () => client.id)
              .replaceAll('{{version}}', () => client.version ?? '—')}`,
            confirmText: t('localAgent.allow'),
            cancelText: t('localAgent.cancel'),
          },
          signal,
        );
        return approved && !signal.aborted && scopeNow() === scope;
      },
      open: async (input, bridge) => {
        const [{ getProviderGroupRemoteClient, getProviderGroupApplicationLoad, getProviderGroupRouter }, { getSelfDeviceId }] = await Promise.all([
          import('../provider-group/runtime.js'), import('../device-link/index.js'),
        ]);
        const assertCurrent = () => {
          if (scopeNow() !== scope) throw new LocalAgentError('UNAUTHORIZED', 'Cindy 当前账号已更改，请重新连接。');
        };
        assertCurrent();
        const load = getProviderGroupApplicationLoad();
        return openLocalAgentRuntime(maker, directory, input, bridge, localAgentMessage, createLocalAgentGroupRouteResolver({
          remote: getProviderGroupRemoteClient(),
          local: getProviderGroupRouter(),
          localDeviceId: getSelfDeviceId,
          assertCurrent,
        }), load.track);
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

export async function localAgentConnections(
  assertCaller = () => {},
): Promise<LocalAgentConnection[]> {
  return settingsOperation(async () => {
    if (!current && startupFailure) throw startupFailure;
    const server = current ? await current : undefined;
    assertCaller();
    return server?.connections() ?? [];
  });
}

export async function revokeLocalAgentConnections(
  connectionId?: unknown,
  assertCaller = () => {},
): Promise<boolean> {
  if (
    connectionId !== undefined &&
    (typeof connectionId !== 'string' || !connectionId || connectionId.length > 128)
  ) {
    throwIpcError('INVALID_PARAMS', t('localAgent.invalidConnection'));
  }
  return settingsOperation(async () => {
    const owner = activeOwnerScopeKey();
    const pendingServer = current;
    const server = pendingServer ? await pendingServer : undefined;
    assertCaller();
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return false;
    if (!server) return false;
    const selected =
      connectionId === undefined
        ? undefined
        : server.connections().find((connection) => connection.id === connectionId);
    if (connectionId !== undefined && !selected) return false;
    const approved = await confirmLocalAgent({
      title: t('localAgent.title'),
      message: selected
        ? t('localAgent.revokeOneMessage').replaceAll('{{app}}', () => selected.name)
        : t('localAgent.revokeMessage'),
      detail: selected ? t('localAgent.revokeOneDetail') : t('localAgent.revokeDetail'),
      cancelText: t('localAgent.cancel'),
      confirmText: t('localAgent.revoke'),
    });
    assertCaller();
    if (
      !approved ||
      owner !== activeOwnerScopeKey() ||
      isAppSessionBoundaryPending() ||
      current !== pendingServer
    )
      return false;
    if (selected) return server.revoke(selected.id);
    await server.revokeAll();
    return true;
  });
}

export async function setLocalAgentCreateVisibleSessions(
  connectionId: unknown,
  enabled: unknown,
  assertCaller = () => {},
): Promise<boolean> {
  if (
    typeof connectionId !== 'string' ||
    !connectionId ||
    connectionId.length > 128 ||
    typeof enabled !== 'boolean'
  )
    throwIpcError('INVALID_PARAMS', t('localAgent.invalidConnection'));
  return settingsOperation(async () => {
    const owner = activeOwnerScopeKey();
    const pendingServer = current;
    const server = pendingServer ? await pendingServer : undefined;
    assertCaller();
    if (
      !server ||
      current !== pendingServer ||
      owner !== activeOwnerScopeKey() ||
      isAppSessionBoundaryPending()
    )
      return false;
    return server.setCreateVisibleSessions(connectionId, enabled);
  });
}

export async function disposeLocalAgentHost(): Promise<void> {
  installEpoch += 1;
  cancelStartupRetry();
  retryAttempt = 0;
  reportedFailureCode = undefined;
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
        .then((server) => server.close())
        .catch(() => log.warn('local agent API shutdown failed'))
    : Promise.resolve();
  teardown = Promise.all([teardown, stopping]).then(() => {});
  await teardown;
}
