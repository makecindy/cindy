import { redactAuthFailureDetail, redactSshSensitiveText, type HostConfig, type HostSnapshot, type AuthFailureDetail } from '@cindy/maker-remote-ssh';
import type { AgentProxyTunnelState, SshHostAgentProxyPref } from '../../shared/agentProxyConfig.js';
import type { SshHostDeviceLabel } from '../../shared/sshAccess.js';
import { isDeviceHostKeyAlias } from '../ssh-access/deviceHostNames.js';

export function isDeviceHost(config: HostConfig): boolean {
  return config.managedByCindy && isDeviceHostKeyAlias(config.hostKeyAlias);
}

type RendererHostConfig = Pick<HostConfig,
  | 'id'
  | 'displayName'
  | 'hostname'
  | 'port'
  | 'user'
  | 'authMethod'
  | 'source'
  | 'managedByCindy'
  | 'managedAliasConflict'
> & {
  identityFileConfigured: boolean;
  identityFileName?: string;
  deviceHost?: true;
};

export type HostSnapshotWithPrefs = Omit<HostSnapshot, 'config' | 'lastError' | 'authFailure'> & {
  config: RendererHostConfig;
  lastError?: string;
  authFailure?: AuthFailureDetail;
  autoConnect: boolean;
  agentProxy: SshHostAgentProxyPref | null;
  agentProxyTunnel: AgentProxyTunnelState | null;
  device?: SshHostDeviceLabel;
  hostKeyPinned?: true;
};

function portableBasename(value: string): string {
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return index >= 0 ? value.slice(index + 1) : value;
}

export function redactHostLocalPaths(config: HostConfig, message: string | undefined): string | undefined {
  if (!message) return message;
  return redactSshSensitiveText(config, message);
}

function toRendererHostConfig(config: HostConfig): RendererHostConfig {
  return {
    id: config.id,
    ...(config.displayName !== undefined ? { displayName: config.displayName } : {}),
    hostname: config.hostname,
    port: config.port,
    user: config.user,
    authMethod: config.authMethod,
    identityFileConfigured: config.identityFile !== undefined,
    ...(config.identityFile !== undefined
      ? { identityFileName: portableBasename(config.identityFile) }
      : {}),
    source: config.source,
    managedByCindy: config.managedByCindy,
    ...(config.managedAliasConflict ? { managedAliasConflict: true } : {}),
    ...(isDeviceHost(config) ? { deviceHost: true as const } : {}),
  };
}

export function projectSshHost(snapshot: HostSnapshot, view: {
  displayName: string;
  autoConnect: boolean;
  proxy: SshHostAgentProxyPref | null;
  tunnel: AgentProxyTunnelState | null;
  device?: SshHostDeviceLabel | null;
  pinned: boolean;
}): HostSnapshotWithPrefs {
  return {
    ...snapshot,
    config: {
      ...toRendererHostConfig(snapshot.config),
      displayName: view.displayName,
    },
    ...(snapshot.lastError
      ? { lastError: redactHostLocalPaths(snapshot.config, snapshot.lastError) }
      : {}),
    authFailure: snapshot.authFailure
      ? redactAuthFailureDetail(snapshot.config, snapshot.authFailure)
      : undefined,
    autoConnect: view.autoConnect,
    agentProxy: view.proxy,
    agentProxyTunnel: view.tunnel,
    ...(view.device ? { device: view.device } : {}),
    ...(view.pinned ? { hostKeyPinned: true as const } : {}),
  };
}
