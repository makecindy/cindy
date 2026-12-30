import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { selectDesktopCodexAuth, sshCodexAuthActions, type SshCodexAuthExecutor } from './sshCodexAuthCore.js';
import { createSshKeyOperations, captureSshAgentSession } from './sshKeyOperationsCore.js';
import { captureLocalSshDocument, assertSshDocument, assertSshOwner, probeRemoteDirectoryPath, statRemotePath, listRemoteDir, withReadySshHost } from './sshConnectedPathCore.js';
import { cleanupPiDaemons } from './piCleanupCore.js';
import { createSshUpgradeSessions } from './remoteSshUpgradeCore.js';
import { isDeviceHost, projectSshHost, redactHostLocalPaths, type HostSnapshotWithPrefs } from './remoteSshSnapshotCore.js';
export type { HostSnapshotWithPrefs } from './remoteSshSnapshotCore.js';
import { createSshAgentTransport, shellQuoteSh } from './remoteSshAgentTransportCore.js';
export { buildRemotePiQuickTestModelsJson } from './remoteSshAgentTransportCore.js';
import { createSshAgentActions } from './remoteSshActionsCore.js';
import { reconcileSshDirectory, remoteConnectionFieldsChanged, reloadSshDirectory, SshHostOwnershipConflictError } from './remoteSshReloadCore.js';
import { normalizeAddInput, captureSshConfigAdmission } from './sshDirectoryActionsCore.js';
import { withSshDirectoryWriterLock } from './sshDirectoryWriterLockCore.js';
import { app, ipcMain, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { t } from '../i18n.desktop.js';
import { confirmInWindow } from '../mainConfirmation.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  ConnectionPool,
  addManagedHostWithInclude,
  defaultManagedSshConfigPath,
  defaultSshConfigPath,
  readSshConfigDetailed,
  removeManagedHost,
  renameManagedHost,
  updateManagedHostFields,
  installRemoteAgent as installRemoteAgentPackage,
  PINNED_PI_VERSION,
  probeRemoteAgent,
  checkRemoteCodexAuth,
  pushRemoteCodexAuth,
  redactSshSensitiveText,
  MANAGED_CONFIG_CONCURRENT_MODIFICATION_CODE,
  MANAGED_CONFIG_OWNERSHIP_REQUIRED_CODE,
  MANAGED_CONFIG_WRITE_TOKEN_REQUIRED_CODE,
  type FileHostKeyStore,
  hostKeyId,
  RemoteHost,
  type ConnectOpts,
  type HostConfig,
  type HostSnapshot,
  type SshConfigDiagnostic,
  type InstallProgressEvent,
  type InstallResult,
  type ManagedHostAddReceipt,
  type ManagedConfigWriteToken,
  type ReadSshConfigResult,
  type RemoteAgentKind,
  type AgentUnavailableReason,
} from '@cindy/maker-remote-ssh';

import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
import { throwIpcError, requireString, requireObject, requireEnum } from '../utils/ipcValidate.js';
import { isIpcError, isIpcErrorCode } from '../../shared/ipc-errors.js';
import { and, eq, ne } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getRemoteClaudeEnv } from './claude-env.js';
import { readClaudeApiKey } from '../maker-host/auth-adapters.js';
import { getCodexCliAuthPath } from '../maker-host/codex-shared-auth.js';
import { claudeUpstreamEndpoint } from '../maker-host/runtime-configs.js';
import { piManagerKill, piManagerList, runPiManagerUpgrade } from '../maker-host/pi-manager-client.js';
import { ensurePiManagerDaemon } from '@cindy/maker-remote-ssh';
import { PROTOCOL_VERSION as PI_MANAGER_PROTOCOL_VERSION } from '@cindy/maker-pi-manager';
import { invalidateRemotePiPathCaches, redactCredentialText } from '../maker-host/pi-remote-transport.js';
import { confirmHostKeyChange } from './host-key-recovery.js';
import { createProfileHostKeyStore } from './profileHostKeyStore.js';
import { classifyConnectFailure } from './connect-failure.js';
import { formatHostKeyError } from './host-key-error.js';
import {
  addKeyToAgent,
  buildInstallCommand,
  generateNewKey,
  listLocalSshKeys,
} from './ssh-keys.js';
import {
  getSshHostAgentProxy,
  getSshHostAutoConnect,
  getSshHostDisplayName,
  hasAnyAutoConnectHost,
  readSshHostPrefs,
  patchSshHostPref,
  removeSshHostPref,
  moveSshHostPref,
  setSshHostAutoConnect,
  type SshHostAgentProxyPref,
} from './ssh-host-prefs-store.js';
import {
  applyAgentProxyForHost,
  clearAgentProxyTunnelState,
  clearAgentProxyTunnelStateAndWait,
  disposeAllTunnels,
  getAgentProxyTunnelState,
  getRemoteAgentProxyEnvUppercase,
  handleAgentProxyMainHostDown,
  initAgentProxy,
  getInstallerProxySetup,
  killRemoteCodexDaemon,
  reconcileCodexAgentProxyEnv,
  teardownAgentProxyOnUserDisconnect,
} from './agent-proxy.js';
import {
  clearCcManagerInstallCache,
  runCcMgrUpgrade,
  listPendingCcMgrUpgrades,
  dismissPendingCcMgrUpgrade,
  ensureCcManagerInstalledOrInstall,
} from './cc-manager-install.js';
import {
  invalidateRemoteCodexMcpEndpointState,
  removeRemoteMcpForwardPref,
} from './codex-remote-mcp.js';
import { ensureDaemonRunning } from '../maker-host/cc-manager-client.js';
import { getMakerIfReady, softCloseCcSessionsForHost, listSshCodexProviders } from '../maker-host/index.js';
import { readSshCodexModelList } from './codex-model-list.js';
import { prepareRemoteAgentInstall } from './codex-install-lifecycle.js';
import { getRemoteCodexLiveTurnChecker } from '../maker-host/remote-session-start-ensure.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { RemoteHostHydrationQueue } from './hydration-queue.js';
import { nudgeNetworkWatch, watchNetworkChanges } from '../device-link/networkChanges.js';
import type { SshHostDeviceLabel } from '../../shared/sshAccess.js';
import { formatSshAgentUnavailableMessage } from '../../shared/sshAgentUnavailableMessage.js';

export { redactSshSensitiveText };

const log = createLogger('remote-ssh/ipc');

export function formatAgentUnavailableError(reason?: AgentUnavailableReason): string {
  return formatSshAgentUnavailableMessage(t, reason);
}

async function installRemoteAgent(
  host: RemoteHost, agentKind: RemoteAgentKind, onProgress: (event: InstallProgressEvent) => void,
): Promise<InstallResult> {
  await prepareRemoteAgentInstall(agentKind, {
    isInstalled: async () => (await probeRemoteAgent(host, 'codex')).installed,
    hasLiveTurn: () => getRemoteCodexLiveTurnChecker()?.(host.id) ?? true,
    stopDaemon: () => killRemoteCodexDaemon(host),
  });
  return installRemoteAgentPackage(host, agentKind, onProgress, getInstallerProxySetup(host));
}


export const REMOTE_SSH_INVOKE = {
  LIST: 'maker:remote-ssh:list',
  RELOAD_CONFIG: 'maker:remote-ssh:reload-config',
  ADD: 'maker:remote-ssh:add',
  UPDATE: 'maker:remote-ssh:update',
  REMOVE: 'maker:remote-ssh:remove',
  CONNECT: 'maker:remote-ssh:connect',
  DISCONNECT: 'maker:remote-ssh:disconnect',
  PROBE_AGENT: 'maker:remote-ssh:probe-agent',
  INSTALL_AGENT: 'maker:remote-ssh:install-agent',
  UNINSTALL_AGENT: 'maker:remote-ssh:uninstall-agent',
  RUN_AGENT_ONE_SHOT: 'maker:remote-ssh:run-agent-one-shot',
  CHECK_CODEX_AUTH: 'maker:remote-ssh:check-codex-auth',
  LIST_CODEX_MODELS: 'maker:remote-ssh:list-codex-models',
  SYNC_CODEX_AUTH: 'maker:remote-ssh:sync-codex-auth',
  LIST_LOCAL_KEYS: 'maker:remote-ssh:list-local-keys',
  GENERATE_KEY: 'maker:remote-ssh:generate-key',
  READ_PUBKEY: 'maker:remote-ssh:read-pubkey',
  BUILD_INSTALL_CMD: 'maker:remote-ssh:build-install-cmd',
  BUILD_INSTALL_CMD_INLINE: 'maker:remote-ssh:build-install-cmd-inline',
  ADD_KEY_TO_AGENT: 'maker:remote-ssh:add-key-to-agent',
  STAT_REMOTE_PATH: 'maker:remote-ssh:stat-remote-path',
  MKDIR_P_REMOTE: 'maker:remote-ssh:mkdir-p-remote',
  SET_AUTO_CONNECT: 'maker:remote-ssh:set-auto-connect',
  HAS_ANY_AUTO_CONNECT_HOST: 'maker:remote-ssh:has-any-auto-connect-host',
  LIST_REMOTE_DIR: 'maker:remote-ssh:list-remote-dir',
  CC_MGR_FORCE_UPGRADE: 'maker:remote-ssh:cc-mgr-force-upgrade',
  CC_MGR_LIST_PENDING_UPGRADES: 'maker:remote-ssh:cc-mgr-list-pending-upgrades',
  CC_MGR_DISMISS_PENDING_UPGRADE: 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade',
} as const;

const upgradeSessions = createSshUpgradeSessions();
export function isCcMgrUpgradeInFlight(sessionId: string | null | undefined): boolean {
  return upgradeSessions.has(sessionId);
}

export const REMOTE_SSH_PUSH = {
  STATUS_CHANGED: 'maker:remote-ssh:status-changed',
  HOSTS_CHANGED: 'maker:remote-ssh:hosts-changed',
  INSTALL_PROGRESS: 'maker:remote-ssh:install-progress',
  SILENT_INSTALL_STATUS: 'maker:remote-ssh:silent-install-status',
  CC_MGR_UPGRADE_AVAILABLE: 'maker:remote-ssh:cc-mgr-upgrade-available',
} as const;

export interface SilentInstallStatusPushPayload {
  hostId: string;
  agentKind: RemoteAgentKind;
  phase: 'started' | 'progress' | 'done' | 'failed';
  eventKind?: InstallProgressEvent['kind'];
  message?: string;
}

export interface CcMgrUpgradeAvailablePushPayload {
  hostId: string;
  available: {
    currentVersion: string;
    availableVersion: string;
  } | null;
  agent: 'cc' | 'pi';
}

const VALID_AGENT_KINDS: ReadonlyArray<RemoteAgentKind> = ['claude-code', 'codex', 'pi'];

let pool: ConnectionPool | null = null;
let initPromise: Promise<void> | null = null;
let registered = false;
const sshConfigPath = defaultSshConfigPath();
const managedSshConfigPath = defaultManagedSshConfigPath();
const keyOperations = createSshKeyOperations({
  directory: path.dirname(sshConfigPath), captureAgent: () => captureSshAgentSession(() => process.env.SSH_AUTH_SOCK),
  list: listLocalSshKeys, generate: generateNewKey, load: addKeyToAgent,
});
const remoteHostHydrationQueue = new RemoteHostHydrationQueue();
const runSshDirectoryWrite = <T>(work: () => Promise<T>) =>
  remoteHostHydrationQueue.run(() => withSshDirectoryWriterLock(work));
let sshConfigWarnings: string[] = [];
let sshConfigDiagnostic: SshConfigDiagnostic | null = null;
let remoteFileBrowserEndpointInvalidator: ((hostId: string) => Promise<void>) | null = null;
const SSH_CONFIG_READ_FAILED_MESSAGE =
  'Unable to read SSH configuration. Check file permissions and Include paths, then refresh.';
const SSH_CONFIG_WRITE_FAILED_MESSAGE =
  'Unable to write SSH configuration. Check file permissions, then try again.';

let sharedHostKeyStore: FileHostKeyStore | null = null;

function getSharedHostKeyStore(): FileHostKeyStore {
  if (!sharedHostKeyStore) {
    sharedHostKeyStore = createProfileHostKeyStore(app.getPath('userData'));
  }
  return sharedHostKeyStore;
}

export function getRemoteSshHostKeyStore(): FileHostKeyStore {
  return getSharedHostKeyStore();
}

const poolLogger = {
  debug: (msg: string, ctx?: Record<string, unknown>) => log.debug(msg, ctx),
  info: (msg: string, ctx?: Record<string, unknown>) => log.info(msg, ctx),
  warn: (msg: string, ctx?: Record<string, unknown>) => log.warn(msg, ctx),
  error: (msg: string, ctx?: Record<string, unknown>) => log.error(msg, ctx),
};

function getPool(): ConnectionPool {
  if (!pool) {
    pool = new ConnectionPool({
      logger: poolLogger,
      hostKeys: getSharedHostKeyStore(),
      formatHostKeyError,
      formatAgentUnavailableError,
    });
  }
  return pool;
}

export function getRemoteSshPool(): ConnectionPool {
  return getPool();
}

export function setRemoteFileBrowserEndpointInvalidator(
  invalidator: ((hostId: string) => Promise<void>) | null,
): void {
  remoteFileBrowserEndpointInvalidator = invalidator;
}

export async function getRemoteSshPoolHydrated(): Promise<ConnectionPool> {
  await ensureHydrated();
  return getPool();
}

export async function isRemoteHostKeyKnown(hostname: string, port: number, hostKeyAlias?: string): Promise<boolean> {
  const store = getSharedHostKeyStore();
  store.reload();
  return (await store.get(hostKeyId(hostname, port, hostKeyAlias))) !== null;
}

export async function ensureRemoteHostReady(id: string, options?: ConnectOpts): Promise<void> {
  await ensureHydrated();
  const pool = getPool();
  const host = pool.get(id);
  if (!host) {
    throwIpcError('SSH_HOST_NOT_FOUND', `unknown ssh host: ${id} — add it under Settings → Remote first`);
  }
  try {
    if (options) await pool.connect(id, options);
    else await pool.connect(id);
  } catch (err) {
    const { code, msg } = classifyConnectFailure(err);
    throwIpcError(code, redactHostLocalPaths(host.config, msg) ?? msg);
  }
}

const remoteAgentInstalledCache = new Map<
  string,
  Map<RemoteAgentKind, { installedVersion: string | null }>
>();

function isAgentCacheHit(
  cached: Map<RemoteAgentKind, { installedVersion: string | null }> | undefined,
  agentKind: RemoteAgentKind,
): boolean {
  if (!cached || !cached.has(agentKind)) return false;
  if (agentKind !== 'pi') return true;
  const v = cached.get(agentKind)?.installedVersion ?? null;
  return v !== null && (v === PINNED_PI_VERSION || v === `v${PINNED_PI_VERSION}`);
}

export async function ensureRemoteAgentInstalled(
  hostId: string,
  agentKind: RemoteAgentKind,
): Promise<void> {
  const cached = remoteAgentInstalledCache.get(hostId);
  if (isAgentCacheHit(cached, agentKind)) return;

  const host = getPool().get(hostId);
  if (!host || host.getStatus() !== 'ready') {
    throwIpcError('SSH_NOT_CONNECTED', `ssh host ${hostId} not connected`);
  }

  const probe = await probeRemoteAgent(host, agentKind);
  const ok = probe.installed;
  const installedVersion = probe.installedVersion;
  if (!ok) {
    const friendlyKind = agentKind === 'codex' ? 'Codex' : agentKind === 'pi' ? 'Pi' : 'Claude Code';
    throwIpcError(
      'SSH_AGENT_NOT_INSTALLED',
      `远端 ${hostId} 还没安装 ${friendlyKind}。请到 设置 → 远端机器 → 展开 ${hostId} → ${friendlyKind} 那行点"安装"。`,
    );
  }
  const entry = { installedVersion };
  if (!cached) remoteAgentInstalledCache.set(hostId, new Map([[agentKind, entry]]));
  else cached.set(agentKind, entry);
}

const inFlightInstall = new Map<string, Promise<InstallResult>>();
function inFlightKey(hostId: string, agentKind: RemoteAgentKind): string {
  return `${hostId}::${agentKind}`;
}

export function broadcastSilentInstallStatus(payload: SilentInstallStatusPushPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send(REMOTE_SSH_PUSH.SILENT_INSTALL_STATUS, payload);
  }
}

export function broadcastCcMgrUpgradeAvailable(payload: CcMgrUpgradeAvailablePushPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send(REMOTE_SSH_PUSH.CC_MGR_UPGRADE_AVAILABLE, payload);
  }
}

function broadcastInstallProgress(payload: InstallProgressPushPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send(REMOTE_SSH_PUSH.INSTALL_PROGRESS, payload);
  }
}

export async function ensureRemoteAgentInstalledOrInstall(
  hostId: string,
  agentKind: RemoteAgentKind,
): Promise<InstallResult> {
  const cached = remoteAgentInstalledCache.get(hostId);
  if (isAgentCacheHit(cached, agentKind)) {
    return {
      agentKind,
      ready: true,
      nodeReady: true,
      nodeVersion: null,
      installed: true,
      installedVersion: cached?.get(agentKind)?.installedVersion ?? null,
      installDir: '',
      binaryPath: null,
      error: null,
    };
  }

  try {
    await ensureRemoteAgentInstalled(hostId, agentKind);
    return {
      agentKind,
      ready: true,
      nodeReady: true,
      nodeVersion: null,
      installed: true,
      installedVersion: null,
      installDir: '',
      binaryPath: null,
      error: null,
    };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== 'SSH_AGENT_NOT_INSTALLED') throw err;
  }

  const key = inFlightKey(hostId, agentKind);
  const existing = inFlightInstall.get(key);
  if (existing) return existing;

  const host = getPool().get(hostId);
  if (!host) throwIpcError('SSH_HOST_NOT_FOUND', `unknown ssh host: ${hostId}`);
  if (host.getStatus() !== 'ready') {
    throwIpcError('SSH_NOT_CONNECTED', `ssh host ${hostId} not connected`);
  }

  const promise = (async () => {
    log.info('silent-install: starting', { hostId, agentKind });
    broadcastSilentInstallStatus({ hostId, agentKind, phase: 'started' });
    const TAIL_LIMIT = 6;
    const logTail: string[] = [];
    let failureNotified = false;
    try {
      const result = await installRemoteAgent(host, agentKind, (progress) => {
        if (progress.kind === 'install-log') {
          const redacted = redactCredentialText(progress.line).slice(0, 500);
          logTail.push(redacted);
          if (logTail.length > TAIL_LIMIT) logTail.shift();
        }
        broadcastInstallProgress({
          hostId,
          agentKind,
          event: progress.kind === 'install-log'
            ? { ...progress, line: redactCredentialText(progress.line).slice(0, 500) }
            : progress,
        });
        broadcastSilentInstallStatus({
          hostId,
          agentKind,
          phase: 'progress',
          eventKind: progress.kind,
        });
      });
      if (!result.ready) {
        const baseMsg = result.error ?? 'install did not reach ready state';
        const composedMsg = logTail.length > 0
          ? `${baseMsg}\n${logTail.join('\n')}`
          : baseMsg;
        log.warn('silent-install: failed (not ready)', { hostId, agentKind, error: composedMsg });
        broadcastSilentInstallStatus({ hostId, agentKind, phase: 'failed', message: composedMsg });
        failureNotified = true;
        throwIpcError('SSH_INSTALL_FAILED', composedMsg);
      }
      const map = remoteAgentInstalledCache.get(hostId)
        ?? new Map<RemoteAgentKind, { installedVersion: string | null }>();
      map.set(agentKind, { installedVersion: result.installedVersion });
      remoteAgentInstalledCache.set(hostId, map);
      log.info('silent-install: done', { hostId, agentKind });
      broadcastSilentInstallStatus({ hostId, agentKind, phase: 'done' });
      return result;
    } catch (err) {
      const knownCode = isIpcErrorCode((err as { code?: unknown } | null)?.code);
      const detail = err instanceof SyntaxError ? 'SyntaxError' : err instanceof Error ? err.message : String(err);
      const msg = knownCode ? detail : redactCredentialText(redactHostLocalPaths(host.config, detail) ?? detail);
      if (!failureNotified) {
        broadcastSilentInstallStatus({ hostId, agentKind, phase: 'failed', message: msg });
      }
      if (!knownCode) {
        log.error('silent-install: unexpected error', { agentKind, code: extractSafeTransportErrorCode(err) });
        throwIpcError('INTERNAL', msg);
      }
      throw err;
    }
  })();

  inFlightInstall.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlightInstall.delete(key);
  }
}

const pinnedDeviceHostKeys = new Map<string, boolean>();

function deviceHostKeyPinned(config: HostConfig): boolean {
  return isDeviceHost(config) && config.strictHostKeyChecking === true
    && pinnedDeviceHostKeys.get(config.hostKeyAlias!) === true;
}

async function refreshPinnedDeviceHostKeys(): Promise<void> {
  const aliases = new Set(getPool().list().flatMap(({ config }) => (isDeviceHost(config) ? [config.hostKeyAlias!] : [])));
  if (!aliases.size) return;
  const store = getSharedHostKeyStore();
  store.reload();
  for (const alias of aliases) {
    let pinned = false;
    try {
      pinned = (await store.get(alias)) !== null;
    } catch {
    }
    pinnedDeviceHostKeys.set(alias, pinned);
  }
}

function editableConnectionFieldsChanged(left: HostConfig, right: HostConfig): boolean {
  return left.hostname !== right.hostname
    || left.port !== right.port
    || left.user !== right.user
    || left.authMethod !== right.authMethod
    || left.identityFile !== right.identityFile;
}

async function readLatestSshConfigOrThrow(): Promise<ReadSshConfigResult> {
  let result: ReadSshConfigResult;
  try {
    result = await readSshConfigDetailed(sshConfigPath, {
      managedConfigPath: managedSshConfigPath,
    });
  } catch (error) {
    sshConfigDiagnostic = {
      path: sshConfigPath,
      kind: 'io',
      message: error instanceof Error ? error.message : String(error),
      recoveryHint: 'Check SSH config permissions and Include paths, then refresh.',
    };
    log.warn('failed to read SSH config before mutation', {
      path: sshConfigDiagnostic.path,
      kind: sshConfigDiagnostic.kind,
      error: sshConfigDiagnostic.message,
    });
    throwIpcError('SSH_CONFIG_IO_FAILED', SSH_CONFIG_READ_FAILED_MESSAGE);
  }
  sshConfigWarnings = result.warnings;
  if (result.diagnostic) {
    sshConfigDiagnostic = result.diagnostic;
    log.warn('SSH config diagnostic before mutation', {
      path: result.diagnostic.path,
      kind: result.diagnostic.kind,
      error: result.diagnostic.message,
    });
    throwIpcError('SSH_CONFIG_IO_FAILED', SSH_CONFIG_READ_FAILED_MESSAGE);
  }
  sshConfigDiagnostic = null;
  return result;
}

async function invalidateHostRuntimeState(hostId: string): Promise<void> {
  const oldHost = getPool().get(hostId);
  let failure: unknown;
  const rememberFailure = (error: unknown): void => {
    if (failure === undefined) failure = error;
  };
  let fileBrowserInvalidation = Promise.resolve();
  try {
    fileBrowserInvalidation = remoteFileBrowserEndpointInvalidator?.(hostId)
      ?? Promise.resolve();
  } catch (error) {
    rememberFailure(error);
  }
  let mcpInvalidation = Promise.resolve();
  try {
    mcpInvalidation = invalidateRemoteCodexMcpEndpointState(hostId);
  } catch (error) {
    rememberFailure(error);
  }
  remoteAgentInstalledCache.delete(hostId);
  clearCcManagerInstallCache(hostId);
  invalidateRemotePiPathCaches(hostId);

  const disconnectOldEndpoint = async (): Promise<void> => {
    try {
      await oldHost?.disconnect();
    } catch (error) {
      log.warn('failed to disconnect old SSH endpoint during invalidation', {
        hostId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
  const earlyDisconnect = disconnectOldEndpoint();

  const cleanupResults = await Promise.allSettled([
    fileBrowserInvalidation,
    mcpInvalidation,
    clearAgentProxyTunnelStateAndWait(hostId),
    oldHost?.closeAllRemoteForwards().catch((error) => {
      log.warn('failed to clear remote forwards during endpoint invalidation', {
        hostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }),
    earlyDisconnect,
  ]);
  for (const result of cleanupResults) {
    if (result.status === 'rejected') rememberFailure(result.reason);
  }
  if (failure !== undefined) throw failure;
}

async function hydrateRemoteHostsUnqueued(
  alreadyInvalidated: ReadonlySet<string> = new Set(),
  preserveExistingEndpoints = false,
  requiredManagedAliases: ReadonlySet<string> = new Set(),
): Promise<void> {
  let result: ReadSshConfigResult;
  try {
    result = await readSshConfigDetailed(sshConfigPath, {
      managedConfigPath: managedSshConfigPath,
    });
  } catch (error) {
    sshConfigDiagnostic = {
      path: sshConfigPath,
      kind: 'io',
      message: error instanceof Error ? error.message : String(error),
      recoveryHint: 'Check SSH config permissions and Include paths, then refresh.',
    };
    throw error;
  }
  sshConfigWarnings = result.warnings;
  if (result.diagnostic) {
    sshConfigDiagnostic = result.diagnostic;
    throw new Error(result.diagnostic.message);
  }
  sshConfigDiagnostic = null;

  await reconcileSshDirectory(result.hosts, getPool(), invalidateHostRuntimeState, () => {}, {
    requiredManagedAliases, alreadyInvalidated, preserveExistingEndpoints,
  });
  log.info('ssh hosts hydrated', {
    count: result.hosts.length,
    warnings: result.warnings.length,
  });
}

function hydrateRemoteHosts(): Promise<void> {
  return remoteHostHydrationQueue.run(hydrateRemoteHostsUnqueued);
}

async function ensureHydrated(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = hydrateRemoteHosts().catch((err) => {
    log.warn('failed to read SSH config (keeping last valid pool)', { error: String(err) });
    initPromise = null;
  });
  return initPromise;
}

function withPrefs(snapshot: HostSnapshot): HostSnapshotWithPrefs {
  const id = snapshot.config.id;
  return projectSshHost(snapshot, {
    displayName: getSshHostDisplayName(id),
    autoConnect: getSshHostAutoConnect(id),
    proxy: getSshHostAgentProxy(id),
    tunnel: getAgentProxyTunnelState(id),
    device: isDeviceHost(snapshot.config) ? deviceHostResolver?.(id) : null,
    pinned: deviceHostKeyPinned(snapshot.config),
  });
}

export async function listRemoteSshHostsForAgent() {
  await ensureHydrated();
  return getPool().list().map(withPrefs);
}

function currentRemoteSshListResult(): {
  hosts: HostSnapshotWithPrefs[];
  warningCount: number;
  diagnostic: Pick<SshConfigDiagnostic, 'kind'> | null;
} {
  return {
    hosts: getPool().list().map(withPrefs),
    warningCount: sshConfigWarnings.length,
    diagnostic: sshConfigDiagnostic ? { kind: sshConfigDiagnostic.kind } : null,
  };
}

export function remoteSshConfigProblem(): string | null {
  return sshConfigDiagnostic ? `SSH_CONFIG_UNREADABLE:${sshConfigDiagnostic.kind}` : null;
}

function broadcastStatus(snapshot: HostSnapshot): void {
  const payload = withPrefs(snapshot);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send(REMOTE_SSH_PUSH.STATUS_CHANGED, payload);
  }
}

async function assertHostHasNoSessionReferences(
  id: string,
  action: '修改' | '删除',
): Promise<void> {
  try {
    const refs = await getDbClient().drizzle
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.remoteHostId, id), ne(sessions.status, 'deleted')))
      .limit(1);
    if (refs.length > 0) {
      throwIpcError(
        'PRECONDITION_FAILED',
        action === '修改'
          ? `host "${id}" 仍被远端会话引用 — 修改连接字段会重定向到新机器, 请先迁移这些会话, 或保留原配置`
          : `host "${id}" 仍被远端会话引用 — 请先在设置中迁移这些会话, 或保留该 host`,
      );
    }
  } catch (error) {
    if ((error as { code?: string }).code === 'PRECONDITION_FAILED') throw error;
    const rawCode = (error as { code?: unknown }).code;
    const safeCode = typeof rawCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawCode)
      ? rawCode
      : undefined;
    log.warn('SSH host reference check failed', {
      hostId: id,
      action,
      errorType: error instanceof Error ? error.name : typeof error,
      ...(safeCode ? { errorCode: safeCode } : {}),
    });
    throwIpcError(
      'INTERNAL',
      'Unable to verify whether this SSH host is in use. No changes were made; please retry.',
    );
  }
}

function managedWriteTokenOrThrow(result: ReadSshConfigResult): ManagedConfigWriteToken {
  if (result.managedConfigWriteToken) return result.managedConfigWriteToken;
  log.warn('managed SSH config preflight produced no write token', {
    errorType: 'contract',
  });
  throwIpcError('INTERNAL', 'Unable to prepare a safe SSH configuration update. No changes were made.');
}

function throwManagedConfigWriteError(action: 'update' | 'remove', error: unknown): never {
  const code = (error as { code?: unknown }).code;
  log.warn('managed SSH config write failed', {
    action,
    errorType: error instanceof Error ? error.name : typeof error,
    ...(typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
      ? { errorCode: code }
      : {}),
  });
  if (code === MANAGED_CONFIG_CONCURRENT_MODIFICATION_CODE) {
    throwIpcError(
      'SSH_CONFIG_CONCURRENT_MODIFICATION',
      'The SSH configuration changed on disk. Reload it and try again.',
    );
  }
  if (code === MANAGED_CONFIG_OWNERSHIP_REQUIRED_CODE) {
    throwIpcError(
      'SSH_CONFIG_OWNERSHIP_REQUIRED',
      'The existing Cindy SSH config is not owned by Cindy; add the ownership marker or choose another file.',
    );
  }
  if (code === MANAGED_CONFIG_WRITE_TOKEN_REQUIRED_CODE) {
    throwIpcError('INTERNAL', 'Unable to prepare a safe SSH configuration update. No changes were made.');
  }
  throwIpcError('SSH_CONFIG_IO_FAILED', SSH_CONFIG_WRITE_FAILED_MESSAGE);
}

function throwReloadRequired(action: string, error: unknown): never {
  log.warn('SSH config mutation committed but refresh failed', {
    action,
    error: error instanceof Error ? error.message : String(error),
  });
  throwIpcError(
    'SSH_CONFIG_RELOAD_REQUIRED',
    `${action}已写入 SSH 配置，但 Cindy 刷新失败；请重新加载 SSH 配置。`,
  );
}

function patchSshHostPrefOrThrow(
  hostId: string,
  patch: Parameters<typeof patchSshHostPref>[1],
): void {
  try {
    patchSshHostPref(hostId, patch);
  } catch (error) {
    log.warn('SSH host local preferences could not be saved', {
      hostId,
      error: error instanceof Error ? error.message : String(error),
    });
    throwIpcError(
      'SSH_HOST_PREFS_WRITE_FAILED',
      'The SSH host remains available, but local display-name or Agent Proxy preferences were not saved.',
    );
  }
}

export async function addRemoteSshHost(
  rawHost: unknown,
  current?: () => void,
  scopeCurrent: (() => void) | undefined = current,
): Promise<{ host: HostSnapshotWithPrefs }> {
  const input = normalizeAddInput(rawHost);
  current?.();
  await ensureHydrated();
  const alias = input.id;
  const check = current && captureSshConfigAdmission(current, () => getPool().get(alias));
  return runSshDirectoryWrite(async () => {
    check?.();
    if (getPool().get(input.id)) {
      throwIpcError('ALREADY_EXISTS', `host already exists: ${input.id}`);
    }
    const latest = await readLatestSshConfigOrThrow();
    check?.();
    if (latest.hosts.some((host) => host.id === input.id)) {
      throwIpcError('ALREADY_EXISTS', `host already exists: ${input.id}`);
    }
    const cfg: HostConfig = {
      id: input.id,
      hostname: input.hostname,
      port: input.port ?? 22,
      user: input.user,
      authMethod: input.authMethod ?? 'agent',
      identityFile: input.identityFile,
      source: 'ssh-config',
      managedByCindy: true,
    };
    let addReceipt: ManagedHostAddReceipt;
    try {
      addReceipt = await addManagedHostWithInclude(cfg, sshConfigPath, managedSshConfigPath, check, scopeCurrent);
    } catch (err) {
      log.warn('failed to write SSH config while adding host', { error: String(err) });
      if ((err as { code?: string }).code === MANAGED_CONFIG_OWNERSHIP_REQUIRED_CODE) {
        throwIpcError(
          'SSH_CONFIG_OWNERSHIP_REQUIRED',
          'The existing Cindy SSH config is not owned by Cindy; add the ownership marker or choose another file.',
        );
      }
      throwIpcError('SSH_CONFIG_IO_FAILED', SSH_CONFIG_WRITE_FAILED_MESSAGE);
    }
    let refreshError: unknown;
    try {
      scopeCurrent?.();
      await hydrateRemoteHostsUnqueued(new Set(), true, new Set([cfg.id]));
    } catch (err) {
      if (err instanceof SshHostOwnershipConflictError) {
        let rolledBack = false;
        let rollbackError: unknown;
        try {
          rolledBack = await addReceipt.rollback();
        } catch (error) {
          rollbackError = error;
        }
        log.warn('SSH host ownership changed while adding', {
          hostId: cfg.id,
          rolledBack,
          ...(rollbackError !== undefined
            ? {
                rollbackError: rollbackError instanceof Error
                  ? rollbackError.message
                  : String(rollbackError),
              }
            : {}),
        });
        current?.();
        throwIpcError(
          'PRECONDITION_FAILED',
          'SSH configuration changed while adding the host; reload it and try again.',
        );
      }
      refreshError = err;
    }
    let prefError: unknown;
    try {
      scopeCurrent?.();
      patchSshHostPrefOrThrow(cfg.id, {
        displayName: input.displayName,
        ...(input.agentProxy !== undefined ? { agentProxy: input.agentProxy } : {}),
      });
    } catch (err) {
      prefError = err;
    }
    if (refreshError !== undefined) {
      current?.();
      throwReloadRequired('新主机', refreshError);
    }
    if (prefError !== undefined) {
      current?.();
      throw prefError;
    }
    const host = getPool().get(cfg.id);
    if (!host) {
      current?.();
      throwReloadRequired('新主机', new Error('host missing after refresh'));
    }
    log.info('audit: remote ssh host added', {
      operation: 'remote_ssh_host_add',
      hostId: cfg.id,
      hostname: cfg.hostname,
      user: cfg.user,
      port: cfg.port,
      authMethod: cfg.authMethod,
    });
    scopeCurrent?.();
    broadcastStatus(host.snapshot());
    current?.();
    return { host: withPrefs(host.snapshot()) };
  });
}

export async function reloadRemoteSshConfig(): Promise<ReturnType<typeof currentRemoteSshListResult>> {
  return reloadSshDirectory({
    hydrate: hydrateRemoteHosts,
    refreshPinned: refreshPinnedDeviceHostKeys,
    snapshot: currentRemoteSshListResult,
    reportFailure: err => log.warn('failed to reload SSH config', { error: String(err) }),
  }, () => {});
}

export async function updateRemoteSshHost(
  rawHost: unknown,
  options: { patch?: boolean } = {},
  current?: () => void,
  scopeCurrent: (() => void) | undefined = current,
) {
  current?.();
  await ensureHydrated();
  const alias = requireString(requireObject(rawHost).id, 'id');
  const check = current && captureSshConfigAdmission(current, () => getPool().get(alias));
  return runSshDirectoryWrite(async () => {
    check?.();
    const raw = requireObject(rawHost, 'host');
    const id = requireString(raw.id, 'id');
    const existing = getPool().get(id);
    if (!existing) throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
    const input = normalizeAddInput(options.patch ? {
      id, hostname: existing.config.hostname, port: existing.config.port,
      user: existing.config.user, authMethod: existing.config.authMethod,
      displayName: getSshHostDisplayName(id),
      ...(existing.config.identityFile && raw.identityFile === undefined ? { identityFileUnchanged: true } : {}),
      ...raw,
    } : raw, { allowIdentityFileUnchanged: true });
    if (input.identityFileUnchanged && !existing.config.identityFile) {
      throwIpcError('INVALID_PARAMS', 'host has no existing identityFile to preserve');
    }
    const cfg: HostConfig = {
      id: input.id,
      hostname: input.hostname,
      port: input.port ?? 22,
      user: input.user,
      authMethod: input.authMethod ?? 'agent',
      identityFile: input.identityFileUnchanged
        ? existing.config.identityFile
        : input.identityFile,
      source: 'ssh-config',
      managedByCindy: existing.config.managedByCindy,
    };
    const connectionFieldsChanged = editableConnectionFieldsChanged(existing.config, cfg);
    if (connectionFieldsChanged && isDeviceHost(existing.config)) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'Cindy keeps this host up to date from your own device; only its display name and proxy can be changed.',
      );
    }
    let managedWriteToken: ManagedConfigWriteToken | undefined;
    if (connectionFieldsChanged) {
      const latest = await readLatestSshConfigOrThrow();
      check?.();
      const latestHost = latest.hosts.find((host) => host.id === input.id);
      if (!latestHost?.managedByCindy) {
        throwIpcError(
          'SSH_CONFIG_OWNERSHIP_REQUIRED',
          'This SSH host is no longer uniquely managed by Cindy. Reload the SSH configuration before editing.',
        );
      }
      if (remoteConnectionFieldsChanged(existing.config, latestHost)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          `host "${input.id}" changed on disk; reload before editing`,
        );
      }
      managedWriteToken = managedWriteTokenOrThrow(latest);
      cfg.managedByCindy = true;
    }
    if (connectionFieldsChanged) await assertHostHasNoSessionReferences(input.id, '修改');

    if (connectionFieldsChanged) {
      let refreshError: unknown;
      try {
        await updateManagedHostFields(cfg, managedSshConfigPath, managedWriteToken!, check);
      } catch (err) {
        throwManagedConfigWriteError('update', err);
      }
      try {
        scopeCurrent?.();
        if (existing.getStatus() === 'ready') {
          await cleanupRemotePiDaemonsOnHost(existing).catch(() => undefined);
        }
        scopeCurrent?.();
        await invalidateHostRuntimeState(input.id);
        scopeCurrent?.();
        await hydrateRemoteHostsUnqueued(new Set([input.id]));
      } catch (err) {
        refreshError = err;
      }
      let prefError: unknown;
      try {
        scopeCurrent?.();
        patchSshHostPrefOrThrow(cfg.id, {
          displayName: input.displayName,
          ...(input.agentProxy !== undefined ? { agentProxy: input.agentProxy } : {}),
        });
      } catch (err) {
        prefError = err;
      }
      if (refreshError !== undefined) {
        current?.();
        throwReloadRequired('主机修改', refreshError);
      }
      if (prefError !== undefined) {
        current?.();
        throw prefError;
      }
    } else {
      current?.();
      patchSshHostPrefOrThrow(cfg.id, {
        displayName: input.displayName,
        ...(input.agentProxy !== undefined ? { agentProxy: input.agentProxy } : {}),
      });
    }
    const refreshed = getPool().get(cfg.id);
    if (!refreshed) {
      current?.();
      throwReloadRequired('主机修改', new Error('host missing after refresh'));
    }
    if (!connectionFieldsChanged && input.agentProxy !== undefined && refreshed.getStatus() === 'ready') {
      current?.();
      await applyAgentProxyForHost(refreshed);
    }
    if (connectionFieldsChanged) scopeCurrent?.();
    else current?.();
    broadcastStatus(refreshed.snapshot());
    log.info('audit: remote ssh host updated', {
      operation: 'remote_ssh_host_update',
      hostId: cfg.id,
      connectionFieldsChanged,
      hostname: cfg.hostname,
      user: cfg.user,
      port: cfg.port,
      authMethod: cfg.authMethod,
    });
    current?.();
    return { host: withPrefs(refreshed.snapshot()) };
  });
}

export async function removeRemoteSshHost(
  args: unknown,
  current?: () => void,
  scopeCurrent: (() => void) | undefined = current,
) {
  const obj = requireObject(args);
  const id = requireString(obj.id, 'id');
  current?.();
  await ensureHydrated();
  const alias = id;
  const check = current && captureSshConfigAdmission(current, () => getPool().get(alias));
  return runSshDirectoryWrite(async () => {
    check?.();
    const host = getPool().get(id);
    if (!host) throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
    const latest = await readLatestSshConfigOrThrow();
    check?.();
    const latestHost = latest.hosts.find((candidate) => candidate.id === id);
    if (!latestHost?.managedByCindy) {
      throwIpcError(
        'SSH_CONFIG_OWNERSHIP_REQUIRED',
        'This SSH host is no longer uniquely managed by Cindy. Reload the SSH configuration before removing it.',
      );
    }
    const managedWriteToken = managedWriteTokenOrThrow(latest);
    await assertHostHasNoSessionReferences(id, '删除');
    let refreshError: unknown;
    try {
      await removeManagedHost(id, managedSshConfigPath, managedWriteToken, check);
    } catch (err) {
      throwManagedConfigWriteError('remove', err);
    }
    try {
      scopeCurrent?.();
      if (host.getStatus() === 'ready') {
        await softClosePiSessionsForHost(id).catch(() => undefined);
        await cleanupRemotePiDaemonsOnHost(host).catch(() => undefined);
      }
      scopeCurrent?.();
      await invalidateHostRuntimeState(id);
      scopeCurrent?.();
      await hydrateRemoteHostsUnqueued(new Set([id]));
    } catch (err) {
      refreshError = err;
    }
    for (const cleanup of [
      () => removeSshHostPref(id),
      () => clearAgentProxyTunnelState(id),
      () => removeRemoteMcpForwardPref(id),
    ]) {
      try {
        scopeCurrent?.();
        await cleanup();
      } catch (error) {
        log.warn('failed to clean removed SSH host local state', {
          hostId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const listener of hostRemovedListeners) {
      try {
        scopeCurrent?.();
        listener(id);
      } catch { }
    }
    if (refreshError !== undefined) {
      current?.();
      throwReloadRequired('主机删除', refreshError);
    }
    scopeCurrent?.();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(REMOTE_SSH_PUSH.HOSTS_CHANGED, currentRemoteSshListResult());
    }
    log.info('audit: remote ssh host removed', {
      operation: 'remote_ssh_host_remove',
      hostId: id,
    });
    current?.();
    return { ok: true as const };
  });
}

let deviceHostResolver: ((hostId: string) => SshHostDeviceLabel | null) | null = null;
const hostRemovedListeners = new Set<(hostId: string) => void>();

export function setRemoteSshDeviceHostResolver(resolver: ((hostId: string) => SshHostDeviceLabel | null) | null): void {
  deviceHostResolver = resolver;
}

export function onRemoteSshHostRemoved(listener: (hostId: string) => void): () => void {
  hostRemovedListeners.add(listener);
  return () => { hostRemovedListeners.delete(listener); };
}

export function broadcastRemoteSshHostsChanged(): void {
  if (!initPromise) return;
  const payload = currentRemoteSshListResult();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(REMOTE_SSH_PUSH.HOSTS_CHANGED, payload);
  }
}

export async function listRemoteSshHostAliases(): Promise<Map<string, string | null>> {
  await ensureHydrated();
  return new Map(getPool().list().map(({ config }) => [
    config.id,
    config.managedByCindy ? config.hostKeyAlias ?? null : null,
  ]));
}

export async function readPinnedDeviceHostIdentityFile(alias: string): Promise<string | null> {
  await ensureHydrated();
  return remoteHostHydrationQueue.run(async () => {
    const latest = await readLatestSshConfigOrThrow();
    const host = latest.hosts.find((entry) => entry.id === alias);
    return host?.managedByCindy && host.identityFile ? host.identityFile : null;
  });
}

export interface PinnedDeviceHostSpec {
  alias: string;
  displayName: string;
  previousDisplayName: string | null;
  hostname: string;
  port: number;
  user: string;
  identityFile: string;
  hostKeyAlias: string;
  userKnownHostsFile: string;
  hostKeyFingerprint: string;
}

export type PinnedDeviceHostOutcome = 'created' | 'updated' | 'unchanged' | 'missing' | 'alias-taken';

export async function upsertPinnedDeviceHost(
  spec: PinnedDeviceHostSpec,
  options: { expectPresent: boolean },
): Promise<PinnedDeviceHostOutcome> {
  await ensureHydrated();
  return runSshDirectoryWrite(async () => {
    const latest = await readLatestSshConfigOrThrow();
    const existing = latest.hosts.find((host) => host.id === spec.alias);
    if (!existing && options.expectPresent) return 'missing';
    if (existing && (!existing.managedByCindy || existing.hostKeyAlias !== spec.hostKeyAlias)) return 'alias-taken';
    if (existing && !options.expectPresent && existing.identityFile && existing.identityFile !== spec.identityFile
      && await fs.access(existing.identityFile).then(() => true, () => false)) {
      return 'alias-taken';
    }
    const cfg: HostConfig = {
      id: spec.alias,
      hostname: spec.hostname,
      port: spec.port,
      user: spec.user,
      authMethod: 'key',
      identityFile: spec.identityFile,
      hostKeyAlias: spec.hostKeyAlias,
      userKnownHostsFile: spec.userKnownHostsFile,
      strictHostKeyChecking: true,
      source: 'ssh-config',
      managedByCindy: true,
    };
    const store = getSharedHostKeyStore();
    store.reload();
    const previousFingerprint = await store.get(spec.hostKeyAlias);
    const fingerprintChanged = previousFingerprint !== spec.hostKeyFingerprint;
    await store.pin(spec.hostKeyAlias, spec.hostKeyFingerprint, previousFingerprint);
    pinnedDeviceHostKeys.set(spec.hostKeyAlias, true);
    let outcome: PinnedDeviceHostOutcome;
    if (!existing) {
      const receipt = await addManagedHostWithInclude(cfg, sshConfigPath, managedSshConfigPath);
      try {
        await hydrateRemoteHostsUnqueued(new Set(), true, new Set([cfg.id]));
      } catch (error) {
        if (error instanceof SshHostOwnershipConflictError) {
          await receipt.rollback().catch(() => false);
          return 'alias-taken';
        }
        log.warn('device SSH host added but the list refresh failed', { error: String(error) });
      }
      outcome = 'created';
    } else if (existing.hostname !== cfg.hostname || existing.port !== cfg.port || existing.user !== cfg.user
      || existing.authMethod !== 'key' || existing.identityFile !== cfg.identityFile || existing.strictHostKeyChecking !== true) {
      await updateManagedHostFields(cfg, managedSshConfigPath, managedWriteTokenOrThrow(latest));
      try {
        await invalidateHostRuntimeState(cfg.id);
        await hydrateRemoteHostsUnqueued(new Set([cfg.id]));
      } catch (error) {
        log.warn('device SSH host updated but the list refresh failed', { error: String(error) });
      }
      outcome = 'updated';
    } else {
      if (fingerprintChanged) {
        try {
          await invalidateHostRuntimeState(cfg.id);
        } catch (error) {
          log.warn('device SSH host fingerprint changed but runtime invalidation failed', { error: String(error) });
        }
      }
      outcome = 'unchanged';
    }
    const currentName = readSshHostPrefs()[cfg.id]?.displayName;
    if (spec.displayName !== currentName && (currentName === undefined || currentName === spec.previousDisplayName)) {
      try {
        patchSshHostPref(cfg.id, { displayName: spec.displayName });
      } catch (error) {
        log.warn('device SSH host name was not saved', { error: String(error) });
      }
    }
    if (outcome !== 'unchanged') {
      log.info('audit: device ssh host written', {
        operation: 'remote_ssh_device_host_upsert', hostId: cfg.id, outcome, hostname: cfg.hostname, user: cfg.user, port: cfg.port,
      });
    }
    const host = getPool().get(cfg.id);
    if (host) broadcastStatus(host.snapshot());
    return outcome;
  });
}

export type PinnedDeviceHostRenameOutcome = 'renamed' | 'missing' | 'alias-taken' | 'in-use';

export async function renamePinnedDeviceHost(
  fromAlias: string,
  spec: PinnedDeviceHostSpec,
): Promise<PinnedDeviceHostRenameOutcome> {
  await ensureHydrated();
  return runSshDirectoryWrite(async () => {
    const latest = await readLatestSshConfigOrThrow();
    const existing = latest.hosts.find((host) => host.id === fromAlias);
    if (!existing?.managedByCindy || existing.hostKeyAlias !== spec.hostKeyAlias) return 'missing';
    if (latest.hosts.some((host) => host.id === spec.alias)) return 'alias-taken';
    try {
      await assertHostHasNoSessionReferences(fromAlias, '修改');
    } catch (error) {
      if ((error as { code?: string }).code === 'PRECONDITION_FAILED') return 'in-use';
      throw error;
    }
    const cfg: HostConfig = {
      id: spec.alias,
      hostname: spec.hostname,
      port: spec.port,
      user: spec.user,
      authMethod: 'key',
      identityFile: spec.identityFile,
      hostKeyAlias: spec.hostKeyAlias,
      userKnownHostsFile: spec.userKnownHostsFile,
      strictHostKeyChecking: true,
      source: 'ssh-config',
      managedByCindy: true,
    };
    const store = getSharedHostKeyStore();
    store.reload();
    await store.pin(spec.hostKeyAlias, spec.hostKeyFingerprint, await store.get(spec.hostKeyAlias));
    pinnedDeviceHostKeys.set(spec.hostKeyAlias, true);
    await renameManagedHost(fromAlias, cfg, managedSshConfigPath, managedWriteTokenOrThrow(latest));
    try {
      moveSshHostPref(fromAlias, spec.alias);
    } catch (error) {
      log.warn('device SSH host prefs did not move with the alias', { error: String(error) });
    }
    try {
      await invalidateHostRuntimeState(fromAlias);
      await hydrateRemoteHostsUnqueued(new Set([fromAlias]));
    } catch (error) {
      log.warn('device SSH host renamed but the list refresh failed', { error: String(error) });
    }
    for (const cleanup of [() => clearAgentProxyTunnelState(fromAlias), () => removeRemoteMcpForwardPref(fromAlias)]) {
      try {
        await cleanup();
      } catch (error) {
        log.warn('failed to clean renamed SSH host local state', { hostId: fromAlias, error: String(error) });
      }
    }
    log.info('audit: device ssh host renamed', {
      operation: 'remote_ssh_device_host_rename', fromHostId: fromAlias, hostId: cfg.id,
    });
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(REMOTE_SSH_PUSH.HOSTS_CHANGED, currentRemoteSshListResult());
    }
    return 'renamed';
  });
}

let stopNetworkRecovery: (() => void) | null = null;

function startNetworkRecovery(): void {
  if (stopNetworkRecovery) return;
  const retry = (reason: 'network' | 'resume') => {
    const retried = pool?.retryAfterNetworkChange() ?? [];
    if (retried.length > 0) log.info('ssh network recovery', { reason, hosts: retried });
  };
  const onNetworkChange = () => retry('network');
  const stopWatch = watchNetworkChanges(onNetworkChange, { onTunnelAddressesChanged: onNetworkChange });
  const onResume = () => {
    nudgeNetworkWatch();
    retry('resume');
  };
  const stopResume = onPowerMonitorEvent('resume', onResume);
  stopNetworkRecovery = () => {
    stopWatch();
    stopResume();
  };
}

let installCommandRegistered = false;

export function registerRemoteSshInstallCommandIpc(): void {
  if (installCommandRegistered) return;
  installCommandRegistered = true;
  ipcMain.handle(REMOTE_SSH_INVOKE.BUILD_INSTALL_CMD_INLINE, async (event, args: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(args);
    const user = requireString(obj.user, 'user').trim();
    const hostname = requireString(obj.hostname, 'hostname').trim();
    const pubkeyPath = requireString(obj.pubkeyPath, 'pubkeyPath');
    const portRaw = obj.port;
    const port = typeof portRaw === 'number' && Number.isInteger(portRaw)
      && portRaw > 0 && portRaw < 65536
      ? portRaw
      : 22;
    return {
      command: buildInstallCommand(user, hostname, port, pubkeyPath, process.platform),
      platform: process.platform,
    };
  });
}

export function registerRemoteSshIpc(): void {
  if (registered) return;
  registered = true;
  if (app?.isReady?.()) startNetworkRecovery();
  else void app?.whenReady?.().then(() => { if (registered) startNetworkRecovery(); });

  getPool().onAnyStatus((snap) => {
    if (snap.status === 'ready') {
      broadcastStatus(snap);
      const host = getPool().get(snap.config.id);
      if (host) void applyAgentProxyForHost(host);
    } else {
      handleAgentProxyMainHostDown(snap.config.id);
      const host = getPool().get(snap.config.id);
      broadcastStatus(host ? host.snapshot() : snap);
    }
  });
  initAgentProxy({
    broadcast: (hostId) => {
      const host = getPool().get(hostId);
      if (host) broadcastStatus(host.snapshot());
    },
    createTunnelHost: (cfg) =>
      new RemoteHost(cfg, {
        logger: poolLogger,
        hostKeys: getSharedHostKeyStore(),
        formatHostKeyError,
        formatAgentUnavailableError,
      }),
    getMainHost: (hostId) => getPool().get(hostId) ?? null,
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.LIST, async (event) => {
    assertTrustedAppRendererEvent(event);
    await ensureHydrated();
    await refreshPinnedDeviceHostKeys();
    return currentRemoteSshListResult();
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.RELOAD_CONFIG, async (event) => {
    assertTrustedAppRendererEvent(event);
    return reloadRemoteSshConfig();
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.ADD, async (event, rawHost: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    return addRemoteSshHost(rawHost, () => assertSshDocument(document), () => assertSshOwner(document));
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.UPDATE, async (event, rawHost: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    return updateRemoteSshHost(rawHost, {}, () => assertSshDocument(document), () => assertSshOwner(document));
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.REMOVE, async (event, args: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    return removeRemoteSshHost(args, () => assertSshDocument(document), () => assertSshOwner(document));
  });

  ipcMain.handle('maker:remote-ssh:review-host-key', async (event, args: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(requireObject(args).id, 'id');
    const host = getPool().get(id);
    if (!host) throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
    const store = getSharedHostKeyStore();
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent) throwIpcError('SSH_CONNECT_FAILED', 'The requesting window is no longer available.');
    try {
      const updated = await confirmHostKeyChange({
        getHost: () => getPool().get(id),
        store,
        isWindowAlive: () => !parent.isDestroyed(),
        confirm: async (mismatch) =>
          confirmInWindow(parent, {
            title: t('settings.remote.hostKey.title'),
            message: t('settings.remote.hostKey.explanation').replace('{{host}}', () => mismatch.host),
            detail: t('settings.remote.hostKey.details')
              .replace('{{trusted}}', () => mismatch.trusted)
              .replace('{{presented}}', () => mismatch.presented)
              .replace('{{file}}', () => store.filePath),
            confirmText: t('settings.remote.hostKey.trust'),
            cancelText: t('settings.remote.hostKey.cancel'),
            confirmVariant: 'destructive',
          }),
      });
      return { updated };
    } catch {
      throwIpcError('SSH_CONNECT_FAILED', t('settings.remote.hostKey.updateFailed'));
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.CONNECT, async (_event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');

    const host = getPool().get(id);
    if (!host) {
      throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
    }

    try {
      await getPool().connect(id);
    } catch (err) {
      const { code, msg } = classifyConnectFailure(err);
      throwIpcError(code, redactHostLocalPaths(host.config, msg) ?? msg);
    }

    const connected = getPool().get(id);
    return { host: connected ? withPrefs(connected.snapshot()) : null };
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.DISCONNECT, async (_event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    await teardownAgentProxyOnUserDisconnect(id).catch((err) => {
      log.warn('agent-proxy tunnel teardown on user disconnect failed', {
        hostId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    const host = getPool().get(id);
    if (host?.getStatus() === 'ready') {
      try {
        await softClosePiSessionsForHost(id);
      } catch (err) {
        log.warn('pi session soft-close before disconnect failed (non-fatal)', {
          hostId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        await cleanupRemotePiDaemonsOnHost(host);
      } catch (err) {
        log.warn('pi daemon cleanup on user disconnect failed (idle timeout will reclaim)', {
          hostId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await getPool().disconnect(id);
    const disconnected = getPool().get(id);
    return { host: disconnected ? withPrefs(disconnected.snapshot()) : null };
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.PROBE_AGENT, async (_event, args: unknown) => {
    const { host, agentKind } = pickHostAndAgent(args);
    return desktopAgentActions(host).probe(agentKind);
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.INSTALL_AGENT, async (event, args: unknown) => {
    const { host, agentKind } = pickHostAndAgent(args);
    const sender = event.sender;
    const key = inFlightKey(host.id, agentKind);
    const existing = inFlightInstall.get(key);
    if (existing) {
      const joined = await existing;
      return { ok: true as const, result: joined } as const;
    }
    const promise: Promise<InstallResult> = (async () => {
      const result = await installRemoteAgent(host, agentKind, (progress) => {
        if (sender.isDestroyed()) return;
        sender.send(REMOTE_SSH_PUSH.INSTALL_PROGRESS, {
          hostId: host.id,
          agentKind,
          event: progress,
        } satisfies InstallProgressPushPayload);
      });
      if (!result.ready) {
        throwIpcError('SSH_INSTALL_FAILED', result.error ?? 'install did not reach ready state');
      }
      return result;
    })();
    let installResult: InstallResult | undefined;
    inFlightInstall.set(key, promise);
    try {
      installResult = await promise;
    } finally {
      inFlightInstall.delete(key);
    }
    remoteAgentInstalledCache.get(host.id)?.delete(agentKind);

    try {
      if (agentKind === 'claude-code') {
        try {
          await ensureCcManagerInstalledOrInstall({ host });
        } catch (err) {
          log.warn('INSTALL_AGENT: cc-mgr piggy-back install failed (CLI still installed)', {
            hostId: host.id,
            error: String((err as Error)?.message ?? err),
          });
        }
      }

      return { ok: true as const, result: installResult } as const;
    } catch (err) {
      if (err instanceof Error && (err as { code?: string }).code) throw err;
      throwIpcError('SSH_INSTALL_FAILED', String((err as Error).message ?? err));
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.UNINSTALL_AGENT, async (_event, args: unknown) => {
    const { host, agentKind } = pickHostAndAgent(args);
    return desktopAgentActions(host).uninstall(agentKind);
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.RUN_AGENT_ONE_SHOT, async (_event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    const agentKind = requireEnum(obj.agentKind, VALID_AGENT_KINDS, 'agentKind');
    const prompt = requireString(obj.prompt, 'prompt');
    const host = requireConnectedHost(id);

    return desktopAgentActions(host).oneShot(agentKind, prompt);
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.LIST_CODEX_MODELS, async (event, args: unknown) => {
    assertTrustedAppRendererEvent(event);
    return readSshCodexModelList(args, listSshCodexProviders);
  });

  function codexAuth(event: IpcMainInvokeEvent, args: unknown, action: 'check' | 'sync') {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    const id = requireString(requireObject(args).id, 'id');
    const current = () => { assertSshDocument(document); if (action === 'sync') assertActiveKeyWriter(); };
    return withReadySshHost(id, current, hostId => getPool().get(hostId),
      async host => (await host.captureReadyHostKey()).assertCurrent, async (host, current) => {
        const auth = sshCodexAuthActions(host, current, desktopCodexAuth);
        return action === 'check' ? await auth.check() : await auth.sync();
      });
  }
  ipcMain.handle(REMOTE_SSH_INVOKE.CHECK_CODEX_AUTH, (event, args) => codexAuth(event, args, 'check'));
  ipcMain.handle(REMOTE_SSH_INVOKE.SYNC_CODEX_AUTH, (event, args) => codexAuth(event, args, 'sync'));

  ipcMain.handle(REMOTE_SSH_INVOKE.LIST_LOCAL_KEYS, async (event) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    const current = () => assertSshDocument(document);
    try {
      return await keyOperations.list(document, current);
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError('INTERNAL', `list local keys failed: ${String((err as Error).message ?? err)}`);
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.GENERATE_KEY, async (event, args: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    const current = () => { assertSshDocument(document); assertActiveKeyWriter(); };
    const obj = requireObject(args);
    const name = typeof obj.name === 'string' ? obj.name : undefined;
    const comment = typeof obj.comment === 'string' ? obj.comment : undefined;
    const passphrase = typeof obj.passphrase === 'string' ? obj.passphrase : undefined;
    try {
      return await keyOperations.generate(document, { name, comment, passphrase }, current);
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError(
        'INTERNAL',
        'ssh-keygen failed',
      );
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.ADD_KEY_TO_AGENT, async (event, args: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    const current = () => { assertSshDocument(document); assertActiveKeyWriter(); };
    const obj = requireObject(args);
    const privateKeyPath = requireString(obj.privateKeyPath, 'privateKeyPath');
    const passphrase = typeof obj.passphrase === 'string' ? obj.passphrase : undefined;
    return keyOperations.load(document, { privateKeyPath, passphrase }, current);
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.READ_PUBKEY, async (event, args: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    const current = () => assertSshDocument(document);
    const obj = requireObject(args);
    const pubkeyPath = requireString(obj.pubkeyPath, 'pubkeyPath');
    try {
      const content = await keyOperations.read(document, pubkeyPath, current);
      return { content };
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError('NOT_FOUND', `read pubkey failed: ${String((err as Error).message ?? err)}`);
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.BUILD_INSTALL_CMD, async (event, args: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    const current = () => assertSshDocument(document);
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    const pubkeyPath = requireString(obj.pubkeyPath, 'pubkeyPath');
    const host = getPool().get(id);
    if (!host) {
      throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
    }
    const selected = keyOperations.checkPublic(document, pubkeyPath, current);
    const cfg = host.config;
    return {
      command: buildInstallCommand(cfg.user, cfg.hostname, cfg.port, selected, process.platform),
      platform: process.platform,
    };
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.STAT_REMOTE_PATH, async (event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    const inputPath = requireString(obj.path, 'path');
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    try {
      return await withReadySshHost(id, () => assertSshDocument(document), hostId => getPool().get(hostId),
        async host => (await host.captureReadyHostKey()).assertCurrent, async (host, check) => {
          const result = await statRemotePath(host, inputPath, check);
          check();
          return result;
        });
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError('SSH_EXEC_FAILED', `stat remote path failed: ${String((err as Error).message ?? err)}`);
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.MKDIR_P_REMOTE, async (event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    const inputPath = requireString(obj.path, 'path');
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    try {
      return await withReadySshHost(id, () => assertSshDocument(document), hostId => getPool().get(hostId),
        async host => (await host.captureReadyHostKey()).assertCurrent, async (host, check) => {
          const result = await mkdirPRemote(host, inputPath, check);
          check();
          return result;
        });
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError('SSH_EXEC_FAILED', `mkdir -p on remote failed: ${String((err as Error).message ?? err)}`);
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.SET_AUTO_CONNECT, async (_event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    if (typeof obj.autoConnect !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'autoConnect required (boolean)');
    }
    const host = getPool().get(id);
    if (!host) {
      throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
    }
    setSshHostAutoConnect(id, obj.autoConnect);
    broadcastStatus(host.snapshot());
    return { ok: true as const, autoConnect: obj.autoConnect };
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.HAS_ANY_AUTO_CONNECT_HOST, () => {
    return { hasAny: hasAnyAutoConnectHost() };
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.LIST_REMOTE_DIR, async (event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.id, 'id');
    const inputPath = requireString(obj.path, 'path');
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    try {
      return await withReadySshHost(id, () => assertSshDocument(document), hostId => getPool().get(hostId),
        async host => (await host.captureReadyHostKey()).assertCurrent, async (host, check) => {
          const result = await listRemoteDir(host, inputPath, check);
          check();
          return result;
        });
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError('SSH_REMOTE_LS_FAILED', `list remote dir failed: ${String((err as Error).message ?? err)}`);
    }
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.CC_MGR_FORCE_UPGRADE, async (event, args: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(args);
    const id = requireString(obj.hostId, 'hostId');
    const agent: 'cc' | 'pi' = obj.agent === 'pi' ? 'pi' : 'cc';
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : undefined;
    const host = requireConnectedHost(id);
    return upgradeSessions.run(sessionId, () => desktopAgentActions(host).forceUpgrade(agent, sessionId));
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.CC_MGR_LIST_PENDING_UPGRADES, () => {
    return { pending: listPendingCcMgrUpgrades() };
  });

  ipcMain.handle(REMOTE_SSH_INVOKE.CC_MGR_DISMISS_PENDING_UPGRADE, (_event, args: unknown) => {
    const obj = requireObject(args);
    const id = requireString(obj.hostId, 'hostId');
    const agent: 'cc' | 'pi' = obj.agent === 'pi' ? 'pi' : 'cc';
    dismissPendingCcMgrUpgrade(id, agent);
    return { ok: true as const };
  });

  log.info('remote-ssh IPC registered', { home: os.homedir() });
}

export async function probeRemoteWorkingDirectory(hostId: string, inputPath: string): Promise<string> {
  await ensureRemoteHostReady(hostId);
  const result = await probeRemoteDirectoryPath(requireConnectedHost(hostId), inputPath);
  if (result.kind === 'missing')
    throw Object.assign(new Error('Remote working directory is unavailable'), { code: 'ENOENT' });
  if (result.kind === 'inaccessible')
    throw Object.assign(new Error('Remote working directory is inaccessible'), { code: 'EACCES' });
  if (result.kind !== 'dir') throw new Error('Remote working directory is unavailable');
  return result.resolvedPath;
}

async function mkdirPRemote(
  host: RemoteHost,
  inputPath: string,
  beforeDispatch?: () => void,
): Promise<{ resolvedPath: string }> {
  const script = `
case "$1" in
  '~'|'~/'*) p="$HOME${'$'}{1:1}" ;;
  *)         p="$1" ;;
esac
mkdir -p "$p"
abs="$(cd "$p" && pwd -P)"
printf '%s\\n' "$abs"
`;
  const result = await host.exec(
    `bash -c ${shellQuoteSh(script)} _ ${shellQuoteSh(inputPath)}`,
    { timeoutMs: 15_000, label: 'mkdir-p-remote', ...(beforeDispatch && { beforeDispatch }) },
  );
  if (result.exitCode !== 0) {
    throw new Error(`bash exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`);
  }
  const resolvedPath = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/).pop() ?? '';
  if (!resolvedPath) {
    throw new Error('mkdir succeeded but resolved path is empty');
  }
  return { resolvedPath };
}

export async function startAutoConnectHostsBackground(): Promise<void> {
  const prefs = readSshHostPrefs();
  const autoConnectIds = Object.entries(prefs)
    .filter(([, p]) => p?.autoConnect)
    .map(([id]) => id);
  if (autoConnectIds.length === 0) {
    log.info('autoConnect: no autoConnect prefs set, skipping');
    return;
  }
  await ensureHydrated();
  const targets: string[] = [];
  for (const hostId of autoConnectIds) {
    const host = getPool().get(hostId);
    if (!host) continue;
    if (host.getStatus() === 'ready') continue;
    targets.push(hostId);
  }
  if (targets.length === 0) {
    log.info('autoConnect: all prefs hosts already ready or missing');
    return;
  }
  log.info('autoConnect: starting background connect', { hostIds: targets });
  const results = await Promise.allSettled(targets.map((id) => getPool().connect(id)));
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      log.warn('autoConnect: connect failed (non-fatal)', {
        hostId: targets[i],
        error: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
    } else {
      log.info('autoConnect: connected', { hostId: targets[i] });
    }
  });
}

function assertActiveKeyWriter() {
  if (isPassiveSharedUserDataInstance()) throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance');
}

const desktopCodexAuth: SshCodexAuthExecutor = {
  inspect: checkRemoteCodexAuth,
  restart: killRemoteCodexDaemon,
  select: current => selectDesktopCodexAuth(path.join(app.getPath('userData'), 'codex-home', 'auth.json'),
    getCodexCliAuthPath(), current, pushRemoteCodexAuth),
};

interface InstallProgressPushPayload {
  hostId: string;
  agentKind: RemoteAgentKind;
  event: InstallProgressEvent;
}

function desktopAgentActions(host: RemoteHost) {
  const check = () => {};
  return createSshAgentActions(host.id, {
    assertCurrent: check,
    ...createSshAgentTransport(host, {
      getRemoteClaudeEnv, readClaudeApiKey, claudeUpstreamEndpoint,
      proxyEnv: getRemoteAgentProxyEnvUppercase,
      reconcileCodexProxy: reconcileCodexAgentProxyEnv,
      cleanupPi: cleanupRemotePiDaemonsOnHost,
      reportCleanupFailure(hostId, err) {
        log.warn('pi daemon cleanup before uninstall failed (installer will re-attempt)', {
          hostId, error: err instanceof Error ? err.message : String(err),
        });
      },
      forgetInstalled(id, kind) { remoteAgentInstalledCache.get(id)?.delete(kind); },
    }, check),
    async closeSessions(agent, sessionId) {
      const close = agent === 'pi' ? softClosePiSessionsForHost : softCloseCcSessionsForHost;
      await close(host.id, { onlySessionId: sessionId });
    },
    async upgrade(agent) {
      if (agent === 'pi') await runPiManagerUpgrade(host, log);
      else await runCcMgrUpgrade(host);
    },
    async ensureDaemon(agent) {
      if (agent === 'pi') await ensurePiManagerDaemon(host, { protocolVersion: PI_MANAGER_PROTOCOL_VERSION });
      else await ensureDaemonRunning(host);
    },
    reportDaemonFailure(agent, error) {
      log.warn(`${agent}-mgr force upgrade: post-upgrade daemon spawn failed (will retry on next send)`, {
        hostId: host.id, error: String((error as Error)?.message ?? error),
      });
    },
  });
}

function pickHostAndAgent(args: unknown): { host: RemoteHost; agentKind: RemoteAgentKind } {
  const obj = requireObject(args);
  const id = requireString(obj.id, 'id');
  const agentKind = requireEnum(obj.agentKind, VALID_AGENT_KINDS, 'agentKind');
  const host = requireConnectedHost(id);
  return { host, agentKind };
}

function requireConnectedHost(id: string): RemoteHost {
  const host = getPool().get(id);
  if (!host) throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${id}`);
  if (host.getStatus() !== 'ready') {
    throwIpcError('SSH_NOT_CONNECTED', `host "${id}" is not connected (status=${host.getStatus()})`);
  }
  return host;
}

export async function disposeRemoteSshPool(): Promise<void> {
  stopNetworkRecovery?.();
  stopNetworkRecovery = null;
  await disposeAllTunnels().catch(() => undefined);
  if (!pool) return;
  await pool.dispose();
  pool = null;
  initPromise = null;
  clearCcManagerInstallCache();
}

async function softClosePiSessionsForHost(hostId: string, opts?: { onlySessionId?: string }): Promise<void> {
  const maker = getMakerIfReady();
  if (!maker) return;
  const livePi = maker
    .listActiveSessions()
    .filter((s) => s.agentKind === 'pi' && s.remoteHostId === hostId)
    .filter((s) => (opts?.onlySessionId ? s.id === opts.onlySessionId : true));
  if (livePi.length === 0) return;
  log.info('soft-close pi sessions before host remove', {
    hostId,
    count: livePi.length,
    sessionIds: livePi.map((s) => s.id),
  });
  for (const s of livePi) {
    try {
      await withRehydrateCloseSuppressed(s.id, async () => {
        await maker.closeSession(s.id, 'requested');
      });
    } catch (err) {
      log.warn('pi session soft-close failed (non-fatal)', {
        hostId,
        sessionId: s.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export function cleanupRemotePiDaemonsOnHost(host: RemoteHost) {
  return cleanupPiDaemons(host, log, () => getMakerIfReady()?.listActiveSessions() ?? [], { piManagerList, piManagerKill });
}

export type { HostSnapshot, HostConfig } from '@cindy/maker-remote-ssh';
