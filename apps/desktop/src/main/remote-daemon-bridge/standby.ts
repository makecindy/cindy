import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  forgetGrant, grantPath, readGrant, removedScopePath, type RecoveryGrant,
} from '../../../../remote-daemon/src/credentials/recovery.js';
import { uninstallPlatformService } from '../../../../remote-daemon/src/service/serviceManager.js';
import type { RemoteDaemonEdgeConfig, RemoteDaemonSettings } from '../../../../remote-daemon/src/protocol.js';
import {
  ensureAndAttachIndependentRemoteDaemon, getActiveRemoteDaemonBridge,
  revokeRemoteDaemonEdge, syncSettingsToRemoteDaemon,
} from './index.desktop.js';
import { createLogger } from '../logger.js';

const log = createLogger('remote-desktop-service');

export function startDesktopStandby(options: {
  profile: string;
  installDir: string;
  serviceName: string;
  scope: () => string | null | undefined;
  settings: () => RemoteDaemonSettings;
  config: () => Promise<RemoteDaemonEdgeConfig | null>;
  loadIce: NonNullable<Parameters<typeof ensureAndAttachIndependentRemoteDaemon>[0]['loadDesktopVideoIce']>;
  onActivity: () => void;
  onChange: (changed: () => void) => () => void;
}) {
  const rootDir = path.join(options.profile, 'remote-desktop-service');
  const state = path.join(rootDir, 'state');
  const scope = () => {
    const settings = options.settings();
    if (!settings.remoteControlEnabled || !settings.remoteDesktopEnabled) return null;
    const owner = options.scope();
    if (owner === undefined) return undefined;
    if (!owner) return null;
    const hash = createHash('sha256').update(owner).digest('hex');
    return fs.existsSync(removedScopePath(rootDir, hash)) ? null : hash;
  };
  let stopped = false;
  let revision = 0;
  let queue = Promise.resolve();
  let lastRefresh = 0;
  let lastGrant = readGrant(rootDir);
  const disable = async () => {
    const client = getActiveRemoteDaemonBridge();
    if (client?.isDesktopStandby) {
      await revokeRemoteDaemonEdge('disabled');
      client.disconnect();
      options.onActivity();
    }
    await uninstallPlatformService({ daemonRoot: rootDir, brandSlug: options.serviceName });
    lastRefresh = 0;
  };
  const reconcile = (changed = false) => {
    if (stopped) return;
    const current = scope();
    if (current === undefined) return;
    const previous = lastGrant;
    const revoked = previous && (previous.scope !== current || previous.installDir !== options.installDir ||
      readGrant(rootDir)?.id !== previous.id);
    if (revoked) {
      forgetGrant(rootDir, previous);
      lastGrant = null;
    }
    syncSettingsToRemoteDaemon();
    if (!current && !revoked) return;
    if (revoked) revision++;
    const version = revision;
    const authorized = () => !stopped && revision === version && current === scope() &&
      (!lastGrant || readGrant(rootDir)?.id === lastGrant.id);
    queue = queue.then(async () => {
      if (revoked) await disable();
      if (!current || !authorized()) return;
      if (!lastGrant) {
        const grant: RecoveryGrant = { id: randomUUID(), scope: current, installDir: options.installDir, serviceName: options.serviceName };
        fs.mkdirSync(state, { recursive: true, mode: 0o700 });
        fs.writeFileSync(grantPath(rootDir), JSON.stringify(grant), { flag: 'wx', mode: 0o600 });
        lastGrant = grant;
      }
      const attached = getActiveRemoteDaemonBridge()?.isDesktopStandby;
      if (!attached && !await ensureAndAttachIndependentRemoteDaemon({
        rootDir, desktopStandby: true, registerService: true, serviceName: options.serviceName,
        authorized, getSettings: options.settings, loadDesktopVideoIce: options.loadIce,
        onRemoteDesktopChanged: options.onActivity,
        onInvoke: async () => { throw new Error('DESKTOP_ONLY'); },
      })) return;
      if (attached && !changed && Date.now() - lastRefresh < 60000) return;
      const client = getActiveRemoteDaemonBridge();
      const config = await options.config();
      if (!authorized() || !client?.isDesktopStandby || client !== getActiveRemoteDaemonBridge()) return;
      if (config) {
        client.syncEdgeConfig(config);
        lastRefresh = Date.now();
      }
    }).catch(() => log.warn('could not synchronize remote desktop service'));
  };
  let wasEnabled = options.settings().remoteDesktopEnabled;
  const off = options.onChange(() => {
    const enabled = options.settings().remoteDesktopEnabled;
    if (!wasEnabled && enabled) {
      const owner = options.scope();
      if (owner) fs.rmSync(removedScopePath(rootDir, createHash('sha256').update(owner).digest('hex')), { force: true });
    }
    wasEnabled = enabled;
    reconcile(true);
  });
  reconcile(true);
  const timer = setInterval(() => reconcile(), 10000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    off();
  };
}
