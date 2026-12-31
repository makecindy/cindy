import path from 'node:path';
import {
  REMOTE_DESKTOP_ICE_CONFIG_PATH, REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  remoteDesktopVideoIcePath, resolveDesktopVideoIceConfig,
} from '@cindy/device-link';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import {
  getActiveAppSession, getPersistedAppSessionMode, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { createDeviceLinkSettingsStore, getRemoteControlAccountForSession } from '../../../desktop/src/main/device-link/settings-store.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { configureRemoteDaemonBridge, getActiveRemoteDaemonBridge } from '../../../desktop/src/main/remote-daemon-bridge/bridgeCore.js';
import { createDesktopTurnProvisionerCore, type DesktopTurnPorts } from '../../../desktop/src/main/remote-daemon-bridge/desktopTurnCore.js';
import { startDesktopStandby } from '../../../desktop/src/main/remote-daemon-bridge/standby.js';
import { discoverRemoteDaemon } from '../../../remote-daemon/src/bridgeClient.js';
import { stopServiceCommands } from '../../../remote-daemon/src/service/serviceManager.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { createHostRemoteDesktop } from '../device-link/remoteDesktopCore.js';
import { onHostMainWindowConnected } from '../ipc/document-lifetime.js';
import type { createPlatformClientBridge } from '../platform/client-bridge.js';
import { isHostRemoteDaemonOptIn } from '../remote-daemon-bridge.js';

type Realm = 'cn' | 'global';
type ServerRequest = DesktopTurnPorts['request'];
type SignedIn = { userId: string; deviceId: string; token: string; realm: Realm };

export const HOST_REMOTE_DESKTOP_ASSEMBLY_NOTES = Object.freeze([
  'A sign-out closes the account before the relay permission is withdrawn. The account that is leaving stays readable until then, so its permission is withdrawn on the server too.',
]);

export interface HostRemoteDesktopSources {
  readonly instanceId: string;
  readonly profileDir: string;
  readonly appDataDir: string;
  readonly region: string;
  readonly release: { packaged: boolean; version: string; root: string };
  readonly adopted: boolean;
  readonly unattended: boolean;
  readonly held: boolean;
  readonly settled: boolean;
  readonly signedIn: SignedIn | null;
  readonly leaving: SignedIn | null;
  readonly platformClient: Pick<ReturnType<typeof createPlatformClientBridge>, 'captureUnlockWindow'> | null;
  request: ServerRequest;
  fetch: typeof fetch;
  activityChanged(): void;
  permissionsNeeded(): void;
}

export function remoteDesktopInstallDirectories(root: string, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const resourcesDir = paths.resolve(root, '..');
  return { resourcesDir, installDir: paths.resolve(resourcesDir, platform === 'darwin' ? '../..' : '..') };
}

export function isEverydayDesktopProfile(profileDir: string, appDataDir: string, region: string): boolean {
  if (region !== 'cn' && region !== 'global') return false;
  const names = [BRAND_IDENTITY.userDataDirNameByRegion[region], ...BRAND_IDENTITY.legacyUserDataDirNamesByRegion[region]];
  const known = names.map(name => path.join(appDataDir, name));
  if (process.platform === 'linux') known.push(linuxCutoverPaths(appDataDir, region).target);
  return known.includes(path.resolve(profileDir));
}

export function hostDesktopTurnPorts(
  sources: Pick<HostRemoteDesktopSources, 'leaving' | 'request' | 'fetch'>,
  apiBase: () => string,
  client: DesktopTurnPorts['client'],
  closing: AbortSignal,
): DesktopTurnPorts {
  return {
    client, apiBase,
    account: () => {
      const { leaving } = sources;
      return leaving && { token: leaving.token, subject: leaving.userId, deviceId: leaving.deviceId };
    },
    request: (route, options) => sources.request(route, { ...options, signal: closing }),
    fetch: (url, init) => sources.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, closing]) : closing }),
  };
}

export function assembleHostRemoteDesktop(sources: HostRemoteDesktopSources) {
  const { profileDir, region, release } = sources;
  if (!release.packaged || !sources.adopted || sources.unattended || isHostRemoteDaemonOptIn()
    || !isEverydayDesktopProfile(profileDir, sources.appDataDir, region)) return undefined;
  const directories = remoteDesktopInstallDirectories(release.root);
  const serviceName = region === 'cn' ? 'cindycn' : 'cindy';
  const rootDir = path.join(profileDir, 'remote-desktop-service');
  const saved = createDeviceLinkSettingsStore({
    getUserDataDir: () => profileDir, preserveUnreadable: true, getRemoteControlAccount: getRemoteControlAccountForSession,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });
  configureRemoteDaemonBridge({
    appVersion: () => release.version,
    packaged: () => directories,
    releaseCandidates: async () => [],
  });
  onHostMainWindowConnected(sources.instanceId, () => sources.activityChanged());
  const endpoints = () => readAuthEndpoints(sources.leaving?.realm ?? region as Realm);
  return createHostRemoteDesktop({
    profile: profileDir,
    installDir: directories.installDir,
    serviceName,
    savedSettings: () => saved.readDeviceLinkSettings(),
    account() {
      if (sources.held || isAppSessionBoundaryPending()) return undefined;
      const { signedIn } = sources;
      const ownerId = signedIn && getActiveAppSession().dataOwnerId;
      if (signedIn && ownerId) {
        return { ownerId, deviceId: signedIn.deviceId, realm: signedIn.realm,
          agentNetBase: (readAuthEndpoints(signedIn.realm).agentNetApiBaseUrl ?? '').replace(/\/+$/, '') };
      }
      return sources.settled && getPersistedAppSessionMode() !== 'cloud' ? null : undefined;
    },
    service: getActiveRemoteDaemonBridge,
    serviceOwnsConnection: async () => await discoverRemoteDaemon(rootDir) !== null,
    startStandby: startDesktopStandby,
    turn: (client, closing) => createDesktopTurnProvisionerCore(profileDir,
      hostDesktopTurnPorts(sources, () => endpoints().deviceLinkApiBaseUrl ?? '', client, closing)),
    async loadIce(peer) {
      const baseUrl = endpoints().deviceLinkApiBaseUrl;
      if (!baseUrl || !sources.signedIn) return { kind: 'stun' };
      return resolveDesktopVideoIceConfig(() => sources.request(
        peer.startsWith('web:') ? REMOTE_DESKTOP_ICE_CONFIG_PATH : remoteDesktopVideoIcePath(peer),
        { baseUrl, timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS, cache: 'no-store', redactErrorDetails: true },
      ));
    },
    unlockWindow: () => sources.platformClient?.captureUnlockWindow() ?? null,
    stopCommands: stopServiceCommands,
    activityChanged: () => sources.activityChanged(),
    permissionsNeeded: () => sources.permissionsNeeded(),
  });
}
