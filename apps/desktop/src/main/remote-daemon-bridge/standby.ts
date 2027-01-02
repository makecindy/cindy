import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  forgetGrant, grantPath, markDeviceRemoved, readGrant, removedScopePath, stopRequestPath, turnAuthorizationId, type RecoveryGrant,
} from '../../../../remote-daemon/src/credentials/recovery.js';
import { rememberWindowsStandby, windowsStandbyRemoved } from '../../../../remote-daemon/src/service/windowsStandby.js';
import { MacStandbyRecovery, migrateMacStandby, type MacStandbyStateDiagnostic } from '../../../../remote-daemon/src/service/macStandby.js';
import { runServiceCommand, uninstallPlatformService } from '../../../../remote-daemon/src/service/serviceManager.js';
import type { RemoteDaemonEdgeConfig, RemoteDaemonSettings } from '../../../../remote-daemon/src/protocol.js';
import {
  ensureAndAttachIndependentRemoteDaemon, getActiveRemoteDaemonBridge,
  revokeRemoteDaemonEdge, syncSettingsToRemoteDaemon,
} from './bridgeCore.js';
import { DeviceLinkSettingsWriteLockError } from '../device-link/settings-store.js';
import { createLogger } from '../logger.js';

const log = createLogger('remote-desktop-service');

export function reportStartupDesktopStopFailure(
  error: unknown,
  logger: Pick<ReturnType<typeof createLogger>, 'warn'> = log,
): void {
  if (error instanceof DeviceLinkSettingsWriteLockError) return;
  const code = typeof (error as { code?: unknown } | null)?.code === 'string'
    ? (error as { code: string }).code
    : (error instanceof Error ? error.name : typeof error);
  logger.warn('could not save desktop stop request during startup', { code });
}

export function hasPendingDesktopStop(profile: string): boolean {
  try {
    fs.lstatSync(stopRequestPath(path.join(profile, 'remote-desktop-service')));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
  }
}

export async function consumeDesktopStop(profile: string, disable: () => Promise<unknown>) {
  const file = stopRequestPath(path.join(profile, 'remote-desktop-service'));
  if (!fs.existsSync(file)) return;
  await disable();
  fs.rmSync(file, { force: true });
}

export function startDesktopStandby(options: {
  profile: string;
  installDir: string;
  serviceName: string;
  scope: () => string | null | undefined;
  settings: () => RemoteDaemonSettings;
  config: () => Promise<RemoteDaemonEdgeConfig | null>;
  revokeTurn?: () => Promise<void>;
  disableDesktop?: () => Promise<unknown>;
  provisionTurn?: (config: RemoteDaemonEdgeConfig, id: string, authorized: () => boolean) => Promise<RemoteDaemonEdgeConfig>;
  loadIce: NonNullable<Parameters<typeof ensureAndAttachIndependentRemoteDaemon>[0]['loadDesktopVideoIce']>;
  onActivity: () => void;
  onMacStandbyReady?: () => void;
  onChange: (changed: () => void) => () => void;
}) {
  const rootDir = path.join(options.profile, 'remote-desktop-service');
  const state = path.join(rootDir, 'state');
  const scope = () => {
    if (fs.existsSync(stopRequestPath(rootDir))) return null;
    const settings = options.settings();
    if (!settings.remoteControlEnabled || !settings.remoteDesktopEnabled) return null;
    const owner = options.scope();
    if (owner === undefined) return undefined;
    if (!owner) return null;
    const hash = createHash('sha256').update(owner).digest('hex');
    return fs.existsSync(removedScopePath(rootDir, hash)) ? null : hash;
  };
  let stopped = false;
  let savingStop = false;
  let saving = Promise.resolve();
  let revision = 0;
  let queue = Promise.resolve();
  let lastRefresh = 0;
  let macRecovery: MacStandbyRecovery | undefined;
  let lastGrant = readGrant(rootDir);
  let checkMacPermissions = !lastGrant;
  let checkedMacClient: ReturnType<typeof getActiveRemoteDaemonBridge> = null;
  let revokedPeers = new Set(options.settings().revokedControllers);
  const disable = async () => {
    const client = getActiveRemoteDaemonBridge();
    if (client?.isDesktopStandby) {
      await revokeRemoteDaemonEdge('disabled');
      client.disconnect();
      options.onActivity();
    }
    await uninstallPlatformService({ daemonRoot: rootDir, brandSlug: options.serviceName });
    lastRefresh = 0;
    macRecovery = undefined;
  };
  const reconcile = (changed = false) => {
    if (stopped) return;
    if (!savingStop && options.disableDesktop && fs.existsSync(stopRequestPath(rootDir))) {
      savingStop = true;
      saving = consumeDesktopStop(options.profile, options.disableDesktop)
        .catch(() => log.warn('could not save desktop stop request'))
        .finally(() => { savingStop = false; });
    }
    const current = scope();
    if (current === undefined) return;
    const previous = lastGrant;
    const revoked = previous && (previous.scope !== current || previous.installDir !== options.installDir ||
      readGrant(rootDir)?.id !== previous.id);
    if (revoked) {
      forgetGrant(rootDir, previous);
      lastGrant = null;
    }
    const peers = options.settings().revokedControllers;
    const peerRemoved = peers.some(peer => !revokedPeers.has(peer));
    revokedPeers = new Set(peers);
    if (revoked || peerRemoved) revision++;
    syncSettingsToRemoteDaemon();
    if (revoked || peerRemoved || !current) void options.revokeTurn?.();
    if (!current && !revoked) return;
    const version = revision;
    const authorized = () => !stopped && revision === version && current === scope() &&
      (!lastGrant || readGrant(rootDir)?.id === lastGrant.id);
    queue = queue.then(async () => {
      if (revoked) await disable();
      if (!current || !authorized()) return;
      const attached = getActiveRemoteDaemonBridge()?.isDesktopStandby;
      if (!attached && lastGrant) {
        const removed = await windowsStandbyRemoved(rootDir, lastGrant);
        if (!authorized()) return;
        if (removed) {
          markDeviceRemoved(rootDir, lastGrant);
          lastGrant = null;
          revision++;
          void options.revokeTurn?.();
          return;
        }
      }
      if (!lastGrant) {
        const grant: RecoveryGrant = { id: randomUUID(), scope: current, installDir: options.installDir, serviceName: options.serviceName };
        fs.mkdirSync(state, { recursive: true, mode: 0o700 });
        fs.writeFileSync(grantPath(rootDir), JSON.stringify(grant), { flag: 'wx', mode: 0o600 });
        lastGrant = grant;
      }
      if (!attached && !await ensureAndAttachIndependentRemoteDaemon({
        rootDir, desktopStandby: true, registerService: true, serviceName: options.serviceName,
        macStandby: process.platform === 'darwin' ? {
          recovery: macRecovery ??= new MacStandbyRecovery((state: MacStandbyStateDiagnostic) =>
            log.warn('macOS remote desktop standby state', state)),
          authorized,
        } : undefined,
        authorized, stopped: () => stopped, getSettings: options.settings, loadDesktopVideoIce: options.loadIce,
        onRemoteDesktopChanged: options.onActivity,
        onInvoke: async () => { throw new Error('DESKTOP_ONLY'); },
      })) return;
      macRecovery = undefined;
      if (!attached && authorized()) rememberWindowsStandby(rootDir, lastGrant);
      if (attached && !changed && Date.now() - lastRefresh < 60000) return;
      const client = getActiveRemoteDaemonBridge();
      if (process.platform === 'darwin' && client?.isDesktopStandby && client.matchesDesktopVersion &&
          !client.currentRemoteDesktop && client !== checkedMacClient && authorized()) {
        const result = await migrateMacStandby({
          daemonRoot: rootDir, homeDir: os.homedir(), uid: process.getuid!(), brandSlug: options.serviceName,
          authorized, runCommand: runServiceCommand,
          reserve: async pid => client === getActiveRemoteDaemonBridge() && authorized() && client.prepareMacStandby(pid),
        }).catch(() => log.warn('could not update the macOS remote desktop startup item'));
        if (!authorized()) return;
        if (result === 'restarted') {
          checkMacPermissions = true;
          return;
        }
        if (result === 'current' && client === getActiveRemoteDaemonBridge() && client.isDesktopStandby) {
          checkedMacClient = client;
          if (checkMacPermissions) options.onMacStandbyReady?.();
          checkMacPermissions = false;
        }
      }
      const config = await options.config();
      if (!authorized() || !client?.isDesktopStandby || client !== getActiveRemoteDaemonBridge()) return;
      if (config) {
        client.syncEdgeConfig(config);
        lastRefresh = Date.now();
        if (!options.provisionTurn || config.mode !== 'agent-net') return;
        const id = turnAuthorizationId(lastGrant.id, peers);
        const next = await options.provisionTurn(config, id, authorized);
        if (!authorized() || !client.isDesktopStandby || client !== getActiveRemoteDaemonBridge()) return;
        if (next.mode === 'agent-net' && next.desktopTurn) client.syncEdgeConfig(next);
      }
    }).catch(() => log.warn('could not synchronize remote desktop service'));
  };
  let wasEnabled = options.settings().remoteDesktopEnabled;
  const off = options.onChange(() => {
    const enabled = options.settings().remoteDesktopEnabled;
    if (!wasEnabled && enabled) {
      checkMacPermissions = true;
      const owner = options.scope();
      if (owner) fs.rmSync(removedScopePath(rootDir, createHash('sha256').update(owner).digest('hex')), { force: true });
    }
    wasEnabled = enabled;
    reconcile(true);
  });
  reconcile(true);
  const timer = setInterval(() => reconcile(), 10000);
  timer.unref();
  return Object.assign(() => {
    stopped = true;
    clearInterval(timer);
    off();
  }, { settled: async () => { await Promise.all([queue, saving]); } });
}
