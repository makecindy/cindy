import { createSshUpgradeRegistry } from './remoteSshUpgradeCore.js';
import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';

import {
  BUNDLED_NODE_INSTALL_SH,
  BUNDLED_NODE_VERSION,
  REMOTE_SERVER_SCHEMA_VERSION,
  installRemoteAgent,
  installCcManagerBundle,
  probeCcManager,
  probeRemoteAgent,
  uninstallRemoteAgent,
  REMOTE_CC_MGR_BUNDLE_PATH,
  REMOTE_CC_MGR_PID_PATH,
  REMOTE_CC_MGR_SOCK_PATH,
  REMOTE_CLAUDE_SHIM_PATH,
  REMOTE_XDT_NODE_PATH,
  type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { PROTOCOL_VERSION as CC_MGR_PROTOCOL_VERSION } from '@cindy/maker-cc-manager/protocol';

import { getInstallerProxySetup } from './agent-proxy.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { BrowserWindow } from 'electron';

const CC_MGR_UPGRADE_AVAILABLE_CHANNEL = 'maker:remote-ssh:cc-mgr-upgrade-available';
const SILENT_INSTALL_STATUS_CHANNEL = 'maker:remote-ssh:silent-install-status';
function broadcastCcMgrUpgradeAvailable(payload: {
  hostId: string;
  available: { currentVersion: string; availableVersion: string } | null;
  agent: 'cc' | 'pi';
}): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send(CC_MGR_UPGRADE_AVAILABLE_CHANNEL, payload);
  }
}
function broadcastSilentInstallStatus(payload: {
  hostId: string;
  agentKind: string;
  phase: 'started' | 'progress' | 'done' | 'failed';
  eventKind?: string;
  message?: string;
}): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send(SILENT_INSTALL_STATUS_CHANNEL, payload);
  }
}

const log = createLogger('remote-ssh/cc-manager-install');

interface CachedClaudeRuntime {
  binaryPath: string;
  fromPath: boolean;
}

const REMOTE_CLAUDE_SENTINEL_PATH = `$HOME/.xdt-server/${REMOTE_SERVER_SCHEMA_VERSION}/.installed-claude-code`;

const ccManagerInstalledCache = new Set<string>();
const inFlightCcManagerInstall = new Map<string, { promise: Promise<void>; withForceReinstall: boolean }>();
const claudeRuntimeCache = new Map<string, CachedClaudeRuntime>();

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function installBundledNodeOnly(host: RemoteHost, hostId: string): Promise<void> {
  const proxySetup = (await getInstallerProxySetup(host)?.()) ?? '';
  const nodeArgs = [REMOTE_SERVER_SCHEMA_VERSION, BUNDLED_NODE_VERSION].map(shellQuote).join(' ');
  broadcastSilentInstallStatus({
    hostId,
    agentKind: 'claude-code',
    phase: 'progress',
    eventKind: 'node-install-start',
  });
  const nodeResult = await host.exec(`bash -s -- ${nodeArgs}`, {
    input: proxySetup + BUNDLED_NODE_INSTALL_SH,
    timeoutMs: 300_000,
    label: 'cc-mgr-node-install',
  });
  if (nodeResult.exitCode !== 0) {
    const detail =
      nodeResult.stderr.trim().slice(0, 200) ||
      nodeResult.stdout.trim().slice(0, 200) ||
      `exit ${nodeResult.exitCode}`;
    throw new Error(`bundled node install failed: ${detail}`);
  }
  const verify = await probeCcManager(host);
  if (!verify.nodeReady) {
    throw new Error('bundled node install completed but bundled node is still not runnable');
  }
  broadcastSilentInstallStatus({
    hostId,
    agentKind: 'claude-code',
    phase: 'progress',
    eventKind: 'node-install-done',
  });
}

import { CC_MGR_BUNDLE_VERSION } from '@cindy/maker-cc-manager';

export function getLocalCcMgrBundleVersion(): string {
  return CC_MGR_BUNDLE_VERSION;
}

const upgrades = createSshUpgradeRegistry(broadcastCcMgrUpgradeAvailable);
export const { listPendingCcMgrUpgrades, getPendingCcMgrUpgrade, dismissPendingCcMgrUpgrade } = upgrades;
export const clearPendingUpgrade = dismissPendingCcMgrUpgrade;
const clearPending = dismissPendingCcMgrUpgrade;
const { setPending } = upgrades;

export function setPendingPiUpgrade(hostId: string, currentVersion: string, availableVersion: string): void {
  setPending({ hostId, currentVersion, availableVersion, agent: 'pi' });
}

export function resolveCcManagerBundlePath(): string {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, '..', '..', 'packages', 'maker-cc-manager', 'dist', 'cc-mgr.mjs'),
    path.join(process.resourcesPath ?? '', 'cc-manager', 'cc-mgr.mjs'),
    path.join(`${appPath}.unpacked`, 'packages', 'maker-cc-manager', 'dist', 'cc-mgr.mjs'),
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
    }
  }
  throw new Error(
    `cc-mgr.mjs bundle not found in any of: ${candidates.join(' | ')} — ` +
      'packaging needs to ship packages/maker-cc-manager/dist/cc-mgr.mjs as extraResource',
  );
}

export function resolveProxyBundlePath(): string | null {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, '..', '..', 'packages', 'anthropic-compat-proxy', 'dist', 'proxy.mjs'),
    path.join(process.resourcesPath ?? '', 'anthropic-compat-proxy', 'proxy.mjs'),
    path.join(`${appPath}.unpacked`, 'packages', 'anthropic-compat-proxy', 'dist', 'proxy.mjs'),
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
    }
  }
  return null;
}

export async function ensureCcManagerInstalledOrInstall(opts: {
  host: RemoteHost;
  installProxyOnDemand?: boolean;
  forceReinstall?: boolean;
}): Promise<void> {
  const { host, installProxyOnDemand = false, forceReinstall = false } = opts;
  const hostId = host.id;

  if (!forceReinstall && ccManagerInstalledCache.has(hostId)) {
    const cachedRuntime = claudeRuntimeCache.get(hostId);
    if (!cachedRuntime) {
      ccManagerInstalledCache.delete(hostId);
    } else if (cachedRuntime.fromPath) {
      try {
        const refreshed = await probeRemoteAgent(host, 'claude-code');
        if (refreshed.installed && refreshed.fromPath && refreshed.binaryPath) {
          const r = await host.exec(
            `bash -c '[ -f "${REMOTE_CC_MGR_BUNDLE_PATH}" ] && [ -x "${REMOTE_XDT_NODE_PATH}" ] && [ -x "$1" ] && echo OK || echo MISSING' _ ${shellQuote(refreshed.binaryPath)}`,
            { timeoutMs: 3000, label: 'cc-mgr-bundle-stat' },
          );
          if (r.stdout.includes('OK')) {
            if (refreshed.binaryPath !== cachedRuntime.binaryPath) {
              log.info('cc-mgr install: updated cached PATH Claude binary', {
                hostId,
                previousBinaryPath: cachedRuntime.binaryPath,
                binaryPath: refreshed.binaryPath,
              });
              claudeRuntimeCache.set(hostId, { binaryPath: refreshed.binaryPath, fromPath: true });
            }
            return;
          }
          log.info('cc-mgr install: cached PATH runtime missing bundle/node/binary on remote, reinstalling', {
            hostId,
            binaryPath: refreshed.binaryPath,
          });
        } else {
          log.info('cc-mgr install: cached PATH Claude source changed or disappeared, invalidating cache', {
            hostId,
            previousBinaryPath: cachedRuntime.binaryPath,
            installed: refreshed.installed,
            fromPath: refreshed.fromPath === true,
          });
        }
        ccManagerInstalledCache.delete(hostId);
        claudeRuntimeCache.delete(hostId);
      } catch (err) {
        log.warn('cc-mgr install: PATH runtime cache check failed (will fall through)', {
          hostId,
          error: err instanceof Error ? err.message : String(err),
        });
        ccManagerInstalledCache.delete(hostId);
        claudeRuntimeCache.delete(hostId);
      }
    } else {
      try {
        const r = await host.exec(
          `bash -c '[ -f "${REMOTE_CC_MGR_BUNDLE_PATH}" ] && [ -x "${REMOTE_XDT_NODE_PATH}" ] && [ -f "${REMOTE_CLAUDE_SENTINEL_PATH}" ] && [ -e "${REMOTE_CLAUDE_SHIM_PATH}" ] && echo OK || echo MISSING'`,
          { timeoutMs: 3000, label: 'cc-mgr-bundle-stat' },
        );
        if (r.stdout.includes('OK')) return;
        log.info('cc-mgr install: cached "installed" but bundle/node/claude shim missing on remote, reinstalling', {
          hostId,
        });
        ccManagerInstalledCache.delete(hostId);
        claudeRuntimeCache.delete(hostId);
      } catch (err) {
        log.warn('cc-mgr install: bundle stat failed (will fall through to full install)', {
          hostId,
          error: err instanceof Error ? err.message : String(err),
        });
        ccManagerInstalledCache.delete(hostId);
        claudeRuntimeCache.delete(hostId);
      }
    }
  }

  if (host.getStatus() !== 'ready') {
    throwIpcError('SSH_NOT_CONNECTED', `ssh host ${hostId} not connected`);
  }

  let claudeRuntimeReady = forceReinstall;
  let claudeFromPath = false;
  let claudeBinaryPath: string | null = null;
  try {
    const agentProbe = await probeRemoteAgent(host, 'claude-code');
    if (!forceReinstall) {
      claudeRuntimeReady = agentProbe.installed;
    }
    claudeFromPath = agentProbe.installed && agentProbe.fromPath === true && Boolean(agentProbe.binaryPath);
    if (agentProbe.installed && agentProbe.binaryPath) {
      claudeBinaryPath = agentProbe.binaryPath;
      claudeRuntimeCache.set(hostId, { binaryPath: agentProbe.binaryPath, fromPath: claudeFromPath });
    } else if (!forceReinstall) {
      claudeRuntimeCache.delete(hostId);
      log.info('cc-mgr install: Claude Code runtime missing or stale, installing current pin', {
        hostId,
        installedVersion: agentProbe.installedVersion,
      });
    }
  } catch (err) {
    if (!forceReinstall) {
      claudeRuntimeReady = false;
    }
    claudeFromPath = false;
    claudeBinaryPath = null;
    claudeRuntimeCache.delete(hostId);
    log.warn('cc-mgr install: Claude Code version probe failed (will attempt install)', {
      hostId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (!forceReinstall && claudeRuntimeReady) {
    try {
      const probe = await probeCcManager(host);
      if (probe.ccManagerInstalled && probe.nodeReady) {
        const binaryCheck = claudeFromPath && claudeBinaryPath
          ? await host.exec(
              `bash -c '[ -x "$1" ] && echo OK || echo MISSING' _ ${shellQuote(claudeBinaryPath)}`,
              { timeoutMs: 3_000, label: 'cc-mgr-path-binary-check' },
            )
          : await host.exec(
              `bash -c '[ -e "${REMOTE_CLAUDE_SHIM_PATH}" ] && echo OK || echo MISSING'`,
              { timeoutMs: 3_000, label: 'cc-mgr-shim-check' },
            );
        if (!binaryCheck.stdout.includes('OK')) {
          log.info(
            claudeFromPath
              ? 'cc-mgr probe ok but PATH claude binary missing, falling through to install'
              : 'cc-mgr probe ok but claude shim missing, falling through to install',
            { hostId },
          );
          if (claudeFromPath) {
            claudeFromPath = false;
            claudeBinaryPath = null;
            claudeRuntimeCache.delete(hostId);
          }
        } else {
          const localVer = getLocalCcMgrBundleVersion();
          const remoteVer = probe.ccManagerVersion ?? 'unknown';
          const remoteProtocol = probe.ccManagerProtocolVersion;
          if (remoteProtocol !== null && remoteProtocol !== CC_MGR_PROTOCOL_VERSION) {
            log.warn('cc-mgr protocol version incompatible — killing old daemon + forcing reinstall', {
              hostId,
              remoteProtocol,
              clientProtocol: CC_MGR_PROTOCOL_VERSION,
              remoteVer,
              localVer,
            });
            await host.exec(
              `PID="$(cat "${REMOTE_CC_MGR_PID_PATH}" 2>/dev/null || true)"; ` +
                `if [ -n "$PID" ] && ps -p "$PID" -o command= 2>/dev/null | grep -qF "cc-mgr.mjs"; then kill "$PID" 2>/dev/null || true; fi; ` +
                `rm -f -- "${REMOTE_CC_MGR_SOCK_PATH}" "${REMOTE_CC_MGR_PID_PATH}"`,
              { timeoutMs: 5_000, label: 'cc-mgr-protocol-kill' },
            ).catch((err) => {
              log.warn('cc-mgr protocol-kill step failed (continuing to install)', {
                hostId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          } else if (localVer !== 'unknown' && remoteVer !== localVer) {
            const daemonAliveCheck = await host.exec(
              `bash -c 'PID="$(cat "${REMOTE_CC_MGR_PID_PATH}" 2>/dev/null || true)"; ` +
                `CMD="$(ps -p "$PID" -o command= 2>/dev/null || true)"; ` +
                `if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ` +
                `printf "%s" "$CMD" | grep -F "cc-mgr.mjs" >/dev/null; ` +
                `then echo ALIVE; else echo DEAD; fi'`,
              { timeoutMs: 3_000, label: 'cc-mgr-daemon-alive-check' },
            ).catch((err) => {
              log.warn('cc-mgr daemon-alive check failed (treating as alive to be safe)', {
                hostId,
                error: err instanceof Error ? err.message : String(err),
              });
              return { stdout: 'ALIVE', stderr: '', exitCode: 0 } as const;
            });
            const daemonAlive = daemonAliveCheck.stdout.includes('ALIVE');
            if (daemonAlive) {
              log.info('cc-mgr version mismatch + daemon alive — upgrade available (banner)', {
                hostId,
                remoteVer,
                localVer,
              });
              setPending({ hostId, currentVersion: remoteVer, availableVersion: localVer, agent: 'cc' });
              ccManagerInstalledCache.add(hostId);
              return;
            }
            log.info('cc-mgr version mismatch + no live daemon — silently upgrading disk bundle', {
              hostId,
              remoteVer,
              localVer,
            });
          } else {
            clearPending(hostId);
            ccManagerInstalledCache.add(hostId);
            return;
          }
        }
      }
    } catch (err) {
      log.warn('cc-mgr probe failed (will attempt install)', {
        hostId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  while (true) {
    const existing = inFlightCcManagerInstall.get(hostId);
    if (!existing) break;
    if (forceReinstall && !existing.withForceReinstall) {
      try {
        await existing.promise;
      } catch (err) {
        log.warn('cc-mgr install: waited for non-force in-flight install before force reinstall', {
          hostId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }
    return existing.promise;
  }

  const promise = (async (): Promise<void> => {
    log.info('cc-mgr install: starting', { hostId, installProxyOnDemand });
    broadcastSilentInstallStatus({ hostId, agentKind: 'claude-code', phase: 'started' });

    try {
      const probe = await probeCcManager(host);
      let bundledNodeInstalled = false;
      let managedClaudeInstalled = false;
      let resolvedClaudeBinaryPath = claudeBinaryPath;
      if (claudeFromPath && claudeBinaryPath) {
        if (!probe.nodeReady) {
          log.info('cc-mgr install: bundled node missing for PATH Claude runtime, installing bundled node only', {
            hostId,
            nodeVersion: BUNDLED_NODE_VERSION,
            claudeBinaryPath,
          });
          await installBundledNodeOnly(host, hostId);
          bundledNodeInstalled = true;
        } else {
          log.info('cc-mgr install: bundled node already ready for PATH Claude runtime, skipping managed Claude CLI download', {
            hostId,
            claudeBinaryPath,
          });
        }
        claudeRuntimeCache.set(hostId, { binaryPath: claudeBinaryPath, fromPath: true });
      } else {
        if (!probe.nodeReady) {
          log.info('cc-mgr install: bundled node missing, invalidating sentinel + bootstrapping', { hostId });
          await uninstallRemoteAgent(host, 'claude-code').catch((err) => {
            log.warn('cc-mgr install: sentinel invalidate failed (continuing)', {
              hostId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        const nodeInstall = await installRemoteAgent(host, 'claude-code', (e) => {
          if (e.kind === 'node-install-done') {
            bundledNodeInstalled = true;
          }
          if (e.kind === 'install-log') {
            log.debug('cc-mgr install: node bootstrap event', { hostId, kind: e.kind, line: e.line });
          } else if (e.kind === 'error') {
            log.warn('cc-mgr install: node bootstrap event', { hostId, kind: e.kind, message: e.message });
          } else {
            log.debug('cc-mgr install: node bootstrap event', { hostId, kind: e.kind });
          }
          broadcastSilentInstallStatus({
            hostId,
            agentKind: 'claude-code',
            phase: 'progress',
            eventKind: e.kind,
          });
        }, getInstallerProxySetup(host));
        if (!nodeInstall.ready) {
          throw new Error(`bundled node install failed: ${nodeInstall.error ?? 'unknown error'}`);
        }
        managedClaudeInstalled = true;
        if (nodeInstall.binaryPath) {
          resolvedClaudeBinaryPath = nodeInstall.binaryPath;
          claudeRuntimeCache.set(hostId, { binaryPath: nodeInstall.binaryPath, fromPath: false });
        }
      }

      const ccBundlePath = resolveCcManagerBundlePath();
      const proxyBundlePath = installProxyOnDemand ? resolveProxyBundlePath() : null;
      if (installProxyOnDemand && proxyBundlePath === null) {
        log.warn('cc-mgr install: proxy bundle not found despite installProxyOnDemand=true; skipping proxy', { hostId });
      }
      log.info('cc-mgr install: uploading bundle', {
        hostId,
        claudeSource: claudeFromPath ? 'path' : 'managed',
        claudeBinaryPath: resolvedClaudeBinaryPath,
        bundledNodeInstalled,
        managedClaudeInstalled,
      });
      const result = await installCcManagerBundle(host, {
        ccManagerBundlePath: ccBundlePath,
        ...(proxyBundlePath ? { proxyBundlePath } : {}),
        onEvent: (e) => {
          log.debug('cc-mgr install: bundle event', { hostId, event: e });
          broadcastSilentInstallStatus({
            hostId,
            agentKind: 'claude-code',
            phase: 'progress',
          });
        },
      });
      if (!result.ready) {
        throw new Error(`cc-mgr install failed: ${result.error ?? 'unknown error'}`);
      }

      ccManagerInstalledCache.add(hostId);
      clearPending(hostId);
      broadcastSilentInstallStatus({ hostId, agentKind: 'claude-code', phase: 'done' });
      log.info('cc-mgr install: done', {
        hostId,
        claudeSource: claudeFromPath ? 'path' : 'managed',
        claudeBinaryPath: resolvedClaudeBinaryPath,
        bundledNodeInstalled,
        managedClaudeInstalled,
        managerVersion: result.probe.ccManagerVersion,
        protocolVersion: result.probe.ccManagerProtocolVersion,
        proxyInstalled: result.probe.proxyInstalled,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      broadcastSilentInstallStatus({
        hostId,
        agentKind: 'claude-code',
        phase: 'failed',
        message: msg,
      });
      throw err;
    }
  })();

  inFlightCcManagerInstall.set(hostId, { promise, withForceReinstall: forceReinstall });
  try {
    await promise;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error('cc-mgr install: failed', { hostId, error: msg });
    if (err instanceof Error && (err as { code?: string }).code) throw err;
    throwIpcError('SSH_INSTALL_FAILED', msg);
  } finally {
    if (inFlightCcManagerInstall.get(hostId)?.promise === promise) {
      inFlightCcManagerInstall.delete(hostId);
    }
  }
}


export function clearCcManagerInstallCache(hostId?: string): void {
  if (hostId) {
    ccManagerInstalledCache.delete(hostId);
    claudeRuntimeCache.delete(hostId);
    dismissPendingCcMgrUpgrade(hostId, 'cc');
    dismissPendingCcMgrUpgrade(hostId, 'pi');
  } else {
    ccManagerInstalledCache.clear();
    claudeRuntimeCache.clear();
    upgrades.clearAll();
  }
}

export async function getRemoteClaudeBinaryPath(host: RemoteHost): Promise<string> {
  const hostId = host.id;
  const cached = claudeRuntimeCache.get(hostId);
  if (cached && !cached.fromPath) return cached.binaryPath;
  const probe = await probeRemoteAgent(host, 'claude-code');
  if (!probe.installed || !probe.binaryPath) {
    claudeRuntimeCache.delete(hostId);
    ccManagerInstalledCache.delete(hostId);
    throw new Error(
      `claude-code not installed on remote host ${hostId} — cc-mgr install pipeline should have ` +
        'piggy-backed it; check silent install logs',
    );
  }
  claudeRuntimeCache.set(hostId, { binaryPath: probe.binaryPath, fromPath: probe.fromPath === true });
  return probe.binaryPath;
}

export async function runCcMgrUpgrade(host: RemoteHost): Promise<void> {
  const hostId = host.id;
  log.info('cc-mgr force upgrade: starting', { hostId });

  await host.exec(
    `PID="$(cat "${REMOTE_CC_MGR_PID_PATH}" 2>/dev/null || true)"; ` +
      `if [ -n "$PID" ] && ps -p "$PID" -o command= 2>/dev/null | grep -qF "cc-mgr.mjs"; then kill "$PID" 2>/dev/null || true; fi; ` +
      `rm -f -- "${REMOTE_CC_MGR_SOCK_PATH}" "${REMOTE_CC_MGR_PID_PATH}"`,
    { timeoutMs: 5_000, label: 'cc-mgr-upgrade-kill' },
  ).catch((err) => {
    log.warn('cc-mgr upgrade: kill step failed (continuing)', {
      hostId,
      error: String(err instanceof Error ? err.message : err),
    });
  });

  ccManagerInstalledCache.delete(hostId);
  claudeRuntimeCache.delete(hostId);

  await ensureCcManagerInstalledOrInstall({ host, forceReinstall: true });

  clearPending(hostId);
  log.info('cc-mgr force upgrade: done', { hostId });
}
