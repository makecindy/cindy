import { app } from 'electron';
import { createLogger } from '../logger.js';
import {
  readSshHostPrefsSnapshot, updateSshHostPrefsSync, type SshHostPrefs, type SshHostPrefsPatch,
} from './sshHostPrefsCore.js';
import {
  redactAgentProxyUrlForLog, type SshHostAgentProxyPref,
} from '../../shared/agentProxyConfig.js';

export { LEGACY_AGENT_PROXY_REMOTE_PORT, normalizeAgentProxyUrl } from '../../shared/agentProxyConfig.js';
export type { SshHostAgentProxyPref } from '../../shared/agentProxyConfig.js';
export { isAllowedAgentProxyRemotePort } from './sshHostPrefsCore.js';

const log = createLogger('ssh-host-prefs-store');
let cached: { profileDir: string; prefs: SshHostPrefs } | undefined;

export function readSshHostPrefs(): SshHostPrefs {
  const profileDir = app.getPath('userData');
  if (cached?.profileDir === profileDir) return cached.prefs;
  try {
    const { prefs } = readSshHostPrefsSnapshot(profileDir, log);
    cached = { profileDir, prefs };
    log.info('ssh host prefs loaded', { hosts: Object.keys(prefs).length });
    return prefs;
  } catch {
    // Keep a corrupt or temporarily unreadable original in place. A write
    // re-reads it and surfaces the error instead of committing an empty map.
    log.warn('SSH host preferences could not be read');
    return Object.create(null);
  }
}

function commitPrefs(change: Parameters<typeof updateSshHostPrefsSync>[1]): SshHostPrefs {
  const profileDir = app.getPath('userData');
  const prefs = updateSshHostPrefsSync(profileDir, change, log);
  cached = { profileDir, prefs };
  return prefs;
}

export function getSshHostDisplayName(hostId: string): string {
  return readSshHostPrefs()[hostId]?.displayName?.trim() || hostId;
}

export function setSshHostDisplayName(hostId: string, displayName: string): void {
  patchSshHostPref(hostId, { displayName });
}

export function getSshHostAutoConnect(hostId: string): boolean {
  return readSshHostPrefs()[hostId]?.autoConnect === true;
}

export function getSshHostAgentProxy(hostId: string): SshHostAgentProxyPref | null {
  const pref = readSshHostPrefs()[hostId]?.agentProxy;
  return pref?.enabled === true ? pref : null;
}

export function setSshHostAgentProxy(hostId: string, agentProxy: SshHostAgentProxyPref | null): void {
  patchSshHostPref(hostId, { agentProxy });
}

export function patchSshHostPref(hostId: string, patch: SshHostPrefsPatch): void {
  const pref = commitPrefs({ type: 'patch', hostId, patch })[hostId];
  const proxy = pref?.agentProxy;
  log.info('ssh host local prefs written', {
    hostId,
    displayNameCustomized: !!pref?.displayName,
    enabled: proxy?.enabled === true,
    mode: proxy?.mode ?? null,
    target: proxy?.mode === 'env' ? redactAgentProxyUrlForLog(proxy.proxyUrl)
      : proxy ? `remote:${proxy.remotePort} -> ${proxy.localHost}:${proxy.localPort}` : null,
  });
}

export function setSshHostAutoConnect(hostId: string, autoConnect: boolean): void {
  commitPrefs({ type: 'patch', hostId, patch: { autoConnect } });
  log.info('ssh host autoConnect written', { hostId, autoConnect });
}

export function hasAnyAutoConnectHost(): boolean {
  return Object.values(readSshHostPrefs()).some(pref => pref.autoConnect);
}

export function moveSshHostPref(fromHostId: string, toHostId: string): void {
  commitPrefs({ type: 'move', from: fromHostId, to: toHostId });
}

export function removeSshHostPref(hostId: string): void {
  commitPrefs({ type: 'remove', hostId });
}
