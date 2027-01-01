import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

export { withPiManagerRpc, piManagerEnsure, checkPiManagerDaemonAlive, piManagerKill, piManagerList, killRemotePiManagerDaemon } from './piManagerRpcCore.js';
import { checkPiManagerDaemonAlive, killRemotePiManagerDaemon } from './piManagerRpcCore.js';

import {
  PI_MANAGER_BUNDLE_VERSION,
  PROTOCOL_VERSION,
} from '@cindy/maker-pi-manager';
import {
  installPiManagerBundle,
  probePiManager,
  ensurePiManagerDaemon,
  BUNDLED_NODE_INSTALL_SH,
  BUNDLED_NODE_VERSION,
  type RemoteHost,
  type PiManagerInstallEventCallback,
} from '@cindy/maker-remote-ssh';
import { getInstallerProxySetup } from '../remote-ssh/agent-proxy.js';
import { setPendingPiUpgrade, clearPendingUpgrade } from '../remote-ssh/cc-manager-install.js';

interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

export function resolvePiManagerBundlePath(): string {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, '..', '..', 'packages', 'maker-pi-manager', 'dist', 'pi-manager.mjs'),
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'pi-manager', 'pi-manager.mjs')]
      : []),
    path.join(`${appPath}.unpacked`, 'packages', 'maker-pi-manager', 'dist', 'pi-manager.mjs'),
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
    }
  }
  throw new Error(
    `pi-manager.mjs bundle not found in any of: ${candidates.join(' | ')} — ` +
      'packaging needs to ship packages/maker-pi-manager/dist/pi-manager.mjs as extraResource',
  );
}

const piManagerInstallInFlight = new Map<string, Promise<void>>();

export function ensurePiManagerInstalled(
  host: RemoteHost,
  logger: Logger,
  onEvent?: PiManagerInstallEventCallback,
): Promise<void> {
  const key = host.id;
  const inFlight = piManagerInstallInFlight.get(key);
  if (inFlight) return inFlight;
  const promise = ensurePiManagerInstalledInner(host, logger, onEvent)
    .finally(() => piManagerInstallInFlight.delete(key));
  piManagerInstallInFlight.set(key, promise);
  return promise;
}

export function resetPiManagerInstallInFlight(): void {
  piManagerInstallInFlight.clear();
}

export async function runPiManagerUpgrade(host: RemoteHost, logger: Logger): Promise<void> {
  logger.info('pi-manager force upgrade: killing daemon', { hostId: host.id });
  await killRemotePiManagerDaemon(host);
  piManagerInstallInFlight.delete(host.id);
  await ensurePiManagerInstalled(host, logger);
  clearPendingUpgrade(host.id, 'pi');
}

async function ensurePiManagerInstalledInner(
  host: RemoteHost,
  logger: Logger,
  onEvent?: PiManagerInstallEventCallback,
): Promise<void> {
  let probe = await probePiManager(host);
  logger.info('pi-manager probe debug', {
    hostId: host.id,
    nodeReady: probe.nodeReady,
    installed: probe.piManagerInstalled,
    version: probe.piManagerVersion,
    protocol: probe.piManagerProtocolVersion,
    binaryPath: probe.piManagerBinaryPath,
    sockPath: probe.piManagerSockPath,
  });
  if (!probe.nodeReady) {
    logger.info('pi-manager: bundled node missing on remote — auto-installing', {
      hostId: host.id,
      nodeVersion: BUNDLED_NODE_VERSION,
    });
    onEvent?.({ kind: 'install-log', line: `installing Node.js ${BUNDLED_NODE_VERSION} (bundled runtime for pi-manager)` });
    const nodeResult = await host.exec(
      'bash -s',
      {
        input: (await getInstallerProxySetup(host)?.() ?? '') + BUNDLED_NODE_INSTALL_SH,
        timeoutMs: 300_000,
        label: 'pi-manager-node-install',
      },
    );
    if (nodeResult.exitCode !== 0) {
      throw new Error(
        `remote Node.js install failed (exit ${nodeResult.exitCode}): ${nodeResult.stderr.trim().slice(0, 200) || nodeResult.stdout.trim().slice(0, 200)}`,
      );
    }
    probe = await probePiManager(host);
    if (!probe.nodeReady) {
      throw new Error('remote Node.js install completed but bundled node still not runnable');
    }
    onEvent?.({ kind: 'install-log', line: 'Node.js runtime ready on remote' });
  }
  let versionMatch = probe.piManagerInstalled
    && ((probe.piManagerVersion ?? '').replace(/^v/, '') === PI_MANAGER_BUNDLE_VERSION.replace(/^v/, ''));
  const protocolCompatible = probe.piManagerInstalled
    && probe.piManagerProtocolVersion === PROTOCOL_VERSION;
  if (probe.piManagerInstalled && !protocolCompatible) {
    logger.warn('pi-manager protocol mismatch — forcing daemon restart + reinstall', {
      hostId: host.id,
      remoteProtocol: probe.piManagerProtocolVersion,
      localProtocol: PROTOCOL_VERSION,
    });
    await killRemotePiManagerDaemon(host);
    versionMatch = false;
  } else if (probe.piManagerInstalled && !versionMatch) {
    const daemonAlive = await checkPiManagerDaemonAlive(host, probe.installDir);
    if (daemonAlive) {
      logger.info('pi-manager bundle version mismatch + daemon alive — deferring bundle upgrade (alive sessions protected)', {
        hostId: host.id,
        remoteVersion: probe.piManagerVersion,
        localVersion: PI_MANAGER_BUNDLE_VERSION,
      });
      setPendingPiUpgrade(host.id, probe.piManagerVersion ?? 'unknown', PI_MANAGER_BUNDLE_VERSION);
      versionMatch = true;
    } else {
      logger.info('pi-manager bundle version mismatch + no live daemon — silently upgrading disk bundle', {
        hostId: host.id,
        remoteVersion: probe.piManagerVersion,
        localVersion: PI_MANAGER_BUNDLE_VERSION,
      });
      versionMatch = false;
    }
  }
  if (!versionMatch) {
    logger.info('pi-manager bundle missing or stale — installing', {
      hostId: host.id,
      remoteVersion: probe.piManagerVersion,
      localVersion: PI_MANAGER_BUNDLE_VERSION,
    });
    const bundlePath = resolvePiManagerBundlePath();
    const result = await installPiManagerBundle(host, {
      piManagerBundlePath: bundlePath,
      ...(onEvent ? { onEvent } : {}),
    });
    if (!result.ready) {
      throw new Error(`pi-manager install failed: ${result.error ?? 'unknown'}`);
    }
    probe = result.probe;
    clearPendingUpgrade(host.id, 'pi');
  } else {
    logger.debug('pi-manager already installed and up to date', {
      hostId: host.id,
      remoteVersion: probe.piManagerVersion,
    });
  }
  await ensurePiManagerDaemon(host, { protocolVersion: PROTOCOL_VERSION, probe });
}
